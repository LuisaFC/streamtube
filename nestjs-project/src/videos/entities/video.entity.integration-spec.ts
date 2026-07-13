import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    counter += 1;
    const user = await userRepository.save(
      userRepository.create({
        email: `v_user_${counter}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${counter}`,
        nickname: `vchan${counter}`,
        user_id: user.id,
      }),
    );
  }

  it('should persist a video with default status draft and generated id', async () => {
    const channel = await createChannel();

    const video = await videoRepository.save(
      videoRepository.create({
        public_id: 'abc12345678',
        channel_id: channel.id,
        title: 'My video',
        source_key: `videos/abc/source/file.mp4`,
        mime_type: 'video/mp4',
        size_bytes: '1000000',
      }),
    );

    expect(video.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(video.status).toBe('draft');
    expect(video.thumbnail_key).toBeNull();
    expect(video.duration_seconds).toBeNull();
    expect(video.created_at).toBeInstanceOf(Date);
    expect(video.processed_at).toBeNull();
  });

  it('should enforce unique public_id constraint', async () => {
    const channel = await createChannel();

    await videoRepository.save(
      videoRepository.create({
        public_id: 'dupe1234567',
        channel_id: channel.id,
        title: 'V1',
        source_key: 'key1',
        mime_type: 'video/mp4',
        size_bytes: '100',
      }),
    );

    await expect(
      videoRepository.save(
        videoRepository.create({
          public_id: 'dupe1234567',
          channel_id: channel.id,
          title: 'V2',
          source_key: 'key2',
          mime_type: 'video/mp4',
          size_bytes: '100',
        }),
      ),
    ).rejects.toThrow();
  });

  it('should enforce FK on channel_id', async () => {
    await expect(
      videoRepository.save(
        videoRepository.create({
          public_id: 'nofk1234567',
          channel_id: '00000000-0000-0000-0000-000000000000',
          title: 'Orphan',
          source_key: 'key',
          mime_type: 'video/mp4',
          size_bytes: '100',
        }),
      ),
    ).rejects.toThrow();
  });

  it('should reject invalid status enum values', async () => {
    const channel = await createChannel();

    await expect(
      dataSource.query(
        `INSERT INTO videos (public_id, channel_id, title, status, source_key, mime_type, size_bytes)
         VALUES ('badstatus01', $1, 't', 'invalid', 'k', 'video/mp4', 100)`,
        [channel.id],
      ),
    ).rejects.toThrow();
  });

  it('should accept all valid statuses', async () => {
    const channel = await createChannel();
    const statuses = [
      'draft',
      'uploaded',
      'processing',
      'ready',
      'failed',
    ] as const;

    for (const [i, status] of statuses.entries()) {
      const v = await videoRepository.save(
        videoRepository.create({
          public_id: `valid${String(i).padStart(6, '0')}`,
          channel_id: channel.id,
          title: `V-${status}`,
          status,
          source_key: `k-${status}`,
          mime_type: 'video/mp4',
          size_bytes: '100',
        }),
      );
      expect(v.status).toBe(status);
    }
  });

  it('should load the channel via the ManyToOne relation', async () => {
    const channel = await createChannel();

    await videoRepository.save(
      videoRepository.create({
        public_id: 'rel12345678',
        channel_id: channel.id,
        title: 'Rel',
        source_key: 'k',
        mime_type: 'video/mp4',
        size_bytes: '100',
      }),
    );

    const loaded = await videoRepository.findOne({
      where: { public_id: 'rel12345678' },
      relations: ['channel'],
    });

    expect(loaded?.channel.id).toBe(channel.id);
  });

  it('should preserve numeric precision for duration_seconds', async () => {
    const channel = await createChannel();

    const video = await videoRepository.save(
      videoRepository.create({
        public_id: 'dur12345678',
        channel_id: channel.id,
        title: 'Duration',
        source_key: 'k',
        mime_type: 'video/mp4',
        size_bytes: '100',
        duration_seconds: '123.456',
      }),
    );

    const loaded = await videoRepository.findOne({
      where: { id: video.id },
    });
    expect(loaded?.duration_seconds).toBe('123.456');
  });
});
