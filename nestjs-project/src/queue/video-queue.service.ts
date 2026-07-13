import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import queueConfig from '../config/queue.config';
import {
  OrphanCleanupJobData,
  VIDEO_CLEANUP_QUEUE,
  VIDEO_ORPHAN_CLEANUP_JOB_ID,
  VIDEO_ORPHAN_CLEANUP_JOB_NAME,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESS_JOB_NAME,
  VideoProcessJobData,
} from './queue.types';

const ORPHAN_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

@Injectable()
export class VideoQueueService {
  private readonly logger = new Logger(VideoQueueService.name);

  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly processingQueue: Queue<VideoProcessJobData>,
    @InjectQueue(VIDEO_CLEANUP_QUEUE)
    private readonly cleanupQueue: Queue<OrphanCleanupJobData>,
    @Inject(queueConfig.KEY)
    private readonly cfg: ConfigType<typeof queueConfig>,
  ) {}

  async enqueueVideoProcessing(videoId: string): Promise<void> {
    await this.processingQueue.add(
      VIDEO_PROCESS_JOB_NAME,
      { videoId },
      {
        attempts: this.cfg.jobAttempts,
        backoff: { type: 'exponential', delay: this.cfg.jobBackoffMs },
        removeOnComplete: 1000,
        removeOnFail: false,
      },
    );
    this.logger.log(`Enqueued video processing job for videoId=${videoId}`);
  }

  async enqueueOrphanCleanup(): Promise<void> {
    await this.cleanupQueue.add(
      VIDEO_ORPHAN_CLEANUP_JOB_NAME,
      { triggeredAt: new Date().toISOString() },
      {
        jobId: VIDEO_ORPHAN_CLEANUP_JOB_ID,
        repeat: { every: ORPHAN_CLEANUP_INTERVAL_MS },
        removeOnComplete: 10,
        removeOnFail: 10,
      },
    );
  }
}
