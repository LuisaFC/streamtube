---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-07-09T10:38:53-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-07-09T11:23:32-03:00"
  docs/phases/phase-03-videos/context.md: "2026-07-09T11:24:52-03:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-07-09T11:25:52-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the complete backend infrastructure and API for large-file video upload (up to 10 GB), asynchronous processing (metadata extraction and thumbnail generation via FFmpeg), presigned playback and download, and observable video status lifecycle — with object storage (MinIO/S3), message queue (BullMQ/Redis), and a dedicated worker container all running in Docker Compose.

---

## Step Implementations

### SI-03.1 — Dependencies, Config Namespaces, Compose Infra (Redis + MinIO)

**Description:** Install all Phase 03 runtime and dev dependencies. Create the `storage`, `queue`, and `videos` config namespaces following the Phase 01 `registerAs` pattern. Extend the Joi env schema. Add `redis`, `minio`, and `minio-init` (bucket bootstrap) services to `nestjs-project/compose.yaml`.

**Technical actions:**

- Install runtime deps in `nestjs-project`: `@nestjs/bullmq@^11.0.4`, `bullmq@^5.79.3`, `ioredis@^5.11.1`, `@aws-sdk/client-s3@^3.1083.0`, `@aws-sdk/s3-request-presigner@^3.1083.0`, `fluent-ffmpeg@^2.1.3`, `nanoid@^5.1.16`, `mime-types@^3.0.2`.
- Install dev deps: `@types/fluent-ffmpeg@^2.1.28`, `@types/mime-types@^3.0.1`.
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `STORAGE_INTERNAL_ENDPOINT` (string, default `'http://minio:9000'`), `STORAGE_PUBLIC_ENDPOINT` (string, default `'http://localhost:9000'`), `STORAGE_REGION` (string, default `'us-east-1'`), `STORAGE_ACCESS_KEY` (string, required), `STORAGE_SECRET_KEY` (string, required), `STORAGE_BUCKET` (string, default `'streamtube-videos'`), `STORAGE_FORCE_PATH_STYLE` (boolean, default `true` — required for MinIO), `STORAGE_PRESIGN_TTL_SECONDS` (number, default `3600`).
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (string, default `'redis'`), `REDIS_PORT` (number, default `6379`), `REDIS_PASSWORD` (string, optional), `QUEUE_VIDEO_PROCESSING` (string, default `'video-processing'`), `QUEUE_VIDEO_CLEANUP` (string, default `'video-cleanup'`), `QUEUE_JOB_ATTEMPTS` (number, default `5`), `QUEUE_JOB_BACKOFF_MS` (number, default `5000`).
- Create `src/config/videos.config.ts` — `registerAs('videos', ...)` reading `VIDEO_MAX_SIZE_BYTES` (number, default `10737418240` — 10 GiB), `VIDEO_PART_SIZE_BYTES` (number, default `8388608` — 8 MiB), `VIDEO_MAX_PARTS` (number, default `10000`), `VIDEO_ALLOWED_MIME_TYPES` (string list, default `'video/mp4,video/webm,video/quicktime,video/x-matroska'`), `VIDEO_ORPHAN_UPLOAD_MAX_AGE_HOURS` (number, default `24`).
- Extend `src/config/env.validation.ts` — add every new variable to the Joi schema (required for `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`; defaults everywhere else).
- Update `.env.example` with all new variables and Compose-friendly defaults.
- Update `nestjs-project/compose.yaml`:
  - Add `redis` service (image `redis:7-alpine`, exposed on host port 16379 to avoid conflicts).
  - Add `minio` service (image `minio/minio:latest`, `command: server /data --console-address ":9001"`, ports 19000→9000 and 19001→9001, volume `minio_data:/data`).
  - Add `minio-init` service (image `minio/mc:latest`) with a one-shot entrypoint that waits for MinIO to be healthy, creates the alias, and idempotently creates the `streamtube-videos` bucket (`mc mb --ignore-existing`).
  - Wire `nestjs-api` `depends_on: [db, mailpit, redis, minio-init]`.
- Register all new configs in `AppModule.ConfigModule.forRoot({ load: [...] })`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` (extend existing) | Integration | Missing `STORAGE_ACCESS_KEY` / `STORAGE_SECRET_KEY` blocks bootstrap; defaults resolve correctly for the rest. |

**Dependencies:** None

**Acceptance criteria:**

- `docker compose ps` after `docker compose up -d` shows `nestjs-api`, `db`, `mailpit`, `redis`, `minio` all `running`; `minio-init` exited cleanly (bucket created).
- Missing storage credentials at bootstrap trigger a Joi validation error.
- `curl http://localhost:19000/minio/health/live` returns 200.
- `curl http://localhost:16379` (or `redis-cli PING` from the `nestjs-api` container) returns `PONG`.

---

### SI-03.2 — Video Entity and Migration

