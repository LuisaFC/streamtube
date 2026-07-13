---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-07-09T10:38:53-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-09T11:23:32-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-07-09T10:38:53-03:00"
  docs/phases/phase-02-auth/context.md: "2026-07-09T10:38:53-03:00"
  docs/phases/phase-01-configuracao-base/phase-01-configuracao-base.md: "2026-07-09T10:38:53-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição de informações do vídeo (título, descrição, categoria, thumbnail customizada), visibilidade pública/unlisted, painel de gerenciamento do canal, página pública do canal, player de vídeo customizado, sidebar de sugestões, comentários, likes, inscrições, home/busca, deploy. Todas essas capabilities pertencem às Fases 04–07.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — o consumo do módulo de vídeos pelo frontend é assunto de fases posteriores; a Fase 03 é backend-only por definição do desafio.

**Sequencing notes:** Depende de Fase 01 (config base) e Fase 02 (autenticação, usuários, canais — o vídeo pertence a um canal, cuja existência é garantida pela Fase 02).

**Neighbors (for boundary detection only):** Fase 02 (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ + Redis) | `@nestjs/bullmq@^11.0.4`, `bullmq@^5.79.3`, `ioredis@^5.11.1` |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Upload Strategy for 10GB Files | decided | B (Presigned Multipart) | `@aws-sdk/client-s3@^3.1083.0`, `@aws-sdk/s3-request-presigner@^3.1083.0` |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Bucket & Key Layout | decided | A (Single bucket, per-video prefix) | — |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Video Worker Execution Model | decided | B (Dedicated container) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Metadata & Thumbnail Extraction | decided | A (fluent-ffmpeg) | `fluent-ffmpeg@^2.1.3`, `@types/fluent-ffmpeg@^2.1.28` |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Backend | Public Video URL Identifier | decided | B (nanoid, 11 chars) | `nanoid@^5.1.16` |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Backend | Streaming (Playback) | decided | B (Presigned GET direct to storage) | — |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Backend | Download Strategy | decided | B (Presigned GET with header override) | — |
| phase-03-videos/TD-09 | technical-decisions-phase-03-videos.md | Backend | Status Lifecycle & Failures | decided | B (5-state + exponential backoff) | — |
| phase-03-videos/TD-10 | technical-decisions-phase-03-videos.md | Backend | Authorization Model | decided | B (Write=owner, Read=public) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02, phase-03-videos/TD-03 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-04 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-09 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-01, phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-09 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-04, phase-03-videos/TD-05 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07, phase-03-videos/TD-10 |
| Download do vídeo pelo usuário | phase-03-videos/TD-08, phase-03-videos/TD-10 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** BullMQ + Redis — Best NestJS integration by a wide margin (`@nestjs/bullmq` is a first-party plugin). Retries, exponential backoff, delayed jobs, and repeatable jobs (needed for orphan-upload cleanup) are all native. Single-container overhead is trivial (`redis:7-alpine`). RabbitMQ is over-engineered for one job type; pg-boss adds hidden DB load without the ergonomics.

**Libraries:** `@nestjs/bullmq@^11.0.4`, `bullmq@^5.79.3`, `ioredis@^5.11.1`

### phase-03-videos/TD-02

**Recommendation:** Presigned Multipart Upload — Only option satisfying the 10GB requirement without breaking API throughput. Supports up to 5 TiB per object. Parts can be retried individually. AWS SDK v3 exposes `CreateMultipartUpload` / `UploadPart` / `CompleteMultipartUpload` / `AbortMultipartUpload`. MinIO implements the same API.

**Libraries:** `@aws-sdk/client-s3@^3.1083.0`, `@aws-sdk/s3-request-presigner@^3.1083.0`

### phase-03-videos/TD-03

**Recommendation:** Single bucket `streamtube-videos`, per-video prefix `videos/{videoId}/source/{filename}` and `videos/{videoId}/thumbnail.jpg`. Simple, efficient, and extensible for future derived assets (e.g., HLS renditions). Idempotent bucket bootstrap via `minio/mc` init container.

**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** Dedicated `video-worker` container running the same NestJS codebase with a distinct bootstrap (`src/worker/main.ts`) that loads only `WorkerModule` — no HTTP server. Dockerfile (`Dockerfile.worker`) installs `ffmpeg`/`ffprobe`. API image stays lean. Matches the software-arch diagram.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** `fluent-ffmpeg` — Ergonomic wrapper over the FFmpeg CLI; wide adoption; types via `@types/fluent-ffmpeg`. Package dormancy is not a risk because the wrapped CLI interface is stable.

**Libraries:** `fluent-ffmpeg@^2.1.3`, `@types/fluent-ffmpeg@^2.1.28`

### phase-03-videos/TD-06

**Recommendation:** `nanoid` 11 characters — Cryptographically random, URL-safe, short (`/v/V1StGXR8_Z5`). Collision probability negligible at project scale.

**Libraries:** `nanoid@^5.1.16`

### phase-03-videos/TD-07

**Recommendation:** Presigned GET URL directly to storage — Zero API bandwidth. Storage (MinIO/S3) natively handles `Range` requests and returns `206 Partial Content`. Presigned URL carries short TTL; frontend refreshes as needed.

