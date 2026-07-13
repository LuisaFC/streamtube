import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { getRepositoryToken } from '@nestjs/typeorm';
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
import { CleanupProcessor } from './cleanup.processor';
import {
  VIDEO_CLEANUP_QUEUE,
  VIDEO_ORPHAN_CLEANUP_JOB_NAME,
} from '../queue/queue.types';

// Force very small orphan window so recently-created uploads are eligible for cleanup.
process.env.VIDEO_ORPHAN_UPLOAD_MAX_AGE_HOURS = '0';
process.env.STORAGE_PUBLIC_ENDPOINT =
  process.env.STORAGE_INTERNAL_ENDPOINT ?? 'http://minio:9000';

describe('CleanupProcessor (integration, real MinIO + DB)', () => {
  let moduleRef: TestingModule;
  let processor: CleanupProcessor;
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
      providers: [CleanupProcessor],
    }).compile();
    await moduleRef.init();

    processor = moduleRef.get(CleanupProcessor);
    dataSource = moduleRef.get(DataSource);
    storage = moduleRef.get(StorageService);
    userRepo = dataSource.getRepository(User);
    channelRepo = dataSource.getRepository(Channel);
    videoRepo = moduleRef.get<Repository<Video>>(getRepositoryToken(Video));
  });

  afterAll(async () => {
    await moduleRef.close();
  });

  async function seedChannel(): Promise<Channel> {
    const user = await userRepo.save(
      userRepo.create({ email: `cln_${Date.now()}@e.com`, password: 'x' }),
    );
    return channelRepo.save(
      channelRepo.create({
        name: 'cln',
        nickname: `cln${Date.now()}`,
        user_id: user.id,
      }),
    );
  }

  it('aborts orphan multipart uploads and deletes stale draft videos', async () => {
    await cleanAllTables(dataSource);
    const channel = await seedChannel();

    const draft = await videoRepo.save(
      videoRepo.create({
        public_id: `cn${Date.now().toString().slice(-9)}`,
        channel_id: channel.id,
        title: 'stale',
        status: 'draft',
        mime_type: 'video/mp4',
        size_bytes: '100',
        source_key: 'videos/stale/source/file.mp4',
        upload_id: null,
      }),
    );

    const orphanKey = storage.buildSourceKey(draft.id, 'file.mp4');
    const { uploadId } = await storage.createMultipartUpload(
      orphanKey,
      'video/mp4',
    );
    await videoRepo.update(draft.id, { upload_id: uploadId });

    // Sanity check: MinIO reports the pending multipart upload.
    const before = await storage.listInProgressMultipartUploads();
    expect(before.some((u) => u.uploadId === uploadId)).toBe(true);

    const job = {
      id: 'cleanup',
      name: VIDEO_ORPHAN_CLEANUP_JOB_NAME,
      queueName: VIDEO_CLEANUP_QUEUE,
      data: {},
      attemptsMade: 0,
      opts: {},
    } as unknown as Job;

    await processor.process(job);

    const after = await storage.listInProgressMultipartUploads();
    expect(after.some((u) => u.uploadId === uploadId)).toBe(false);

    const stillThere = await videoRepo.findOne({ where: { id: draft.id } });
    expect(stillThere).toBeNull();
  }, 30000);

  it('does not remove non-draft videos even if old', async () => {
    await cleanAllTables(dataSource);
    const channel = await seedChannel();

    const uploaded = await videoRepo.save(
      videoRepo.create({
        public_id: `cn${(Date.now() + 1).toString().slice(-9)}`,
        channel_id: channel.id,
        title: 'kept',
        status: 'uploaded',
        mime_type: 'video/mp4',
        size_bytes: '100',
        source_key: 'videos/kept/source/file.mp4',
      }),
    );

    const job = {
      id: 'cleanup2',
      name: VIDEO_ORPHAN_CLEANUP_JOB_NAME,
      queueName: VIDEO_CLEANUP_QUEUE,
      data: {},
      attemptsMade: 0,
      opts: {},
    } as unknown as Job;

    await processor.process(job);

    const after = await videoRepo.findOne({ where: { id: uploaded.id } });
    expect(after).not.toBeNull();
    expect(after?.status).toBe('uploaded');
  });
});
