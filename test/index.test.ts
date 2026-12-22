import path from 'path';
import sharp from 'sharp';
// eslint-disable-next-line n/no-unpublished-import
import CloudflareR2Adapter, {Config} from '../src';
import {
  BASE_CONFIG,
  FakeS3,
  clearAdapterEnv,
  makeAdapter,
  tmpDir,
  writeFile,
  writeImage,
  yearMonth,
} from './helpers';

const CDN = 'https://cdn.example.com';
const RESPONSIVE: Config = {
  GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES: true,
  GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS: '300,600,1000',
};

beforeEach(() => clearAdapterEnv());
afterAll(() => clearAdapterEnv());

describe('configuration', () => {
  test('throws when a required setting is missing', () => {
    expect(
      () =>
        new CloudflareR2Adapter({
          ...BASE_CONFIG,
          GHOST_STORAGE_ADAPTER_R2_BUCKET: undefined,
        })
    ).toThrow('GHOST_STORAGE_ADAPTER_R2_BUCKET');
  });

  test('static validate() lets Ghost fail at boot', () => {
    expect(() => CloudflareR2Adapter.validate({})).toThrow(
      'GHOST_STORAGE_ADAPTER_R2_DOMAIN'
    );
    expect(() => CloudflareR2Adapter.validate(BASE_CONFIG)).not.toThrow();
  });

  test('environment variables override the JSON config', () => {
    process.env.GHOST_STORAGE_ADAPTER_R2_BUCKET = 'from-env';
    process.env.GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES = 'false';
    const {adapter} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES: true,
    });
    expect(adapter['bucket']).toBe('from-env');
    expect(adapter['responsiveImages']).toBe(false);
  });

  test('an explicit false in the JSON config is respected', () => {
    const {adapter} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL: false,
      GHOST_STORAGE_ADAPTER_R2_GHOST_RESIZE: false,
    });
    expect(adapter['saveOriginal']).toBe(false);
    expect(adapter['ghostResize']).toBe(false);
  });

  test('accepts string booleans from env-style config', () => {
    const {adapter} = makeAdapter({storage_type_media: 'true'});
    expect(adapter.storagePath).toBe('content/media');
  });

  test('rejects invalid boolean values', () => {
    expect(() =>
      makeAdapter({GHOST_STORAGE_ADAPTER_R2_UUID_NAME: 'yes'})
    ).toThrow('GHOST_STORAGE_ADAPTER_R2_UUID_NAME');
  });

  test('does not mutate the config object Ghost passes in', () => {
    const config = {...BASE_CONFIG};
    const before = JSON.stringify(config);
    new CloudflareR2Adapter({...config, s3Client: new FakeS3()});
    expect(JSON.stringify(config)).toBe(before);
  });

  test('exposes storagePath and staticFileURLPrefix for Ghost importers', () => {
    const {adapter} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: '/blog/',
    });
    expect(adapter.storagePath).toBe('content/images');
    expect(adapter.staticFileURLPrefix).toBe('content/images');
  });

  test('implements every method Ghost requires', () => {
    const {adapter} = makeAdapter(RESPONSIVE);
    const required = [...adapter.requiredFns, 'saveRaw', 'urlToPath'];
    for (const fn of required) {
      expect(typeof (adapter as unknown as Record<string, unknown>)[fn]).toBe(
        'function'
      );
    }
  });
});

