import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import videosConfig from '../config/videos.config';
import { ChannelsService } from '../channels/channels.service';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideosService } from './videos.service';
import {
  ChannelNotFoundException,
  FileTooLargeException,
  InvalidMimeTypeException,
  UploadAlreadyCompletedException,
  VideoNotFoundException,
  VideoNotOwnedException,
  VideoNotReadyException,
} from './videos.exceptions';

function makeVideo(overrides: Partial<Video> = {}): Video {
  const v = new Video();
  v.id = 'vid-1';
  v.public_id = 'pub12345678';
  v.channel_id = 'ch-1';
  v.title = 'test';
  v.status = 'draft';
  v.source_key = 'videos/vid-1/source/f.mp4';
  v.thumbnail_key = null;
  v.mime_type = 'video/mp4';
  v.size_bytes = '1000';
  v.duration_seconds = null;
  v.width = null;
  v.height = null;
  v.upload_id = 'upload-abc';
  v.error_message = null;
  v.created_at = new Date();
  v.updated_at = new Date();
  v.processed_at = null;
  return Object.assign(v, overrides);
}

describe('VideosService (unit)', () => {
  const repoSave = jest.fn();
  const repoCreate = jest.fn((data) => ({ ...data }));
  const repoFindOne = jest.fn();
  const repoRemove = jest.fn();
  const repoUpdateBuilder = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const repo = {
    save: repoSave,
    create: repoCreate,
    findOne: repoFindOne,
    remove: repoRemove,
    createQueryBuilder: jest.fn(() => repoUpdateBuilder),
  } as unknown as import('typeorm').Repository<Video>;

  const storage = {
    buildSourceKey: jest
      .fn()
      .mockImplementation((id, filename) => `videos/${id}/source/${filename}`),
    createMultipartUpload: jest
      .fn()
      .mockResolvedValue({ uploadId: 'upload-xyz' }),
    presignUploadPart: jest.fn().mockResolvedValue('http://presigned/part'),
    completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
    abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
    headObject: jest
      .fn()
      .mockResolvedValue({ size: 2048, contentType: 'video/mp4' }),
    presignGet: jest.fn().mockResolvedValue('http://presigned/get'),
  } as unknown as StorageService;

  const channelsService = {
    findByUserId: jest.fn(),
  } as unknown as ChannelsService;

  const queue = {
    enqueueVideoProcessing: jest.fn().mockResolvedValue(undefined),
  } as unknown as VideoQueueService;

  const cfg = {
    maxSizeBytes: 10 * 1024 * 1024 * 1024,
    partSizeBytes: 8 * 1024 * 1024,
    maxParts: 10000,
    allowedMimeTypes: ['video/mp4', 'video/webm'],
    orphanUploadMaxAgeHours: 24,
  };

  let service: VideosService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: StorageService, useValue: storage },
        { provide: ChannelsService, useValue: channelsService },
        { provide: VideoQueueService, useValue: queue },
        { provide: videosConfig.KEY, useValue: cfg },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('createDraft', () => {
    it('rejects invalid mime type', async () => {
      await expect(
        service.createDraft({
          userId: 'user-1',
          title: 'x',
          filename: 'f.avi',
          mimeType: 'video/avi',
          sizeBytes: 100,
        }),
      ).rejects.toBeInstanceOf(InvalidMimeTypeException);
    });

    it('rejects oversize file', async () => {
      await expect(
        service.createDraft({
          userId: 'user-1',
          title: 'x',
          filename: 'f.mp4',
          mimeType: 'video/mp4',
          sizeBytes: cfg.maxSizeBytes + 1,
        }),
      ).rejects.toBeInstanceOf(FileTooLargeException);
    });

    it('rejects when user has no channel', async () => {
      (channelsService.findByUserId as jest.Mock).mockResolvedValueOnce(null);
      await expect(
        service.createDraft({
          userId: 'user-1',
          title: 'x',
          filename: 'f.mp4',
          mimeType: 'video/mp4',
          sizeBytes: 1000,
        }),
      ).rejects.toBeInstanceOf(ChannelNotFoundException);
    });

    it('persists a draft and initiates multipart', async () => {
      (channelsService.findByUserId as jest.Mock).mockResolvedValueOnce({
        id: 'ch-1',
      });
      const saved = makeVideo({ id: 'vid-new', source_key: '' });
      repoSave
        .mockResolvedValueOnce(saved) // initial persist
        .mockResolvedValueOnce({
          ...saved,
          source_key: 'videos/vid-new/source/f.mp4',
          upload_id: 'upload-xyz',
        });

      const result = await service.createDraft({
        userId: 'user-1',
        title: 'x',
        filename: 'f.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 8 * 1024 * 1024 * 3, // 3 parts
      });

      expect(result.videoId).toBe('vid-new');
      expect(result.publicId).toHaveLength(11);
      expect(result.uploadId).toBe('upload-xyz');
      expect(result.partSize).toBe(cfg.partSizeBytes);
      expect(result.partCount).toBe(3);
      expect(storage.createMultipartUpload).toHaveBeenCalled();
    });
  });

  describe('findOwnedById', () => {
    it('returns 404 when video missing', async () => {
      repoFindOne.mockResolvedValueOnce(null);
      await expect(service.findOwnedById('u1', 'vid-x')).rejects.toBeInstanceOf(
        VideoNotFoundException,
      );
    });

    it('returns 403 when caller does not own the channel', async () => {
      repoFindOne.mockResolvedValueOnce(
        makeVideo({ channel: { user_id: 'someone-else' } as any }),
      );
      await expect(service.findOwnedById('u1', 'vid-1')).rejects.toBeInstanceOf(
        VideoNotOwnedException,
      );
    });

    it('returns the video for the owner', async () => {
      const video = makeVideo({ channel: { user_id: 'u1' } as any });
      repoFindOne.mockResolvedValueOnce(video);
      const result = await service.findOwnedById('u1', 'vid-1');
      expect(result).toBe(video);
    });
  });

  describe('completeUpload', () => {
    it('rejects when status is not draft', async () => {
      repoFindOne.mockResolvedValueOnce(
        makeVideo({ status: 'uploaded', channel: { user_id: 'u1' } as any }),
      );
      await expect(
        service.completeUpload('u1', 'vid-1', [{ partNumber: 1, etag: 'e' }]),
      ).rejects.toBeInstanceOf(UploadAlreadyCompletedException);
    });

    it('completes multipart, updates size, and enqueues job', async () => {
      const video = makeVideo({ channel: { user_id: 'u1' } as any });
      repoFindOne.mockResolvedValueOnce(video);
      repoSave.mockResolvedValueOnce({ ...video, status: 'uploaded' });

      const result = await service.completeUpload('u1', 'vid-1', [
        { partNumber: 1, etag: 'etag-1' },
      ]);

      expect(storage.completeMultipartUpload).toHaveBeenCalledWith(
        video.source_key,
        'upload-abc',
        [{ partNumber: 1, etag: 'etag-1' }],
      );
      expect(queue.enqueueVideoProcessing).toHaveBeenCalledWith('vid-1');
      expect(result.status).toBe('uploaded');
    });
  });

  describe('abortUpload', () => {
    it('aborts multipart and removes the video', async () => {
      const video = makeVideo({ channel: { user_id: 'u1' } as any });
      repoFindOne.mockResolvedValueOnce(video);

      await service.abortUpload('u1', 'vid-1');

      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        video.source_key,
        'upload-abc',
      );
      expect(repoRemove).toHaveBeenCalledWith(video);
    });

    it('rejects when video is not draft', async () => {
      repoFindOne.mockResolvedValueOnce(
        makeVideo({ status: 'ready', channel: { user_id: 'u1' } as any }),
      );
      await expect(service.abortUpload('u1', 'vid-1')).rejects.toBeInstanceOf(
        UploadAlreadyCompletedException,
      );
    });
  });

  describe('buildPlaybackPayload', () => {
    it('rejects a non-ready video', async () => {
      await expect(
        service.buildPlaybackPayload(makeVideo({ status: 'processing' })),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
    });

    it('returns a playback payload with presigned URLs for a ready video', async () => {
      const video = makeVideo({
        status: 'ready',
        duration_seconds: '12.500',
        width: 640,
        height: 360,
        thumbnail_key: 'videos/vid-1/thumbnail.jpg',
      });

      const payload = await service.buildPlaybackPayload(video);

      expect(payload.playbackUrl).toBe('http://presigned/get');
      expect(payload.thumbnailUrl).toBe('http://presigned/get');
      expect(payload.durationSeconds).toBe(12.5);
      expect(payload.width).toBe(640);
    });
  });

  describe('buildDownloadUrl', () => {
    it('rejects a non-ready video', async () => {
      await expect(
        service.buildDownloadUrl(makeVideo({ status: 'processing' })),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
    });

    it('builds a presigned URL with attachment disposition and sanitized filename', async () => {
      const video = makeVideo({
        status: 'ready',
        title: 'Hello, World / <weird>',
      });

      await service.buildDownloadUrl(video);

      expect(storage.presignGet).toHaveBeenCalledWith(
        video.source_key,
        expect.objectContaining({
          contentDisposition: expect.stringContaining('attachment'),
          contentType: 'video/mp4',
        }),
      );
      const args = (storage.presignGet as jest.Mock).mock.calls[0][1];
      expect(args.contentDisposition).toContain('.mp4');
      expect(args.contentDisposition).not.toContain('/');
      expect(args.contentDisposition).not.toContain('<');
    });
  });
});
