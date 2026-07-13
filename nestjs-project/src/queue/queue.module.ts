import { Module } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import queueConfig from '../config/queue.config';
import { VideoQueueService } from './video-queue.service';
import { VIDEO_CLEANUP_QUEUE, VIDEO_PROCESSING_QUEUE } from './queue.types';

@Module({
  imports: [
    BullModule.forRootAsync({
      imports: [ConfigModule],
      inject: [queueConfig.KEY],
      useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
        connection: {
          host: cfg.redisHost,
          port: cfg.redisPort,
          password: cfg.redisPassword,
        },
      }),
    }),
    BullModule.registerQueue(
      { name: VIDEO_PROCESSING_QUEUE },
      { name: VIDEO_CLEANUP_QUEUE },
    ),
  ],
  providers: [VideoQueueService],
  exports: [VideoQueueService, BullModule],
})
export class QueueModule {}
