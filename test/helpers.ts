import fs from 'fs';
import os from 'os';
import path from 'path';
import {Readable} from 'stream';
import sharp from 'sharp';
// eslint-disable-next-line n/no-unpublished-import
import CloudflareR2Adapter, {Config, S3ClientLike} from '../src';

export interface StoredObject {
  body: Buffer;
  contentType?: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

interface CommandLike {
  constructor: {name: string};
  input: {
    Key: string;
    Body?: Buffer | Readable;
    ContentType?: string;
    CacheControl?: string;
    Metadata?: Record<string, string>;
    UploadId?: string;
    PartNumber?: number;
    MultipartUpload?: {Parts: {ETag: string; PartNumber: number}[]};
  };
}

interface PendingUpload {
  key: string;
  contentType?: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
  parts: Map<number, Buffer>;
}

async function toBuffer(body: Buffer | Readable | undefined): Promise<Buffer> {
  if (!body) {
    return Buffer.alloc(0);
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function notFound(): Error {
  return Object.assign(new Error('NotFound'), {
    name: 'NotFound',
    $metadata: {httpStatusCode: 404},
  });
}

/** In-memory stand-in for the R2 bucket, keyed by object key. */
export class FakeS3 implements S3ClientLike {
  objects = new Map<string, StoredObject>();
  uploads = new Map<string, PendingUpload>();
  aborted: string[] = [];
  commands: string[] = [];
  failNext?: Error;
  /** Fail the next command with this name (once). */
  failOn?: {command: string; error: Error};
  private nextUploadId = 1;

  async send(command: unknown): Promise<unknown> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    const {constructor, input} = command as CommandLike;
    this.commands.push(constructor.name);
    if (this.failOn?.command === constructor.name) {
      const err = this.failOn.error;
      this.failOn = undefined;
      throw err;
    }
    switch (constructor.name) {
      case 'PutObjectCommand':
        this.objects.set(input.Key, {
          body: await toBuffer(input.Body),
          contentType: input.ContentType,
          cacheControl: input.CacheControl,
          metadata: input.Metadata,
        });
        return {};
      case 'HeadObjectCommand':
        if (!this.objects.has(input.Key)) {
          throw notFound();
        }
        return {$metadata: {httpStatusCode: 200}};
      case 'GetObjectCommand': {
        const obj = this.objects.get(input.Key);
        if (!obj) {
          throw Object.assign(notFound(), {name: 'NoSuchKey'});
        }
        const stream = Readable.from([obj.body]) as Readable & {
          transformToByteArray(): Promise<Uint8Array>;
        };
        stream.transformToByteArray = async () => new Uint8Array(obj.body);
        return {Body: stream};
      }
      case 'DeleteObjectCommand':
        this.objects.delete(input.Key);
        return {};
      case 'CreateMultipartUploadCommand': {
        const id = `upload-${this.nextUploadId++}`;
        this.uploads.set(id, {
          key: input.Key,
          contentType: input.ContentType,
          cacheControl: input.CacheControl,
          metadata: input.Metadata,
          parts: new Map(),
        });
        return {UploadId: id};
      }
      case 'UploadPartCommand': {
        const upload = this.uploads.get(input.UploadId!)!;
        if (!Buffer.isBuffer(input.Body)) {
          throw new Error(
            'FakeS3: parts must be Buffers so they can be retried'
          );
        }
        upload.parts.set(input.PartNumber!, Buffer.from(input.Body));
        return {ETag: `"etag-${input.PartNumber}"`};
      }
      case 'CompleteMultipartUploadCommand': {
        const upload = this.uploads.get(input.UploadId!)!;
        const body = Buffer.concat(
          input.MultipartUpload!.Parts.map(p => upload.parts.get(p.PartNumber)!)
        );
        this.objects.set(upload.key, {
          body,
          contentType: upload.contentType,
          cacheControl: upload.cacheControl,
          metadata: upload.metadata,
        });
        this.uploads.delete(input.UploadId!);
        return {};
      }
      case 'AbortMultipartUploadCommand':
        this.uploads.delete(input.UploadId!);
        this.aborted.push(input.UploadId!);
        return {};
      default:
        throw new Error(`FakeS3: unsupported command ${constructor.name}`);
    }
  }

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }
}

export const BASE_CONFIG: Config = {
  GHOST_STORAGE_ADAPTER_R2_DOMAIN: 'https://cdn.example.com',
  GHOST_STORAGE_ADAPTER_R2_BUCKET: 'test-bucket',
  GHOST_STORAGE_ADAPTER_R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  GHOST_STORAGE_ADAPTER_R2_ACCESS_KEY_ID: 'key',
  GHOST_STORAGE_ADAPTER_R2_SECRET_ACCESS_KEY: 'secret',
};

export function clearAdapterEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith('GHOST_STORAGE_ADAPTER_R2_') &&
      key !== 'GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL'
    ) {
      delete process.env[key];
    }
  }
}

export function makeAdapter(
  config: Config = {},
  s3 = new FakeS3()
): {adapter: CloudflareR2Adapter; s3: FakeS3} {
  const adapter = new CloudflareR2Adapter({
    ...BASE_CONFIG,
    ...config,
    s3Client: s3,
  });
  return {adapter, s3};
}

export function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-r2-test-'));
}

export async function writeImage(
  filePath: string,
  width = 800,
  height = 600,
  format: 'jpeg' | 'png' = 'jpeg'
): Promise<string> {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  await sharp({
    create: {width, height, channels: 3, background: {r: 200, g: 50, b: 50}},
  })
    [format]()
    .toFile(filePath);
  return filePath;
}

export function writeFile(filePath: string, contents: string | Buffer): string {
  fs.mkdirSync(path.dirname(filePath), {recursive: true});
  fs.writeFileSync(filePath, contents);
  return filePath;
}

export const yearMonth = (() => {
  const now = new Date();
  return `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, '0')}`;
})();
