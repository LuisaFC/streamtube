import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { nanoid } from 'nanoid';
import { Repository } from 'typeorm';
import videosConfig from '../config/videos.config';
import { ChannelsService } from '../channels/channels.service';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService, UploadedPart } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import {
  ChannelNotFoundException,
  FileTooLargeException,
  InvalidMimeTypeException,
  TooManyPartsException,
  UploadAlreadyCompletedException,
  VideoInvalidTransitionException,
  VideoNotFoundException,
  VideoNotOwnedException,
  VideoNotReadyException,
} from './videos.exceptions';

const PUBLIC_ID_MAX_ATTEMPTS = 5;
const PUBLIC_ID_LENGTH = 11;
const PG_UNIQUE_VIOLATION = '23505';

export interface VideoDraftResponse {
  videoId: string;
  publicId: string;
  uploadId: string;
  key: string;
  partSize: number;
  partCount: number;
}

export interface PresignedPart {
  partNumber: number;
  url: string;
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly channelsService: ChannelsService,
    private readonly videoQueueService: VideoQueueService,
    @Inject(videosConfig.KEY)
    private readonly cfg: ConfigType<typeof videosConfig>,
  ) {}

  async createDraft(params: {
    userId: string;
    title: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }): Promise<VideoDraftResponse> {
    if (!this.cfg.allowedMimeTypes.includes(params.mimeType)) {
      throw new InvalidMimeTypeException(
        params.mimeType,
        this.cfg.allowedMimeTypes,
      );
    }

    if (params.sizeBytes > this.cfg.maxSizeBytes) {
      throw new FileTooLargeException(params.sizeBytes, this.cfg.maxSizeBytes);
    }

    const partSize = this.cfg.partSizeBytes;
    const partCount = Math.max(1, Math.ceil(params.sizeBytes / partSize));
    if (partCount > this.cfg.maxParts) {
      throw new TooManyPartsException(partCount, this.cfg.maxParts);
    }

    const channel = await this.channelsService.findByUserId(params.userId);
    if (!channel) {
      throw new ChannelNotFoundException();
    }

    const video = await this.persistDraftWithUniquePublicId(
      async (publicId) => {
        const draft = this.videoRepository.create({
          public_id: publicId,
          channel_id: channel.id,
          title: params.title,
          status: 'draft',
          mime_type: params.mimeType,
          size_bytes: String(params.sizeBytes),
          source_key: '',
          upload_id: null,
        });
        return this.videoRepository.save(draft);
      },
    );

    const sourceKey = this.storageService.buildSourceKey(
      video.id,
      params.filename,
    );
    const { uploadId } = await this.storageService.createMultipartUpload(
      sourceKey,
      params.mimeType,
    );

    video.source_key = sourceKey;
    video.upload_id = uploadId;
    await this.videoRepository.save(video);

    return {
      videoId: video.id,
      publicId: video.public_id,
      uploadId,
      key: sourceKey,
      partSize,
      partCount,
    };
  }

  private async persistDraftWithUniquePublicId(
    persist: (publicId: string) => Promise<Video>,
  ): Promise<Video> {
    for (let attempt = 0; attempt < PUBLIC_ID_MAX_ATTEMPTS; attempt++) {
      const candidate = nanoid(PUBLIC_ID_LENGTH);
      try {
        return await persist(candidate);
      } catch (err) {
        if (!isUniqueViolationOnPublicId(err)) {
          throw err;
        }
        this.logger.warn(
          `public_id collision on attempt ${attempt + 1}, retrying`,
        );
      }
    }
    throw new Error(
      `Could not allocate unique public_id after ${PUBLIC_ID_MAX_ATTEMPTS} attempts`,
    );
  }

  async findOwnedById(userId: string, videoId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
      relations: ['channel'],
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (!video.channel || video.channel.user_id !== userId) {
      throw new VideoNotOwnedException();
    }
    return video;
  }

  async presignParts(
    userId: string,
    videoId: string,
    count: number,
    startPart = 1,
  ): Promise<PresignedPart[]> {
    if (startPart + count - 1 > this.cfg.maxParts) {
      throw new TooManyPartsException(startPart + count - 1, this.cfg.maxParts);
    }
    const video = await this.findOwnedById(userId, videoId);
    if (video.status !== 'draft' || !video.upload_id) {
      throw new UploadAlreadyCompletedException();
    }

    const urls: PresignedPart[] = [];
    for (let i = 0; i < count; i++) {
      const partNumber = startPart + i;
      const url = await this.storageService.presignUploadPart(
        video.source_key,
        video.upload_id,
        partNumber,
      );
      urls.push({ partNumber, url });
    }
    return urls;
  }

  async completeUpload(
    userId: string,
    videoId: string,
    parts: UploadedPart[],
  ): Promise<Video> {
    const video = await this.findOwnedById(userId, videoId);
    if (video.status !== 'draft' || !video.upload_id) {
      throw new UploadAlreadyCompletedException();
    }

    await this.storageService.completeMultipartUpload(
      video.source_key,
      video.upload_id,
      parts,
    );

    const head = await this.storageService.headObject(video.source_key);

    video.size_bytes = String(head.size);
    video.upload_id = null;
    video.status = 'uploaded';
    const saved = await this.videoRepository.save(video);

    await this.videoQueueService.enqueueVideoProcessing(video.id);

    return saved;
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.findOwnedById(userId, videoId);
    if (video.status !== 'draft') {
      throw new UploadAlreadyCompletedException();
    }

    if (video.upload_id && video.source_key) {
      try {
        await this.storageService.abortMultipartUpload(
          video.source_key,
          video.upload_id,
        );
      } catch (err) {
        this.logger.warn(
          `abortMultipartUpload failed for video ${videoId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    await this.videoRepository.remove(video);
  }

  async findByPublicId(publicId: string): Promise<Video> {
    const video = await this.videoRepository.findOne({
      where: { public_id: publicId },
      relations: ['channel'],
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  async buildPlaybackPayload(video: Video): Promise<PlaybackPayload> {
    if (video.status !== 'ready') {
      throw new VideoNotReadyException(video.status);
    }

    const playbackUrl = await this.storageService.presignGet(video.source_key, {
      contentType: video.mime_type,
    });

    const thumbnailUrl = video.thumbnail_key
      ? await this.storageService.presignGet(video.thumbnail_key, {
          contentType: 'image/jpeg',
        })
      : null;

    return {
      id: video.id,
      publicId: video.public_id,
      title: video.title,
      channelId: video.channel_id,
      status: video.status,
      durationSeconds:
        video.duration_seconds === null ? null : Number(video.duration_seconds),
      width: video.width,
      height: video.height,
      playbackUrl,
      thumbnailUrl,
      mimeType: video.mime_type,
      sizeBytes: Number(video.size_bytes),
    };
  }

  async buildDownloadUrl(video: Video): Promise<string> {
    if (video.status !== 'ready') {
      throw new VideoNotReadyException(video.status);
    }
    const extension = mimeToExtension(video.mime_type);
    const filename = `${sanitizeTitle(video.title)}.${extension}`;
    return this.storageService.presignGet(video.source_key, {
      contentDisposition: `attachment; filename="${filename}"`,
      contentType: video.mime_type,
    });
  }

  async updateStatus(
    videoId: string,
    from: VideoStatus,
    to: VideoStatus,
    patch: Partial<Video> = {},
  ): Promise<boolean> {
    const result = await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({ status: to, ...patch })
      .where('id = :id AND status = :from', { id: videoId, from })
      .execute();

    if ((result.affected ?? 0) === 0) {
      const current = await this.videoRepository.findOne({
        where: { id: videoId },
      });
      if (current && current.status !== from) {
        throw new VideoInvalidTransitionException(current.status, to);
      }
    }
    return (result.affected ?? 0) > 0;
  }
}

export interface PlaybackPayload {
  id: string;
  publicId: string;
  title: string;
  channelId: string;
  status: VideoStatus;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  playbackUrl: string;
  thumbnailUrl: string | null;
  mimeType: string;
  sizeBytes: number;
}

function isUniqueViolationOnPublicId(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const anyErr = err as {
    code?: string;
    detail?: string;
    driverError?: { code?: string; detail?: string };
  };
  const code = anyErr.driverError?.code ?? anyErr.code;
  const detail = anyErr.driverError?.detail ?? anyErr.detail;
  return (
    code === PG_UNIQUE_VIOLATION &&
    typeof detail === 'string' &&
    detail.includes('public_id')
  );
}

function sanitizeTitle(title: string): string {
  const trimmed = title.trim();
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return cleaned.length > 0 ? cleaned : 'video';
}

const MIME_TO_EXT: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'video/x-matroska': 'mkv',
};

function mimeToExtension(mime: string): string {
  return MIME_TO_EXT[mime] ?? 'bin';
}
