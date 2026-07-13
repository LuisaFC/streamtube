import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Job } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';
import { cleanAllTables } from '../test/create-test-data-source';
import { VideoProcessor } from './video.processor';
import { VIDEO_PROCESS_JOB_NAME } from '../queue/queue.types';

process.env.STORAGE_PUBLIC_ENDPOINT =
  process.env.STORAGE_INTERNAL_ENDPOINT ?? 'http://minio:9000';

const FIXTURE = path.resolve(__dirname, '../../test/fixtures/tiny.mp4');

describe('VideoProcessor (integration, real MinIO + FFmpeg + DB)', () => {
  let moduleRef: TestingModule;
  let processor: VideoProcessor;
  let dataSource: DataSource;
  let storage: StorageService;
  let userRepo: Repository<User>;
  let channelRepo: Repository<Channel>;
  let videoRepo: Repository<Video>;

  beforeAll(async () => {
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
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [VideoProcessor],
    }).compile();
    await moduleRef.init();

    processor = moduleRef.get(VideoProcessor);
    dataSource = moduleRef.get(DataSource);
    storage = moduleRef.get(StorageService);
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = moduleRef.get<Repository<Video>>(getRepositoryToken(Video));
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  async function seedVideo(): Promise<Video> {
    await cleanAllTables(dataSource);
    const user = await userRepo.save(
      userRepo.create({ email: `proc_${Date.now()}@e.com`, password: 'x' }),
    );
    const channel = await channelRepo.save(
      channelRepo.create({
        name: 'proc',
        nickname: `proc${Date.now()}`,
        user_id: user.id,
      }),
    );
    return videoRepo.save(
      videoRepo.create({
        public_id: `pv${Date.now().toString().slice(-9)}`,
        channel_id: channel.id,
        title: 'Fixture',
        status: 'uploaded',
        mime_type: 'video/mp4',
        size_bytes: '7352',
        source_key: '', // filled after upload
      }),
    );
  }

  async function makeFakeJob(
    videoId: string,
    attemptsMade = 0,
  ): Promise<Job<{ videoId: string }>> {
    return {
      id: 'test-job',
      name: VIDEO_PROCESS_JOB_NAME,
      data: { videoId },
      attemptsMade,
      opts: { attempts: 5 },
    } as unknown as Job<{ videoId: string }>;
  }

  it('processes an uploaded video: probes metadata, uploads thumbnail, transitions to ready', async () => {
    const video = await seedVideo();
    const sourceKey = storage.buildSourceKey(video.id, 'tiny.mp4');
    const buffer = fs.readFileSync(FIXTURE);
    await storage.putObject(sourceKey, buffer, 'video/mp4');

    await videoRepo.update(video.id, { source_key: sourceKey });

    const job = await makeFakeJob(video.id);
    await processor.process(job);

    const updated = await videoRepo.findOne({ where: { id: video.id } });
    expect(updated?.status).toBe('ready');
    expect(updated?.thumbnail_key).toBe(storage.buildThumbnailKey(video.id));
    expect(Number(updated?.duration_seconds)).toBeGreaterThan(0);
    expect(updated?.width).toBe(320);
    expect(updated?.height).toBe(240);
    expect(updated?.processed_at).toBeInstanceOf(Date);

    // Thumbnail should be retrievable from MinIO
    const thumbHead = await storage.headObject(
      storage.buildThumbnailKey(video.id),
    );
    expect(thumbHead.size).toBeGreaterThan(0);
    expect(thumbHead.contentType).toBe('image/jpeg');

    await storage.deleteObjectsByPrefix(storage.buildVideoPrefix(video.id));
  }, 30000);

  it('is idempotent: does not reprocess a video already in "ready"', async () => {
    const video = await seedVideo();
    await videoRepo.update(video.id, {
      status: 'ready',
      source_key: 'ignored',
      thumbnail_key: 'thumb',
    });

    const job = await makeFakeJob(video.id);
    await processor.process(job);

    const after = await videoRepo.findOne({ where: { id: video.id } });
    expect(after?.status).toBe('ready');
  });

  it('marks the video as failed after retries are exhausted via onFailed', async () => {
    const video = await seedVideo();

    const err = new Error('ffmpeg crashed');
    const job = {
      id: 'fj',
      name: VIDEO_PROCESS_JOB_NAME,
      data: { videoId: video.id },
      attemptsMade: 5,
      opts: { attempts: 5 },
    } as unknown as Job<{ videoId: string }>;

    await processor.onFailed(job, err);

    const updated = await videoRepo.findOne({ where: { id: video.id } });
    expect(updated?.status).toBe('failed');
    expect(updated?.error_message).toBe('ffmpeg crashed');
  });

  it('does not mark failed on intermediate retry attempts', async () => {
    const video = await seedVideo();
    await videoRepo.update(video.id, { status: 'processing' });

    const err = new Error('transient');
    const job = {
      id: 'fj2',
      name: VIDEO_PROCESS_JOB_NAME,
      data: { videoId: video.id },
      attemptsMade: 2,
      opts: { attempts: 5 },
    } as unknown as Job<{ videoId: string }>;

    await processor.onFailed(job, err);

    const updated = await videoRepo.findOne({ where: { id: video.id } });
    expect(updated?.status).toBe('processing');
    expect(updated?.error_message).toBeNull();
  });
});
