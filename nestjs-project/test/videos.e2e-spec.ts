import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';
import {
  VIDEO_CLEANUP_QUEUE,
  VIDEO_PROCESSING_QUEUE,
} from '../src/queue/queue.types';

// Ensure presigned URLs work from inside the test process (docker network)
process.env.STORAGE_PUBLIC_ENDPOINT =
  process.env.STORAGE_INTERNAL_ENDPOINT ?? 'http://minio:9000';

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let videoRepo: Repository<Video>;
  let processingQueue: Queue;
  let cleanupQueue: Queue;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storage = moduleFixture.get(StorageService);
    videoRepo = dataSource.getRepository(Video);
    processingQueue = moduleFixture.get<Queue>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    cleanupQueue = moduleFixture.get<Queue>(getQueueToken(VIDEO_CLEANUP_QUEUE));
    await processingQueue.obliterate({ force: true });
  });

  afterAll(async () => {
    await processingQueue.obliterate({ force: true });
    await cleanupQueue.obliterate({ force: true });
    await processingQueue.close();
    await cleanupQueue.close();
    await app.close();
  });

  beforeEach(async () => {
    await processingQueue.obliterate({ force: true });
    await cleanAllTables(dataSource);
  });

  async function registerAndLogin(email: string): Promise<string> {
    const authService = app.get(AuthService);
    const mailService: any = (authService as any).mailService;
    let captured = '';
    jest
      .spyOn(mailService, 'sendConfirmationEmail')
      .mockImplementationOnce(async (_e: string, _n: string, t: string) => {
        captured = t;
      });

    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password: 'password123' });
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token: captured });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email, password: 'password123' });
    return res.body.access_token as string;
  }

  it('rejects POST /videos without auth', async () => {
    await request(app.getHttpServer())
      .post('/videos')
      .send({
        title: 't',
        filename: 'f.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
      })
      .expect(401);
  });

  it('rejects invalid mime type with INVALID_MIME_TYPE', async () => {
    const token = await registerAndLogin('mime@example.com');

    const res = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 't',
        filename: 'f.avi',
        mimeType: 'video/avi',
        sizeBytes: 1024,
      })
      .expect(400);

    expect(res.body.error).toBe('INVALID_MIME_TYPE');
  });

  it('completes a full upload cycle: create → parts → complete', async () => {
    const token = await registerAndLogin('flow@example.com');

    const createRes = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'my video',
        filename: 'clip.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
      })
      .expect(201);

    const { videoId, uploadId, publicId } = createRes.body;
    expect(uploadId).toBeTruthy();
    expect(publicId).toHaveLength(11);

    const partsRes = await request(app.getHttpServer())
      .get(`/videos/${videoId}/parts`)
      .set('Authorization', `Bearer ${token}`)
      .query({ count: 1 })
      .expect(200);

    const { urls } = partsRes.body;
    expect(urls).toHaveLength(1);

    // Upload the part directly to MinIO via the presigned URL
    const body = Buffer.from('hello_e2e_upload'.padEnd(1024, 'x'));
    const putRes = await fetch(urls[0].url, {
      method: 'PUT',
      body,
    });
    expect(putRes.ok).toBe(true);
    const etag = (putRes.headers.get('etag') as string).replace(/"/g, '');

    await request(app.getHttpServer())
      .post(`/videos/${videoId}/complete`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts: [{ partNumber: 1, etag }] })
      .expect(200);

    const persisted = await videoRepo.findOne({ where: { id: videoId } });
    expect(persisted?.status).toBe('uploaded');
    expect(Number(persisted?.size_bytes)).toBe(1024);

    // The worker container may have already consumed the job, so we accept any
    // reachable state as evidence that the enqueue happened.
    const jobs = await processingQueue.getJobs([
      'waiting',
      'delayed',
      'active',
      'completed',
      'failed',
    ]);
    expect(jobs.some((j) => j.data.videoId === videoId)).toBe(true);

    // cleanup created object
    await storage.deleteObjectsByPrefix(storage.buildVideoPrefix(videoId));
  });

  it('returns 403 when a different user tries to complete the upload', async () => {
    const ownerToken = await registerAndLogin('owner@example.com');
    const otherToken = await registerAndLogin('other@example.com');

    const createRes = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({
        title: 'own',
        filename: 'own.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 512,
      });
    const { videoId } = createRes.body;

    const res = await request(app.getHttpServer())
      .post(`/videos/${videoId}/complete`)
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ parts: [{ partNumber: 1, etag: 'x' }] })
      .expect(403);

    expect(res.body.error).toBe('VIDEO_NOT_OWNED');
  });

  it('supports aborting a draft upload', async () => {
    const token = await registerAndLogin('abort@example.com');

    const createRes = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'abort',
        filename: 'a.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 512,
      });

    const { videoId } = createRes.body;

    await request(app.getHttpServer())
      .delete(`/videos/${videoId}/upload`)
      .set('Authorization', `Bearer ${token}`)
      .expect(204);

    const persisted = await videoRepo.findOne({ where: { id: videoId } });
    expect(persisted).toBeNull();
  });

  it('returns 404 for unknown publicId on public route', async () => {
    await request(app.getHttpServer()).get('/videos/nope1234567').expect(404);
  });

  it('serves playback metadata and supports Range streaming for ready videos', async () => {
    const token = await registerAndLogin('play@example.com');
    const createRes = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'streamable',
        filename: 's.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
      });
    const { videoId, publicId } = createRes.body;

    // Simulate the worker having finished successfully.
    const body = Buffer.from('a'.repeat(1024));
    const key = storage.buildSourceKey(videoId, 's.mp4');
    await storage.putObject(key, body, 'video/mp4');
    const thumbKey = storage.buildThumbnailKey(videoId);
    await storage.putObject(
      thumbKey,
      Buffer.from([0xff, 0xd8, 0xff]),
      'image/jpeg',
    );
    await videoRepo.update(videoId, {
      status: 'ready',
      source_key: key,
      thumbnail_key: thumbKey,
      duration_seconds: '4.500',
      width: 320,
      height: 240,
      processed_at: new Date(),
      upload_id: null,
    });

    const meta = await request(app.getHttpServer())
      .get(`/videos/${publicId}`)
      .expect(200);
    expect(meta.body.playbackUrl).toContain('http');
    expect(meta.body.thumbnailUrl).toContain('http');
    expect(meta.body.durationSeconds).toBe(4.5);
    expect(meta.body.status).toBe('ready');

    const range = await fetch(meta.body.playbackUrl, {
      headers: { Range: 'bytes=0-63' },
    });
    expect(range.status).toBe(206);
    const buf = Buffer.from(await range.arrayBuffer());
    expect(buf.length).toBe(64);

    const dl = await request(app.getHttpServer())
      .get(`/videos/${publicId}/download`)
      .redirects(0)
      .expect(302);
    expect(dl.headers.location).toContain('response-content-disposition');
    expect(dl.headers.location.toLowerCase()).toContain('attachment');

    await storage.deleteObjectsByPrefix(storage.buildVideoPrefix(videoId));
  });

  it('returns 409 VIDEO_NOT_READY when a video is not yet processed', async () => {
    const token = await registerAndLogin('notready@example.com');

    const createRes = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 't',
        filename: 't.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 512,
      });
    const { publicId, videoId } = createRes.body;

    const res = await request(app.getHttpServer())
      .get(`/videos/${publicId}`)
      .expect(409);

    expect(res.body.error).toBe('VIDEO_NOT_READY');

    await request(app.getHttpServer())
      .delete(`/videos/${videoId}/upload`)
      .set('Authorization', `Bearer ${token}`);
  });
});
