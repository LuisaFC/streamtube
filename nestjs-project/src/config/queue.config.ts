import { registerAs } from '@nestjs/config';

export default registerAs('queue', () => ({
  redisHost: process.env.REDIS_HOST || 'redis',
  redisPort: parseInt(process.env.REDIS_PORT || '6379', 10),
  redisPassword: process.env.REDIS_PASSWORD || undefined,
  videoProcessingQueue:
    process.env.QUEUE_VIDEO_PROCESSING || 'video-processing',
  videoCleanupQueue: process.env.QUEUE_VIDEO_CLEANUP || 'video-cleanup',
  jobAttempts: parseInt(process.env.QUEUE_JOB_ATTEMPTS || '5', 10),
  jobBackoffMs: parseInt(process.env.QUEUE_JOB_BACKOFF_MS || '5000', 10),
}));
