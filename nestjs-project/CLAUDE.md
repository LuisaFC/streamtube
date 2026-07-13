# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `db` — PostgreSQL 17, host port `15432` → container `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP sink (Fase 02), SMTP `1025`, UI `8025`
- `redis` — Redis 7 for BullMQ (Fase 03), host port `16379` → container `6379`
- `minio` — S3-compatible object storage (Fase 03), API `19000`, console `19001`, bucket `streamtube-videos`
- `minio-init` — one-shot init container that idempotently creates the videos bucket
- `video-worker` — dedicated NestJS process (no HTTP) that consumes BullMQ jobs; installs `ffmpeg` + `ffprobe` in its own image (`Dockerfile.worker`)

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

### Videos Module (Fase 03)

- **`VideosModule`** (`src/videos/`) — draft creation, multipart orchestration, playback and download.
  - `POST /videos` (auth) — creates the DB row and a `CreateMultipartUpload` on MinIO/S3, returns `{ videoId, publicId, uploadId, key, partSize, partCount }`.
  - `GET /videos/:id/parts?count=N&startPart=1` (auth, owner) — returns `N` presigned `UploadPart` URLs so the client uploads chunks straight to storage (the API never proxies bytes).
  - `POST /videos/:id/complete` (auth, owner) — issues `CompleteMultipartUpload`, transitions `draft → uploaded` and enqueues the `video.process` job.
  - `DELETE /videos/:id/upload` (auth, owner) — aborts the multipart upload and deletes the draft.
  - `GET /videos/:publicId` (public) — returns metadata + a **presigned playback URL** (Range/206 is delegated to the storage layer).
  - `GET /videos/:publicId/download` (public) — 302 redirect to a presigned URL with `response-content-disposition=attachment`.
- **Status lifecycle:** `draft → uploaded → processing → ready | failed`. Transitions guarded by conditional `UPDATE ... WHERE status = :from` to avoid double-processing under concurrent workers.
- **Public URL:** `public_id` is a 11-char `nanoid` string (unique). `nanoid` is pinned to `^3.3.11` (CommonJS) because v5+ is ESM-only and incompatible with the current `ts-jest` transformer.

### Storage (`StorageModule`)

`StorageService` wraps `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`:

- Two S3 clients: **internal** (docker network, `minio:9000`, used by API/worker) and **public** (host-facing endpoint, used only for signing so browsers can hit the URLs). Presigned URLs are always signed with the public client.
- Key layout: `videos/{videoId}/source/{filename}` for the source, `videos/{videoId}/thumbnail.jpg` for the thumbnail.
- Exposes `createMultipartUpload`, `presignUploadPart`, `completeMultipartUpload`, `abortMultipartUpload`, `presignGet` (with optional `contentDisposition`), `putObject`, `getObjectStream`, `deleteObjectsByPrefix`, `listInProgressMultipartUploads`.

### Queue (`QueueModule` — BullMQ)

- Two named queues: `video-processing` (per-upload job) and `video-cleanup` (repeatable).
- Jobs retry with exponential backoff (`attempts: 5` default). `removeOnComplete: 1000`, `removeOnFail: false` for post-mortem.
- Queue names are compile-time constants — `@InjectQueue(name)` requires literals.

### Worker (`WorkerModule` in `src/worker/`)

- Runs as a dedicated container (`Dockerfile.worker`, `node:25.6.0-slim` + `ffmpeg`) bootstrapped via `NestFactory.createApplicationContext` in `src/worker/main.ts` — **no HTTP listener**.
- **`VideoProcessor`** (`@Processor('video-processing')`): downloads the source to a temp dir, runs `ffprobe` for metadata, extracts a JPEG thumbnail at `duration/2` with `fluent-ffmpeg`, uploads the thumbnail, and transitions the row to `ready`. On error it rolls the row back to `uploaded` so BullMQ retries pick it up; only after retries are exhausted does `onFailed` set `status=failed` with `error_message`.
- **`CleanupProcessor`** (`@Processor('video-cleanup')`): aborts orphan multipart uploads older than `VIDEO_ORPHAN_UPLOAD_MAX_AGE_HOURS` and deletes the corresponding `draft` rows. Scheduled by `WorkerBootstrapService.onModuleInit` with `jobId: 'orphan-cleanup'` (dedupes across worker replicas), repeating every 1h.

### Testing note (Fase 03)

Integration tests for the worker and storage run against **real** MinIO, Redis, Postgres and FFmpeg — per project rule, we do not mock what the Compose stack can run. `Dockerfile.dev` (the `nestjs-api` image) also installs `ffmpeg` so those integration tests can execute inside the API container.

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
