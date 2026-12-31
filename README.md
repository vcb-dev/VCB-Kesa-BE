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
R2_ACCOUNT_ID=
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
R2_BUCKET=
```

- All four are required. If any is missing, image uploads fail and the server logs which one.
- Keep the bucket private; no public URL is needed. Browsers upload to and read from R2 directly, using short-lived links signed by this server. The token only needs Object Read & Write on this bucket.
- The bucket **must** have this CORS rule. Without it uploads fail and Word exports miss images:

```json
[
  {
    "AllowedOrigins": ["http://localhost:3000", "https://kesa.app"],
    "AllowedMethods": ["GET", "HEAD", "PUT"],
    "AllowedHeaders": ["content-type", "cache-control"],
    "MaxAgeSeconds": 86400
  }
]
```

- Images are saved in the database as `/api/images/...` and are only served to signed-in users.
- Pushing a profile to 長青 sends R2 photos as links that expire after 15 minutes. Set `PARTNER_SYNC_R2_PHOTOS=true` only after 長青 has added `<R2_BUCKET>.<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` to `KESA_PHOTO_HOSTS` on their side; until then they reject the whole profile. While it is off, profiles are pushed without their R2 photos.
- Older images are still served from Cloudinary, so keep that account until they are migrated. The server no longer needs the `CLOUDINARY_*` variables.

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
