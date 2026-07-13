import { Inject, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import { LessThan, Repository } from 'typeorm';
import videosConfig from '../config/videos.config';
import {
  OrphanCleanupJobData,
  VIDEO_CLEANUP_QUEUE,
} from '../queue/queue.types';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';

@Processor(VIDEO_CLEANUP_QUEUE)
export class CleanupProcessor extends WorkerHost {
  private readonly logger = new Logger(CleanupProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    @Inject(videosConfig.KEY)
    private readonly cfg: ConfigType<typeof videosConfig>,
  ) {
    super();
  }

  async process(job: Job<OrphanCleanupJobData>): Promise<void> {
    this.logger.log(`Running orphan cleanup (jobId=${String(job.id)})`);
    const cutoff = new Date(
      Date.now() - this.cfg.orphanUploadMaxAgeHours * 60 * 60 * 1000,
    );
    let abortedUploads = 0;
    let deletedRows = 0;

    const inProgress =
      await this.storageService.listInProgressMultipartUploads();
    for (const upload of inProgress) {
      if (upload.initiated < cutoff) {
        try {
          await this.storageService.abortMultipartUpload(
            upload.key,
            upload.uploadId,
          );
          abortedUploads += 1;
        } catch (err) {
          this.logger.warn(
            `Failed to abort orphan multipart ${upload.uploadId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    const staleDrafts = await this.videoRepository.find({
      where: { status: 'draft', created_at: LessThan(cutoff) },
    });
    if (staleDrafts.length > 0) {
      await this.videoRepository.remove(staleDrafts);
      deletedRows = staleDrafts.length;
    }

    this.logger.log(
      `Cleanup done — aborted=${abortedUploads}, deletedRows=${deletedRows}`,
    );
  }
}
