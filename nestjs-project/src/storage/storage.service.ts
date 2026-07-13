import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import storageConfig from '../config/storage.config';

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface PresignGetOptions {
  contentDisposition?: string;
  contentType?: string;
  expiresIn?: number;
}

export interface InProgressUpload {
  key: string;
  uploadId: string;
  initiated: Date;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly internalClient: S3Client;
  private readonly publicClient: S3Client;
  private readonly bucket: string;
  private readonly defaultTtlSeconds: number;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly cfg: ConfigType<typeof storageConfig>,
  ) {
    this.bucket = cfg.bucket;
    this.defaultTtlSeconds = cfg.presignTtlSeconds;

    const baseCredentials = {
      accessKeyId: cfg.accessKey,
      secretAccessKey: cfg.secretKey,
    };

    this.internalClient = new S3Client({
      region: cfg.region,
      endpoint: cfg.internalEndpoint,
      credentials: baseCredentials,
      forcePathStyle: cfg.forcePathStyle,
    });

    this.publicClient = new S3Client({
      region: cfg.region,
      endpoint: cfg.publicEndpoint,
      credentials: baseCredentials,
      forcePathStyle: cfg.forcePathStyle,
    });
  }

  buildSourceKey(videoId: string, filename: string): string {
    const safe = sanitizeFilename(filename);
    return `videos/${videoId}/source/${safe}`;
  }

  buildThumbnailKey(videoId: string): string {
    return `videos/${videoId}/thumbnail.jpg`;
  }

  buildVideoPrefix(videoId: string): string {
    return `videos/${videoId}/`;
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<{ uploadId: string }> {
    const out = await this.internalClient.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!out.UploadId) {
      throw new Error('MinIO/S3 did not return an UploadId');
    }
    return { uploadId: out.UploadId };
  }

  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresIn: number = this.defaultTtlSeconds,
  ): Promise<string> {
    const command = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
    });
    return getSignedUrl(this.publicClient, command, { expiresIn });
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ): Promise<void> {
    const sortedParts = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    await this.internalClient.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sortedParts.map((p) => ({
            ETag: p.etag,
            PartNumber: p.partNumber,
          })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.internalClient.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
      }),
    );
  }

  async presignGet(key: string, opts: PresignGetOptions = {}): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ResponseContentDisposition: opts.contentDisposition,
      ResponseContentType: opts.contentType,
    });
    return getSignedUrl(this.publicClient, command, {
      expiresIn: opts.expiresIn ?? this.defaultTtlSeconds,
    });
  }

  async headObject(
    key: string,
  ): Promise<{ size: number; contentType: string }> {
    const out = await this.internalClient.send(
      new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    return {
      size: Number(out.ContentLength ?? 0),
      contentType: out.ContentType ?? 'application/octet-stream',
    };
  }

  async getObjectStream(key: string): Promise<Readable> {
    const out = await this.internalClient.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!(out.Body instanceof Readable)) {
      throw new Error('S3 GetObject Body is not a Readable stream');
    }
    return out.Body;
  }

  async putObject(
    key: string,
    body: Buffer | Readable | Uint8Array,
    contentType: string,
  ): Promise<void> {
    await this.internalClient.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async deleteObjectsByPrefix(prefix: string): Promise<void> {
    let continuationToken: string | undefined;
    do {
      const list = await this.internalClient.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      const contents = list.Contents ?? [];
      if (contents.length > 0) {
        await this.internalClient.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: contents
                .filter((obj) => obj.Key !== undefined)
                .map((obj) => ({ Key: obj.Key as string })),
              Quiet: true,
            },
          }),
        );
      }

      continuationToken = list.IsTruncated
        ? list.NextContinuationToken
        : undefined;
    } while (continuationToken);
  }

  async listInProgressMultipartUploads(): Promise<InProgressUpload[]> {
    const uploads: InProgressUpload[] = [];
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;

    do {
      const out = await this.internalClient.send(
        new ListMultipartUploadsCommand({
          Bucket: this.bucket,
          KeyMarker: keyMarker,
          UploadIdMarker: uploadIdMarker,
        }),
      );

      for (const u of out.Uploads ?? []) {
        if (u.Key && u.UploadId && u.Initiated) {
          uploads.push({
            key: u.Key,
            uploadId: u.UploadId,
            initiated: u.Initiated,
          });
        }
      }

      if (out.IsTruncated) {
        keyMarker = out.NextKeyMarker;
        uploadIdMarker = out.NextUploadIdMarker;
      } else {
        keyMarker = undefined;
        uploadIdMarker = undefined;
      }
    } while (keyMarker !== undefined);

    return uploads;
  }
}

function sanitizeFilename(name: string): string {
  const trimmed = name.trim();
  const sanitized = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return sanitized.length > 0 ? sanitized : 'file';
}

export { sanitizeFilename };
