import StorageBase from 'ghost-storage-base';
import type {RequestHandler} from 'express';
import loglevel, {Logger} from 'loglevel';
import sharp from 'sharp';
import mime from 'mime';
import path from 'path';
import {randomUUID} from 'crypto';
import {createReadStream, promises as fsp} from 'fs';
import {Readable} from 'stream';
import {
  S3Client,
  PutObjectCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';

const log = loglevel.getLogger('ghost-cloudflare-r2');
setLogLevel(log, 'GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL');

/**
 * File object Ghost hands to `save()`. Uploads come from multer, so they carry
 * the multer fields; imports and internal callers may only set `name` and `path`.
 */
export interface FileInfo extends StorageBase.StorageFile {
  originalname?: string;
  targetDir?: string;
  newPath?: string;
  originalPath?: string;
  fieldname?: string;
  encoding?: string;
  mimetype?: string;
  destination?: string;
  filename?: string;
  size?: number;
  ext?: string;
}

/** The subset of S3Client the adapter uses. Lets tests inject a fake. */
export interface S3ClientLike {
  send(command: unknown): Promise<unknown>;
}

export enum StorageType {
  Images = 0,
  Media = 1,
  Files = 2,
}

export interface Config {
  storage_type_images?: boolean | string;
  storage_type_media?: boolean | string;
  storage_type_files?: boolean | string;
  GHOST_STORAGE_ADAPTER_R2_DOMAIN?: string;
  GHOST_STORAGE_ADAPTER_R2_BUCKET?: string;
  GHOST_STORAGE_ADAPTER_R2_ENDPOINT?: string;
  GHOST_STORAGE_ADAPTER_R2_ACCESS_KEY_ID?: string;
  GHOST_STORAGE_ADAPTER_R2_SECRET_ACCESS_KEY?: string;
  GHOST_STORAGE_ADAPTER_R2_IMAGES_URL_PREFIX?: string;
  GHOST_STORAGE_ADAPTER_R2_MEDIA_URL_PREFIX?: string;
  GHOST_STORAGE_ADAPTER_R2_FILES_URL_PREFIX?: string;
  GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX?: string;
  GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES?: boolean | string;
  GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS?: string | number[];
  GHOST_STORAGE_ADAPTER_R2_UUID_NAME?: boolean | string;
  GHOST_STORAGE_ADAPTER_R2_RESIZE_JPEG_QUALITY?: number | string;
  GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL?: boolean | string;
  GHOST_STORAGE_ADAPTER_R2_GHOST_RESIZE?: boolean | string;
  GHOST_STORAGE_ADAPTER_R2_SAVE_ORIG_NAME_METADATA?: boolean | string;
  GHOST_STORAGE_ADAPTER_R2_FORCE_PATH_STYLE?: boolean | string;
  /** Test seams: never set from Ghost config. */
  s3Client?: S3ClientLike;
  multipartThresholdBytes?: number;
  multipartPartSizeBytes?: number;
}

interface ResolvedConfig {
  domain: string;
  bucket: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  storageType: StorageType;
  urlPrefix: string;
  contentPrefix: string;
  responsiveImages: boolean;
  resizeWidths: number[];
  uuidName: boolean;
  jpegQuality: number;
  saveOriginal: boolean;
  ghostResize: boolean;
  saveOrigNameMetadata: boolean;
  forcePathStyle: boolean;
}

const CACHE_CONTROL = `public, max-age=${30 * 24 * 60 * 60}`;
// Media and files at or above this size are sent as a multipart upload, so no
// request body is a one-shot stream the SDK could not replay on retry.
const MULTIPART_THRESHOLD_BYTES = 32 * 1024 * 1024;
// R2 requires every part but the last to be at least 5 MiB.
const MULTIPART_PART_SIZE_BYTES = 16 * 1024 * 1024;

// Ghost's on-demand resizing can convert formats; the converted bytes are
// stored under the original extension with a /format/<fmt>/ path segment.
const FORMAT_CONTENT_TYPES: Record<string, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
};
const DEFAULT_RESIZE_WIDTHS = '300,600,1000,1600,400,750,960,1140,1200';

// Formats sharp can resize. Anything else (svg, ico, ...) is copied unchanged
// into each size directory so srcset URLs still resolve.
const RESIZABLE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.avif',
  '.gif',
  '.tif',
  '.tiff',
]);

