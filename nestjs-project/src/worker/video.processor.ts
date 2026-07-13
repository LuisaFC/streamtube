import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import ffmpeg from 'fluent-ffmpeg';
import { promises as fs, createWriteStream } from 'node:fs';
import * as path from 'node:path';
import { Repository } from 'typeorm';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream';
import {
  VIDEO_PROCESSING_QUEUE,
  VIDEO_PROCESS_JOB_NAME,
  VideoProcessJobData,
} from '../queue/queue.types';
import { StorageService } from '../storage/storage.service';
import { Video } from '../videos/entities/video.entity';

const pipelineAsync = promisify(pipeline);
const TMP_ROOT = '/tmp/streamtube-worker';

interface FfprobeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string | number;
}

interface FfprobeFormat {
  duration?: string | number;
}

interface FfprobeMetadata {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessJobData>): Promise<void> {
    if (job.name !== VIDEO_PROCESS_JOB_NAME) {
      this.logger.warn(`Unknown job name '${job.name}' — skipping`);
      return;
    }

    const { videoId } = job.data;
    this.logger.log(
      `Processing video ${videoId} (attempt ${job.attemptsMade + 1})`,
    );

    const video = await this.videoRepository.findOne({
      where: { id: videoId },
    });
    if (!video) {
      this.logger.warn(`Video ${videoId} not found — skipping`);
      return;
    }
    if (video.status !== 'uploaded') {
      this.logger.log(
        `Video ${videoId} not in 'uploaded' state (current: ${video.status}) — skipping`,
      );
      return;
    }

    // Atomic transition uploaded -> processing (single-flight guard)
    const startResult = await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({ status: 'processing' })
      .where('id = :id AND status = :from', {
        id: videoId,
        from: 'uploaded',
      })
      .execute();
    if ((startResult.affected ?? 0) === 0) {
      this.logger.log(`Video ${videoId} already picked up by another worker`);
      return;
    }

    const workDir = path.join(TMP_ROOT, videoId);
    await fs.mkdir(workDir, { recursive: true });
    const ext = path.extname(video.source_key) || '.bin';
    const sourcePath = path.join(workDir, `source${ext}`);
    const thumbPath = path.join(workDir, 'thumbnail.jpg');

    try {
      await this.downloadSource(video.source_key, sourcePath);

      const metadata = await this.ffprobeAsync(sourcePath);
      const videoStream = (metadata.streams ?? []).find(
        (s) => s.codec_type === 'video',
      );
      const durationRaw =
        metadata.format?.duration ?? videoStream?.duration ?? '0';
      const duration = Number(durationRaw);
      const width = videoStream?.width ?? null;
      const height = videoStream?.height ?? null;
      const seek = Number.isFinite(duration) && duration > 0 ? duration / 2 : 0;

      await this.extractThumbnail(sourcePath, thumbPath, seek);

      const thumbKey = this.storageService.buildThumbnailKey(video.id);
      const thumbBuffer = await fs.readFile(thumbPath);
      await this.storageService.putObject(thumbKey, thumbBuffer, 'image/jpeg');

      await this.videoRepository
        .createQueryBuilder()
        .update(Video)
        .set({
          status: 'ready',
          thumbnail_key: thumbKey,
          duration_seconds: Number.isFinite(duration)
            ? duration.toFixed(3)
            : null,
          width,
          height,
          processed_at: new Date(),
          error_message: null,
        })
        .where('id = :id', { id: video.id })
        .execute();

      this.logger.log(
        `Video ${videoId} processed successfully (duration=${duration}s, ${width}x${height})`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Error processing video ${videoId}: ${message}`);
      // Reset back to uploaded so BullMQ retries pick it up
      await this.videoRepository
        .createQueryBuilder()
        .update(Video)
        .set({ status: 'uploaded' })
        .where('id = :id', { id: videoId })
        .execute();
      throw err;
    } finally {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<VideoProcessJobData>, err: Error): Promise<void> {
    const maxAttempts = job.opts?.attempts ?? 1;
    if (job.attemptsMade >= maxAttempts) {
      this.logger.error(
        `Video ${job.data.videoId} failed after ${job.attemptsMade} attempts: ${err.message}`,
      );
      await this.videoRepository
        .createQueryBuilder()
        .update(Video)
        .set({
          status: 'failed',
          error_message: err.message,
        })
        .where('id = :id', { id: job.data.videoId })
        .execute();
    }
  }

  private async downloadSource(key: string, destPath: string): Promise<void> {
    const stream = await this.storageService.getObjectStream(key);
    const out = createWriteStream(destPath);
    await pipelineAsync(stream, out);
  }

  private ffprobeAsync(filePath: string): Promise<FfprobeMetadata> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err: Error | null, data: FfprobeMetadata) => {
        if (err) return reject(err);
        resolve(data);
      });
    });
  }

  private extractThumbnail(
    sourcePath: string,
    thumbPath: string,
    seekSeconds: number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      ffmpeg(sourcePath)
        .seekInput(seekSeconds)
        .frames(1)
        .outputOptions(['-q:v', '2'])
        .size('640x?')
        .on('error', reject)
        .on('end', () => resolve())
        .save(thumbPath);
    });
  }
}
