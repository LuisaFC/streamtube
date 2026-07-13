export interface VideoProcessJobData {
  videoId: string;
}

export interface OrphanCleanupJobData {
  triggeredAt: string;
}

export const VIDEO_PROCESS_JOB_NAME = 'process';
export const VIDEO_ORPHAN_CLEANUP_JOB_NAME = 'orphan-cleanup';
export const VIDEO_ORPHAN_CLEANUP_JOB_ID = 'orphan-cleanup';

// Queue names — kept as constants because `@InjectQueue(name)` requires a
// literal at decorator-application time. Environment overrides are handled
// at the BullMQ connection level, not by renaming the queues.
export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const VIDEO_CLEANUP_QUEUE = 'video-cleanup';