// Ghost always requests the publication icon at this size: the site through
// lib/image/blog-icon.js, Ghost Admin through the settings API.
const ICON_SIZE = 256;
const ICON_SIZE_DIR = `size/w${ICON_SIZE}h${ICON_SIZE}`;

// Upload extensions Ghost accepts for an icon, with the format the site asks
// for when that differs from the file's own (`getIconExt()` in blog-icon.js).
const ICON_SITE_FORMATS = new Map<string, 'jpeg' | 'png' | undefined>([
  ['.png', undefined],
  ['.jpeg', undefined],
  ['.ico', undefined],
  ['.jpg', 'jpeg'],
  ['.gif', 'png'],
  ['.svg', 'png'],
  ['.svgz', 'png'],
  ['.webp', 'png'],
]);

function setLogLevel(logger: Logger, envVariable: string) {
  const level = process.env[envVariable] || '';
  if (['trace', 'debug', 'info', 'warn', 'error', 'silent'].includes(level)) {
    logger.setLevel(level as loglevel.LogLevelDesc);
  } else {
    logger.setLevel('info');
  }
}

function trimSlashes(value = ''): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function parseBoolean(
  name: string,
  value: boolean | string | undefined
): boolean | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw new Error(
    `Environment/config variable ${name} contains invalid value ${value}. Allowed values: true, false`
  );
}

/**
 * Environment variables take precedence over the Ghost JSON config, which takes
 * precedence over the default. Unlike earlier versions, an explicit `false` in
 * either place is respected.
 */
function pick<K extends keyof Config>(config: Config, key: K): Config[K] {
  const fromEnv = process.env[key as string];
  if (fromEnv !== undefined && fromEnv !== '') {
    return fromEnv as Config[K];
  }
  return config[key];
}

function boolSetting(
  config: Config,
  key: keyof Config,
  defaultValue: boolean
): boolean {
  return (
    parseBoolean(key, pick(config, key) as boolean | string | undefined) ??
    defaultValue
  );
}

function requireSetting(config: Config, key: keyof Config): string {
  const value = pick(config, key);
  if (!value || typeof value !== 'string') {
    throw new Error(`Environment/config variable "${key}" has not been set`);
  }
  return value;
}

function parseWidths(value: string | number[]): number[] {
  const widths = (Array.isArray(value) ? value : String(value).split(','))
    .map(w => parseInt(String(w).trim(), 10))
    .filter(w => Number.isInteger(w) && w > 0);
  return [...new Set(widths)];
}

export function resolveConfig(config: Config = {}): ResolvedConfig {
  let storageType = StorageType.Images;
  let urlPrefix: string =
    (pick(config, 'GHOST_STORAGE_ADAPTER_R2_IMAGES_URL_PREFIX') as string) ||
    '/content/images/';

  if (parseBoolean('storage_type_media', config.storage_type_media)) {
    storageType = StorageType.Media;
    urlPrefix =
      (pick(config, 'GHOST_STORAGE_ADAPTER_R2_MEDIA_URL_PREFIX') as string) ||
      '/content/media/';
  } else if (parseBoolean('storage_type_files', config.storage_type_files)) {
    storageType = StorageType.Files;
    urlPrefix =
      (pick(config, 'GHOST_STORAGE_ADAPTER_R2_FILES_URL_PREFIX') as string) ||
      '/content/files/';
  }

  const jpegQuality = parseInt(
    String(pick(config, 'GHOST_STORAGE_ADAPTER_R2_RESIZE_JPEG_QUALITY') ?? 80),
    10
  );
  if (!Number.isInteger(jpegQuality) || jpegQuality < 1 || jpegQuality > 100) {
    throw new Error(
      'Environment/config variable "GHOST_STORAGE_ADAPTER_R2_RESIZE_JPEG_QUALITY" must be an integer between 1 and 100'
    );
  }

  return {
    domain: requireSetting(config, 'GHOST_STORAGE_ADAPTER_R2_DOMAIN').replace(
      /\/+$/,
      ''
    ),
    bucket: requireSetting(config, 'GHOST_STORAGE_ADAPTER_R2_BUCKET'),
    endpoint: requireSetting(config, 'GHOST_STORAGE_ADAPTER_R2_ENDPOINT'),
    accessKeyId: requireSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_ACCESS_KEY_ID'
    ),
    secretAccessKey: requireSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_SECRET_ACCESS_KEY'
    ),
    storageType,
    urlPrefix,
    contentPrefix: trimSlashes(
      (pick(config, 'GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX') as string) || ''
    ),
    responsiveImages: boolSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES',
      false
    ),
    resizeWidths: parseWidths(
      pick(config, 'GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS') ||
        DEFAULT_RESIZE_WIDTHS
    ),
    uuidName: boolSetting(config, 'GHOST_STORAGE_ADAPTER_R2_UUID_NAME', false),
    jpegQuality,
    saveOriginal: boolSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL',
      true
    ),
    ghostResize: boolSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_GHOST_RESIZE',
      true
    ),
    saveOrigNameMetadata: boolSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_SAVE_ORIG_NAME_METADATA',
      false
    ),
    forcePathStyle: boolSetting(
      config,
      'GHOST_STORAGE_ADAPTER_R2_FORCE_PATH_STYLE',
      false
    ),
  };
}

