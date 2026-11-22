# Email assets bucket

`collabute-email-assets` (us-east-1) hosts the images used in Collabute emails. It was created by hand in November 2026, outside CDK, so this stack only grants access to it.

- Public reads: the bucket policy allows `s3:GetObject` on `email/*` only, over HTTPS (it denies non-TLS requests). Nothing outside `email/` is public.
- Uploads: the gateway's admin email composer presigns `PUT` URLs under `email/<folder>/` for images (PNG, JPEG, GIF, WebP, 5 MB max, content type and size pinned in the signature). The PROD task role and the DEV host role get `s3:PutObject` on `email/*` from `emailAssetsUploadStatement()` in `lib/ses.ts`.
- CORS: the admin runs in the browser on collabute.ai, which PUTs straight to S3, so the bucket has this CORS rule (set with `aws s3api put-bucket-cors`, since the bucket is not in CDK):

```json
{
  "CORSRules": [
    {
      "AllowedOrigins": ["https://collabute.ai", "https://www.collabute.ai", "https://*.vercel.app", "http://localhost:3000", "http://localhost:5173"],
      "AllowedMethods": ["PUT"],
      "AllowedHeaders": ["content-type"],
      "MaxAgeSeconds": 3000
    }
  ]
}
```

The SES account reads (`ses:GetAccount` to pace bulk sends, `ses:ListSuppressedDestinations` to leave suppressed addresses out of an audience) come from `sesAccountReadStatement()` in the same file.
