# phase-03-videos — Progress

**Status:** completed
**SIs:** 12/12 completed

### SI-03.1 — Dependencies, Config Namespaces, Compose Infra (Redis + MinIO)
- **Status:** completed
- **Tests:** 8/8 passing (env.validation.integration-spec.ts — 4 new Phase 03 tests)
- **Observations:** Redis on host port 16379, MinIO on 19000/19001 (avoiding conflicts with dev environment). `minio-init` init container creates `streamtube-videos` bucket idempotently. Split `STORAGE_INTERNAL_ENDPOINT` (docker network `minio:9000`) from `STORAGE_PUBLIC_ENDPOINT` (`localhost:19000`) so presigned URLs are usable by clients outside the docker network. Placeholder `video-worker` container is up but idle (real processor comes in SI-03.7/SI-03.8).

### SI-03.2 — Video Entity and Migration
- **Status:** completed
- **Tests:** 9/9 passing (video.entity.integration-spec.ts: 7 tests; migrations.integration-spec.ts: 2 tests, extended for videos)
- **Observations:** `size_bytes` (bigint) and `duration_seconds` (numeric) exposed as strings by TypeORM to avoid JS number precision loss. Extended `cleanAllTables` to include `videos` table. Migration name: `CreateVideos1783607946487`.

### SI-03.3 — StorageService (S3 SDK Wrapper)
- **Status:** completed
- **Tests:** 4/4 passing (storage.service.integration-spec.ts, real MinIO)
- **Observations:** Split internal/public S3 clients: presigning happens against `publicEndpoint` (host-facing) while server-side operations use `internalEndpoint` (docker network). Integration tests override `STORAGE_PUBLIC_ENDPOINT` to the internal one so `fetch()` inside the container can hit the presigned URLs.

### SI-03.4 — QueueModule (BullMQ) and Video Queue Producer
- **Status:** completed
- **Tests:** 4/4 passing (video-queue.service.spec.ts unit, video-queue.service.integration-spec.ts against real Redis)
- **Observations:** Queue names fixed as constants (`VIDEO_PROCESSING_QUEUE`, `VIDEO_CLEANUP_QUEUE`) because `@InjectQueue(name)` needs literal at decorator-application time. Enabled `forceExit: true` in Jest config due to BullMQ/Nest lingering Redis handles. Full baseline still 163/163 green + tsc clean.

### SI-03.5 — VideosModule Scaffolding and Draft Creation
- **Status:** completed
- **Tests:** 16 unit + 8 integration passing (`videos.service.spec.ts`, `videos.service.integration-spec.ts`)
- **Observations:** `ChannelsService.findByUserId` added to resolve caller's channel — this is a Fase 02 module extension driven by Fase 03's ownership rule. Draft creation persists the row *first* with an empty `source_key`, then calls `createMultipartUpload` (which needs the videoId to build the key), then saves back with `source_key` + `upload_id`. Public ID collision retry via `nanoid(11)` up to 5 attempts.

### SI-03.6 — Upload Endpoints (Create Draft, Presign Parts, Complete, Abort)
- **Status:** completed
- **Tests:** 7 e2e passing (`videos.e2e-spec.ts`) — real MinIO PUT via presigned URL, real Redis job enqueue.
- **Observations:** `nanoid` pinned to `^3.3.11` (CJS) — v5 is ESM-only and incompatible with the `ts-jest` CommonJS transform without additional Jest config overhead. Owner enforcement returns 403 `VIDEO_NOT_OWNED`. Complete-upload transitions `draft` → `uploaded` and enqueues the processing job in the same call. Aborting deletes the draft row.

### SI-03.7 — Worker Bootstrap and Dockerfile
- **Status:** completed
- **Tests:** covered indirectly by worker container starting (`docker compose ps`) and by the VideoProcessor / CleanupProcessor integration tests, which bootstrap the worker's providers inside a `Test.createTestingModule` context and exercise them against real Postgres / Redis / MinIO.
- **Observations:** `src/worker/main.ts` uses `NestFactory.createApplicationContext` (no HTTP server) and installs SIGTERM/SIGINT graceful shutdown. `Dockerfile.worker` installs `ffmpeg` + `procps` on `node:25.6.0-slim`. `WorkerModule` reuses `TypeOrmModule` with `autoLoadEntities` and registers `BullModule` against the same Redis instance so producers on the API side and consumers on the worker side share the same queue. `Dockerfile.dev` (nestjs-api image) also installs `ffmpeg` so the API's integration tests can drive the processor.