**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** Presigned GET with `ResponseContentDisposition=attachment; filename="<title>.mp4"` override — Storage serves the file with attachment headers; browser triggers download. Zero API bandwidth.

**Libraries:** —

### phase-03-videos/TD-09

**Recommendation:** 5-state lifecycle (`draft` → `uploaded` → `processing` → `ready`|`failed`) + BullMQ `attempts: 5` with `backoff: { type: 'exponential', delay: 5000 }`. `removeOnFail: false` for inspection. Orphan multipart uploads aborted by a repeatable BullMQ job.

**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** Two-tier — Write (create draft, request part URLs, complete, abort, delete) authenticated **and** owner of the channel that owns the video. Read (get metadata, playback URL, download URL) public. Uses Phase 02's `JwtAuthGuard` (global) and `@Public()` decorator.

**Libraries:** —

## Inherited Decisions Detail

### phase-02-auth/TD-02 (Auth Library Approach)

**Recommendation:** Custom guards with `@nestjs/jwt` (deliberate divergence from the Passport recommendation). Fase 03 reuses the global `JwtAuthGuard` and `@Public()` decorator for its authorization model (TD-10).

### phase-02-auth/TD-07 (Error Response Standardization)

**Recommendation:** Custom Domain Exception Filter. Fase 03 extends the same `{ statusCode, error, message }` shape with new domain exceptions (see Error Catalog in the phase plan).

### phase-02-auth/TD-06 (Request Validation Library)

**Recommendation:** class-validator + class-transformer. Reused by Fase 03 DTOs.

### phase-01-configuracao-base/TD-01..TD-04 (Config)

**Recommendation:** `@nestjs/config` with namespaced `registerAs`, Joi env validation, ConfigModule global. Fase 03 adds `storage.config.ts`, `queue.config.ts`, `videos.config.ts` namespaces and extends the Joi schema.

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true, abortEarly: false } })`. _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` with `autoLoadEntities: true`, `synchronize: false`. _(from phase 01)_
- Migrations versioned in `src/database/migrations/`, generated with `npm run migration:generate`. _(from phase 01)_
- Global `ValidationPipe` with `whitelist: true`, `forbidNonWhitelisted: true`, `transform: true`. _(from phase 02)_
- Global `DomainExceptionFilter` + `ValidationExceptionFilter` producing `{ statusCode, error, message }` responses. Domain exceptions extend `DomainException` with `errorCode` and `httpStatus`. _(from phase 02)_
- Global `JwtAuthGuard` (registered as `APP_GUARD` in `AuthModule`); public routes opt out via `@Public()` decorator. _(from phase 02)_
- Rate limiting via `@nestjs/throttler` at module scope (Fase 03 endpoints inherit no throttler by default). _(from phase 02)_
- Test file suffixes and location: `*.spec.ts` (unit) next to source, `*.integration-spec.ts` (real DB/external services) next to source, `*.e2e-spec.ts` (HTTP via supertest) under `nestjs-project/test/`. Integration and e2e run with `--runInBand`. _(from phase 02)_
- All `npm/npx/tsc/jest` commands run inside the `nestjs-api` container. Docker service names as hostnames (`db`, `redis`, `minio`) — never `localhost`. _(project-wide)_
- Portuguese prose in decisions and planning docs, English identifiers in code. _(project-wide)_

## Inherited Deferred Capabilities

_None from Phase 02 (Phase 02's only deferred capability — auth screens — belongs to `next-frontend/` and is outside the Phase 03 scope which is backend-only.)_

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| Frontend consumption of video endpoints | deferred | Fase 03 é backend-only por definição do desafio; o `next-frontend/` já existe (Fases 01–02) mas a interface de vídeo é assunto de fase futura. | — |
| Retry endpoint (`POST /videos/:id/reprocess`) | deferred | Ciclo de status já cobre `failed` com `error_message`; disparo manual de reprocessamento não é entregável da Fase 03. | phase-03-videos/TD-09 |
| Visibility modes (public/unlisted/private) | deferred | Fase 04. Fase 03 trata todo vídeo `ready` como público. | phase-03-videos/TD-10 |
| Edit metadata (título/descrição/categoria/thumbnail customizada) | deferred | Fase 04. Fase 03 grava `title` no create-draft e não permite alteração. | — |

## Testing Requirements

Refer to the `testing-guide-nestjs-project` Skill for layer requirements per artifact type in `nestjs-project/`. Phase 03 introduces:

- **Entities and migration** → integration tests (real Postgres).
- **StorageService** (S3 SDK wrapper) → integration tests hitting real MinIO in Compose.
- **QueueModule / VideoQueueService** → integration tests enqueueing real jobs against a real Redis; unit tests for producer input shape.
- **VideosService** / **VideosController** → unit tests for pure logic; integration tests for repository interactions; e2e tests for HTTP contract.
- **VideoProcessor** (worker) → integration tests running real FFmpeg on a small fixture video (< 5MB); unit tests for state-transition helpers.
- **End-to-end upload flow** → e2e test that `POST /videos`, uploads parts to the presigned URLs (real MinIO PUT), calls complete-upload, waits for the worker to process, and asserts `status=ready` + thumbnail retrievable.

Do not mock what the Compose stack provides. Fixture video kept short (~1–2 seconds) to keep suite runtime reasonable.
