import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { BadRequestException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { compressImage } from '../common/utils/compress-image';
import { UploadedFile } from '../common/types/uploaded-file';

// Chỉ chấp nhận vài loại ảnh thường gặp để tránh lưu file lạ vào Storage.
const DATA_URI_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/;

// Ảnh nằm dưới một tiền tố chung để tách khỏi phần còn lại của bucket R2.
const DEFAULT_FOLDER_PREFIX = 'kesa';

const R2_ENV_KEYS = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_URL'] as const;

type R2Storage = { client: S3Client; bucket: string; publicUrl: string };

/** Lưu ảnh lên Cloudflare R2. */
@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);
  private readonly r2: R2Storage | null;

  constructor(private readonly config: ConfigService) {
    this.r2 = this.createR2();
  }

  /** Có đủ cấu hình để lưu ảnh không (dev local có thể thiếu key). */
  isConfigured() {
    return this.r2 !== null;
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
    if (!this.r2) throw new InternalServerErrorException('Server not configured for uploads');
    const type = opts.type || 'avatar';
    const candidateId = opts.candidateId || 'temp';

    // R2 lưu nguyên mọi thứ nhận được, nên file không đọc được thành ảnh phải chặn ở đây.
    const image = await compressImage(buffer);
    if (!image) throw new BadRequestException('Khong doc duoc file anh');

    const key = `${this.r2Prefix()}/${type}/${candidateId}/${Date.now()}_${Math.random().toString(36).slice(2)}.${image.ext}`;
    return this.uploadToR2(this.r2, image.buffer, image.contentType, key);
  }

  /** Xoá một ảnh theo public URL. Trả về việc có thực sự xoá gì không. */
  async removeByUrl(url?: string | null) {
    if (!url) throw new BadRequestException('No url provided');
    const key = this.toR2Key(url);
    // Ảnh cũ ở Cloudinary / Supabase hoặc URL lạ: không xoá được từ đây, coi như xong.
    if (!this.r2 || !key) return { deleted: false, skipped: true };
    try {
      await this.r2.client.send(new DeleteObjectCommand({ Bucket: this.r2.bucket, Key: key }));
      return { deleted: true };
    } catch (err) {
      // Best-effort: lỗi dọn ảnh không được chặn thao tác của người dùng.
      this.logger.warn(`Xoá ảnh R2 lỗi: ${(err as Error).message}`);
      return { deleted: false };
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

  private r2Prefix() {
    return this.config.get<string>('R2_FOLDER_PREFIX') || DEFAULT_FOLDER_PREFIX;
  }

  private createR2(): R2Storage | null {
    const env = Object.fromEntries(R2_ENV_KEYS.map((k) => [k, this.config.get<string>(k)?.trim() ?? '']));
    const missing = R2_ENV_KEYS.filter((k) => !env[k]);
    if (missing.length) {
      this.logger.error(`Cấu hình R2 thiếu ${missing.join(', ')} → không lưu được ảnh`);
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
}