describe('save(): image uploads', () => {
  test('stores a new upload under YYYY/MM and returns the CDN URL', async () => {
    const {adapter, s3} = makeAdapter();
    const file = await writeImage(path.join(tmpDir(), 'upload-tmp'));

    const url = await adapter.save({
      name: 'photo.jpg',
      path: file,
      type: 'image/jpeg',
    });

    expect(url).toBe(`${CDN}/content/images/${yearMonth}/photo.jpg`);
    const obj = s3.objects.get(`content/images/${yearMonth}/photo.jpg`);
    expect(obj?.contentType).toBe('image/jpeg');
    expect(obj?.cacheControl).toMatch(/max-age=/);
  });

  test('detects the content type from the name when Ghost sends none', async () => {
    const {adapter, s3} = makeAdapter();
    const file = await writeImage(path.join(tmpDir(), 'tmp'), 10, 10, 'png');
    await adapter.save({name: 'logo.png', path: file});
    expect(
      s3.objects.get(`content/images/${yearMonth}/logo.png`)?.contentType
    ).toBe('image/png');
  });

  test('generates a unique name when the file already exists', async () => {
    const {adapter} = makeAdapter();
    const file = await writeImage(path.join(tmpDir(), 'tmp'));
    await adapter.save({name: 'photo.jpg', path: file});
    const second = await adapter.save({name: 'photo.jpg', path: file});
    expect(second).toBe(`${CDN}/content/images/${yearMonth}/photo-1.jpg`);
  });

  test('Ghost resize flow: the _o original lands next to the resized image', async () => {
    // Mirrors core/server/api/endpoints/images.js in Ghost 6
    const {adapter, s3} = makeAdapter();
    const dir = tmpDir();
    const original = await writeImage(path.join(dir, 'upload'));
    const processed = await writeImage(
      path.join(dir, 'upload_processed'),
      400,
      300
    );

    const processedUrl = await adapter.save({name: 'cat.jpg', path: processed});
    const processedPath = adapter.urlToPath(processedUrl);
    expect(processedPath).toBe(`${yearMonth}/cat.jpg`);

    await adapter.save(
      {name: 'cat_o.jpg', path: original},
      path.dirname(processedPath)
    );

    expect(s3.keys()).toEqual([
      `content/images/${yearMonth}/cat.jpg`,
      `content/images/${yearMonth}/cat_o.jpg`,
    ]);
  });

  test('SAVE_ORIGINAL=false skips uploading the _o original', async () => {
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL: false,
    });
    const dir = tmpDir();
    const original = await writeImage(path.join(dir, 'upload'));
    const processed = await writeImage(path.join(dir, 'upload_processed'));

    const url = await adapter.save({name: 'cat.jpg', path: processed});
    await adapter.save(
      {name: 'cat_o.jpg', path: original},
      path.dirname(adapter.urlToPath(url))
    );

    expect(s3.keys()).toEqual([`content/images/${yearMonth}/cat.jpg`]);
  });

  test('a fresh upload named *_o is stored even with SAVE_ORIGINAL=false', async () => {
    // Ghost saves non-resizable images (or all images with resize off)
    // directly from the multer temp path, without a targetDir.
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL: false,
    });
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const file = writeFile(path.join(tmpDir(), 'upload'), svg);

    const url = await adapter.save({name: 'logo_o.svg', path: file});

    const key = `content/images/${yearMonth}/logo_o.svg`;
    expect(url).toBe(`${CDN}/${key}`);
    expect(s3.keys()).toEqual([key]);
  });

  test('UUID_NAME renames new uploads but keeps the name of the _o original', async () => {
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_UUID_NAME: true,
    });
    const dir = tmpDir();
    const original = await writeImage(path.join(dir, 'upload'));
    const processed = await writeImage(path.join(dir, 'upload_processed'));

    const url = await adapter.save({name: 'cat.jpg', path: processed});
    const rel = adapter.urlToPath(url);
    expect(path.basename(rel)).toMatch(/^[0-9a-f-]{36}\.jpg$/);

    const uuid = path.basename(rel, '.jpg');
    await adapter.save(
      {name: `${uuid}_o.jpg`, path: original},
      path.dirname(rel)
    );

    expect(s3.keys()).toContain(`content/images/${yearMonth}/${uuid}_o.jpg`);
  });

  test('stores the original name in metadata, encoding non-ASCII names', async () => {
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_SAVE_ORIG_NAME_METADATA: true,
      GHOST_STORAGE_ADAPTER_R2_UUID_NAME: true,
    });
    const file = await writeImage(path.join(tmpDir(), 'tmp'), 10, 10);

    const url = await adapter.save({
      name: 'kucing.jpg',
      originalname: 'kucing lucu.jpg',
      path: file,
    });
    const key = url.slice(CDN.length + 1);
    expect(s3.objects.get(key)?.metadata).toEqual({
      original_name: 'kucing lucu.jpg',
    });

    const url2 = await adapter.save({name: 'город.jpg', path: file});
    expect(s3.objects.get(url2.slice(CDN.length + 1))?.metadata).toEqual({
      original_name: encodeURIComponent('город.jpg'),
    });
  });

  test('CONTENT_PREFIX is applied to keys and URLs', async () => {
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: '/blog_data',
    });
    const file = await writeImage(path.join(tmpDir(), 'tmp'), 10, 10);
    const url = await adapter.save({name: 'a.jpg', path: file});
    expect(url).toBe(`${CDN}/blog_data/content/images/${yearMonth}/a.jpg`);
    expect(s3.keys()).toEqual([`blog_data/content/images/${yearMonth}/a.jpg`]);
    expect(adapter.urlToPath(url)).toBe(`${yearMonth}/a.jpg`);
  });
});

