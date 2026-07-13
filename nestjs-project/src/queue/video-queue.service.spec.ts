import { Test } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import queueConfig from '../config/queue.config';
import { VideoQueueService } from './video-queue.service';
import {
  VIDEO_CLEANUP_QUEUE,
  VIDEO_ORPHAN_CLEANUP_JOB_ID,
  VIDEO_ORPHAN_CLEANUP_JOB_NAME,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESS_JOB_NAME,
} from './queue.types';

describe('VideoQueueService (unit)', () => {
  let service: VideoQueueService;
  const processingAdd = jest.fn().mockResolvedValue({});
  const cleanupAdd = jest.fn().mockResolvedValue({});

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        VideoQueueService,
        {
          provide: queueConfig.KEY,
          useValue: {
            jobAttempts: 5,
            jobBackoffMs: 5000,
            videoProcessingQueue: VIDEO_PROCESSING_QUEUE,
            videoCleanupQueue: VIDEO_CLEANUP_QUEUE,
          },
        },
        {
          provide: getQueueToken(VIDEO_PROCESSING_QUEUE),
          useValue: { add: processingAdd },
        },
        {
          provide: getQueueToken(VIDEO_CLEANUP_QUEUE),
          useValue: { add: cleanupAdd },
        },
      ],
    }).compile();

    service = module.get(VideoQueueService);
  });

  beforeEach(() => {
    processingAdd.mockClear();
    cleanupAdd.mockClear();
  });

  it('should enqueue video processing with attempts and exponential backoff', async () => {
    await service.enqueueVideoProcessing('vid-1');

    expect(processingAdd).toHaveBeenCalledWith(
      VIDEO_PROCESS_JOB_NAME,
      { videoId: 'vid-1' },
      expect.objectContaining({
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnFail: false,
      }),
    );
  });

  it('should enqueue orphan cleanup as repeatable with a stable jobId', async () => {
    await service.enqueueOrphanCleanup();

    expect(cleanupAdd).toHaveBeenCalledWith(
      VIDEO_ORPHAN_CLEANUP_JOB_NAME,
      expect.objectContaining({ triggeredAt: expect.any(String) }),
      expect.objectContaining({
        jobId: VIDEO_ORPHAN_CLEANUP_JOB_ID,
        repeat: expect.objectContaining({ every: expect.any(Number) }),
      }),
    );
  });
});
