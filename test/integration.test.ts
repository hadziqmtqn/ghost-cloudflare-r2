/**
 * Runs the adapter against a real S3-compatible endpoint. Skipped unless
 * R2_INTEGRATION_ENDPOINT is set. For a local MinIO, see test/docker-compose.yml:
 *
 *   docker compose -f test/docker-compose.yml up -d
 *   R2_INTEGRATION_ENDPOINT=http://127.0.0.1:9000 npx jest integration
 */
import path from 'path';
// eslint-disable-next-line n/no-unpublished-import
import CloudflareR2Adapter from '../src';
import {clearAdapterEnv, tmpDir, writeFile, writeImage} from './helpers';

const endpoint = process.env.R2_INTEGRATION_ENDPOINT;
const describeIf = endpoint ? describe : describe.skip;

describeIf('integration: S3-compatible endpoint', () => {
  const prefix = `it_${Date.now()}`;

  function adapter(extra = {}) {
    clearAdapterEnv();
    return new CloudflareR2Adapter({
      GHOST_STORAGE_ADAPTER_R2_ENDPOINT: endpoint,
      GHOST_STORAGE_ADAPTER_R2_BUCKET:
        process.env.R2_INTEGRATION_BUCKET || 'test-bucket',
      GHOST_STORAGE_ADAPTER_R2_ACCESS_KEY_ID:
        process.env.R2_INTEGRATION_ACCESS_KEY_ID || 'TEST_MINIO_ACCESS_KEY',
      GHOST_STORAGE_ADAPTER_R2_SECRET_ACCESS_KEY:
        process.env.R2_INTEGRATION_SECRET_ACCESS_KEY || 'TEST_MINIO_SECRET_KEY',
      GHOST_STORAGE_ADAPTER_R2_DOMAIN: 'https://cdn.example.com',
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: prefix,
      GHOST_STORAGE_ADAPTER_R2_FORCE_PATH_STYLE: true,
      ...extra,
    });
  }

  test('image upload, responsive sizes, read, exists and delete', async () => {
    const images = adapter({
      GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES: true,
      GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS: '300',
    });
    const file = await writeImage(
      path.join(tmpDir(), 'up_processed'),
      600,
      400
    );

    const url = await images.save({name: 'it.jpg', path: file});
    const rel = images.urlToPath(url);

    await expect(images.exists(rel)).resolves.toBe(true);
    await expect(images.exists(`size/w300/${rel}`)).resolves.toBe(true);
    await expect(images.exists('missing.jpg')).resolves.toBe(false);
    expect((await images.read({path: url})).length).toBeGreaterThan(0);

    await images.delete(rel);
    await expect(images.exists(rel)).resolves.toBe(false);
    await expect(images.exists(`size/w300/${rel}`)).resolves.toBe(false);
  });

  test('streamed media upload and thumbnail next to it', async () => {
    // 6 MiB file with a 5 MiB threshold: exercises a real two-part upload.
    const media = adapter({
      storage_type_media: true,
      multipartThresholdBytes: 5 * 1024 * 1024,
      multipartPartSizeBytes: 5 * 1024 * 1024,
    });
    const dir = tmpDir();
    const video = writeFile(
      path.join(dir, 'v'),
      Buffer.alloc(6 * 1024 * 1024, 7)
    );
    const thumb = await writeImage(path.join(dir, 't'), 10, 10);

    const url = await media.save({name: 'clip.mp4', path: video});
    const rel = media.urlToPath(url);
    await media.save({name: 'clip_thumb.jpg', path: thumb}, path.dirname(rel));

    expect((await media.read({path: rel})).length).toBe(6 * 1024 * 1024);
    await expect(
      media.exists('clip_thumb.jpg', path.dirname(rel))
    ).resolves.toBe(true);

    await media.delete(rel);
    await media.delete('clip_thumb.jpg', path.dirname(rel));
  });

  test('read of a missing object rejects with ENOENT', async () => {
    await expect(adapter().read({path: 'nope.jpg'})).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
