# ghost-cloudflare-r2

Cloudflare R2 storage adapter for Ghost (targets Ghost 6, still works on Ghost 5). One TypeScript class in `src/index.ts`, compiled to CommonJS.

## Commands
- `npm test`: compile (`tsc`) → jest → `gts lint`. All three must pass.
- `npx jest <pattern>`: run tests without compiling/linting.
- `npm run fix`: apply prettier/eslint fixes (gts 5, eslint-plugin-n).
- Integration test (skipped by default): `R2_INTEGRATION_ENDPOINT=http://127.0.0.1:9000 npx jest integration`. Any S3-compatible server works; on this machine Docker cannot pull MinIO, so `s3rver` (npm) on port 4569 with keys `S3RVER`/`S3RVER` was used instead.

## Layout
- `src/index.ts`: the adapter (`CloudflareR2Adapter`), config resolution (`resolveConfig`).
- `src/content_importer.ts` + `scripts/run_content_importer.ts`: bulk upload of an existing `content/images` dir (uses `importFile`, overwrites, keeps paths).
- `test/helpers.ts`: `FakeS3` in-memory client injected through the `s3Client` config key, plus image/file fixtures.
- `test/index.test.ts`: unit tests that replay Ghost 6 call flows. `test/integration.test.ts`: real endpoint.
- Install output for Ghost: `build/src/index.js` is copied to the repo root (`build.sh`); root `index.js` is git-ignored.

## How Ghost 6 calls the adapter
Read the Ghost source before changing behaviour (`npm pack ghost@6` and look in `core/server`). Key call sites:
- `api/endpoints/images.js`: `save(processed)`, then `urlToPath(url)`, then `save({name: x_o.jpg}, dirname)` for the original.
- `api/endpoints/media.js`: thumbnail `save(file, dirname(urlToPath(videoUrl)))`.
- `data/importer/handlers/*.js` + `importers/content-file-importer.js`: `getUniqueFileName(file, join(storagePath, dir))`, `save(file, targetDir)`, rollback with `urlToPath` + `delete`. Needs `storagePath` and `staticFileURLPrefix`.
- `services/oembed`, `services/media-inliner`, `frontend/web/middleware/handle-image-sizes.js`: `saveRaw(buffer, relativePath)`.
- `lib/image/image-size.js`: `read({path})` where path may be a full CDN URL.
- Adapter manager (`@tryghost/foundation` adapter-manager): accepts a class whose parent is named `StorageBase` (we use CommonJS `ghost-storage-base` 2.x; 3.x is ESM-only), checks `requiredFns`, calls static `validate(config)` at boot. Ghost also ships its own `S3Storage` adapter, a useful reference.

## Invariants
- Object key = `[CONTENT_PREFIX]/[storagePath]/<relative path>`; URL = `DOMAIN/<key>`. `urlToPath` returns the relative path only.
- `toRelativePath()` is the single place that normalises CDN URLs, site paths, absolute filesystem paths and relative paths, and rejects `..`. Route every incoming path through it.
- A `targetDir` does not mean "import": it is also used for `_o` originals and media thumbnails. Only uploads without `targetDir` get a UUID name.
- `_o` originals are detected by name (`*_o.ext`) and a path not ending in `_processed`; they never get responsive sizes.
- Responsive sizes go to `size/w<width>/<relative path>` with the same name as the original (no uniqueness suffix), `withoutEnlargement`.
- Every image Ghost accepts as a publication icon also gets `size/w256h256/<relative path>` and, for jpg/gif/svg/webp, `size/w256h256/format/<jpeg|png>/<relative path>` (Ghost's `lib/image/blog-icon.js` and `output/settings.js`). `save()` is not told that an upload is an icon.
- Config precedence: env var > JSON config > default; explicit `false` must survive. Do not mutate the config object Ghost passes in.
- `exists()` returns `false` only for 404/NotFound; other errors propagate.
- The images storage exposes `saveRaw` only when responsive images are on: Ghost reads `typeof saveRaw === 'function'` as "emit srcset". Media/files always have it.
- `toRelativePath()` drops `?query`/`#fragment` and strips `CONTENT_PREFIX` only together with the storage path.
- Never send a stream as a request body: the SDK cannot replay it on retry. Use a Buffer, or `uploadMultipart` (Buffer parts) at or above the threshold.
- `read()` not-found errors carry `errorType: 'NotFoundError'` and `statusCode: 404` so Ghost answers 404.
- The S3 client keeps `requestChecksumCalculation/responseChecksumValidation: 'WHEN_REQUIRED'` (R2 compatibility with AWS SDK ≥ 3.729).

## Conventions
- Keep README's config table and CHANGELOG in sync with any config or behaviour change.
- New behaviour needs a test that mirrors the Ghost call site it serves.
