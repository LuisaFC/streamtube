---
libs:
  - name: "@nestjs/bullmq"
    version: "^11.0.4"
    td: phase-03-videos/TD-01
  - name: "bullmq"
    version: "^5.79.3"
    td: phase-03-videos/TD-01
  - name: "ioredis"
    version: "^5.11.1"
    td: phase-03-videos/TD-01
  - name: "@aws-sdk/client-s3"
    version: "^3.1083.0"
    td: phase-03-videos/TD-02
  - name: "@aws-sdk/s3-request-presigner"
    version: "^3.1083.0"
    td: phase-03-videos/TD-02
  - name: "fluent-ffmpeg"
    version: "^2.1.3"
    td: phase-03-videos/TD-05
  - name: "@types/fluent-ffmpeg"
    version: "^2.1.28"
    td: phase-03-videos/TD-05
  - name: "nanoid"
    version: "^3.3.11"
    td: phase-03-videos/TD-06
  - name: "mime-types"
    version: "^3.0.2"
    td: phase-03-videos/TD-02
  - name: "@types/mime-types"
    version: "^3.0.1"
    td: phase-03-videos/TD-02
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-09T11:23:32-03:00"
---

# phase-03-videos — Library References

## Runtime dependencies (nestjs-project/)

| Library | Version | Purpose | Decision |
|---------|---------|---------|----------|
| `@nestjs/bullmq` | `^11.0.4` | NestJS module for BullMQ (decorators `@Processor`, `@Process`, `BullModule.forRootAsync`, `BullModule.registerQueue`). | TD-01 |
| `bullmq` | `^5.79.3` | Underlying Redis-backed queue library. Retries, exponential backoff, delayed jobs, repeatable jobs. | TD-01 |
| `ioredis` | `^5.11.1` | Redis client (BullMQ transitive; explicit import when configuring the connection). | TD-01 |
| `@aws-sdk/client-s3` | `^3.1083.0` | S3 client for MinIO/S3. Uses `CreateMultipartUploadCommand`, `UploadPartCommand`, `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`, `HeadObjectCommand`, `GetObjectCommand`, `PutObjectCommand`, `DeleteObjectsCommand`, `ListObjectsV2Command`. | TD-02 |
| `@aws-sdk/s3-request-presigner` | `^3.1083.0` | `getSignedUrl` for presigned PUT (per part) and GET (playback / download with header override). | TD-02 |
| `fluent-ffmpeg` | `^2.1.3` | Node wrapper around `ffmpeg`/`ffprobe` CLI. `ffprobe(path, callback)` for metadata; chainable API for thumbnail extraction at midpoint. | TD-05 |
| `nanoid` | `^3.3.11` | 11-char URL-safe public identifiers for videos. Version 3.x is the last CommonJS release; v5+ is ESM-only and is not compatible with the project's `ts-jest` CommonJS transform without additional Jest configuration overhead. | TD-06 |
| `mime-types` | `^3.0.2` | Content-Type validation on upload (allow-list) and correct `Content-Type` on presigned playback URLs. | TD-02 |

## Dev dependencies (nestjs-project/)

| Library | Version | Purpose |
|---------|---------|---------|
| `@types/fluent-ffmpeg` | `^2.1.28` | Types for the fluent-ffmpeg wrapper. |
| `@types/mime-types` | `^3.0.1` | Types for `mime-types`. |

## Docker images

| Image | Tag | Purpose |
|-------|-----|---------|
| `redis` | `7-alpine` | BullMQ broker (TD-01). |
| `minio/minio` | `latest` | S3-compatible object storage (TD-02, TD-03). Started with `server /data --console-address ":9001"`. |
| `minio/mc` | `latest` | One-shot init container that creates the `streamtube-videos` bucket idempotently. |

## OS packages (Dockerfile.worker only)

| Package | Purpose |
|---------|---------|
| `ffmpeg` | Video processing binary. Package pulls `ffprobe` as a peer. |

## Rationale trace

- TD-01 → BullMQ + Redis chosen over RabbitMQ (heavier) and pg-boss (no first-class NestJS integration).
- TD-02 → Presigned multipart chosen over single PUT (5GiB cap violates the 10GB requirement) and API-proxy streaming (blocks event loop, violates the "sem impacto na performance" acceptance criterion).
- TD-05 → `fluent-ffmpeg` chosen over raw `spawn` for ergonomics on `ffprobe` JSON parse + thumbnail seek.
- TD-06 → `nanoid` chosen over UUID v7 (long URLs) and short SHA (collision + reversibility).

All versions verified against the npm registry on 2026-07-09.