describe('save(): responsive images', () => {
  test('writes size/wN copies that never upscale', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(
      path.join(tmpDir(), 'upload_processed'),
      800,
      600
    );

    await adapter.save({name: 'wide.jpg', path: file});

    expect(s3.keys()).toEqual([
      `content/images/${yearMonth}/wide.jpg`,
      `content/images/size/w1000/${yearMonth}/wide.jpg`,
      `content/images/size/w256h256/${yearMonth}/wide.jpg`,
      `content/images/size/w256h256/format/jpeg/${yearMonth}/wide.jpg`,
      `content/images/size/w300/${yearMonth}/wide.jpg`,
      `content/images/size/w600/${yearMonth}/wide.jpg`,
    ]);
    const w300 = s3.objects.get(
      `content/images/size/w300/${yearMonth}/wide.jpg`
    )!;
    expect((await sharp(w300.body).metadata()).width).toBe(300);
    const w1000 = s3.objects.get(
      `content/images/size/w1000/${yearMonth}/wide.jpg`
    )!;
    expect((await sharp(w1000.body).metadata()).width).toBe(800);
  });

  test('resized copies use the same name even if one already exists', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    s3.objects.set(`content/images/size/w300/${yearMonth}/dup.jpg`, {
      body: Buffer.from('stale'),
    });
    const file = await writeImage(path.join(tmpDir(), 'tmp'), 400, 300);

    await adapter.save({name: 'dup.jpg', path: file});

    expect(s3.keys()).not.toContain(
      `content/images/size/w300/${yearMonth}/dup-1.jpg`
    );
    const w300 = s3.objects.get(
      `content/images/size/w300/${yearMonth}/dup.jpg`
    )!;
    expect(w300.body.toString()).not.toBe('stale');
  });

  test('does not generate sizes for the _o original', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(path.join(tmpDir(), 'upload'), 400, 300);
    await adapter.save({name: 'cat_o.jpg', path: file}, yearMonth);
    expect(s3.keys()).toEqual([`content/images/${yearMonth}/cat_o.jpg`]);
  });

  test('generates sizes for a fresh upload that is named *_o', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(path.join(tmpDir(), 'upload'), 400, 300);
    await adapter.save({name: 'photo_o.jpg', path: file});
    expect(s3.keys()).toContain(
      `content/images/size/w300/${yearMonth}/photo_o.jpg`
    );
  });

  test('copies formats sharp should not resize (svg) unchanged', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
    const file = writeFile(path.join(tmpDir(), 'tmp'), svg);

    await adapter.save({name: 'icon.svg', path: file});

    const copy = s3.objects.get(
      `content/images/size/w300/${yearMonth}/icon.svg`
    );
    expect(copy?.body.toString()).toBe(svg);
    expect(copy?.contentType).toBe('image/svg+xml');
  });
});