**Description:** Create the `Video` entity linked to `Channel`, with all fields for the multipart upload state, storage keys, extracted metadata, status enum, and error message. Generate the migration.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` with columns:
  - `id` (uuid PK generated)
  - `public_id` (varchar(11), unique — nanoid)
  - `channel_id` (uuid, FK → channels.id)
  - `title` (varchar(200))
  - `status` (enum: `'draft' | 'uploaded' | 'processing' | 'ready' | 'failed'`, default `'draft'`)
  - `source_key` (varchar — storage object key)
  - `thumbnail_key` (varchar, nullable)
  - `mime_type` (varchar(80))
  - `size_bytes` (bigint)
  - `duration_seconds` (numeric(10,3), nullable)
  - `width` (int, nullable), `height` (int, nullable)
  - `upload_id` (varchar, nullable — S3 multipart uploadId)
  - `error_message` (text, nullable)
  - `created_at` (CreateDateColumn), `updated_at` (UpdateDateColumn), `processed_at` (timestamp, nullable)
  - Relations: `@ManyToOne(() => Channel)` with `@JoinColumn({ name: 'channel_id' })`.
  - Index on `channel_id`, unique on `public_id`, index on `status`.
- Generate migration via `npm run migration:generate -- src/database/migrations/CreateVideos` and review the SQL.
- Update `MANAGED_TABLES` in `src/database/migrations.integration-spec.ts` to include `'videos'`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Unique `public_id`, FK `channel_id` enforced, `status` enum values, timestamps auto-populated, `duration_seconds` numeric precision, insert/find round-trip. |
| `src/database/migrations.integration-spec.ts` (extend) | Integration | `videos` table created by the new migration; revert removes it. |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with all columns, enum type, indexes, and FK.
- Inserting a video with an invalid `status` value fails at the enum level.
- Inserting a video with a non-existent `channel_id` fails with FK violation.

---

### SI-03.3 — StorageService (S3 SDK Wrapper)

**Description:** Encapsulate all object-storage operations behind a single injectable service. Isolates the SDK from the rest of the code and provides both the internal client (for API/worker operations) and presigning against the public endpoint.

**Technical actions:**

- Create `src/storage/storage.module.ts` — provides `StorageService`, imports `ConfigModule`.
- Create `src/storage/storage.service.ts` injecting `ConfigType<typeof storageConfig>`. Instantiates two `S3Client` instances: one bound to the internal endpoint (for `CreateMultipartUpload`, `CompleteMultipartUpload`, `HeadObject`, `PutObject`, `DeleteObjects`, `ListObjectsV2`) and one bound to the public endpoint (for presigning URLs the client will hit).
- Methods (all Promise-based):
  - `buildSourceKey(videoId: string, filename: string): string` — returns `videos/{videoId}/source/{safeFilename}`.
  - `buildThumbnailKey(videoId: string): string` — returns `videos/{videoId}/thumbnail.jpg`.
  - `createMultipartUpload(key: string, contentType: string): Promise<{ uploadId: string }>`.
  - `presignUploadPart(key: string, uploadId: string, partNumber: number): Promise<string>` — 1-hour presigned PUT.
  - `completeMultipartUpload(key: string, uploadId: string, parts: Array<{ etag: string; partNumber: number }>): Promise<void>`.
  - `abortMultipartUpload(key: string, uploadId: string): Promise<void>`.
  - `presignGet(key: string, opts?: { contentDisposition?: string; contentType?: string; expiresIn?: number }): Promise<string>` — used for playback (no disposition) and download (`attachment; filename="..."`).
  - `headObject(key: string): Promise<{ size: number; contentType: string }>` — used by the API on complete-upload to grab the final size, and by the worker before ffprobe.
  - `getObjectStream(key: string): Promise<Readable>` — used by the worker to download to disk before running ffmpeg.
  - `putObject(key: string, body: Buffer | Readable, contentType: string): Promise<void>` — used by the worker to upload the thumbnail.
  - `deleteObjectsByPrefix(prefix: string): Promise<void>` — used on video delete.
  - `listInProgressMultipartUploads(): Promise<Array<{ key: string; uploadId: string; initiated: Date }>>` — used by the orphan-cleanup job.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.integration-spec.ts` | Integration | End-to-end multipart: initiate → presign parts → PUT parts via `fetch` → complete → headObject sees the correct size. Also: presignGet with `contentDisposition` returns a URL that MinIO honors with the header override. Also: `deleteObjectsByPrefix` removes all keys under a prefix. Also: `listInProgressMultipartUploads` returns pending uploads. |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Integration test uploads a 20MB dummy file split into 3 parts via presigned URLs against real MinIO, completes, and asserts the object is present with correct size.
- `presignGet` with attachment disposition serves the file with `Content-Disposition: attachment; filename="..."` (verified via a live `fetch`).

---

### SI-03.4 — QueueModule (BullMQ) and Video Queue Producer

