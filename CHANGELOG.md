# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-12-22

### Fixed
- The publication icon (favicon) returned 404 from the CDN after an upload. Ghost requests it at `size/w256h256/` and, for JPG, GIF, SVG and WebP, at `size/w256h256/format/<jpeg|png>/`; both are now written when `RESPONSIVE_IMAGES` is on, and removed by `delete()`. Upload an existing icon again to create them.

## [0.2.0] - 2026-12-21

Ghost 6 support. Requires Node.js 20.9+.

### Fixed
- The `_o` original image (Ghost `imageOptimization:resize`) and video thumbnails were stored under an `undefined/` key, because any call with a `targetDir` was treated as an import.
- `urlToPath()` now returns the path relative to the storage (`2024/05/a.jpg`), as Ghost expects.
- `read()` accepts CDN URLs and `/content/images/...` paths, so Ghost can read image dimensions for CDN images.
- `exists()` only reports `false` for "not found"; other errors (credentials, network) are no longer hidden.
- Resized images are written to the exact `size/wN/` path of the original instead of a possibly renamed one, and are never upscaled. Formats sharp should not resize (SVG, ICO) are copied unchanged.
- An explicit `false` in the JSON config for `SAVE_ORIGINAL`, `GHOST_RESIZE` and `RESPONSIVE_IMAGES` was ignored.
- The Ghost config object is no longer mutated.
- Uploads failed with recent AWS SDK versions because R2 does not support its default checksums for every request; checksums are now only sent when required.
- `SAVE_ORIG_NAME_METADATA` no longer fails for non-ASCII names or saves without a multer `originalname`.
- A fresh upload whose name ends in `_o` (e.g. `logo_o.svg`) is no longer mistaken for Ghost's `_o` original copy, which skipped the upload with `SAVE_ORIGINAL=false` and its responsive sizes otherwise.
- Query strings and fragments in request paths no longer end up in object keys.
- A `CONTENT_PREFIX` equal to the start of the storage path (e.g. `content`) no longer produces wrong keys.
- A missing file read by Ghost now results in a 404 instead of a 500.

### Added
- `saveRaw()` stores files (bookmark/oEmbed thumbnails, external media inliner, on-demand image sizes). On the images storage it is only exposed when `RESPONSIVE_IMAGES` is on, because Ghost uses its presence to decide whether to emit `srcset`. Format-converted sizes (`/format/webp/`, `/format/avif/`) get the matching `Content-Type`.
- `delete()` removes the object and its responsive sizes.
- `readStream()`, `storagePath` and `staticFileURLPrefix`, used by Ghost 6's importers.
- `serve()` redirects old `/content/...` URLs on the Ghost site to the CDN.
- Static `validate()`: Ghost 6 reports missing settings at boot.
- Media and files of 32 MiB or more are sent as multipart uploads in 16 MiB parts; failed uploads are aborted.
- `GHOST_STORAGE_ADAPTER_R2_FORCE_PATH_STYLE` for S3-compatible test servers.

### Changed
- `ghost-storage-base` 2.x, `sharp` 0.34, current AWS SDK, TypeScript 5. `uuid` is replaced by `crypto.randomUUID`.
- With UUID names enabled, only new uploads get a UUID; follow-up saves keep the name Ghost chose.
- `srcset` for CDN images on Ghost 6 needs Ghost's `urls:image` setting (see README).
- Tests no longer need MinIO; an optional integration test still runs against an S3-compatible endpoint.

## [0.1.0] - 2023-01-30

### Added
- Option to save the original file name in the object Metadata under the key `original_name`.

### Fixed
- Fixed image generation for testing

## [0.0.1] - 2023-01-29

Initial Release

[0.2.0]: https://github.com/egeldenhuys/ghost-cloudflare-r2/compare/v0.1.1...v0.2.0
[0.1.0]: https://github.com/egeldenhuys/ghost-cloudflare-r2/releases/tag/v0.0.1...v0.1.0
[0.0.1]: https://github.com/egeldenhuys/ghost-cloudflare-r2/releases/tag/v0.0.1
