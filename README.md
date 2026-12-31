# KESA Backend

NestJS backend split out from the Next.js frontend.

## Local setup

```bash
npm install
copy .env.example .env
npm run prisma:generate
npm run dev
```

Set the frontend to call this API:

```env
NEXT_PUBLIC_API_URL=http://localhost:4000
```

All browser requests that need auth must include credentials.

## Image storage (Cloudflare R2)

```env
R2_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET=
# Public address of the bucket (custom domain or https://pub-<id>.r2.dev), not R2_ENDPOINT
R2_PUBLIC_URL=
```

- All five are required. If any is missing, image uploads fail and the server logs which one.
- Older images are still served from Cloudinary, so keep that account until they are migrated. The server no longer needs the `CLOUDINARY_*` variables.
- `R2_PUBLIC_URL` is saved in the database as part of each image URL, so check that it opens in a browser before deploying.
- Browsers upload straight to R2 with a short-lived signed URL from `POST /api/upload-image/presign`.
- The bucket needs this CORS rule, otherwise uploads fail and Word exports miss images:

```json
[
  {
    "AllowedOrigins": ["http://localhost:3000", "https://<frontend-domain>"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["content-type", "cache-control"],
    "MaxAgeSeconds": 86400
  }
]
```

## Build

```bash
npm run build
```

## Deploy notes

- Render/Railway/Fly should run `npm run build` and then `npm start`.
- Set `FRONTEND_ORIGIN` to the exact frontend origin. For multiple origins, use comma-separated values.
- In production, auth cookies are emitted as `SameSite=None; Secure`, so HTTPS is required.
- Run `npm run prisma:deploy` before starting if new migrations are added.
- The backend schema adds a `Registration` table because the frontend already calls registration APIs but the old Next routes were missing.
