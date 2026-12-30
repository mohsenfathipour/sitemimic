# Changelog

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