**Description:** Configure BullMQ against Redis and expose a strongly-typed producer for `video.process` and `video.cleanup-orphan` jobs. The queue itself is defined here; consumers (workers) are added in SI-03.7/SI-03.8.

**Technical actions:**

- Create `src/queue/queue.module.ts` — imports `BullModule.forRootAsync({ inject: [queueConfig.KEY], useFactory: (cfg) => ({ connection: { host: cfg.redisHost, port: cfg.redisPort, password: cfg.redisPassword ?? undefined } }) })`. Registers queues via `BullModule.registerQueue({ name: cfg.videoProcessingQueue })` and `{ name: cfg.videoCleanupQueue }`.
- Create `src/queue/video-queue.service.ts` — injects both `Queue` tokens. Exposes:
  - `enqueueVideoProcessing(videoId: string): Promise<void>` — `queue.add('process', { videoId }, { attempts, backoff: { type: 'exponential', delay }, removeOnFail: false })`.
  - `enqueueOrphanCleanup(): Promise<void>` — repeatable job (`repeat: { every: 1h }`).
- Create `src/queue/queue.types.ts` — export `VideoProcessJobData` and `OrphanCleanupJobData` type definitions consumed by both producer and processors.
- Register `QueueModule` in `AppModule` and export `VideoQueueService`.
- Wire `enqueueOrphanCleanup` as a bootstrap call in `main.ts` (adds the repeatable job on startup, idempotent because BullMQ dedupes by `jobId`).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/queue/video-queue.service.spec.ts` | Unit | Enqueue calls `queue.add` with correct name, data, and options (attempts/backoff/removeOnFail). |
| `src/queue/video-queue.service.integration-spec.ts` | Integration | Enqueue against real Redis; job is retrievable via `queue.getJobs(['waiting'])`; repeatable job registration is idempotent. |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- Enqueueing produces a visible job in Redis (verified via `queue.getWaitingCount()` in integration test).
- Repeatable job for orphan cleanup is registered exactly once even across app restarts.

---

### SI-03.5 — VideosModule Scaffolding and Draft Creation

**Description:** Create the `VideosModule`, `Video` repository access, `VideosService` with the pure business logic for creating a draft video (allocate `public_id`, initiate multipart upload in storage, persist the row), and domain exceptions specific to Phase 03.

**Technical actions:**

- Create `src/videos/videos.module.ts` — imports `TypeOrmModule.forFeature([Video])`, `StorageModule`, `QueueModule`, `ChannelsModule`. Exports `VideosService`.
- Create `src/videos/videos.service.ts` injecting `Repository<Video>`, `StorageService`, `VideoQueueService`, `ConfigType<typeof videosConfig>`. Methods:
  - `createDraft(params: { channelId: string; title: string; filename: string; mimeType: string; sizeBytes: number }): Promise<VideoDraftResponse>` — validates `mimeType` against the allow-list (`InvalidMimeTypeException` if not); validates `sizeBytes` against `VIDEO_MAX_SIZE_BYTES` (`FileTooLargeException` if over); computes `partSize = VIDEO_PART_SIZE_BYTES`, `partCount = ceil(sizeBytes / partSize)` (validates `partCount ≤ VIDEO_MAX_PARTS`); generates `publicId = nanoid(11)` (retries on unique-constraint violation, max 5 times); builds `sourceKey`; calls `storage.createMultipartUpload(sourceKey, mimeType)`; persists `Video` with status `'draft'`, `upload_id`, `source_key`, `size_bytes`, `mime_type`, `title`, `channel_id`; returns `{ videoId, publicId, uploadId, key, partSize, partCount }`.
- Create `src/videos/dto/create-video.dto.ts` — `CreateVideoDto` with `@IsString() @MinLength(1) @MaxLength(200) title`, `@IsString() filename`, `@IsIn(allowedMimeTypes) mimeType`, `@IsInt() @Min(1) @Max(VIDEO_MAX_SIZE_BYTES) sizeBytes`. (Allow-list resolved via config in the DTO's custom validator or via the service — simpler to enforce in the service, keep DTO type-only.)
- Create `src/common/exceptions/videos.exception.ts` — `InvalidMimeTypeException` (`INVALID_MIME_TYPE`, 400), `FileTooLargeException` (`FILE_TOO_LARGE`, 400), `TooManyPartsException` (`TOO_MANY_PARTS`, 400), `VideoNotFoundException` (`VIDEO_NOT_FOUND`, 404), `VideoNotOwnedException` (`VIDEO_NOT_OWNED`, 403), `VideoNotReadyException` (`VIDEO_NOT_READY`, 409), `VideoInvalidTransitionException` (`VIDEO_INVALID_TRANSITION`, 409), `UploadAlreadyCompletedException` (`UPLOAD_ALREADY_COMPLETED`, 409).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `createDraft` validates mimeType, sizeBytes, partCount; generates publicId; calls storage.createMultipartUpload; persists Video with correct fields; throws appropriate exceptions. |
| `src/videos/videos.service.integration-spec.ts` | Integration | `createDraft` end-to-end against real DB + real MinIO: video row is persisted with status `draft` and `upload_id` populated; unique `public_id` collision retries. |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- Calling `createDraft` returns a valid `videoId`, `publicId` (11-char), `uploadId` (from MinIO), `key`, `partSize`, `partCount`.
- Invalid mime type returns `INVALID_MIME_TYPE` (400).
- File > 10 GiB returns `FILE_TOO_LARGE` (400).

---

### SI-03.6 — Upload Endpoints (Create Draft, Presign Parts, Complete, Abort)

**Description:** Expose the upload orchestration as HTTP endpoints: create a draft video with multipart upload initiated, presign a batch of upload URLs on demand, complete the multipart upload (which enqueues the processing job), or abort it.

**Technical actions:**

- Create `src/videos/videos.controller.ts` — route prefix `videos`. All routes require authentication (no `@Public()`). Owner-check via the video's channel:
  - `@Post('/')` — accepts `CreateVideoDto`; resolves the caller's `channelId` via `ChannelsService.findByUserId(request.user.sub)` (add this method if not present); calls `videosService.createDraft`; returns 201 with `VideoDraftResponse`.
  - `@Get(':id/parts')` — query param `count` (int, `1..VIDEO_MAX_PARTS`), also accepts `startPart` (default 1). Loads the video (owner-check), presigns `count` sequential PUT URLs starting at `startPart`, returns `{ urls: Array<{ partNumber, url }> }`.
  - `@Post(':id/complete')` — body `CompleteUploadDto` with `parts: Array<{ partNumber, etag }>`. Loads video (owner-check, status must be `'draft'`), calls `storage.completeMultipartUpload`, `headObject` to update `size_bytes`, transitions status to `'uploaded'`, and enqueues `enqueueVideoProcessing(videoId)`. Returns 200 with the updated video.
  - `@Delete(':id/upload')` — aborts an in-progress multipart upload. Loads video (owner-check, status must be `'draft'`), calls `storage.abortMultipartUpload`, deletes the row. Returns 204.
- Add `VideosService.findOwnedById(userId, videoId)` — combined lookup + ownership check (throws `VideoNotFoundException` or `VideoNotOwnedException`).
- Add `VideosService.completeUpload(userId, videoId, parts)` — encapsulates the transitions.
- Add `VideosService.abortUpload(userId, videoId)`.
- Register `VideosController` in `VideosModule`. `VideosModule` imported into `AppModule`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` (extend) | Unit | `completeUpload` enforces owner check, status transition, and job enqueue; `abortUpload` aborts and deletes; state-machine errors thrown appropriately. |
| `src/videos/videos.service.integration-spec.ts` (extend) | Integration | End-to-end owner-check with real DB; complete-upload transitions status and enqueues real job (verified via `queue.getWaitingCount`). |
| `test/videos.e2e-spec.ts` | E2E | Full HTTP cycle: register user + login → `POST /videos` → `GET /videos/:id/parts` → PUT parts to real MinIO via presigned URLs → `POST /videos/:id/complete` → status = `uploaded`, job enqueued. Also 401 without auth, 403 non-owner, 400 on invalid mime, 409 on completing already-completed. |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- Anonymous request to any upload endpoint returns 401.
- Non-owner attempting to complete/abort returns 403.
- Completing an already-completed upload returns 409 with `UPLOAD_ALREADY_COMPLETED`.
- After successful complete, `videos.status = 'uploaded'` and one `process` job is waiting in the queue.

