import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { PresignPartsQueryDto } from './dto/presign-parts.dto';
import { VideosService } from './videos.service';

@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  async createDraft(
    @CurrentUser() user: JwtPayload,
    @Body() body: CreateVideoDto,
  ) {
    return this.videosService.createDraft({
      userId: user.sub,
      title: body.title,
      filename: body.filename,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
    });
  }

  @Get(':id/parts')
  async getPresignedParts(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: PresignPartsQueryDto,
  ) {
    const urls = await this.videosService.presignParts(
      user.sub,
      id,
      query.count,
      query.startPart ?? 1,
    );
    return { urls };
  }

  @Post(':id/complete')
  @HttpCode(HttpStatus.OK)
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: CompleteUploadDto,
  ) {
    return this.videosService.completeUpload(user.sub, id, body.parts);
  }

  @Delete(':id/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<void> {
    await this.videosService.abortUpload(user.sub, id);
  }

  @Get(':publicId')
  @Public()
  async getVideo(@Param('publicId') publicId: string) {
    const video = await this.videosService.findByPublicId(publicId);
    return this.videosService.buildPlaybackPayload(video);
  }

  @Get(':publicId/download')
  @Public()
  async download(
    @Param('publicId') publicId: string,
    @Res() res: Response,
  ): Promise<void> {
    const video = await this.videosService.findByPublicId(publicId);
    const url = await this.videosService.buildDownloadUrl(video);
    res.redirect(HttpStatus.FOUND, url);
  }
}