### SI-03.8 — VideoProcessor: ffprobe + Thumbnail + Status Transitions
- **Status:** completed
- **Tests:** 4/4 passing (`src/worker/video.processor.integration-spec.ts`, real MinIO + FFmpeg + Postgres). Happy path uploads real `tiny.mp4` fixture, exercises ffprobe/thumbnail extraction, and asserts DB row transitions to `ready` with the correct metadata (`width=320`, `height=240`, `duration_seconds>0`). Extra scenarios cover idempotency (status=ready is a no-op), retry-exhausted failure via `onFailed` (moves to `status=failed` with `error_message`), and intermediate retries not marking failed prematurely.
- **Observations:** Atomic `uploaded → processing` transition via a conditional `UPDATE ... WHERE status='uploaded'` prevents duplicate work when multiple workers pick up the same job. On error the video is reverted back to `uploaded` so BullMQ retries pick it up on the next attempt with exponential backoff; only after `attemptsMade >= opts.attempts` does `onFailed` mark it `failed`. `fluent-ffmpeg` used both for `ffprobe` (metadata) and thumbnail extraction (`-ss <duration/2>`, `-frames:v 1`, `-q:v 2`, resized to 640px width).

### SI-03.9 — Public Playback and Download Endpoints
- **Status:** completed
- **Tests:** 8/8 passing on `test/videos.e2e-spec.ts`. New scenario `serves playback metadata and supports Range streaming for ready videos` seeds a video into `ready`, hits `GET /videos/:publicId` and asserts the presigned `playbackUrl` responds `206` to `Range: bytes=0-63`, and that `GET /videos/:publicId/download` returns `302` with a `Location` containing `response-content-disposition=attachment`.
- **Observations:** Both routes are `@Public()` and 409 `VIDEO_NOT_READY` when the video isn't `ready`. Streaming works because presigned URLs from MinIO/S3 delegate Range handling to the storage layer — the API never proxies bytes. Download uses `presignGet` with `contentDisposition` and a sanitized filename derived from the video title + a MIME → extension map.

### SI-03.10 — Orphan Multipart Upload Cleanup
- **Status:** completed
- **Tests:** 2/2 passing on `src/worker/cleanup.processor.integration-spec.ts` (real MinIO + Postgres). Confirms orphan multipart uploads older than the configured cutoff are aborted and their associated `draft` rows are removed, while non-draft videos are left untouched.
- **Observations:** Repeatable BullMQ job is registered on worker startup by `WorkerBootstrapService.onModuleInit` with a fixed `jobId` (`orphan-cleanup`) so multiple worker instances de-duplicate the scheduler. Interval is 1h; `orphanUploadMaxAgeHours` (default 24h) is the cutoff for what counts as orphan. Test overrides `VIDEO_ORPHAN_UPLOAD_MAX_AGE_HOURS=0` to make freshly-created uploads eligible.

### SI-03.11 — Quality Closure (Full Suite + tsc + Lint)
- **Status:** completed
- **Tests:** Unit + integration `npm test -- --runInBand`: **31/31 suites, 192/192 tests**. E2E `npm run test:e2e -- --runInBand`: **4/4 suites, 60/60 tests**. `npx tsc --noEmit`: exit 0. `npm run lint`: 0 errors (286 warnings from strict `@typescript-eslint/no-unsafe-*` rules on test files, downgraded to warnings by design).
- **Observations:** Full-stack integration is genuine — MinIO, Redis and Postgres all real per test — matching the "não mockar o que dá para rodar de verdade com o Compose" rule from the plan.

### SI-03.12 — Documentation Update
- **Status:** completed
- **Tests:** —
- **Observations:** Updated root `CLAUDE.md` and `nestjs-project/CLAUDE.md` with the videos module (endpoints, worker, queue, storage), and updated `docs/diagrams/software-arch.mermaid` replacing `Message Queue "TBD"` with `BullMQ + Redis`.
