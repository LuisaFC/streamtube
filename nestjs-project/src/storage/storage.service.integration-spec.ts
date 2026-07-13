import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import storageConfig from '../config/storage.config';
import { StorageService } from './storage.service';

describe('StorageService (integration, real MinIO)', () => {
  let service: StorageService;
  const originalPublicEndpoint = process.env.STORAGE_PUBLIC_ENDPOINT;

  beforeAll(async () => {
    // Inside the container network the "public" endpoint (host-published)
    // is not reachable — override to the internal endpoint so presigned URLs
    // can be exercised by fetch() from the test.
    process.env.STORAGE_PUBLIC_ENDPOINT =
      process.env.STORAGE_INTERNAL_ENDPOINT ?? 'http://minio:9000';

    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig],
          ignoreEnvFile: true,
        }),
      ],
      providers: [StorageService],
    }).compile();

    service = module.get(StorageService);
  });

  afterAll(() => {
    if (originalPublicEndpoint === undefined) {
      delete process.env.STORAGE_PUBLIC_ENDPOINT;
    } else {
      process.env.STORAGE_PUBLIC_ENDPOINT = originalPublicEndpoint;
    }
  });

  it('should complete a multipart upload end-to-end and read back the object', async () => {
    const videoId = randomUUID();
    const key = service.buildSourceKey(videoId, 'tiny.mp4');

    const { uploadId } = await service.createMultipartUpload(key, 'video/mp4');
    expect(uploadId).toBeTruthy();

    // Each part must be >= 5MiB except the last per S3 spec.
    // For the integration test, use one single "last" part < 5MiB.
    const partBody = Buffer.alloc(1024 * 1024, 'x'); // 1MiB
    const partUrl = await service.presignUploadPart(key, uploadId, 1);

    const putRes = await fetch(partUrl, {
      method: 'PUT',
      body: partBody,
    });
    expect(putRes.ok).toBe(true);
    const etagRaw = putRes.headers.get('etag');
    expect(etagRaw).toBeTruthy();
    const etag = (etagRaw as string).replace(/"/g, '');

    await service.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag },
    ]);

    const head = await service.headObject(key);
    expect(head.size).toBe(partBody.length);

    await service.deleteObjectsByPrefix(service.buildVideoPrefix(videoId));
  });

  it('should presign GET with content disposition override', async () => {
    const videoId = randomUUID();
    const key = service.buildSourceKey(videoId, 'sample.txt');
    await service.putObject(key, Buffer.from('hello world'), 'text/plain');

    const url = await service.presignGet(key, {
      contentDisposition: `attachment; filename="pretty.txt"`,
      expiresIn: 300,
    });

    const res = await fetch(url);
    expect(res.ok).toBe(true);
    const disposition = res.headers.get('content-disposition');
    expect(disposition).toContain('attachment');
    expect(disposition).toContain('pretty.txt');
    expect(await res.text()).toBe('hello world');

    await service.deleteObjectsByPrefix(service.buildVideoPrefix(videoId));
  });

  it('should list in-progress multipart uploads and support abort', async () => {
    const videoId = randomUUID();
    const key = service.buildSourceKey(videoId, 'aborted.mp4');
    const { uploadId } = await service.createMultipartUpload(key, 'video/mp4');

    const inProgress = await service.listInProgressMultipartUploads();
    const found = inProgress.find(
      (u) => u.key === key && u.uploadId === uploadId,
    );
    expect(found).toBeDefined();

    await service.abortMultipartUpload(key, uploadId);

    const afterAbort = await service.listInProgressMultipartUploads();
    expect(
      afterAbort.find((u) => u.key === key && u.uploadId === uploadId),
    ).toBeUndefined();
  });

  it('should delete objects under a video prefix', async () => {
    const videoId = randomUUID();
    const sourceKey = service.buildSourceKey(videoId, 'del.mp4');
    const thumbKey = service.buildThumbnailKey(videoId);
    await service.putObject(sourceKey, Buffer.from('a'), 'video/mp4');
    await service.putObject(thumbKey, Buffer.from('b'), 'image/jpeg');

    await service.deleteObjectsByPrefix(service.buildVideoPrefix(videoId));

    // headObject should now fail (404-equivalent)
    await expect(service.headObject(sourceKey)).rejects.toBeDefined();
    await expect(service.headObject(thumbKey)).rejects.toBeDefined();
  });
});
