import { DeleteObjectsCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BadRequestException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UploadApiResponse, v2 as cloudinary } from 'cloudinary';
import { compressImage } from '../common/utils/compress-image';
import { UploadedFile } from '../common/types/uploaded-file';

// Chỉ chấp nhận vài loại ảnh thường gặp để tránh lưu file lạ vào Storage.
const DATA_URI_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/;

// Ảnh nằm dưới một tiền tố chung để tách khỏi phần còn lại của bucket R2 / tài khoản Cloudinary.
const DEFAULT_FOLDER_PREFIX = 'kesa';

// Đoạn biến đổi ảnh trong URL Cloudinary, ví dụ f_auto,q_auto hoặc w_500,c_fill.
const TRANSFORM_SEGMENT_RE = /^[a-z]{1,3}_[^/]*$/;
const VERSION_SEGMENT_RE = /^v\d+$/;

const R2_ENV_KEYS = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_URL'] as const;

type R2Storage = { client: S3Client; bucket: string; publicUrl: string };

/**
 * Lưu ảnh lên Cloudflare R2. Chưa cấu hình đủ R2 thì lưu tạm lên Cloudinary như trước.
 * Cloudinary còn được giữ để xoá ảnh cũ: URL cũ trong DB vẫn trỏ về đó.
 */