---

### SI-03.7 — Worker Bootstrap and Dockerfile

**Description:** Create a separate bootstrap entrypoint that starts only the `WorkerModule` (no HTTP server), package it into a dedicated Docker image with FFmpeg installed, and wire the `video-worker` service into `compose.yaml`.

**Technical actions:**

- Create `src/worker/worker.module.ts` — imports `ConfigModule` (global), `TypeOrmModule.forRootAsync`, `TypeOrmModule.forFeature([Video])`, `StorageModule`, `BullModule.forRootAsync` (same config as API), and `VideoProcessor` (SI-03.8). No `AppController`, no HTTP-only modules.
- Create `src/worker/main.ts` — bootstrap without `NestFactory.create` for HTTP; instead `NestFactory.createApplicationContext(WorkerModule)`. Logs startup. Graceful shutdown on `SIGTERM`.
- Create `nestjs-project/Dockerfile.worker`:
  ```
  FROM node:25.6.0-slim
  RUN apt update && apt install -y ffmpeg curl && rm -rf /var/lib/apt/lists/*
  WORKDIR /home/node/app
  USER node
  CMD ["node", "dist/worker/main.js"]
  ```
- Add `video-worker` service to `compose.yaml`: `build: { context: ., dockerfile: Dockerfile.worker }`, volume mount `.:/home/node/app`, depends on `db`, `redis`, `minio-init`. For dev: `command: ["npx", "ts-node", "src/worker/main.ts"]`. Persist FFmpeg binaries in the image (not the volume).
- Update `package.json` scripts:
  - `"worker:dev": "ts-node src/worker/main.ts"`.
  - `"worker:start": "node dist/worker/main.js"`.
  - `"worker:build": "nest build"` (same build as API — `dist/worker/main.js` is emitted alongside `dist/main.js`).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/worker.module.spec.ts` | Unit | WorkerModule compiles with all required providers. |

**Dependencies:** SI-03.4

**Acceptance criteria:**

- `docker compose up -d video-worker` starts the container without HTTP port; container logs show `Worker started`.
- Worker container reaches Redis (`PING`) and Postgres (`SELECT 1`) on startup.
- `ffmpeg -version` inside the worker container returns a valid version string.

---

### SI-03.8 — VideoProcessor: ffprobe + Thumbnail + Status Transitions

**Description:** Implement the BullMQ consumer that processes a video job end-to-end: downloads the source, runs ffprobe for metadata, extracts a mid-video thumbnail with fluent-ffmpeg, uploads the thumbnail, updates the video row to `'ready'` with metadata populated. Handles failures: retries via BullMQ; after retries exhausted, marks video as `'failed'` with `error_message`.

**Technical actions:**

- Create `src/worker/video.processor.ts` — `@Processor(queueName)` class extending `WorkerHost` from `@nestjs/bullmq`. Injects `Repository<Video>`, `StorageService`, `Logger`. Implements `async process(job: Job<VideoProcessJobData>)`:
  1. Load video by `id`. If not found or status !== `'uploaded'` (idempotency guard), return early.
  2. Transition status to `'processing'` (single UPDATE with `WHERE status = 'uploaded'`; if 0 rows affected, another worker took it — return).
  3. Download `source_key` to a temp file in `/tmp/streamtube-worker/{videoId}/source.<ext>`. Uses `getObjectStream` + `pipe` to write stream.
  4. Run `ffprobe(tempPath)` via fluent-ffmpeg promisified. Extract `duration`, `width`, `height` from the first video stream.
  5. Extract thumbnail: seek to `duration/2`, capture one frame at 640x360 (aspect-preserving), output JPEG to `/tmp/streamtube-worker/{videoId}/thumb.jpg`.
  6. `putObject` the thumbnail to `videos/{videoId}/thumbnail.jpg`.
  7. UPDATE video row: `status = 'ready'`, `thumbnail_key = <key>`, `duration_seconds`, `width`, `height`, `processed_at = now()`, `error_message = null`.
  8. Cleanup temp files.
- Implement `@OnWorkerEvent('failed')` listener — inspects `job.attemptsMade` and `job.opts.attempts`; when exhausted, UPDATE video row: `status = 'failed'`, `error_message = <err.message>`.
- Create `src/worker/video.processor.spec.ts` (unit) — mocks storage and repository; verifies state transitions and error propagation.
- Create `src/worker/video.processor.integration-spec.ts` — uses a small fixture video (< 5MB, ~1 second) in `nestjs-project/test/fixtures/tiny.mp4`. Verifies: end-to-end run creates thumbnail, sets duration, transitions to `ready`. Uses a real Redis + real MinIO + real Postgres + real FFmpeg.
- Ensure `fixtures/tiny.mp4` exists. If not, generate via `ffmpeg -f lavfi -i testsrc=duration=1:size=320x240:rate=10 -c:v libx264 -pix_fmt yuv420p tiny.mp4` as a one-off during setup — commit the resulting file.
- Register `VideoProcessor` in `WorkerModule`.

**Tests:** See above.

**Dependencies:** SI-03.7

**Acceptance criteria:**

- Given a video in `uploaded` state and a valid source in storage, running the worker processes it: creates thumbnail, populates duration/width/height, transitions to `ready` within seconds.
- On a corrupted source (empty file), worker retries per BullMQ policy; after final attempt, video → `failed` with `error_message`.

---

### SI-03.9 — Public Playback and Download Endpoints

**Description:** Expose two public endpoints (`@Public()`) that fetch a video by its `public_id` and issue a presigned URL — one for playback (byte-range served by MinIO), one for download (with `Content-Disposition: attachment`).

**Technical actions:**

- Extend `VideosController`:
  - `@Get(':publicId')` (public via `@Public()`) — resolves video by `public_id`; if not found → 404 `VIDEO_NOT_FOUND`; if `status !== 'ready'` → 409 `VIDEO_NOT_READY`; returns `{ id, publicId, title, channelId, durationSeconds, width, height, thumbnailUrl, playbackUrl }` where `thumbnailUrl` and `playbackUrl` are presigned GETs against `source_key` and `thumbnail_key`. TTL from config.
  - `@Get(':publicId/download')` (public via `@Public()`) — same lookup and gates; returns 302 redirect to a presigned GET with `ResponseContentDisposition: attachment; filename="<sanitized title>.<ext>"` and `ResponseContentType` from `mime_type`.
- Add `VideosService.findByPublicId(publicId: string): Promise<Video>` — throws `VideoNotFoundException` if missing.
- Add `VideosService.buildPlaybackPayload(video: Video)` — orchestrates the two presigned URLs. Returns the payload shape above.
- Enforce `status === 'ready'` in the service (throw `VideoNotReadyException`).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` (extend) | Unit | Playback payload construction; readiness gate; sanitizes filename for download disposition. |
| `test/videos.e2e-spec.ts` (extend) | E2E | Anonymous `GET /videos/:publicId` returns playback URL; `HEAD` on the presigned URL returns 200 with proper mime; `GET` with `Range: bytes=0-999` on the presigned URL returns 206. Anonymous `GET /videos/:publicId/download` returns 302 to a URL that serves the file with `Content-Disposition: attachment; filename="..."`. 404 for unknown publicId. 409 for `status != 'ready'`. |

