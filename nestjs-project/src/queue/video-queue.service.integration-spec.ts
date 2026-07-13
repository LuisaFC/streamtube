import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import queueConfig from '../config/queue.config';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';
import { VIDEO_CLEANUP_QUEUE, VIDEO_PROCESSING_QUEUE } from './queue.types';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

describe('VideoQueueService (integration, real Redis)', () => {
  let moduleRef: TestingModule;
  let service: VideoQueueService;
  let processingQueue: Queue;
  let cleanupQueue: Queue;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig],
          ignoreEnvFile: true,
        }),
        QueueModule,
      ],
    }).compile();
    await moduleRef.init();

    service = moduleRef.get(VideoQueueService);
    processingQueue = moduleRef.get<Queue>(
      getQueueToken(VIDEO_PROCESSING_QUEUE),
    );
    cleanupQueue = moduleRef.get<Queue>(getQueueToken(VIDEO_CLEANUP_QUEUE));

    await processingQueue.obliterate({ force: true });
    await cleanupQueue.obliterate({ force: true });
  });

  afterAll(async () => {
    await processingQueue.obliterate({ force: true });
    await cleanupQueue.obliterate({ force: true });
    await processingQueue.close();
    await cleanupQueue.close();
    await moduleRef.close();
  });

  it('should place a real job on the processing queue', async () => {
    await service.enqueueVideoProcessing('int-vid-1');

    // The worker container may consume the job before we inspect the queue,
    // so look across every reachable state.
    const jobs = await processingQueue.getJobs([
      'waiting',
      'delayed',
      'active',
      'completed',
      'failed',
    ]);
    expect(jobs.some((j) => j.data.videoId === 'int-vid-1')).toBe(true);
  });

  it('should register a repeatable orphan-cleanup job (idempotent)', async () => {
    await service.enqueueOrphanCleanup();
    await service.enqueueOrphanCleanup();

    const repeatable = await cleanupQueue.getRepeatableJobs();
    const cleanups = repeatable.filter((j) =>
      j.name.includes('orphan-cleanup'),
    );
    expect(cleanups.length).toBe(1);
  });
});
