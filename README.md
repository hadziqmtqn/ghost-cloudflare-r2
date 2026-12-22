# Ghost Cloudflare R2 Storage Adapter
[Cloudflare R2](https://www.cloudflare.com/products/r2/) storage adapter for [Ghost](https://github.com/TryGhost/Ghost).

Supports Ghost 6 (and Ghost 5.x). Requires Node.js 20.9 or newer; Ghost 6 itself requires Node.js 22.

## Features
- Save images, media and files in Cloudflare R2
- Implements the full Ghost 6 storage contract: `save`, `saveRaw`, `exists`, `read`, `readStream`, `delete`, `urlToPath`, `serve`
  - Ghost's `_o` original images, video thumbnails and the content importer store into R2
  - With responsive images on, bookmark (oEmbed) thumbnails and the external media inliner also store images into R2 (see below)
- Large media and files are sent as multipart uploads (32 MiB threshold, 16 MiB parts)
- Pre-generate resized images (`size/wN/...`) for [Responsive Images](https://ghost.org/docs/themes/assets/)
- Save images and media using UUID as name
- Redirect old `/content/images|media|files/...` URLs on the Ghost site to the CDN
- Fails at Ghost boot (not on first upload) when required settings are missing
- Written in TypeScript

## Installation
The adapter can be installed using npm or Docker.

### Clone repo
```bash
# Starting from the Ghost base directory
mkdir -p content/adapters/storage
cd content/adapters/storage
git clone https://github.com/hadziqmtqn/ghost-cloudflare-r2
cd ghost-cloudflare-r2
git checkout v0.2.0
```

### Install using npm
Requires Node.js 20.9+ and `npm`.

```bash
npm install
cp -f ./build/src/index.js ./build/src/index.js.map ./build/src/index.d.ts .
```

### Install using Docker
Requires Docker to be installed. This has the advantage of not requiring you to pollute your server with node and npm if you are already using Docker.

```bash
./build-in-docker.sh
```

The script builds in `node:22-alpine`, so `sharp` is installed for musl. Use it only when Ghost also runs on Alpine; for the
Debian-based `ghost` images (e.g. `ghost:6-bookworm`), run the npm steps above inside the Ghost container instead.

## Configuration
The storage adapter makes use of the following environment variables:

| Environment Variable                               | Description                                                                                                                                                                                         |
|----------------------------------------------------|-----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `GHOST_STORAGE_ADAPTER_R2_ENDPOINT`                | Cloudflare R2 Endpoint. Example: `https://<account_id>.r2.cloudflarestorage.com`                                                                                                                    |
| `GHOST_STORAGE_ADAPTER_R2_ACCESS_KEY_ID`           | Access Key ID from Cloudflare R2 API Token                                                                                                                                                          |
| `GHOST_STORAGE_ADAPTER_R2_SECRET_ACCESS_KEY`       | Secret Access Key from Cloudflare R2 API Token                                                                                                                                                      |
| `GHOST_STORAGE_ADAPTER_R2_BUCKET`                  | R2 Bucket to use for storage                                                                                                                                                                        |
| `GHOST_STORAGE_ADAPTER_R2_DOMAIN`                  | R2 Custom domain to use for serving content                                                                                                                                                         |
| `GHOST_STORAGE_ADAPTER_R2_UUID_NAME`               | Use UUID as name when storing images. May cause issues when used with Responsive Images. Default `false`. Allowed values `true`, `false`                                                            |
| `GHOST_STORAGE_ADAPTER_R2_IMAGES_URL_PREFIX`       | URL prefix to use for storing and serving images from R2. Default `/content/images/`                                                                                                                |
| `GHOST_STORAGE_ADAPTER_R2_MEDIA_URL_PREFIX`        | URL prefix to use for storing and serving media (video) from R2. Default `/content/media/`                                                                                                          |
| `GHOST_STORAGE_ADAPTER_R2_FILES_URL_PREFIX`        | URL prefix to use for storing and serving files from R2. Default `/content/files/`                                                                                                                  |
| `GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX`          | Prefix to apply to all prefixes. Default empty. Must not contain a trailing slash. Example `/blog_data`                                                                                             |
| `GHOST_STORAGE_ADAPTER_R2_GHOST_RESIZE`            | This needs to be set to `false` if Image resizing is disabled for Ghost ( env `imageOptimization__resize`). Default `true`                                                                          |
| `GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES`       | Generate an image for each width specified. Uses undocumented Ghost internal logic to get `srcset` generated. Default `false`. Allowed values `true`, `false`                                       |
| `GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL`           | Save the original unoptimized image. Only applicable if (env `imageOptimization__resize`) is set. Default `true`. Allowed Values `true`, `false`                                                    |
| `GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS`           | Comma separated list of widths to resize the image when saving. This should match the `srcset` of your theme and any Ghost overrides. Default `300,600,1000,1600,400,750,960,1140,1200`             |
| `GHOST_STORAGE_ADAPTER_R2_RESIZE_JPEG_QUALITY`     | Quality to use when resizing JPEG images. Default: `80`                                                                                                                                             |
| `GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL`               | Log level for the storage adapter. Default `info`. Allowed values `trace`, `debug`, `info`, `warn`, `error`, `silent`                                                                              |
| `GHOST_STORAGE_ADAPTER_R2_SAVE_ORIG_NAME_METADATA` | Save the original file name in the object Metadata under the key `original_name`. Useful for correlating original images to images with UUID names. Non-ASCII names are URI-encoded. Default `false`. Allowed values `true`, `false` |
| `GHOST_STORAGE_ADAPTER_R2_FORCE_PATH_STYLE`        | Use path-style bucket URLs. Only needed for other S3-compatible servers (e.g. MinIO). Default `false`                                                                                               |

All environment variables can also be used as keys in the JSON config. Environment variables take precedence over the JSON config.
The following Ghost configuration is required to activate the plugin for `images`, `media`, and `files`:
Alternatively they can be specified as environment variables (See docker-compose example below).
```json
"storage": {
  "active": "ghost-cloudflare-r2",
  "ghost-cloudflare-r2": {
    "GHOST_STORAGE_ADAPTER_R2_ENDPOINT": "https://<account_id>.r2.cloudflarestorage.com"
    ...
  },
  "media": {
    "adapter": "ghost-cloudflare-r2",
    "storage_type_media": true
  },
  "files": {
    "adapter": "ghost-cloudflare-r2",
    "storage_type_files": true
  }
}
```

The section for `media` and `files` can be removed if the adapter should not handle those types.
Tested against the storage adapter contract of Ghost 6.x.
See [Configuring Storage Adapters](https://ghost.org/docs/config/#storage-adapters) for more details.

### Responsive images (`srcset`) on Ghost 6
Ghost 6 only writes `srcset` and `/size/wN/` URLs for images it recognises as its own. For images on the CDN, that means setting Ghost's
`urls:image` config (env `urls__image`) to the CDN base, including `GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX` if you use one:

```yaml
urls__image: https://cdn.example.com          # or https://cdn.example.com/blog_data with a content prefix
GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES: true
```

When `urls:image` points at the CDN, enable `GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES` so the `size/wN/` files exist,
and make `GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS` cover the widths in your theme's `image_sizes` and Ghost's `imageOptimization:contentImageSizes`.
Without `urls:image`, Ghost does not generate `srcset` for CDN images.

Ghost always requests the publication icon (favicon) at `/size/w256h256/`, sometimes converted (`/size/w256h256/format/png/`), with or without
`urls:image`. With `GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES` on, the adapter also writes these sizes for every JPEG, PNG, WebP, GIF, SVG and ICO
upload, because Ghost does not tell it which one is the icon. They do not need to be in `GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS`. With responsive
images off, the icon returns 404 from the CDN. For an icon uploaded with an earlier version, upload it again.

Ghost decides whether to write `srcset` by checking whether the images storage has a `saveRaw` method. So the images storage
only exposes `saveRaw` when `GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES` is `true`. With it off, Ghost keeps bookmark (oEmbed)
thumbnails on the provider's URL, and the external media inliner logs and skips images. Media and files storage always have `saveRaw`.

### Redirects for backwards compatibility
If your blog is already live, and you have sent out newsletters with images, then you no longer have control over the image URLs in the emails.
The URLs will be pointing to `example.com/content/images/*` but you want to serve them from the CDN `cdn.example.com/content/images/*`.

The adapter handles this automatically: Ghost routes `/content/images/*`, `/content/media/*` and `/content/files/*` to the adapter,
which answers with a `302` redirect to the same path on `GHOST_STORAGE_ADAPTER_R2_DOMAIN` (assuming your content has been copied to the CDN, e.g. with the content importer below).
No redirect is sent when `GHOST_STORAGE_ADAPTER_R2_DOMAIN` is the Ghost site itself.

Alternatively you can use [Ghost Redirects](https://ghost.org/tutorials/implementing-redirects/):
```yaml
# Temporary redirect if you might be changing the CDN in the future
302:
  ^\/content\/images\/(.*)$: https://cdn.example.com/content/images/$1
  ^\/content\/media\/(.*)$: https://cdn.example.com/content/media/$1
  ^\/content\/files\/(.*)$: https://cdn.example.com/content/files/$1
```

If you want the flexibility to later change to a different blog domain or CDN you can set
`GHOST_STORAGE_ADAPTER_R2_DOMAIN` to `blog.example.com` and use Ghost to redirect old and new image requests to the CDN.

### Example Docker Compose environment variables
```yaml
environment:
  storage__active: ghost-cloudflare-r2
  storage__media__adapter: ghost-cloudflare-r2
  storage__media__storage_type_media: true
  storage__files__adapter: ghost-cloudflare-r2
  storage__files__storage_type_files: true
  GHOST_STORAGE_ADAPTER_R2_ENDPOINT: https://<account_id>.r2.cloudflarestorage.com
  GHOST_STORAGE_ADAPTER_R2_ACCESS_KEY_ID: xxxxxx
  GHOST_STORAGE_ADAPTER_R2_SECRET_ACCESS_KEY: xxxxxx
  GHOST_STORAGE_ADAPTER_R2_BUCKET: my-ghost-bucket
  GHOST_STORAGE_ADAPTER_R2_DOMAIN: https://cdn.example.com
  GHOST_STORAGE_ADAPTER_R2_UUID_NAME: false  # optional. Default: false
  GHOST_STORAGE_ADAPTER_R2_IMAGES_URL_PREFIX: /content/images/  # optional. Default: /content/images/
  GHOST_STORAGE_ADAPTER_R2_MEDIA_URL_PREFIX: /content/media/  # optional. Default: /content/media/
  GHOST_STORAGE_ADAPTER_R2_FILES_URL_PREFIX: /content/files/  # optional. Default: /content/files/
  GHOST_STORAGE_ADAPTER_R2_CONTENT_PREFIX: ''  # optional. Default: ''
  GHOST_STORAGE_ADAPTER_R2_GHOST_RESIZE: true  # optional. Default: true
  GHOST_STORAGE_ADAPTER_R2_RESPONSIVE_IMAGES: false  # optional. Default: false
  GHOST_STORAGE_ADAPTER_R2_SAVE_ORIGINAL: true  # optional. Default: true
  # Example widths to get Dawn theme working correctly:
  GHOST_STORAGE_ADAPTER_R2_RESIZE_WIDTHS: 300,600,1000,1600,400,750,960,1140,1200 # optional. Default: 300,600,1000,1600,400,750,960,1140,1200
  GHOST_STORAGE_ADAPTER_R2_RESIZE_JPEG_QUALITY: 80  # optional. Default: 80
  GHOST_STORAGE_ADAPTER_R2_LOG_LEVEL: info  # optional. Default: info
  GHOST_STORAGE_ADAPTER_R2_SAVE_ORIG_NAME_METADATA: false  # optional. Default: false
```

## Content importer
`scripts/run_content_importer.ts` uploads an existing `content/images` directory to R2, keeping the original paths and
overwriting existing objects, so it can be re-run safely. See `run-importer-docker.sh`.

## Testing
```bash
npm test   # compile, unit tests, lint
```

Unit tests use an in-memory S3 fake and replay the calls Ghost 6 makes (image upload with `_o` originals, video thumbnails,
the importer, oEmbed `saveRaw`, CSV import staging). They need no network.

`test/integration.test.ts` runs against a real S3-compatible endpoint and is skipped unless `R2_INTEGRATION_ENDPOINT` is set:

```bash
docker compose -f test/docker-compose.yml up -d
R2_INTEGRATION_ENDPOINT=http://127.0.0.1:9000 npx jest integration
```

`R2_INTEGRATION_BUCKET`, `R2_INTEGRATION_ACCESS_KEY_ID` and `R2_INTEGRATION_SECRET_ACCESS_KEY` override the MinIO defaults.
