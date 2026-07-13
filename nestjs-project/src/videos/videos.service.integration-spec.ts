import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { ChannelsModule } from '../channels/channels.module';
import { ChannelsService } from '../channels/channels.service';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import {
  VIDEO_PROCESSING_QUEUE,
  VIDEO_CLEANUP_QUEUE,
} from '../queue/queue.types';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';
import {
  ChannelNotFoundException,
  FileTooLargeException,
  InvalidMimeTypeException,
  UploadAlreadyCompletedException,
  VideoNotFoundException,
  VideoNotOwnedException,
} from './videos.exceptions';
import { DataSource } from 'typeorm';

describe('VideosService (integration)', () => {
  let moduleRef: TestingModule;
  let service: VideosService;
  let dataSource: DataSource;
  let channelsService: ChannelsService;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;
  let processingQueue: Queue;
  let cleanupQueue: Queue;

  const originalPublicEndpoint = process.env.STORAGE_PUBLIC_ENDPOINT;

  beforeAll(async () => {
    process.env.STORAGE_PUBLIC_ENDPOINT =
      process.env.STORAGE_INTERNAL_ENDPOINT ?? 'http://minio:9000';

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [databaseConfig, queueConfig, storageConfig, videosConfig],
          ignoreEnvFile: true,
        }),
        TypeOrmModule.forRootAsync({
          inject: [databaseConfig.KEY],
          useFactory: (dbCfg: any) => ({
            type: 'postgres',
            host: dbCfg.host,
            port: dbCfg.port,
            username: dbCfg.username,
            password: dbCfg.password,
            database: dbCfg.name,
            entities: [User, Channel, RefreshToken, VerificationToken, Video],
            synchronize: false,
          }),
        }),
        StorageModule,
        QueueModule,
        ChannelsModule,
        VideosModule,
      ],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(VideosService);
    dataSource = moduleRef.get(DataSource);
    channelsService = moduleRef.get(ChannelsService);
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = dataSource.getRepository(Video);
    processingQueue = moduleRef.get<Queue>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    cleanupQueue = moduleRef.get<Queue>(getQueueToken(VIDEO_CLEANUP_QUEUE));

    await processingQueue.obliterate({ force: true });
  });

  afterAll(async () => {
    await processingQueue.obliterate({ force: true });
    await cleanupQueue.obliterate({ force: true });
    await processingQueue.close();
    await cleanupQueue.close();
    await moduleRef.close();

    if (originalPublicEndpoint === undefined) {
      delete process.env.STORAGE_PUBLIC_ENDPOINT;
    } else {
      process.env.STORAGE_PUBLIC_ENDPOINT = originalPublicEndpoint;
    }
  });

  let counter = 0;
  async function createChannelForUser(): Promise<{
    userId: string;
    channelId: string;
  }> {
    counter += 1;
    const user = await userRepo.save(
      userRepo.create({
        email: `svc_${counter}@example.com`,
        password: 'hashed',
      }),
    );
    const channel = await channelsService.createChannel(user.id, user.email);
    return { userId: user.id, channelId: channel.id };
  }

  beforeEach(async () => {
    await processingQueue.obliterate({ force: true });
    await cleanAllTables(dataSource);
  });

  it('rejects create-draft when mime type is not allowed', async () => {
    const { userId } = await createChannelForUser();
    await expect(
      service.createDraft({
        userId,
        title: 't',
        filename: 'f.avi',
        mimeType: 'video/avi',
        sizeBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(InvalidMimeTypeException);
  });

  it('rejects create-draft when file exceeds the max size', async () => {
    const { userId } = await createChannelForUser();
    await expect(
      service.createDraft({
        userId,
        title: 't',
        filename: 'f.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 11 * 1024 * 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(FileTooLargeException);
  });

  it('rejects create-draft when the user has no channel', async () => {
    const orphanUser = await userRepo.save(
      userRepo.create({ email: 'orphan@example.com', password: 'x' }),
    );
    await expect(
      service.createDraft({
        userId: orphanUser.id,
        title: 't',
        filename: 'f.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(ChannelNotFoundException);
  });

  it('creates a draft, initiates multipart, and persists the row', async () => {
    const { userId, channelId } = await createChannelForUser();

    const draft = await service.createDraft({
      userId,
      title: 'My video',
      filename: 'sample.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 24 * 1024 * 1024, // 3 parts of 8 MiB
    });

    expect(draft.videoId).toMatch(/^[0-9a-f-]{36}$/);
    expect(draft.publicId).toHaveLength(11);
    expect(draft.uploadId).toBeTruthy();
    expect(draft.partCount).toBe(3);

    const persisted = await videoRepo.findOne({
      where: { id: draft.videoId },
    });
    expect(persisted?.channel_id).toBe(channelId);
    expect(persisted?.status).toBe('draft');
    expect(persisted?.upload_id).toBe(draft.uploadId);

    // cleanup: abort the multipart to keep MinIO clean
    await service.abortUpload(userId, draft.videoId);
  });

  it('enforces owner check on write endpoints', async () => {
    const { userId, channelId } = await createChannelForUser();
    const draft = await service.createDraft({
      userId,
      title: 'Video',
      filename: 'f.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 8 * 1024 * 1024,
    });

    // A different user, with their own channel
    const other = await createChannelForUser();
    await expect(
      service.findOwnedById(other.userId, draft.videoId),
    ).rejects.toBeInstanceOf(VideoNotOwnedException);

    await service.abortUpload(userId, draft.videoId);
  });

  it('completes a real multipart upload and enqueues the processing job', async () => {
    const { userId } = await createChannelForUser();

    const draft = await service.createDraft({
      userId,
      title: 'Complete flow',
      filename: 'tiny.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 1024,
    });

    // Upload 1 tiny part via presigned URL (real MinIO).
    const [presigned] = await service.presignParts(userId, draft.videoId, 1);
    const body = Buffer.from('a'.repeat(1024));
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      body,
    });
    expect(putRes.ok).toBe(true);
    const etag = (putRes.headers.get('etag') as string).replace(/"/g, '');

    const completed = await service.completeUpload(userId, draft.videoId, [
      { partNumber: 1, etag },
    ]);

    expect(completed.status).toBe('uploaded');
    expect(Number(completed.size_bytes)).toBe(1024);

    // The worker container may have already picked up and processed (or failed)
    // the job by the time we assert. Look across all reachable states.
    const jobs = await processingQueue.getJobs([
      'waiting',
      'delayed',
      'active',
      'completed',
      'failed',
    ]);
    expect(jobs.some((j) => j.data.videoId === draft.videoId)).toBe(true);
  });

  it('completeUpload throws UPLOAD_ALREADY_COMPLETED after being called twice', async () => {
    const { userId } = await createChannelForUser();

    const draft = await service.createDraft({
      userId,
      title: 't',
      filename: 't.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 512,
    });

    const [presigned] = await service.presignParts(userId, draft.videoId, 1);
    const putRes = await fetch(presigned.url, {
      method: 'PUT',
      body: Buffer.from('bb'),
    });
    const etag = (putRes.headers.get('etag') as string).replace(/"/g, '');

    await service.completeUpload(userId, draft.videoId, [
      { partNumber: 1, etag },
    ]);

    await expect(
      service.completeUpload(userId, draft.videoId, [{ partNumber: 1, etag }]),
    ).rejects.toBeInstanceOf(UploadAlreadyCompletedException);
  });

  it('findByPublicId returns 404 for missing public ids', async () => {
    await expect(service.findByPublicId('no-such-id_')).rejects.toBeInstanceOf(
      VideoNotFoundException,
    );
  });
});