describe('save(): publication icon size', () => {
  // Ghost always requests the icon at a w256h256 size: lib/image/blog-icon.js
  // for the site, output/settings.js for Ghost Admin. The upload itself does
  // not say it is an icon, so every image that could become one needs them.
  const adminKey = (name: string) =>
    `content/images/size/w256h256/${yearMonth}/${name}`;
  const siteKey = (name: string, format: string) =>
    `content/images/size/w256h256/format/${format}/${yearMonth}/${name}`;

  test('png: one 256x256 copy serves both the site and Ghost Admin', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(path.join(tmpDir(), 'up'), 1266, 1266, 'png');

    await adapter.save({name: 'icon.png', path: file, type: 'image/png'});

    const icon = s3.objects.get(adminKey('icon.png'))!;
    expect(icon.contentType).toBe('image/png');
    expect(await sharp(icon.body).metadata()).toMatchObject({
      format: 'png',
      width: 256,
      height: 256,
    });
    expect(s3.keys().filter(k => k.includes('/format/'))).toEqual([]);
  });

  test('jpg: the site asks for format/jpeg, Ghost Admin for the plain size', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(path.join(tmpDir(), 'up'), 800, 600);

    await adapter.save({name: 'icon.jpg', path: file});

    for (const key of [adminKey('icon.jpg'), siteKey('icon.jpg', 'jpeg')]) {
      const icon = s3.objects.get(key)!;
      expect(icon.contentType).toBe('image/jpeg');
      expect(await sharp(icon.body).metadata()).toMatchObject({
        format: 'jpeg',
        width: 256,
        height: 256,
      });
    }
  });

  test('webp: the site copy is converted to png', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = writeFile(
      path.join(tmpDir(), 'up'),
      await sharp({
        create: {width: 300, height: 300, channels: 3, background: 'red'},
      })
        .webp()
        .toBuffer()
    );

    await adapter.save({name: 'icon.webp', path: file, type: 'image/webp'});

    const admin = s3.objects.get(adminKey('icon.webp'))!;
    expect(admin.contentType).toBe('image/webp');
    expect((await sharp(admin.body).metadata()).format).toBe('webp');
    const site = s3.objects.get(siteKey('icon.webp', 'png'))!;
    expect(site.contentType).toBe('image/png');
    expect((await sharp(site.body).metadata()).format).toBe('png');
  });

  test('svg: copied for Ghost Admin, rendered to png for the site', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><rect width="60" height="60"/></svg>';
    const file = writeFile(path.join(tmpDir(), 'up'), svg);

    await adapter.save({name: 'icon.svg', path: file});

    const admin = s3.objects.get(adminKey('icon.svg'))!;
    expect(admin.body.toString()).toBe(svg);
    expect(admin.contentType).toBe('image/svg+xml');
    const site = s3.objects.get(siteKey('icon.svg', 'png'))!;
    expect(site.contentType).toBe('image/png');
    expect((await sharp(site.body).metadata()).width).toBe(256);
  });

  test('ico: copied unchanged for Ghost Admin; the site uses the original', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = writeFile(path.join(tmpDir(), 'up'), 'ico-bytes');

    await adapter.save({name: 'icon.ico', path: file});

    expect(s3.objects.get(adminKey('icon.ico'))!.body.toString()).toBe(
      'ico-bytes'
    );
    expect(s3.keys().filter(k => k.includes('/format/'))).toEqual([]);
  });

  test('icons smaller than 256px are not enlarged', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(path.join(tmpDir(), 'up'), 60, 60, 'png');
    await adapter.save({name: 'small.png', path: file});
    const icon = s3.objects.get(adminKey('small.png'))!;
    expect((await sharp(icon.body).metadata()).width).toBe(60);
  });

  test('an svg that cannot be rendered is still uploaded', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = writeFile(path.join(tmpDir(), 'up'), '<svg');

    await expect(
      adapter.save({name: 'broken.svg', path: file})
    ).resolves.toContain('/broken.svg');
    expect(s3.keys()).toContain(adminKey('broken.svg'));
    expect(s3.keys()).not.toContain(siteKey('broken.svg', 'png'));
  });

  test('no icon size without responsive images or for the _o original', async () => {
    const off = makeAdapter();
    const file = await writeImage(path.join(tmpDir(), 'up'), 300, 300, 'png');
    await off.adapter.save({name: 'icon.png', path: file});
    expect(off.s3.keys()).toEqual([`content/images/${yearMonth}/icon.png`]);

    const on = makeAdapter(RESPONSIVE);
    await on.adapter.save({name: 'icon_o.png', path: file}, yearMonth);
    expect(on.s3.keys()).toEqual([`content/images/${yearMonth}/icon_o.png`]);
  });

  test('delete removes the converted copy too', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = writeFile(
      path.join(tmpDir(), 'up'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"/>'
    );
    const url = await adapter.save({name: 'gone.svg', path: file});
    expect(s3.keys()).toContain(siteKey('gone.svg', 'png'));
    await adapter.delete(adapter.urlToPath(url));
    expect(s3.keys()).toEqual([]);
  });
});

