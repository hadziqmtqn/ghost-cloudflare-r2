import path from 'path';
// eslint-disable-next-line n/no-unpublished-import
import {ContentImporter} from '../src/content_importer';
import {clearAdapterEnv, makeAdapter, tmpDir, writeImage} from './helpers';

beforeEach(() => clearAdapterEnv());

describe('ContentImporter', () => {
  test('uploads content/images with their original paths and skips the rest', async () => {
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: 'blog',
    });
    const root = tmpDir();
    await writeImage(path.join(root, 'content/images/2021/08/a.jpg'), 10, 10);
    await writeImage(path.join(root, 'content/bad/b.jpg'), 10, 10);

    await new ContentImporter(adapter).run(root);

    expect(s3.keys()).toEqual(['blog/content/images/2021/08/a.jpg']);
  });

  test('overwrites existing objects instead of renaming', async () => {
    const {adapter, s3} = makeAdapter();
    s3.objects.set('content/images/2021/08/a.jpg', {body: Buffer.from('old')});
    const root = tmpDir();
    await writeImage(path.join(root, 'content/images/2021/08/a.jpg'), 10, 10);

    await new ContentImporter(adapter).run(root);

    expect(s3.keys()).toEqual(['content/images/2021/08/a.jpg']);
    expect(
      s3.objects.get('content/images/2021/08/a.jpg')?.body.toString()
    ).not.toBe('old');
  });

  test('generates responsive sizes, but not for existing size/ files or _o originals', async () => {
    const {adapter, s3} = makeAdapter({
      GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES: true,
      GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS: '300',
    });
    const root = tmpDir();
    await writeImage(path.join(root, 'content/images/2021/08/a.jpg'), 400, 300);
    await writeImage(
      path.join(root, 'content/images/2021/08/a_o.jpg'),
      400,
      300
    );
    await writeImage(
      path.join(root, 'content/images/size/w600/2021/08/a.jpg'),
      10,
      10
    );

    await new ContentImporter(adapter).run(root);

    expect(s3.keys()).toEqual([
      'content/images/2021/08/a.jpg',
      'content/images/2021/08/a_o.jpg',
      'content/images/size/w256h256/2021/08/a.jpg',
      'content/images/size/w256h256/format/jpeg/2021/08/a.jpg',
      'content/images/size/w300/2021/08/a.jpg',
      'content/images/size/w600/2021/08/a.jpg',
    ]);
  });
});
