import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { compressImage } from '../common/utils/compress-image';
import { UploadedFile } from '../common/types/uploaded-file';

// Chỉ chấp nhận vài loại ảnh thường gặp để tránh lưu file lạ vào Storage.
const DATA_URI_IMAGE_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/;

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

// Ảnh nằm dưới một tiền tố chung để tách khỏi phần còn lại của bucket.
const KEY_PREFIX = 'kesa/';
// Đường dẫn xem ảnh, cũng là URL lưu trong DB. Để tương đối vì web và API chung tên miền (Next rewrite /api/*),
// nhờ vậy dữ liệu không phụ thuộc tên miền nào.
const VIEW_PATH = '/api/images/';
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Phần sau tiền tố: {type}/{candidateId}/{mã ngẫu nhiên}.jpg
const IMAGE_PATH_RE = /^[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.jpg$/;

// Link tạm chỉ sống vài phút: ai có link đều dùng được mà không cần đăng nhập.
const UPLOAD_URL_TTL_SECONDS = 300;
const VIEW_URL_TTL_SECONDS = 900;
// Trình duyệt nhớ link xem ảnh trong lúc này để khỏi tải lại; phải ngắn hơn hạn của link.
export const VIEW_REDIRECT_CACHE_SECONDS = 600;
const OBJECT_CACHE_CONTROL = 'private, max-age=31536000, immutable';

const R2_ENV_KEYS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'] as const;

type R2Storage = { client: S3Client; bucket: string };

/**
 * Lưu ảnh lên Cloudflare R2. Bucket để riêng tư, không cần địa chỉ công khai: trình duyệt tải lên và xem ảnh
 * thẳng với R2 bằng link tạm do server ký, nên bucket phải bật CORS cho tên miền web (xem README).
 */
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
    if (file.size > MAX_IMAGE_BYTES) throw new BadRequestException('File too large');
    const url = await this.uploadBuffer(file.buffer, { type: body.type, candidateId: body.candidateId });
    return { url };
  }

  /** Giải mã data URI base64 (vd `data:image/png;base64,....`) và lưu lại, trả về URL xem ảnh. */
  async uploadDataUri(dataUri: string, opts: { type?: string; candidateId?: string } = {}) {
    const match = DATA_URI_IMAGE_RE.exec(dataUri.trim());
    if (!match) throw new BadRequestException('Not a base64 image data URI');
    return this.uploadBuffer(Buffer.from(match[2], 'base64'), {
      type: opts.type ?? 'legacy',
      candidateId: opts.candidateId,
    });
  }

  async uploadBuffer(buffer: Buffer, opts: { type?: string; candidateId?: string } = {}) {
    const r2 = this.requireR2();
    // R2 lưu nguyên mọi thứ nhận được, nên file không đọc được thành ảnh phải chặn ở đây.
    const image = await compressImage(buffer);
    if (!image) throw new BadRequestException('Khong doc duoc file anh');

    const path = this.newPath(opts.type, opts.candidateId, image.ext);
    try {
      await r2.client.send(
        new PutObjectCommand({
          Bucket: r2.bucket,
          Key: KEY_PREFIX + path,
          Body: image.buffer,
          ContentType: image.contentType,
          CacheControl: OBJECT_CACHE_CONTROL,
        }),
      );
    } catch (err) {
      this.logger.error(`Lưu ảnh lên R2 lỗi: ${(err as Error).message}`);
      throw new BadGatewayException('Luu anh that bai');
    }
    return VIEW_PATH + path;
  }

  /**
   * Cấp link tạm để trình duyệt PUT ảnh thẳng lên R2. Key, loại file và dung lượng đều nằm trong chữ ký,
   * nên người giữ link không đổi được chỗ lưu hay gửi file lớn hơn đã khai.
   * Trình duyệt phải tự nén ảnh thành JPEG trước, vì server không thấy file.
   */
  async createUploadUrl(body: { type?: unknown; candidateId?: unknown; size?: unknown }) {
    const r2 = this.requireR2();
    const size = body?.size;
    if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) throw new BadRequestException('Invalid size');
    if (size > MAX_IMAGE_BYTES) throw new BadRequestException('File too large');

    const path = this.newPath(body?.type, body?.candidateId, 'jpg');
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': OBJECT_CACHE_CONTROL };
    const uploadUrl = await getSignedUrl(
      r2.client,
      new PutObjectCommand({
        Bucket: r2.bucket,
        Key: KEY_PREFIX + path,
        ContentType: headers['Content-Type'],
        CacheControl: headers['Cache-Control'],
        ContentLength: size,
      }),
      // Mặc định SDK bỏ hai header content-type và cache-control khỏi chữ ký.
      { expiresIn: UPLOAD_URL_TTL_SECONDS, signableHeaders: new Set(['host', 'content-length', 'content-type', 'cache-control']) },
    );
    return { uploadUrl, headers, url: VIEW_PATH + path };
  }

  /**
   * Link tạm để trình duyệt tải ảnh thẳng từ R2. `path` là phần sau /api/images/.
   * `forFetch`: ảnh được đọc bằng fetch() (xuất Word) thay vì thẻ <img>. Hai loại phải có link khác nhau và bản
   * fetch không được lưu đệm: Chrome dùng lại bản đệm của <img>, vốn không có header CORS, thì fetch sẽ bị chặn.
   */
  async createViewUrl(path: string, forFetch: boolean) {
    if (!IMAGE_PATH_RE.test(path)) throw new NotFoundException('Not found');
    const r2 = this.requireR2();
    return getSignedUrl(
      r2.client,
      new GetObjectCommand({
        Bucket: r2.bucket,
        Key: KEY_PREFIX + path,
        ResponseCacheControl: forFetch ? 'no-store' : OBJECT_CACHE_CONTROL,
      }),
      { expiresIn: VIEW_URL_TTL_SECONDS },
    );
  }

  /** Ảnh đã lưu có nằm trên R2 không (URL dạng /api/images/...). */
  isStoredUrl(url: string) {
    return url.startsWith(VIEW_PATH);
  }

  /** Link tạm cho hệ thống ngoài tải ảnh thẳng từ R2: không cần đăng nhập, không chuyển hướng. `url` là URL đã lưu. */
  createExternalUrl(url: string) {
    return this.createViewUrl(url.slice(VIEW_PATH.length), true);
  }

  /** Xoá một ảnh theo URL đã lưu. Trả về việc có thực sự xoá gì không. */
  async removeByUrl(url?: string | null) {
    if (!url) throw new BadRequestException('No url provided');
    const path = url.startsWith(VIEW_PATH) ? url.slice(VIEW_PATH.length) : '';
    // Ảnh cũ ở Cloudinary / Supabase hoặc URL lạ: không xoá được từ đây, coi như xong.
    if (!this.r2 || !IMAGE_PATH_RE.test(path)) return { deleted: false, skipped: true };
    try {
      await this.r2.client.send(new DeleteObjectCommand({ Bucket: this.r2.bucket, Key: KEY_PREFIX + path }));
      return { deleted: true };
    } catch (err) {
      // Best-effort: lỗi dọn ảnh không được chặn thao tác của người dùng.
      this.logger.warn(`Xoá ảnh R2 lỗi: ${(err as Error).message}`);
      return { deleted: false };
    }
  }

  private newPath(type: unknown, candidateId: unknown, ext: string) {
    const segments = [type || 'avatar', candidateId || 'temp'];
    if (!segments.every((s) => typeof s === 'string' && SEGMENT_RE.test(s))) {
      throw new BadRequestException('Invalid type or candidateId');
    }
    return `${segments.join('/')}/${randomUUID()}.${ext}`;
  }

  private requireR2() {
    if (!this.r2) throw new InternalServerErrorException('Server not configured for uploads');
    return this.r2;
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
        // Để mặc định thì SDK gắn checksum của body rỗng vào link tạm, trình duyệt PUT sẽ bị từ chối.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
      }),
      bucket: env.R2_BUCKET,
    };
  }
}