describe('media and files', () => {
  test('media thumbnail flow keeps the thumbnail next to the video', async () => {
    // Mirrors uploadThumbnail in core/server/api/endpoints/media.js
    const {adapter, s3} = makeAdapter({storage_type_media: true});
    const dir = tmpDir();
    const video = writeFile(path.join(dir, 'video-tmp'), Buffer.alloc(2048, 1));
    const thumb = await writeImage(path.join(dir, 'thumb-tmp'), 10, 10);

    const videoUrl = await adapter.save({
      name: 'clip.mp4',
      path: video,
      type: 'video/mp4',
    });
    expect(videoUrl).toBe(`${CDN}/content/media/${yearMonth}/clip.mp4`);

    const targetDir = path.dirname(adapter.urlToPath(videoUrl));
    const thumbUrl = await adapter.save(
      {name: 'clip_thumb.jpg', path: thumb},
      targetDir
    );

    expect(thumbUrl).toBe(`${CDN}/content/media/${yearMonth}/clip_thumb.jpg`);
    expect(
      s3.objects.get(`content/media/${yearMonth}/clip.mp4`)?.body.length
    ).toBe(2048);
  });

  test('files storage never renames to a UUID', async () => {
    const {adapter} = makeAdapter({
      storage_type_files: true,
      GHOST_STORAGE_ADAPTER_R2_UUID_NAME: true,
    });
    const file = writeFile(path.join(tmpDir(), 'tmp'), 'pdf');
    const url = await adapter.save({name: 'report.pdf', path: file});
    expect(url).toBe(`${CDN}/content/files/${yearMonth}/report.pdf`);
  });

  test('a custom URL prefix is used for keys', async () => {
    const {adapter} = makeAdapter({
      storage_type_files: true,
      GHOST_STORAGE_ADAPTER_R2_FILES_URL_PREFIX: '/downloads/',
    });
    const file = writeFile(path.join(tmpDir(), 'tmp'), 'x');
    const url = await adapter.save({name: 'a.txt', path: file});
    expect(url).toBe(`${CDN}/downloads/${yearMonth}/a.txt`);
  });

  test('CSV import staging: save to storagePath, then urlToPath/readStream/delete', async () => {
    // Mirrors core/server/services/content-import/import/staged-file.js
    const {adapter, s3} = makeAdapter({storage_type_files: true});
    const file = writeFile(path.join(tmpDir(), 'tmp'), 'a,b\n1,2\n');

    const url = await adapter.save(
      {name: 'content-csv-import-1', path: file},
      adapter.storagePath
    );
    const key = adapter.urlToPath(url);
    expect(key).toBe('content-csv-import-1');

    const stream = await adapter.readStream({path: key});
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('a,b\n1,2\n');

    await adapter.delete(key);
    expect(s3.keys()).toEqual([]);
  });
});