@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);
  private readonly r2: R2Storage | null;
  private configured = false;

  constructor(private readonly config: ConfigService) {
    this.r2 = this.createR2();
  }

  /** Có đủ cấu hình để lưu ảnh không (dev local có thể thiếu key). */
  isConfigured() {
    return Boolean(this.r2) || this.isCloudinaryConfigured();
  }

  private isCloudinaryConfigured() {
    return Boolean(
      this.config.get<string>('CLOUDINARY_CLOUD_NAME') &&
        this.config.get<string>('CLOUDINARY_API_KEY') &&
        this.config.get<string>('CLOUDINARY_API_SECRET'),
    );
  }

  async uploadImage(file: UploadedFile, body: Record<string, string>) {
    if (!file) throw new BadRequestException('No file provided');
    if (!file.mimetype.startsWith('image/')) throw new BadRequestException('Only image files are allowed');
    if (file.size > 10 * 1024 * 1024) throw new BadRequestException('File too large');
    const url = await this.uploadBuffer(file.buffer, file.mimetype, {
      type: body.type || 'avatar',
      candidateId: body.candidateId || 'temp',
      ext: file.originalname.split('.').pop(),
    });
    return { url };
  }

  /** Giải mã data URI base64 (vd `data:image/png;base64,....`) và lưu lại, trả về public URL. */
  async uploadDataUri(dataUri: string, opts: { type?: string; candidateId?: string } = {}) {
    const match = DATA_URI_IMAGE_RE.exec(dataUri.trim());
    if (!match) throw new BadRequestException('Not a base64 image data URI');
    const contentType = match[1];
    const buffer = Buffer.from(match[2], 'base64');
    return this.uploadBuffer(buffer, contentType, {
      type: opts.type ?? 'legacy',
      candidateId: opts.candidateId ?? 'temp',
    });
  }

  async uploadBuffer(
    buffer: Buffer,
    contentType: string,
    opts: { type?: string; candidateId?: string; ext?: string } = {},
  ) {
    if (!this.isConfigured()) throw new InternalServerErrorException('Server not configured for uploads');
    const type = opts.type || 'avatar';
    const candidateId = opts.candidateId || 'temp';

    const compressed = await compressImage(buffer);
    const path = `${type}/${candidateId}/${Date.now()}_${Math.random().toString(36).slice(2)}`;

    if (this.r2) {
      // R2 lưu nguyên mọi thứ nhận được (Cloudinary thì tự từ chối file không phải ảnh),
      // nên file sharp không đọc nổi phải chặn ở đây.
      if (!compressed) throw new BadRequestException('Khong doc duoc file anh');
      return this.uploadToR2(this.r2, compressed.buffer, compressed.contentType, `${this.r2Prefix()}/${path}.${compressed.ext}`);
    }

    // public_id không mang đuôi file: Cloudinary tự suy ra định dạng và gắn lại khi trả URL.
    this.configure();
    const result = await this.uploadToCloudinary(compressed?.buffer ?? buffer, `${this.folderPrefix()}/${path}`);
    return result.secure_url;
  }

  /** Xoá một ảnh theo public URL. Trả về việc có thực sự xoá gì không (URL lạ thì bỏ qua). */
  async removeByUrl(url?: string | null) {
    if (!url) throw new BadRequestException('No url provided');
    const onCloudinary =
      this.isCloudinaryConfigured() && this.toPublicId(url, this.config.get<string>('CLOUDINARY_CLOUD_NAME')) !== null;
    // URL cũ của Supabase hoặc ảnh ngoài tài khoản: không có gì để xoá, coi như xong.
    if (this.toR2Key(url) === null && !onCloudinary) return { deleted: false, skipped: true };
    await this.removeByUrls([url]);
    return { deleted: true };
  }

  /** Xoá các ảnh trên R2 / Cloudinary theo public URL (bỏ qua base64 / URL lạ). Best-effort. */
  async removeByUrls(urls: (string | null | undefined)[]) {
    await this.removeFromR2(urls);
    await this.removeFromCloudinary(urls);
  }

  private async removeFromR2(urls: (string | null | undefined)[]) {
    if (!this.r2) return;
    const keys = Array.from(
      new Set(
        urls.map((u) => (typeof u === 'string' ? this.toR2Key(u) : null)).filter((k): k is string => Boolean(k)),
      ),
    );
    // DeleteObjects nhận tối đa 1000 key mỗi lượt.
    for (let i = 0; i < keys.length; i += 1000) {
      try {
        const res = await this.r2.client.send(
          new DeleteObjectsCommand({
            Bucket: this.r2.bucket,
            Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
          }),
        );
        if (res.Errors?.length) this.logger.warn(`Xoá ảnh R2 lỗi ${res.Errors.length} file: ${res.Errors[0].Message}`);
      } catch (err) {
        this.logger.warn(`Xoá ảnh R2 lỗi: ${(err as Error).message}`);
      }
    }
  }

  private async removeFromCloudinary(urls: (string | null | undefined)[]) {
    if (!this.isCloudinaryConfigured()) return;
    const cloudName = this.config.get<string>('CLOUDINARY_CLOUD_NAME');
    const publicIds = Array.from(
      new Set(
        urls
          .map((u) => (typeof u === 'string' ? this.toPublicId(u, cloudName) : null))
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (!publicIds.length) return;
    this.configure();
    // delete_resources nhận tối đa 100 public_id mỗi lượt.
    for (let i = 0; i < publicIds.length; i += 100) {
      const batch = publicIds.slice(i, i + 100);
      try {
        await cloudinary.api.delete_resources(batch, { resource_type: 'image', type: 'upload' });
      } catch (err) {
        console.warn(`[uploads] removeByUrls lỗi: ${(err as Error).message}`);
      }
    }
  }

  /** Tách key R2 từ public URL. Trả null nếu URL không thuộc bucket hoặc nằm ngoài thư mục của kesa. */
  private toR2Key(url: string): string | null {
    if (!this.r2 || !url.startsWith(`${this.r2.publicUrl}/`)) return null;
    try {
      const key = decodeURIComponent(url.slice(this.r2.publicUrl.length + 1).split(/[?#]/)[0]);
      return key.startsWith(`${this.r2Prefix()}/`) ? key : null;
    } catch {
      return null;
    }
  }

  /**
   * Tách public_id từ một secure URL của Cloudinary. Trả null nếu URL không thuộc tài khoản đang dùng.
   * URL có dạng /<cloud>/image/upload/<biến-đổi>/<v123>/<public_id>.<đuôi>, hai phần giữa đều tuỳ chọn.
   */
  private toPublicId(url: string, cloudName?: string): string | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.hostname !== 'res.cloudinary.com') return null;

    const parts = parsed.pathname.replace(/^\//, '').split('/');
    const [cloud, resourceType, deliveryType, ...rest] = parts;
    if (cloudName && cloud !== cloudName) return null;
    if (!['image', 'video', 'raw'].includes(resourceType) || deliveryType !== 'upload') return null;

    // Có đoạn phiên bản thì mọi thứ trước nó là biến đổi ảnh; không có thì bóc theo hình dạng.
    const versionAt = rest.findIndex((p) => VERSION_SEGMENT_RE.test(p));
    let idParts: string[];
    if (versionAt !== -1) {
      idParts = rest.slice(versionAt + 1);
    } else {
      let i = 0;
      while (i < rest.length - 1 && TRANSFORM_SEGMENT_RE.test(rest[i])) i++;
      idParts = rest.slice(i);
    }
    if (!idParts.length) return null;

    const joined = idParts.join('/').replace(/\.[A-Za-z0-9]+$/, '');
    return joined ? decodeURIComponent(joined) : null;
  }

  private folderPrefix() {
    return this.config.get<string>('CLOUDINARY_FOLDER_PREFIX') || DEFAULT_FOLDER_PREFIX;
  }

  private r2Prefix() {
    return this.config.get<string>('R2_FOLDER_PREFIX') || DEFAULT_FOLDER_PREFIX;
  }

  private createR2(): R2Storage | null {
    const env = Object.fromEntries(R2_ENV_KEYS.map((k) => [k, this.config.get<string>(k)?.trim() ?? '']));
    const missing = R2_ENV_KEYS.filter((k) => !env[k]);
    if (missing.length) {
      if (missing.length < R2_ENV_KEYS.length) {
        this.logger.warn(`Cấu hình R2 thiếu ${missing.join(', ')} → vẫn lưu ảnh lên Cloudinary`);
      }
      return null;
    }
    return {
      client: new S3Client({
        region: 'auto',
        endpoint: env.R2_ENDPOINT,
        credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
      }),
      bucket: env.R2_BUCKET,
      publicUrl: env.R2_PUBLIC_URL.replace(/\/+$/, ''),
    };
  }

  private async uploadToR2(r2: R2Storage, buffer: Buffer, contentType: string, key: string) {
    try {
      await r2.client.send(
        new PutObjectCommand({
          Bucket: r2.bucket,
          Key: key,
          Body: buffer,
          ContentType: contentType,
          // Mỗi lần upload là một key mới nên cache vĩnh viễn được.
          CacheControl: 'public, max-age=31536000, immutable',
        }),
      );
    } catch (err) {
      this.logger.error(`Lưu ảnh lên R2 lỗi: ${(err as Error).message}`);
      throw new InternalServerErrorException('Luu anh that bai');
    }
    return `${r2.publicUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  private configure() {
    if (this.configured) return;
    cloudinary.config({
      cloud_name: this.config.get<string>('CLOUDINARY_CLOUD_NAME'),
      api_key: this.config.get<string>('CLOUDINARY_API_KEY'),
      api_secret: this.config.get<string>('CLOUDINARY_API_SECRET'),
      secure: true,
    });
    this.configured = true;
  }

  private uploadToCloudinary(buffer: Buffer, publicId: string): Promise<UploadApiResponse> {
    return new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { public_id: publicId, resource_type: 'image', overwrite: false },
        (error, result) => {
          if (error) return reject(new InternalServerErrorException(error.message));
          if (!result) return reject(new InternalServerErrorException('Cloudinary trả về kết quả rỗng'));
          resolve(result);
        },
      );
      stream.end(buffer);
    });
  }
}
