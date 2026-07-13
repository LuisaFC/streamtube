import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  OrphanCleanupJobData,
  VIDEO_CLEANUP_QUEUE,
  VIDEO_ORPHAN_CLEANUP_JOB_ID,
  VIDEO_ORPHAN_CLEANUP_JOB_NAME,
} from '../queue/queue.types';

const ORPHAN_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Registers the repeatable orphan-cleanup job when the worker boots.
 * BullMQ dedupes by jobId, so registering on every start is safe.
 */
@Injectable()
export class WorkerBootstrapService implements OnModuleInit {
  private readonly logger = new Logger(WorkerBootstrapService.name);

  constructor(
    @InjectQueue(VIDEO_CLEANUP_QUEUE)
    private readonly cleanupQueue: Queue<OrphanCleanupJobData>,
  ) {}

  async onModuleInit(): Promise<void> {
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
    this.logger.log(
      `Scheduled recurring orphan-cleanup job (every ${ORPHAN_CLEANUP_INTERVAL_MS}ms)`,
    );
  }
}