describe('Ghost importer', () => {
  test('image import keeps the exported path and can be rolled back', async () => {
    // Mirrors data/importer/handlers/image.js + importers/content-file-importer.js
    const {adapter, s3} = makeAdapter({
      ...RESPONSIVE,
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: 'blog',
      GHOST_STORAGE_ADAPTER_R2_UUID_NAME: true,
    });
    const file = await writeImage(
      path.join(tmpDir(), 'zip', 'img.jpg'),
      400,
      300
    );
    const image = {
      name: '2022/12/img.jpg',
      path: file,
      targetDir: path.join(adapter.storagePath, '2022/12'),
    };

    const unique = await adapter.getUniqueFileName(image, image.targetDir);
    expect(path.relative(adapter.storagePath, unique)).toBe('2022/12/img.jpg');

    const stored = await adapter.save(image, image.targetDir);
    expect(stored).toBe(`${CDN}/blog/content/images/2022/12/img.jpg`);
    expect(s3.keys()).toContain(
      'blog/content/images/size/w300/2022/12/img.jpg'
    );

    const storedPath = adapter.urlToPath(stored);
    await adapter.delete(
      path.posix.basename(storedPath),
      path.posix.dirname(storedPath)
    );
    expect(s3.keys()).toEqual([]);
  });

  test('accepts absolute filesystem target directories', async () => {
    const {adapter} = makeAdapter();
    const file = await writeImage(path.join(tmpDir(), 'tmp'), 10, 10);
    const url = await adapter.save(
      {name: 'x.jpg', path: file},
      '/var/lib/ghost/content/images/2021/08'
    );
    expect(url).toBe(`${CDN}/content/images/2021/08/x.jpg`);
  });

  test('external media inliner flow uses getTargetDir + saveRaw', async () => {
    // Mirrors core/server/services/media-inliner/external-media-inliner.js
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const targetDir = adapter.getTargetDir(adapter.storagePath);
    const unique = await adapter.getUniqueFileName(
      {name: 'remote.png', path: ''},
      targetDir
    );
    const targetPath = path.relative(adapter.storagePath, unique);

    const url = await adapter.saveRaw(Buffer.from('png'), targetPath);

    expect(url).toBe(`${CDN}/content/images/${yearMonth}/remote.png`);
    expect(
      s3.objects.get(`content/images/${yearMonth}/remote.png`)?.contentType
    ).toBe('image/png');
  });
});

