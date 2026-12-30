# Changelog

## 1.3.0

### Added
- Clone private and staging sites with an HTTP login, cookies or extra headers (`--login`, `--cookie`, `--header`, or Access on the New clone page). They are never saved and are sent only to the site itself.
- HTTP proxy, with or without a login (`--proxy`, `--proxy-login`).
- Preferred language (`--language`), retries (`--retries`) and a download speed limit (`--bandwidth`).

### Changed
- The timeout for a download counts time without data, so large files on slow connections can finish.

## 1.2.0

### Added
- Every setting can be changed for a single run, under Advanced on the New clone page.
- Include and exclude patterns (`--include`, `--exclude`) and extra pages (`--also-visit`).
- Time and total size limits (`--max-minutes`, `--max-total-mb`).
- Leave images, fonts, media or other files on the live site (`--skip-types`).

### Changed
- "Clone again" and "Try again" reuse the settings of that clone or run.

## 1.1.0

### Changed
- A start address inside a folder (`example.com/docs/`) now visits only that folder. Use `--whole-site` for the old behavior.

### Fixed
- Links to pages that were not visited no longer open an unrelated template. They use a template only when nearly all visited pages beside them share it, and become `#` otherwise.
- In a folder of different designs, templates keep their page's own name instead of `folder-detail-2.html`.

## 1.0.0

### Added
- Logo and icons.
- Panel: redesigned with Sites, Runs and Settings views, thumbnails, desktop/tablet/mobile preview, ZIP download and delete.
- Command line: live progress, summary table, `--verbose`, `--quiet`, `--json`, `--zip`, `--open`, and the `list` and `zip` commands.
- Templates: formatted HTML and CSS, and a `partials/` folder with the header and footer that templates share.

### Changed
- A lone page beside a group of similar pages now joins that group more easily.
- Template names use Open Graph and schema.org data, and a page's siblings.
- `mimic panel` opens the browser. Use `--no-browser` to prevent it.
- Progress goes to stderr, so stdout holds only results.

## 0.1.0

- First version: crawler, layout grouping, offline assets and web panel.
