import { DomainException } from '../common/exceptions/domain.exception';

export class InvalidMimeTypeException extends DomainException {
  constructor(mime: string, allowed: string[]) {
    super(
      'INVALID_MIME_TYPE',
      400,
      `Mime type '${mime}' is not allowed. Allowed: ${allowed.join(', ')}`,
    );
  }
}

export class FileTooLargeException extends DomainException {
  constructor(sizeBytes: number, maxBytes: number) {
    super(
      'FILE_TOO_LARGE',
      400,
      `File size ${sizeBytes} exceeds max allowed ${maxBytes}`,
    );
  }
}

export class TooManyPartsException extends DomainException {
  constructor(requested: number, max: number) {
    super(
      'TOO_MANY_PARTS',
      400,
      `Requested ${requested} parts exceeds max ${max}`,
    );
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoNotOwnedException extends DomainException {
  constructor() {
    super('VIDEO_NOT_OWNED', 403, 'You are not the owner of this video');
  }
}

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'No channel found for this user');
  }
}

export class UploadAlreadyCompletedException extends DomainException {
  constructor() {
    super(
      'UPLOAD_ALREADY_COMPLETED',
      409,
      'Video upload has already been completed',
    );
  }
}

export class VideoInvalidTransitionException extends DomainException {
  constructor(from: string, to: string) {
    super(
      'VIDEO_INVALID_TRANSITION',
      409,
      `Invalid video status transition from '${from}' to '${to}'`,
    );
  }
}

export class VideoNotReadyException extends DomainException {
  constructor(status: string) {
    super(
      'VIDEO_NOT_READY',
      409,
      `Video is not ready (current status: '${status}')`,
    );
  }
}