describe('saveRaw(), read(), exists(), delete()', () => {
  test('saveRaw stores at the exact path (oEmbed thumbnails)', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const url = await adapter.saveRaw(
      Buffer.from('jpg'),
      'thumbnail/video-abc.jpg'
    );
    expect(url).toBe(`${CDN}/content/images/thumbnail/video-abc.jpg`);
    expect(s3.keys()).toEqual(['content/images/thumbnail/video-abc.jpg']);
  });

  test('saveRaw handles on-demand size paths from handle-image-sizes', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    await adapter.saveRaw(Buffer.from('x'), '/size/w600/2024/05/a.jpg');
    expect(s3.keys()).toEqual(['content/images/size/w600/2024/05/a.jpg']);
  });

  test('read accepts relative paths, site paths and CDN URLs', async () => {
    const {adapter} = makeAdapter({
      ...RESPONSIVE,
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: 'blog',
    });
    await adapter.saveRaw(Buffer.from('hello'), '2024/05/a.txt');

    for (const p of [
      '2024/05/a.txt',
      '/2024/05/a.txt',
      '/content/images/2024/05/a.txt',
      `${CDN}/blog/content/images/2024/05/a.txt`,
    ]) {
      expect((await adapter.read({path: p})).toString()).toBe('hello');
    }
  });

  test('read rejects with a NotFound error Ghost answers with 404', async () => {
    // handle-image-sizes calls next() for errorType NotFoundError; Ghost's
    // error handler turns statusCode 404 into a 404 response.
    const {adapter} = makeAdapter();
    await expect(adapter.read({path: 'nope.jpg'})).rejects.toMatchObject({
      code: 'ENOENT',
      errorType: 'NotFoundError',
      statusCode: 404,
    });
  });

  test('exists() reports false for 404 and rethrows other errors', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    await adapter.saveRaw(Buffer.from('x'), '2024/05/a.jpg');
    await expect(adapter.exists('a.jpg', '2024/05')).resolves.toBe(true);
    await expect(adapter.exists('b.jpg', '2024/05')).resolves.toBe(false);

    s3.failNext = Object.assign(new Error('Forbidden'), {
      name: 'AccessDenied',
      $metadata: {httpStatusCode: 403},
    });
    await expect(adapter.exists('a.jpg', '2024/05')).rejects.toThrow(
      'Forbidden'
    );
  });

  test('delete removes the file and its responsive sizes', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    const file = await writeImage(path.join(tmpDir(), 'tmp'), 400, 300);
    const url = await adapter.save({name: 'gone.jpg', path: file});
    expect(s3.keys().length).toBe(6);

    await adapter.delete(adapter.urlToPath(url));
    expect(s3.keys()).toEqual([]);
    await expect(adapter.delete('missing.jpg')).resolves.toBeUndefined();
  });

  test('rejects paths that escape the storage', async () => {
    const {adapter} = makeAdapter();
    expect(() => adapter.toRelativePath('../../etc/passwd')).toThrow();
    await expect(adapter.read({path: '../secret'})).rejects.toThrow();
  });

  test('urlToPath rejects a URL with no file', () => {
    const {adapter} = makeAdapter();
    expect(() => adapter.urlToPath(`${CDN}/content/images/`)).toThrow();
  });
});