**Dependencies:** SI-03.6, SI-03.8 (worker must have run for a real 'ready' video in the e2e test)

**Acceptance criteria:**

- Anonymous playback returns a working presigned URL that MinIO serves with 206 on range requests.
- Anonymous download triggers browser-download semantics (verified via response headers).
- Non-ready video returns 409, not the URL.

---

### SI-03.10 — Orphan Multipart Upload Cleanup

**Description:** Add a repeatable BullMQ job that, on a fixed schedule, aborts multipart uploads older than the configured max age and removes the corresponding `draft` video rows.

**Technical actions:**

- Create `src/worker/cleanup.processor.ts` — `@Processor(cleanupQueueName)`. Injects `Repository<Video>`, `StorageService`, `ConfigType<typeof videosConfig>`. Implements `process(job)`:
  1. `listInProgressMultipartUploads()` → list of `{ key, uploadId, initiated }`.
  2. For each entry older than `VIDEO_ORPHAN_UPLOAD_MAX_AGE_HOURS`: call `abortMultipartUpload(key, uploadId)`.
  3. Delete DB rows where `status = 'draft'` AND `created_at < now() - INTERVAL 'N hours'`.
  4. Log summary counts.
- Register `CleanupProcessor` in `WorkerModule`.
- On API bootstrap (`main.ts`), enqueue the repeatable job via `VideoQueueService.enqueueOrphanCleanup()` — dedup by `jobId: 'orphan-cleanup'`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker/cleanup.processor.spec.ts` | Unit | Filters by age; calls abort and delete for eligible entries only. |
| `src/worker/cleanup.processor.integration-spec.ts` | Integration | Against real MinIO: initiate a multipart, manually backdate the created_at, run the processor, assert the multipart is aborted and the row is gone. |

**Dependencies:** SI-03.7, SI-03.8

**Acceptance criteria:**

- Running the cleanup processor on a stale draft aborts the multipart in MinIO and removes the DB row.
- Fresh drafts (`< max age`) are untouched.

---

### SI-03.11 — Quality Closure (Full Suite + tsc + Lint)

**Description:** Run the complete test suite, type-check, and lint. Fix any regressions introduced by Phase 03 code. Document any known caveats.

**Technical actions:**

- `docker compose exec nestjs-api npm test -- --runInBand` → all suites pass.
- `docker compose exec nestjs-api npm run test:e2e` → all e2e pass (including new `videos.e2e-spec.ts`).
- `docker compose exec nestjs-api npx tsc --noEmit` → exit code 0.
- `docker compose exec nestjs-api npm run lint` → no errors.
- Fix any tsc errors or lint errors introduced.

**Tests:** _(meta — this SI is the closure gate)_

**Dependencies:** SI-03.1 through SI-03.10

**Acceptance criteria:** All four commands green.

---

### SI-03.12 — Documentation Update

**Description:** Update the AI foundation docs and the architecture diagram to reflect the new modules, endpoints, worker, queue, and storage.

**Technical actions:**

- Update root `CLAUDE.md` — add "Videos Module" section describing endpoints, worker, queue, and storage. Add `redis`, `minio`, `minio-init`, `video-worker` to the container list.
- Update `nestjs-project/CLAUDE.md` — extend the "Services" list, add commands for the worker (`docker compose exec video-worker ...`), add note that FFmpeg is only in the worker image.
- Update `docs/diagrams/software-arch.mermaid` — change `Message Queue "TBD"` to `Message Queue "BullMQ + Redis"`, ensure the diagram matches the Compose reality.
- Write `docs/phases/phase-03-videos/progress.md` in the same format as `phase-02-auth/progress.md`.

**Tests:** None (documentation).

**Dependencies:** SI-03.11

**Acceptance criteria:**

- All doc updates match the code (no ghost references).
- Progress doc lists every SI with status + tests + observations.

---

## Technical Specifications

### Data Model

**Table `videos`**

| Column | Type | Nullable | Default | Notes |
|--------|------|----------|---------|-------|
| `id` | uuid | no | `uuid_generate_v4()` | Primary key. |
| `public_id` | varchar(11) | no | — | Unique. nanoid alphabet `[A-Za-z0-9_-]`. |
| `channel_id` | uuid | no | — | FK → `channels.id` ON DELETE RESTRICT. Indexed. |
| `title` | varchar(200) | no | — | User-provided. |
| `status` | enum | no | `'draft'` | `'draft' \| 'uploaded' \| 'processing' \| 'ready' \| 'failed'`. Indexed. |
| `source_key` | varchar(500) | no | — | Storage key: `videos/{id}/source/{filename}`. |
| `thumbnail_key` | varchar(500) | yes | null | `videos/{id}/thumbnail.jpg` after processing. |
| `mime_type` | varchar(80) | no | — | e.g. `video/mp4`. |
| `size_bytes` | bigint | no | — | Set on create-draft; refreshed on complete-upload via `headObject`. |
| `duration_seconds` | numeric(10,3) | yes | null | Filled by worker. |
| `width` | int | yes | null | Filled by worker. |
| `height` | int | yes | null | Filled by worker. |
| `upload_id` | varchar(255) | yes | null | MinIO/S3 multipart upload id. Nulled on complete/abort. |
| `error_message` | text | yes | null | Filled on final failure. |
| `created_at` | timestamp | no | `now()` | |
| `updated_at` | timestamp | no | `now()` | Auto-update. |
| `processed_at` | timestamp | yes | null | Set when worker finishes. |

Indexes: `PK(id)`, `UNIQUE(public_id)`, `INDEX(channel_id)`, `INDEX(status)`.

### API Contracts

All routes prefixed with `/videos`. All request/response bodies use JSON.

| Method | Path | Auth | Body / Query | Response | Notes |
|--------|------|------|--------------|----------|-------|
| POST | `/` | JWT + owner | `{ title, filename, mimeType, sizeBytes }` | 201 `{ videoId, publicId, uploadId, key, partSize, partCount }` | Create draft + initiate multipart. |
| GET | `/:id/parts` | JWT + owner | `?startPart=1&count=10` | 200 `{ urls: [{ partNumber, url }] }` | Batch of presigned PUT URLs. |
| POST | `/:id/complete` | JWT + owner | `{ parts: [{ partNumber, etag }] }` | 200 `<Video>` | Completes multipart, enqueues processing. |
| DELETE | `/:id/upload` | JWT + owner | — | 204 | Aborts multipart, deletes row (only if `status = 'draft'`). |
| GET | `/:publicId` | Public | — | 200 `{ id, publicId, title, channelId, durationSeconds, width, height, thumbnailUrl, playbackUrl }` | Public playback info. |
| GET | `/:publicId/download` | Public | — | 302 → presigned URL | Redirect with `Content-Disposition: attachment`. |

`<Video>` response shape: `{ id, publicId, title, status, sizeBytes, mimeType, durationSeconds, width, height, thumbnailUrl, createdAt, updatedAt, processedAt, errorMessage }` — private write endpoints include `channelId`; public read endpoints omit `errorMessage` and include only the presigned URLs when applicable.

### Authorization Matrix

| Route | Anonymous | Authenticated non-owner | Authenticated owner |
|-------|-----------|-------------------------|---------------------|
| `POST /videos` | 401 | 201 (creates draft for **their** channel) | 201 |
| `GET /videos/:id/parts` | 401 | 403 | 200 |
| `POST /videos/:id/complete` | 401 | 403 | 200 |
| `DELETE /videos/:id/upload` | 401 | 403 | 204 |
| `GET /videos/:publicId` | 200 | 200 | 200 |
| `GET /videos/:publicId/download` | 302 | 302 | 302 |

Owner is defined as: `video.channel.user_id === request.user.sub`. The auth resolves the caller's `channelId` via `ChannelsService.findByUserId`; POST /videos uses that channelId — the caller cannot upload to another user's channel.

### Error Catalog

All errors return `{ statusCode, error, message }` (Phase 02 filter).

| Code | HTTP | When |
|------|------|------|
| `VALIDATION_ERROR` | 400 | class-validator body/query rejection. |
| `INVALID_MIME_TYPE` | 400 | `mimeType` not in the allow-list. |
| `FILE_TOO_LARGE` | 400 | `sizeBytes` exceeds `VIDEO_MAX_SIZE_BYTES`. |
| `TOO_MANY_PARTS` | 400 | Requested part count exceeds `VIDEO_MAX_PARTS`. |
| `UNAUTHORIZED` | 401 | Missing/invalid JWT on private route. |
| `VIDEO_NOT_OWNED` | 403 | Owner check failed. |
| `VIDEO_NOT_FOUND` | 404 | Video does not exist. |
| `UPLOAD_ALREADY_COMPLETED` | 409 | `complete-upload` on non-draft video. |
| `VIDEO_INVALID_TRANSITION` | 409 | Attempted transition not in the state machine. |
| `VIDEO_NOT_READY` | 409 | Public read endpoint hit on non-`ready` video. |

### Events / Messages (BullMQ)

**Queue `video-processing`**

| Job name | Data shape | Producer | Consumer |
|----------|------------|----------|----------|
| `process` | `{ videoId: string }` | `VideoQueueService.enqueueVideoProcessing` (API on `complete-upload`) | `VideoProcessor.process` (worker) |

Options: `attempts: 5`, `backoff: { type: 'exponential', delay: 5000 }`, `removeOnComplete: 1000`, `removeOnFail: false`.

**Queue `video-cleanup`**

| Job name | Data shape | Producer | Consumer |
|----------|------------|----------|----------|
| `orphan-cleanup` | `{}` | `VideoQueueService.enqueueOrphanCleanup` (API on bootstrap; repeatable every hour) | `CleanupProcessor.process` (worker) |

Options: repeatable `{ every: 3600000 }`, `jobId: 'orphan-cleanup'` (idempotent registration).

### State Machine

```mermaid
stateDiagram-v2
    [*] --> draft: POST /videos
    draft --> uploaded: POST /videos/:id/complete
    draft --> deleted: DELETE /videos/:id/upload OR cleanup (>24h)
    uploaded --> processing: worker pulls job
    processing --> ready: worker success
    processing --> failed: retries exhausted
    ready --> [*]
    failed --> [*]
    deleted --> [*]
