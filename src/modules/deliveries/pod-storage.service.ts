import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GetBucketVersioningCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const POD_MAX_BYTES = 5 * 1024 * 1024;
@Injectable()
export class PodStorageService implements OnModuleDestroy {
  onModuleDestroy() {
    this.s3?.destroy();
  }
  private s3?: S3Client;
  constructor(private readonly config: ConfigService) {}
  private connection() {
    const bucket = this.config.get<string>('POD_S3_BUCKET');
    const region = this.config.get<string>('POD_S3_REGION');
    if (!bucket || !region)
      throw new ServiceUnavailableException('POD storage is not configured');
    const endpoint = this.config.get<string>('POD_S3_ENDPOINT');
    if (!this.s3)
      this.s3 = new S3Client({
        region,
        endpoint,
        forcePathStyle: !!endpoint,
        maxAttempts: 2,
        requestHandler: { connectionTimeout: 2000, requestTimeout: 5000 },
      });
    return { client: this.s3, bucket };
  }
  async upload(objectKey: string, contentType: string) {
    try {
      const { client, bucket } = this.connection();
      const versioning = await client.send(
        new GetBucketVersioningCommand({ Bucket: bucket }),
      );
      if (versioning.Status !== 'Enabled')
        throw new ServiceUnavailableException(
          'POD bucket versioning is required',
        );
      return await createPresignedPost(client, {
        Bucket: bucket,
        Key: objectKey,
        Expires: 300,
        Fields: { 'Content-Type': contentType },
        Conditions: [
          ['content-length-range', 1, POD_MAX_BYTES],
          ['eq', '$Content-Type', contentType],
        ],
      });
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException('POD upload is unavailable');
    }
  }
  async verify(objectKey: string, contentType: string) {
    try {
      const { client, bucket } = this.connection();
      const head = await client.send(
        new HeadObjectCommand({ Bucket: bucket, Key: objectKey }),
      );
      if (
        !head.VersionId ||
        head.VersionId === 'null' ||
        head.ContentType !== contentType ||
        !head.ContentLength ||
        head.ContentLength > POD_MAX_BYTES
      )
        throw new BadRequestException(
          'Invalid POD object version, type or size',
        );
      const object = await client.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: objectKey,
          VersionId: head.VersionId,
        }),
      );
      if (!object.Body) throw new BadRequestException('POD image is missing');
      const bytes = await object.Body.transformToByteArray();
      if (bytes.length !== head.ContentLength || bytes.length > POD_MAX_BYTES)
        throw new BadRequestException('Invalid POD image size');
      const image = sharp(bytes, { limitInputPixels: 20_000_000 });
      const metadata = await image.metadata();
      if (metadata.format !== (contentType === 'image/jpeg' ? 'jpeg' : 'png'))
        throw new BadRequestException('POD content must match its image type');
      await image.stats();
      return {
        objectVersion: head.VersionId,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sizeBytes: bytes.length,
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof ServiceUnavailableException
      )
        throw error;
      if (
        error instanceof Error &&
        ['NoSuchKey', 'NotFound'].includes(error.name)
      )
        throw new BadRequestException('POD upload was not found');
      throw new BadRequestException('POD image cannot be verified');
    }
  }
  async download(objectKey: string, objectVersion: string) {
    try {
      const { client, bucket } = this.connection();
      return await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: objectKey,
          VersionId: objectVersion,
          ResponseContentDisposition: 'inline',
        }),
        { expiresIn: 60 },
      );
    } catch {
      throw new ServiceUnavailableException('POD download is unavailable');
    }
  }
}