describe('review fixes', () => {
  test('images storage hides saveRaw unless responsive images are on', () => {
    // Ghost emits srcset for CDN images whenever saveRaw is a function.
    expect(makeAdapter().adapter.saveRaw).toBeUndefined();
    expect(typeof makeAdapter(RESPONSIVE).adapter.saveRaw).toBe('function');
    expect(typeof makeAdapter({storage_type_media: true}).adapter.saveRaw).toBe(
      'function'
    );
    expect(typeof makeAdapter({storage_type_files: true}).adapter.saveRaw).toBe(
      'function'
    );
  });

  test('query strings and fragments never reach object keys', async () => {
    // handle-image-sizes passes req.url, query string included
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    await adapter.saveRaw(Buffer.from('x'), '/size/w600/2024/05/a.jpg?v=1');
    expect(s3.keys()).toEqual(['content/images/size/w600/2024/05/a.jpg']);
    await expect(adapter.exists('/size/w600/2024/05/a.jpg?v=2')).resolves.toBe(
      true
    );
    expect(adapter.toRelativePath(`${CDN}/content/images/a.jpg#x`)).toBe(
      'a.jpg'
    );
  });

  test('a CONTENT_PREFIX equal to the start of the storage path', async () => {
    const {adapter, s3} = makeAdapter({
      ...RESPONSIVE,
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: '/content',
    });
    await adapter.saveRaw(Buffer.from('x'), '2024/05/a.jpg');
    expect(s3.keys()).toEqual(['content/content/images/2024/05/a.jpg']);

    for (const p of [
      '2024/05/a.jpg',
      '/content/images/2024/05/a.jpg',
      `${CDN}/content/content/images/2024/05/a.jpg`,
    ]) {
      expect(adapter.toRelativePath(p)).toBe('2024/05/a.jpg');
    }
  });

  test('saveRaw labels format-converted sizes with the converted type', async () => {
    const {adapter, s3} = makeAdapter(RESPONSIVE);
    await adapter.saveRaw(
      Buffer.from('x'),
      '/size/w600/format/avif/2024/05/a.jpg'
    );
    await adapter.saveRaw(
      Buffer.from('x'),
      '/size/w600/format/webp/2024/05/a.jpg'
    );
    await adapter.saveRaw(Buffer.from('x'), '/size/w600/2024/05/a.jpg');
    const type = (k: string) =>
      s3.objects.get(`content/images/${k}`)?.contentType;
    expect(type('size/w600/format/avif/2024/05/a.jpg')).toBe('image/avif');
    expect(type('size/w600/format/webp/2024/05/a.jpg')).toBe('image/webp');
    expect(type('size/w600/2024/05/a.jpg')).toBe('image/jpeg');
  });

  test('large media is uploaded in Buffer parts that can be retried', async () => {
    const {adapter, s3} = makeAdapter({
      storage_type_media: true,
      multipartThresholdBytes: 1000,
      multipartPartSizeBytes: 400,
    });
    const content = Buffer.alloc(1000);
    for (let i = 0; i < content.length; i++) content[i] = i % 251;
    const file = writeFile(path.join(tmpDir(), 'v'), content);

    const url = await adapter.save({
      name: 'big.mp4',
      path: file,
      type: 'video/mp4',
    });

    const obj = s3.objects.get(url.slice(CDN.length + 1))!;
    expect(obj.body.equals(content)).toBe(true);
    expect(obj.contentType).toBe('video/mp4');
    expect(s3.commands.filter(c => c === 'UploadPartCommand').length).toBe(3);
    expect(s3.commands).not.toContain('PutObjectCommand');
  });

  test('small media is sent as a Buffer, not a stream', async () => {
    const {adapter, s3} = makeAdapter({storage_type_media: true});
    const file = writeFile(path.join(tmpDir(), 'v'), Buffer.alloc(10, 1));
    await adapter.save({name: 'small.mp4', path: file});
    expect(s3.commands).toEqual(['HeadObjectCommand', 'PutObjectCommand']);
  });

  test('a failed multipart upload is aborted and leaves no object', async () => {
    const {adapter, s3} = makeAdapter({
      storage_type_files: true,
      multipartThresholdBytes: 10,
      multipartPartSizeBytes: 10,
    });
    const file = writeFile(path.join(tmpDir(), 'f'), Buffer.alloc(35, 2));
    s3.failOn = {command: 'UploadPartCommand', error: new Error('reset')};

    await expect(adapter.save({name: 'f.zip', path: file})).rejects.toThrow(
      'reset'
    );
    expect(s3.aborted).toEqual(['upload-1']);
    expect(s3.uploads.size).toBe(0);
    expect(s3.keys()).toEqual([]);
  });
});

describe('serve()', () => {
  function run(
    adapter: CloudflareR2Adapter,
    reqPath: string,
    host = 'blog.example.com'
  ) {
    const res = {redirect: jest.fn()};
    const next = jest.fn();
    adapter.serve()(
      {path: reqPath, get: () => host} as never,
      res as never,
      next
    );
    return {res, next};
  }

  test('redirects old /content/images URLs to the CDN', () => {
    const {adapter} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: 'blog',
    });
    const {res, next} = run(adapter, '/2024/05/a.jpg');
    expect(res.redirect).toHaveBeenCalledWith(
      302,
      `${CDN}/blog/content/images/2024/05/a.jpg`
    );
    expect(next).not.toHaveBeenCalled();
  });

  test('does not redirect to itself when the domain is the Ghost site', () => {
    const {adapter} = makeAdapter();
    const {res, next} = run(adapter, '/2024/05/a.jpg', 'cdn.example.com');
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  test('passes through the bare prefix', () => {
    const {adapter} = makeAdapter();
    const {res, next} = run(adapter, '/');
    expect(res.redirect).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});
