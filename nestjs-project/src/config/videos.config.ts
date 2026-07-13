import { registerAs } from '@nestjs/config';

const DEFAULT_ALLOWED_MIME_TYPES =
  'video/mp4,video/webm,video/quicktime,video/x-matroska';

export default registerAs('videos', () => ({
  maxSizeBytes: parseInt(
    process.env.VIDEO_MAX_SIZE_BYTES || `${10 * 1024 * 1024 * 1024}`,
    10,
  ),
  partSizeBytes: parseInt(
    process.env.VIDEO_PART_SIZE_BYTES || `${8 * 1024 * 1024}`,
    10,
  ),
  maxParts: parseInt(process.env.VIDEO_MAX_PARTS || '10000', 10),
  allowedMimeTypes: (
    process.env.VIDEO_ALLOWED_MIME_TYPES || DEFAULT_ALLOWED_MIME_TYPES
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  orphanUploadMaxAgeHours: parseInt(
    process.env.VIDEO_ORPHAN_UPLOAD_MAX_AGE_HOURS || '24',
    10,
  ),
}));