function isNotFound(error: unknown): boolean {
  const err = error as {name?: string; $metadata?: {httpStatusCode?: number}};
  return (
    err?.name === 'NotFound' ||
    err?.name === 'NoSuchKey' ||
    err?.$metadata?.httpStatusCode === 404
  );
}

// S3 metadata travels as HTTP headers, which only carry printable ASCII.
function toMetadataValue(value: string): string {
  return /^[\x20-\x7E]*$/.test(value) ? value : encodeURIComponent(value);
}

export default class CloudflareR2Adapter extends StorageBase {
  public readonly staticFileURLPrefix: string;
  public readonly storageType: StorageType;

  private readonly S3: S3ClientLike;
  private readonly bucket: string;
  private readonly domain: string;
  private readonly contentPrefix: string;
  private readonly keyPrefix: string;
  private readonly responsiveImages: boolean;
  private readonly resizeWidths: number[];
  private readonly uuidName: boolean;
  private readonly saveOriginal: boolean;
  private readonly jpegQuality: number;
  private readonly ghostResize: boolean;
  private readonly saveOrigNameMetadata: boolean;
  private readonly multipartThresholdBytes: number;
  private readonly multipartPartSizeBytes: number;

  /**
   * Called by Ghost's adapter manager at boot (Ghost 6+) so a misconfiguration
   * fails at startup instead of on the first upload.
   */
  static validate(config: Config = {}): void {
    resolveConfig(config);
  }

  constructor(config: Config = {}) {
    super();
    const resolved = resolveConfig(config);

    this.storageType = resolved.storageType;
    this.bucket = resolved.bucket;
    this.domain = resolved.domain;
    this.contentPrefix = resolved.contentPrefix;
    this.storagePath = trimSlashes(resolved.urlPrefix);
    this.staticFileURLPrefix = this.storagePath;
    this.keyPrefix = [this.contentPrefix, this.storagePath]
      .filter(Boolean)
      .join('/');
    this.responsiveImages = resolved.responsiveImages;
    this.resizeWidths = resolved.resizeWidths;
    this.uuidName = resolved.uuidName;
    this.saveOriginal = resolved.saveOriginal;
    this.jpegQuality = resolved.jpegQuality;
    this.ghostResize = resolved.ghostResize;
    this.saveOrigNameMetadata = resolved.saveOrigNameMetadata;
    this.multipartThresholdBytes =
      config.multipartThresholdBytes ?? MULTIPART_THRESHOLD_BYTES;
    this.multipartPartSizeBytes =
      config.multipartPartSizeBytes ?? MULTIPART_PART_SIZE_BYTES;

    if (this.storageType === StorageType.Images && !this.responsiveImages) {
      // Ghost treats a `saveRaw` function on the images storage as "this storage
      // can serve /size/wN/ images" and then emits srcset URLs for CDN images.
      // Without pre-generated sizes those URLs would 404, so hide saveRaw.
      // Ghost then keeps oEmbed/bookmark thumbnails on the provider's URL.
      Object.defineProperty(this, 'saveRaw', {value: undefined});
    }

    this.S3 =
      config.s3Client ||
      new S3Client({
        region: 'auto',
        endpoint: resolved.endpoint,
        forcePathStyle: resolved.forcePathStyle,
        credentials: {
          accessKeyId: resolved.accessKeyId,
          secretAccessKey: resolved.secretAccessKey,
        },
        // AWS SDK >= 3.729 sends CRC checksums by default, which R2 does not
        // fully support for streamed uploads. Only send them when required.
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });

    log.info(
      'Cloudflare R2 Storage Adapter: handling',
      StorageType[this.storageType],
      'at',
      `${this.domain}/${this.keyPrefix}`
    );
  }

