---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-07-09
scope_description: "Backend infrastructure and API for large-file video upload, background processing, streaming, and download: message queue, object storage upload strategy, worker execution, metadata extraction, thumbnail generation, video status lifecycle, public URL scheme, streaming and download strategy, authorization, and failure handling."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers the video module (upload orchestration, streaming/download endpoints), the object-storage service, the message queue, and the video worker (FFmpeg).

The object storage technology is **not** an open decision: the project architecture ([docs/diagrams/software-arch.mermaid](../diagrams/software-arch.mermaid)) already declares `S3 or MinIO`, so MinIO is used locally (S3-compatible API) and S3 would be swapped in for production. What this document decides is _how_ storage is used (upload strategy, key layout, streaming).

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** Video processing (ffprobe + thumbnail extraction) is CPU-heavy and cannot block the HTTP request/response cycle. A durable, retriable job queue is required. The [software architecture diagram](../diagrams/software-arch.mermaid) leaves the queue technology explicitly as `TBD` — this is the phase's main open stack decision. The choice affects developer experience, operational complexity, infrastructure footprint in `compose.yaml`, and long-term scalability.

**Options:**

### Option A: BullMQ + Redis
- Redis-backed queue with first-class NestJS integration via `@nestjs/bullmq@^11`. Producer/Consumer decorators (`@Processor`, `@Process`), retries with exponential backoff, delayed jobs, repeatable jobs, and events all natively supported. Redis is a single lightweight container (`redis:7-alpine`, ~50MB image, negligible RAM at rest).
- **Pros:** Best NestJS ergonomics (decorators mirror the project's existing Nest style). Retries, backoff, and scheduled jobs are native features, not opt-in add-ons. Only one new container. Redis is the fastest and simplest broker for job queues. Actively maintained, ~3M weekly downloads.
- **Cons:** Adds a Redis dependency to the stack. Not persistent across Redis crash unless AOF/RDB is enabled (acceptable for a video-processing queue in this project — a lost job can be re-enqueued from the DB video row).

### Option B: RabbitMQ (@nestjs/microservices)
- AMQP-based message broker; NestJS supports it via `@nestjs/microservices` transport. Full pub/sub, routing keys, DLQ, and exchange topology.
- **Pros:** Battle-tested for enterprise messaging. Explicit DLX/DLQ topology. Persistent by default.
- **Cons:** Overkill for a single job type (`video.process`). Heavier container (~200MB image, ~200MB RAM idle). More configuration (exchanges, routing keys, bindings). Retries/backoff/delayed jobs require manual policy setup. `@nestjs/microservices` is oriented at request/reply-style transports, not job queues — mismatch with the intended use pattern.

### Option C: pg-boss (Postgres-native queue)
- Uses the existing PostgreSQL instance as the queue store; no new infrastructure required.
- **Pros:** Zero new containers. Transactional consistency with domain writes (enqueue in the same transaction that inserts the video row). Persistent by definition.
- **Cons:** No first-class NestJS integration (no decorator module maintained by NestJS or by pg-boss itself). Every job wake polls Postgres — increased DB load. Worker throughput bounded by DB connections. No native support for delayed jobs across regions or for scale-out beyond a single Postgres instance.

**Recommendation:** **Option A (BullMQ + Redis)** — Best NestJS integration by a wide margin (`@nestjs/bullmq` is a first-party plugin). Retries, exponential backoff, delayed jobs, and repeatable jobs (needed for orphan-upload cleanup) are all native. Single-container overhead is trivial (`redis:7-alpine`). RabbitMQ is over-engineered for one job type; pg-boss adds hidden DB load without the ergonomics.

**Decision:** A (BullMQ + Redis)

**Libraries:** `@nestjs/bullmq@^11.0.4`, `bullmq@^5.79.3`, `ioredis@^5.11.1`

---

## TD-02: Upload Strategy for 10GB Files

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** The user uploads a video of up to 10GB. Passing that stream through the NestJS API (proxying bytes from the client to the storage) would monopolize the Node event loop, consume memory buffers, break under network flakiness (no resume), and hit the S3 single-`PUT` limit of 5GB. This decision defines how the raw bytes travel from the client to the storage without touching the API.

**Options:**

### Option A: Presigned single PUT URL to storage
- API creates the video row, generates a presigned `PUT` URL for the object key, returns it. Client `PUT`s the whole file directly to MinIO/S3 in one request.
- **Pros:** Simplest — one URL, one HTTP method. No coordination logic in the client.
- **Cons:** S3/MinIO single-object `PUT` is capped at **5 GiB** — violates the 10GB requirement outright. No resumability: any network glitch during a 10GB upload restarts from zero. No parallelism, so the wall-clock time is bound by a single TCP stream.

### Option B: Presigned multipart upload direct to storage
- API calls `CreateMultipartUpload` on the storage, stores the returned `uploadId` on the video row, and issues per-part presigned `PUT` URLs on demand (typically 5–10 MB parts). Client uploads parts in parallel, then calls the API with the collected ETags for the API to complete or abort the multipart upload.
- **Pros:** Supports up to **5 TiB per object**, well beyond 10GB. Parts can be retried individually — a failed part is re-`PUT` without restarting the whole upload. Parallelism gives real throughput. AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) exposes `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, and `AbortMultipartUpload`. MinIO implements the same API.
- **Cons:** Client must know the part-size protocol (this is documented in the API contract). API tracks `uploadId` and needs cleanup for abandoned uploads (TD-09 covers this via a periodic job).

### Option C: Stream through the API (Busboy / multer)
- Client `POST`s a multipart form to the API; the API pipes the stream to storage.
- **Pros:** No client-side upload orchestration.
- **Cons:** **Reprova automática** by the challenge criteria ("Passar o arquivo de 10GB pela API de forma que trave o sistema"). The API becomes the bottleneck: it holds a socket for the full upload duration, consumes memory buffers, and its response time collapses. No resume, no parallelism.

**Recommendation:** **Option B (presigned multipart)** — This is the only option that satisfies the 10GB requirement without breaking the API's throughput. Multipart is the industry-standard pattern for large-file uploads to object storage, natively supported by both MinIO and S3. The API stays a lightweight orchestrator (issue URLs, track state); the bytes flow client ↔ storage directly.

**Decision:** B (Presigned Multipart Upload)

**Libraries:** `@aws-sdk/client-s3@^3.1083.0`, `@aws-sdk/s3-request-presigner@^3.1083.0`

---

## TD-03: Object Storage Bucket & Key Layout

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails), URL única por vídeo

**Context:** Objects need a predictable, collision-free layout that makes lifecycle management easy (per-video cleanup on `DELETE`), supports human-readable audit (`aws s3 ls` shows videos grouped), and separates raw source, thumbnails, and any future derived assets.

**Options:**

### Option A: Flat bucket, prefixed keys per video
- One bucket `streamtube-videos`. Keys grouped by video ID: `videos/{videoId}/source/{originalFilename}`, `videos/{videoId}/thumbnail.jpg`.
- **Pros:** Trivial cleanup on video deletion (`ListObjectsV2` + `DeleteObjects` on the `videos/{videoId}/` prefix). Easy to reason about. Original filename preserved for downloads. Adding new derived assets (e.g., HLS renditions in a future phase) is a matter of adding a new sub-prefix (`videos/{videoId}/hls/...`).
- **Cons:** Single bucket concentrates all objects (fine at StreamTube's expected scale; can shard later if needed).

### Option B: Separate buckets per asset type
- `streamtube-videos` for source files, `streamtube-thumbnails` for thumbnails.
- **Pros:** Clean separation of asset types.
- **Cons:** Delete-a-video needs cross-bucket deletion. Two bucket lifecycle policies to keep in sync. No real benefit for the current scope.

**Recommendation:** **Option A** — Single bucket with per-video prefix. Simple, efficient, and extensible. Bucket bootstrap runs on stack startup via a small init container (`minio/mc`) — idempotent: creates the bucket only if missing.

**Decision:** A (Single bucket, per-video prefix)

**Libraries:** — (uses the same AWS SDK from TD-02)

---

## TD-04: Video Worker Execution Model

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas), extração de duração e metadados, geração de thumbnail

**Context:** The worker consumes `video.process` jobs, downloads the source from storage, runs FFmpeg to probe metadata and extract a thumbnail, uploads the thumbnail, and updates the video row. FFmpeg is CPU/IO-heavy; the worker also needs the `ffmpeg` and `ffprobe` binaries installed. This decision places the worker in the deployment topology.

**Options:**

### Option A: Worker embedded in the API process
- Same NestJS app runs both HTTP endpoints and BullMQ workers.
- **Pros:** One image, one deployment unit.
- **Cons:** FFmpeg jobs compete with HTTP request handling for the Node event loop and system CPU. A single 10GB processing job would degrade API latency for minutes. Deployment: scaling API up (more replicas) also scales workers, which is wasteful. Coupling makes replicating the worker independently impossible.

### Option B: Dedicated worker container
- A separate container `video-worker` runs the same codebase but with a different bootstrap (`src/worker/main.ts`) that loads only the `WorkerModule` — no HTTP server. Its Dockerfile (`Dockerfile.worker`) installs `ffmpeg`/`ffprobe` on top of the Node base image; the API image stays lean without them.
- **Pros:** Clean isolation — FFmpeg cannot degrade API latency. API and worker can be scaled independently. Only the worker image carries the ~150MB FFmpeg install. Matches the project's [software architecture diagram](../diagrams/software-arch.mermaid) which explicitly draws the worker as a separate container.
- **Cons:** One more container in the Compose file; slightly more setup.

**Recommendation:** **Option B (dedicated worker container)** — API/worker isolation is worth one extra container. It matches the architecture diagram exactly and avoids the operational trap of a slow API caused by a queued job. Shared codebase keeps the DRY intact (repositories, entities, config are imported by both bootstraps).

**Decision:** B (Dedicated worker container)

**Libraries:** _(shares TD-01 libraries; adds `ffmpeg`/`ffprobe` OS packages)_

---

## TD-05: Metadata Extraction & Thumbnail Generation

**Scope:** Backend

**Capability:** Extração de duração e metadados, geração automática de thumbnail

**Context:** The worker needs to extract video duration, dimensions, codec, and bitrate; and to generate a single-frame thumbnail (typically at the midpoint of the video). This is a wrapper decision — the actual work is done by the `ffmpeg`/`ffprobe` CLI binaries installed in the worker image (TD-04).

**Options:**

### Option A: `fluent-ffmpeg` wrapper
- `fluent-ffmpeg@^2.1` — a mature Node wrapper around the FFmpeg/ffprobe CLI. Chainable API for filters, seeks, output options; Promise-friendly with a small adapter.
- **Pros:** Reads well and hides `spawn`/argv boilerplate. Wide adoption (~500K weekly downloads). Ergonomic API for `ffprobe(path, callback)` returning parsed JSON metadata.
- **Cons:** Package hasn't seen a major release since 2019 (still functional; no protocol changes since). Types exist as `@types/fluent-ffmpeg`.

### Option B: Direct `child_process.spawn`
- Call `ffprobe -v quiet -print_format json -show_streams -show_format <file>` and `ffmpeg -ss <midpoint> -i <file> -frames:v 1 -q:v 2 <thumb>` directly.
- **Pros:** No wrapper dependency. Full control over argv.
- **Cons:** More boilerplate: parse JSON from stdout, handle stderr, promisify the spawn, cover error/timeout cases. Every reader has to trace argv strings to understand what runs.

**Recommendation:** **Option A (`fluent-ffmpeg`)** — Small ergonomic win, minimal cost. The wrapper's dormancy is not a risk because it targets the FFmpeg CLI (whose interface is stable). If a future need surfaces that fluent-ffmpeg cannot express, an ad-hoc `spawn` can coexist with the wrapper.

**Decision:** A (`fluent-ffmpeg`)

**Libraries:** `fluent-ffmpeg@^2.1.3`, `@types/fluent-ffmpeg@^2.1.28`

---

## TD-06: Public Video URL Identifier

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Every video needs a stable, URL-safe, short identifier for public routing (e.g., `/v/{publicId}`). The database `id` is a UUID — usable, but 36 chars is long and reveals nothing meaningful to end users. The public ID is a separate column, unique-indexed, generated at draft-creation time.

**Options:**

### Option A: UUID v7
- 36-character UUID (time-ordered variant).
- **Pros:** Cryptographically strong, sortable by time.
- **Cons:** Ugly URLs (`/v/018f5c9b-4e2a-7d43-8a19-...`). Long.

### Option B: nanoid (11 chars, URL-safe)
- `nanoid@^5` — cryptographically random 11-character identifiers using the URL-safe alphabet `[A-Za-z0-9_-]`. Collision probability negligible at StreamTube's scale (10¹² IDs at 1% collision).
- **Pros:** Short URLs (`/v/V1StGXR8_Z5`). URL-safe by definition. Fast.
- **Cons:** New dependency (small — ~1KB).

### Option C: Short SHA-based hash
- Hash the UUID and truncate to N chars.
- **Pros:** No new dependency.
- **Cons:** Higher collision risk when truncated, and the hash is deterministic from the internal ID — reveals a mapping. Requires a uniqueness retry loop.

**Recommendation:** **Option B (nanoid 11 chars)** — Best balance of URL aesthetics, length, and safety. The library is tiny and specifically designed for this use case.

**Decision:** B (nanoid, 11 chars)

**Libraries:** `nanoid@^5.1.16`

---

## TD-07: Streaming (Video Playback)

**Scope:** Backend

**Capability:** Reprodução via streaming (sem necessidade de download completo)

**Context:** The end user's `<video>` element performs byte-range requests to progressively load the video (HTTP `Range: bytes=N-M` → server responds `206 Partial Content`). The question is who serves those bytes.

**Options:**

### Option A: API proxies bytes with Range handling
- The `<video>` element hits `GET /videos/{publicId}/playback`. The API reads the source object from storage, forwards the `Range` header, and streams the byte range back to the client.
- **Pros:** Full control — API can enforce authorization, log every byte-range request, transform on the fly.
- **Cons:** API bandwidth cost equals playback bandwidth (crippling for 10GB videos and any real concurrency). API becomes the bottleneck.

### Option B: Presigned GET URL directly to storage
- API issues `GET /videos/{publicId}` returning `{ ..., playbackUrl: <presigned-url> }`. The `<video>` element points at `playbackUrl`; MinIO/S3 handle the byte-range protocol natively (both fully support `Range` and respond `206`).
- **Pros:** Zero API bandwidth. Storage is purpose-built for byte-range serving. Presigned URL carries a short expiry (e.g., 1 hour) that can be refreshed by re-hitting the API.
- **Cons:** URL rotation logic on the frontend (refresh before expiry).

**Recommendation:** **Option B (presigned GET direct to storage)** — Matches the [architecture diagram](../diagrams/software-arch.mermaid) which draws a direct `frontend → storage` edge for streaming. The 206/Range handling is native to S3/MinIO — nothing to reinvent. API stays a pure control-plane.

**Decision:** B (Presigned GET, byte-range served by storage)

**Libraries:** — (uses TD-02 SDK)

---

## TD-08: Video Download Strategy

**Scope:** Backend

**Capability:** Download do vídeo pelo usuário

**Context:** The user should be able to trigger a browser download (with a proper filename, `Content-Disposition: attachment`), not just open the video inline.

**Options:**

### Option A: API proxies with attachment headers
- API reads the source object and pipes it to the client with `Content-Disposition: attachment`.
- **Cons:** Same bandwidth problem as TD-07 Option A.

### Option B: Presigned GET with response-header override
- API issues a presigned URL that includes S3-standard query parameters `response-content-disposition=attachment; filename="<title>.mp4"` and `response-content-type=<mime>`. Storage serves the file with those headers overriding the object's stored metadata. Browser triggers a download.
- **Pros:** Same benefits as TD-07 Option B — zero API bandwidth. AWS SDK v3 supports `ResponseContentDisposition` and `ResponseContentType` overrides on `GetObjectCommand`, honored in the signature.
- **Cons:** URL is longer (more query params).

**Recommendation:** **Option B (presigned GET with header override)** — Consistent with TD-07. One SDK call, no proxy layer.

**Decision:** B (Presigned GET with response-header override)

**Libraries:** — (uses TD-02 SDK)

---

## TD-09: Video Status Lifecycle & Failure Handling

**Scope:** Backend

**Capability:** Pré-cadastro do vídeo como rascunho, processamento automático, ciclo de status

**Context:** The video row goes through several observable states: uploading, awaiting-processing, being processed, ready-to-play, or failed. Each state transition must be atomic and observable via the API. Failure recovery has to distinguish transient errors (retry) from permanent ones (mark as failed and stop retrying).

**Options:**

### Option A: 3-state (`draft` → `processing` → `ready`|`failed`)
- Merge "uploading" and "awaiting-processing" into `draft`. The row enters `processing` when the worker picks the job up.
- **Pros:** Simple.
- **Cons:** Client-side can't tell the difference between "still uploading" and "upload complete, worker not yet picked up" — matters for progress UI.

### Option B: 5-state (`draft` → `uploaded` → `processing` → `ready`|`failed`)
- `draft`: video row exists, multipart upload initiated, ETags not yet all collected. `uploaded`: `complete-upload` endpoint hit successfully; storage has the full object; job enqueued. `processing`: worker pulled the job. `ready`: worker finished. `failed`: retries exhausted with error.
- **Pros:** Every observable moment has a state. Frontend can render precise progress. Debugging is straightforward from the row alone.
- **Cons:** One more enum value; slightly more code in the state machine.

### Retry policy
- BullMQ `attempts: 5` with `backoff: { type: 'exponential', delay: 5000 }`. Only on the 5th failure does the video row flip to `failed` (with `error_message` populated). `removeOnFail: false` keeps the failed job in Redis for inspection.

**Recommendation:** **Option B (5-state) + exponential-backoff retries** — Observable state boundaries are worth the extra enum value. Retry policy is standard BullMQ.

**Decision:** B (5-state lifecycle)

**Libraries:** — (uses TD-01 libraries)

**Failed-state semantics:** Video stays queryable but `playbackUrl`/`downloadUrl` return `409 VIDEO_NOT_READY`. Owner (channel) can retry via `POST /videos/:id/reprocess` (not in Phase 03 scope — deferred). Orphan multipart uploads (`draft` older than 24h without complete-upload) are aborted by a repeatable BullMQ job (see SI in the phase plan).

---

## TD-10: Video Authorization Model

**Scope:** Backend

**Capability:** Upload, gerenciamento e reprodução

**Context:** Some endpoints require authentication (upload, complete, delete); others are anonymous (playback, download) per the project brief ("Usuários anônimos podem assistir vídeos sem cadastro"). The auth layer already exists (global JWT guard from Phase 02) — this TD nails down the authorization matrix.

**Options:**

### Option A: All endpoints authenticated
- Anonymous users cannot watch. Contradicts the project brief.

### Option B: Two-tier — write endpoints authenticated, read endpoints public
- Write (create draft, request part URLs, complete upload, abort, delete): authenticated **and** owner of the channel the video belongs to. Read (get metadata, playback URL, download URL): public.
- **Pros:** Matches the project brief exactly. Simple to enforce via `@Public()` decorator (already defined in Phase 02) on read routes.

**Recommendation:** **Option B (write=owner, read=public)** — Direct mapping of the brief. The `channel_id` on the video row + `channel.user_id` from Phase 02 gives ownership check in one query.

**Decision:** B (Write=owner, Read=public)

**Note:** Visibility variants (`public`, `unlisted`) are Phase 04. Phase 03 treats every processed video as publicly readable.

**Libraries:** — (reuses Phase 02 `JwtAuthGuard` and `@Public()`)

---

## Summary — Decisions Index

| Ref | Scope | Topic | Decision | Libraries |
|-----|-------|-------|----------|-----------|
| TD-01 | Backend | Message Queue Technology | A (BullMQ + Redis) | `@nestjs/bullmq@^11.0.4`, `bullmq@^5.79.3`, `ioredis@^5.11.1` |
| TD-02 | Backend | Upload Strategy for 10GB Files | B (Presigned Multipart) | `@aws-sdk/client-s3@^3.1083.0`, `@aws-sdk/s3-request-presigner@^3.1083.0` |
| TD-03 | Backend | Bucket & Key Layout | A (Single bucket, per-video prefix) | — |
| TD-04 | Backend | Video Worker Execution Model | B (Dedicated container) | — |
| TD-05 | Backend | Metadata & Thumbnail Extraction | A (fluent-ffmpeg) | `fluent-ffmpeg@^2.1.3`, `@types/fluent-ffmpeg@^2.1.28` |
| TD-06 | Backend | Public Video URL Identifier | B (nanoid, 11 chars) | `nanoid@^5.1.16` |
| TD-07 | Backend | Streaming (Playback) | B (Presigned GET direct to storage) | — |
| TD-08 | Backend | Download Strategy | B (Presigned GET with header override) | — |
| TD-09 | Backend | Status Lifecycle & Failures | B (5-state + exponential backoff) | — |
| TD-10 | Backend | Authorization Model | B (Write=owner, Read=public) | — |

---

## Cross-cutting Environment Considerations

- **MinIO endpoint duality:** presigned URLs must be signed against the endpoint the **client** will use (host-published), not the internal Docker-network endpoint. Config splits `STORAGE_INTERNAL_ENDPOINT` (used by API/worker inside the network — e.g., `http://minio:9000`) from `STORAGE_PUBLIC_ENDPOINT` (used to sign presigned URLs — e.g., `http://localhost:9000`). In production with real S3, both point at the same AWS endpoint.
- **Video mime types:** input validation restricts to `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`. Enforced at create-draft time by DTO validation; rejected before any storage work happens.
- **Part size:** 5 MiB minimum (S3 requires ≥5 MiB per part except the last). Recommend 8 MiB for a good balance of parallelism and part count (10GB / 8MiB ≈ 1280 parts, well under the 10K limit).