```

State transitions are enforced in the service layer (guarded by `WHERE status = <expected>` in the UPDATE) — a wrong-state attempt raises `VIDEO_INVALID_TRANSITION`.

---

## Dependency Map

```mermaid
graph LR
    SI1[SI-03.1<br/>Deps + Config + Infra] --> SI2[SI-03.2<br/>Video Entity + Migration]
    SI1 --> SI3[SI-03.3<br/>StorageService]
    SI1 --> SI4[SI-03.4<br/>QueueModule]
    SI2 --> SI5[SI-03.5<br/>VideosModule + createDraft]
    SI3 --> SI5
    SI4 --> SI5
    SI5 --> SI6[SI-03.6<br/>Upload Endpoints]
    SI4 --> SI7[SI-03.7<br/>Worker Bootstrap]
    SI7 --> SI8[SI-03.8<br/>VideoProcessor]
    SI6 --> SI9[SI-03.9<br/>Public Playback + Download]
    SI8 --> SI9
    SI8 --> SI10[SI-03.10<br/>Orphan Cleanup]
    SI9 --> SI11[SI-03.11<br/>Quality Closure]
    SI10 --> SI11
    SI11 --> SI12[SI-03.12<br/>Docs]
```

Suggested execution order: SI-03.1 → SI-03.2 → SI-03.3 → SI-03.4 → SI-03.5 → SI-03.6 → SI-03.7 → SI-03.8 → SI-03.9 → SI-03.10 → SI-03.11 → SI-03.12.

---

## Deliverables

Mapped to the challenge's acceptance criteria:

- **Upload de vídeo de até 10GB sem travar a API, com pré-cadastro do vídeo como rascunho ao iniciar** → SI-03.5, SI-03.6 (create-draft + presigned multipart).
- **Processamento automático após o upload: extração de duração/metadados e geração de thumbnail** → SI-03.4, SI-03.7, SI-03.8.
- **URL única por vídeo, sem conflito** → SI-03.2 (`public_id` unique), SI-03.5 (nanoid + retry).
- **Streaming funcionando (sem exigir download completo) e download do vídeo disponível** → SI-03.9.
- **Ciclo de status do vídeo (rascunho → processando → pronto/erro) refletido no banco** → SI-03.2 (enum), SI-03.5–SI-03.8 (transitions).
- **Object storage, fila e worker subindo via docker compose junto com o backend** → SI-03.1 (Redis, MinIO), SI-03.7 (worker).
- **Migration cria a tabela de vídeos; entidade ligada ao canal** → SI-03.2.
- **Testes nos níveis adequados, verdes (`npm test` e `npm run test:e2e`)** → tests specified in every SI; closure in SI-03.11.
- **Definition of Done completa: suíte verde + `npx tsc --noEmit` (código 0) + `npm run lint`** → SI-03.11.
- **Git Flow respeitado (trabalho em `feature/*` a partir de `dev`, sem commit direto na `main`)** → repository state (feature/phase-03-videos branched from dev).
- **`CLAUDE.md` (ou equivalente) atualizado com a seção de vídeos, coerente com o código** → SI-03.12.

Every deliverable above traces to at least one SI and, transitively, to at least one TD via the `context.md` § Capability Coverage table.