  /**
   * Turns anything Ghost passes as a location into a path relative to this
   * storage (e.g. `2024/05/photo.jpg`). Accepts:
   * - full URLs on the CDN domain or the Ghost site
   * - `/content/images/...` style site paths, with or without the content prefix
   * - absolute filesystem paths Ghost's importer builds (`/var/lib/ghost/content/images/...`)
   * - already-relative paths
   */
  toRelativePath(input: string): string {
    let p = String(input ?? '')
      .replace(/\\/g, '/')
      .trim();

    if (p === this.domain || p.startsWith(`${this.domain}/`)) {
      p = p.slice(this.domain.length);
    } else if (/^https?:\/\//i.test(p)) {
      p = new URL(p).pathname;
    }

    // Request URLs (e.g. handle-image-sizes passes req.url) may carry a query
    // string or fragment. They are never part of an object key.
    p = p.replace(/[?#].*$/, '').replace(/^\/+/, '');

    // Strip the content prefix only together with the storage path, so a prefix
    // that matches the start of the storage path (e.g. "content") is not
    // removed from a plain "/content/images/..." path.
    if (p === this.keyPrefix) {
      p = '';
    } else if (p.startsWith(`${this.keyPrefix}/`)) {
      p = p.slice(this.keyPrefix.length + 1);
    } else if (p === this.storagePath) {
      p = '';
    } else if (p.startsWith(`${this.storagePath}/`)) {
      p = p.slice(this.storagePath.length + 1);
    } else {
      const marker = `/${this.storagePath}/`;
      const idx = p.lastIndexOf(marker);
      if (idx !== -1) {
        p = p.slice(idx + marker.length);
      } else if (p.endsWith(`/${this.storagePath}`)) {
        p = '';
      }
    }

    const normalized = path.posix.normalize(p || '.').replace(/\/+$/, '');
    if (normalized === '..' || normalized.startsWith('../')) {
      throw new Error(`Invalid storage path: ${input}`);
    }
    return normalized === '.' ? '' : normalized;
  }

  private buildKey(relativePath: string): string {
    if (!relativePath) {
      throw new Error('Cloudflare R2 Storage Adapter: empty storage path');
    }
    return this.keyPrefix ? `${this.keyPrefix}/${relativePath}` : relativePath;
  }

  private urlForKey(key: string): string {
    return `${this.domain}/${key}`;
  }

  /**
   * True for the `*_o.ext` copy of the unoptimised upload that Ghost saves
   * after the resized version when `imageOptimization:resize` is on.
   */
  private isOriginalCopy(file: FileInfo): boolean {
    return (
      this.storageType === StorageType.Images &&
      /_o\.[^./]+$/i.test(path.basename(file.name)) &&
      !String(file.path).endsWith('_processed')
    );
  }

  private contentTypeFor(file: FileInfo): string | undefined {
    return (
      file.type ||
      file.mimetype ||
      mime.getType(file.name) ||
      mime.getType(file.path) ||
      undefined
    );
  }

  private metadataFor(file: FileInfo): Record<string, string> | undefined {
    if (!this.saveOrigNameMetadata) {
      return undefined;
    }
    const originalName = path.basename(file.originalname || file.name);
    return {original_name: toMetadataValue(originalName)};
  }

  /**
   * @returns the path relative to this storage, e.g. `2024/05/video.mp4`
   */
  urlToPath(url: string): string {
    const relativePath = this.toRelativePath(url);
    if (!relativePath) {
      throw new Error(
        `Cloudflare R2 Storage Adapter: "${url}" is not a file in this storage`
      );
    }
    return relativePath;
  }

  async exists(fileName: string, targetDir?: string): Promise<boolean> {
    const relativePath = this.toRelativePath(
      targetDir ? path.posix.join(targetDir, fileName) : fileName
    );
    if (!relativePath) {
      return false;
    }
    try {
      await this.S3.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: this.buildKey(relativePath),
        })
      );
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Ghost calls this for:
   * - a new upload: no targetDir, stored under YYYY/MM
   * - the `_o` original after a resized image: targetDir is the resized image's directory
   * - a media thumbnail: targetDir is the video's directory
   * - an import: targetDir is the directory from the export
   *
   * @returns the public URL of the stored file
   */
  async save(file: FileInfo, targetDir?: string): Promise<string> {
    log.debug('save():', file.name, 'targetDir:', targetDir);

    const dir = targetDir
      ? this.toRelativePath(targetDir)
      : this.getTargetDir();
    let name = path.basename(file.name);

    // A fresh upload gets a UUID name. Follow-up saves (the `_o` original, media
    // thumbnails, imports) pass a targetDir and must keep the name Ghost chose.
    if (this.uuidName && !targetDir && this.storageType !== StorageType.Files) {
      name = randomUUID() + path.extname(name);
    }

    // Ghost saves the `_o` copy with the resized image's directory as
    // targetDir; a fresh upload that is merely named `*_o.ext` has none.
    const originalCopy = Boolean(targetDir) && this.isOriginalCopy(file);
    const skipUpload = originalCopy && this.ghostResize && !this.saveOriginal;

    const uniquePath = skipUpload
      ? path.posix.join(dir, name)
      : await this.getUniqueFileName({...file, name}, dir);
    const relativePath = this.toRelativePath(uniquePath);
    const key = this.buildKey(relativePath);
    const url = this.urlForKey(key);

    if (skipUpload) {
      // Ghost ignores the URL of the original copy; nothing is uploaded.
      log.debug('save(): discarding original', file.name);
      return url;
    }

    const contentType = this.contentTypeFor(file);
    const metadata = this.metadataFor(file);

    if (this.storageType === StorageType.Images) {
      const buffer = await fsp.readFile(file.path);
      await this.putObject(key, buffer, contentType, metadata);
      if (this.responsiveImages && !originalCopy) {
        await this.saveResizedImages(relativePath, buffer, contentType);
      }
    } else {
      const {size} = await fsp.stat(file.path);
      if (size >= this.multipartThresholdBytes) {
        await this.uploadMultipart(key, file.path, contentType, metadata);
      } else {
        await this.putObject(
          key,
          await fsp.readFile(file.path),
          contentType,
          metadata
        );
      }
    }

    log.info('Saved', key);
    return url;
  }

  /**
   * Stores a buffer at an exact path. Used by Ghost for bookmark/oEmbed
   * thumbnails, the external media inliner and on-demand image sizes.
   */
  async saveRaw(buffer: Buffer, targetPath: string): Promise<string> {
    const relativePath = this.toRelativePath(targetPath);
    const key = this.buildKey(relativePath);
    const format = /(?:^|\/)format\/([a-z0-9]+)\//i.exec(relativePath)?.[1];
    const contentType =
      (format && FORMAT_CONTENT_TYPES[format.toLowerCase()]) ||
      mime.getType(relativePath) ||
      undefined;
    await this.putObject(key, buffer, contentType);
    log.info('Saved', key);
    return this.urlForKey(key);
  }

  /**
   * Uploads a local file to an exact path, overwriting any existing object, and
   * generates responsive sizes when enabled. Used by the bulk content importer.
   */
  async importFile(localPath: string, relativePath: string): Promise<string> {
    const rel = this.toRelativePath(relativePath);
    const file: FileInfo = {name: path.basename(rel), path: localPath};
    const key = this.buildKey(rel);
    const buffer = await fsp.readFile(localPath);
    const contentType = this.contentTypeFor(file);
    await this.putObject(key, buffer, contentType, this.metadataFor(file));
    if (
      this.storageType === StorageType.Images &&
      this.responsiveImages &&
      !this.isOriginalCopy(file) &&
      !rel.startsWith('size/')
    ) {
      await this.saveResizedImages(rel, buffer, contentType);
    }
    log.info('Imported', key);
    return this.urlForKey(key);
  }

  private async putObject(
    key: string,
    body: Buffer,
    contentType?: string,
    metadata?: Record<string, string>
  ): Promise<void> {
    await this.S3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: CACHE_CONTROL,
        Metadata: metadata,
      })
    );
  }

  private async *readParts(filePath: string): AsyncGenerator<Buffer> {
    const partSize = this.multipartPartSizeBytes;
    let pending = Buffer.alloc(0);
    for await (const chunk of createReadStream(filePath, {
      highWaterMark: Math.min(partSize, 1024 * 1024),
    })) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      while (pending.length >= partSize) {
        yield pending.subarray(0, partSize);
        pending = pending.subarray(partSize);
      }
    }
    if (pending.length > 0) {
      yield pending;
    }
  }

  /**
   * Uploads a large file in parts. Each part is a Buffer, so the SDK can retry
   * a failed part; a failed upload is aborted so no parts are left behind.
   */
  private async uploadMultipart(
    key: string,
    filePath: string,
    contentType?: string,
    metadata?: Record<string, string>
  ): Promise<void> {
    const created = (await this.S3.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
        CacheControl: CACHE_CONTROL,
        Metadata: metadata,
      })
    )) as {UploadId?: string};
    const uploadId = created.UploadId;
    if (!uploadId) {
      throw new Error(`Could not start multipart upload for ${key}`);
    }

    try {
      const parts: {ETag: string; PartNumber: number}[] = [];
      let partNumber = 1;
      for await (const body of this.readParts(filePath)) {
        const result = (await this.S3.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            Body: body,
          })
        )) as {ETag?: string};
        if (!result.ETag) {
          throw new Error(`Upload of part ${partNumber} of ${key} failed`);
        }
        parts.push({ETag: result.ETag, PartNumber: partNumber});
        partNumber += 1;
      }
      await this.S3.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {Parts: parts},
        })
      );
    } catch (error) {
      try {
        await this.S3.send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
          })
        );
      } catch (abortError) {
        log.error('Could not abort multipart upload', key, abortError);
      }
      throw error;
    }
  }

  /**
   * Writes `size/w{width}/<relativePath>` for every configured width, the
   * layout Ghost uses for `srcset` and the `img_url size=` theme helper, plus
   * the size Ghost uses for the publication icon.
   */
  async saveResizedImages(
    relativePath: string,
    buffer: Buffer,
    contentType?: string
  ): Promise<void> {
    const ext = path.extname(relativePath).toLowerCase();
    const resizable = RESIZABLE_EXTENSIONS.has(ext);

    await Promise.all([
      this.saveIconSizes(relativePath, buffer, contentType),
      ...this.resizeWidths.map(async width => {
        let output = buffer;
        if (resizable) {
          let image = sharp(buffer, {animated: ext === '.gif'})
            .rotate()
            .resize({width, withoutEnlargement: true});
          if (ext === '.jpg' || ext === '.jpeg') {
            image = image.jpeg({quality: this.jpegQuality});
          }
          output = await image.toBuffer();
        }
        const key = this.buildKey(`size/w${width}/${relativePath}`);
        await this.putObject(key, output, contentType);
        log.debug('Saved', key);
      }),
    ]);
  }

  /**
   * Paths Ghost requests when `relativePath` is the publication icon: the plain
   * size (Ghost Admin) and, for some formats, a converted copy (the site).
   */
  private iconPaths(relativePath: string) {
    const ext = path.extname(relativePath).toLowerCase();
    if (!ICON_SITE_FORMATS.has(ext)) {
      return undefined;
    }
    const format = ICON_SITE_FORMATS.get(ext);
    return {
      plain: `${ICON_SIZE_DIR}/${relativePath}`,
      converted: format && {
        path: `${ICON_SIZE_DIR}/format/${format}/${relativePath}`,
        format,
      },
    };
  }

  /**
   * Icon URLs point straight at the CDN, so Ghost never gets the chance to
   * create these sizes on demand. `save()` is not told what an upload is for,
   * so they are written for every image that could be chosen as the icon.
   */
  private async saveIconSizes(
    relativePath: string,
    buffer: Buffer,
    contentType?: string
  ): Promise<void> {
    const paths = this.iconPaths(relativePath);
    if (!paths) {
      return;
    }
    const ext = path.extname(relativePath).toLowerCase();
    const resize = (animated: boolean, withoutEnlargement: boolean) =>
      sharp(buffer, {animated}).rotate().resize({
        width: ICON_SIZE,
        height: ICON_SIZE,
        withoutEnlargement,
      });

    let plain = buffer;
    if (RESIZABLE_EXTENSIONS.has(ext)) {
      const image = resize(ext === '.gif', true);
      plain = await (
        ext === '.jpg' || ext === '.jpeg'
          ? image.jpeg({quality: this.jpegQuality})
          : image
      ).toBuffer();
    }
    await this.putObject(this.buildKey(paths.plain), plain, contentType);

    if (!paths.converted) {
      return;
    }
    const {format, path: convertedPath} = paths.converted;
    let converted = plain;
    if (format === 'png') {
      try {
        // Vector icons have no pixels to lose, so they may be enlarged.
        converted = await resize(false, !ext.startsWith('.svg'))
          .png()
          .toBuffer();
      } catch (error) {
        // An SVG sharp cannot render is still a valid upload.
        log.warn('Could not create the icon size of', relativePath, error);
        return;
      }
    }
    await this.putObject(
      this.buildKey(convertedPath),
      converted,
      FORMAT_CONTENT_TYPES[format]
    );
  }

  private async getObjectBody(options?: StorageBase.ReadOptions) {
    if (!options?.path) {
      throw new Error(
        'Cloudflare R2 Storage Adapter: read() requires options.path'
      );
    }
    const relativePath = this.toRelativePath(options.path);
    try {
      const response = (await this.S3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.buildKey(relativePath),
        })
      )) as {Body?: Readable & {transformToByteArray(): Promise<Uint8Array>}};
      if (!response.Body) {
        throw new Error(`Could not read file: ${options.path}`);
      }
      return response.Body;
    } catch (error) {
      if (isNotFound(error)) {
        // Shaped like Ghost's NotFoundError so Ghost answers 404, not 500.
        throw Object.assign(new Error(`Could not read file: ${options.path}`), {
          code: 'ENOENT',
          errorType: 'NotFoundError',
          statusCode: 404,
        });
      }
      throw error;
    }
  }

  async read(options: StorageBase.ReadOptions): Promise<Buffer> {
    const body = await this.getObjectBody(options);
    return Buffer.from(await body.transformToByteArray());
  }

  async readStream(options: StorageBase.ReadOptions): Promise<Readable> {
    return this.getObjectBody(options);
  }

  async delete(fileName: string, targetDir?: string): Promise<void> {
    const relativePath = this.toRelativePath(
      targetDir ? path.posix.join(targetDir, fileName) : fileName
    );
    const keys = [this.buildKey(relativePath)];
    if (this.storageType === StorageType.Images && this.responsiveImages) {
      for (const width of this.resizeWidths) {
        keys.push(this.buildKey(`size/w${width}/${relativePath}`));
      }
      const icon = this.iconPaths(relativePath);
      if (icon) {
        keys.push(this.buildKey(icon.plain));
        if (icon.converted) {
          keys.push(this.buildKey(icon.converted.path));
        }
      }
    }
    await Promise.all(
      keys.map(async key => {
        try {
          await this.S3.send(
            new DeleteObjectCommand({Bucket: this.bucket, Key: key})
          );
        } catch (error) {
          if (!isNotFound(error)) {
            throw error;
          }
        }
      })
    );
    log.info('Deleted', keys[0]);
  }

  /**
   * Ghost mounts this at /content/images, /content/media and /content/files.
   * Redirects old local URLs (newsletters, imports) to the CDN.
   */
  serve(): RequestHandler {
    return (req, res, next) => {
      let relativePath: string;
      try {
        relativePath = this.toRelativePath(req.path || '');
      } catch {
        return next();
      }
      if (!relativePath) {
        return next();
      }
      const target = this.urlForKey(this.buildKey(relativePath));
      // If the CDN domain is the Ghost site itself, redirecting would loop.
      if (req.get('host') === new URL(target).host) {
        return next();
      }
      return res.redirect(302, target);
    };
  }
}

module.exports = CloudflareR2Adapter;
module.exports.default = CloudflareR2Adapter;
module.exports.resolveConfig = resolveConfig;
module.exports.StorageType = StorageType;
