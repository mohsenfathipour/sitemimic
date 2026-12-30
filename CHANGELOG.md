# Changelog

## Unreleased

### Added
- Desktop app for Windows, Mac and Linux, for using Site Mimic without a terminal or Node.js. Clones are saved in Site Mimic in your Documents folder.
- Panel: a Home page to start a clone, follow the running one, resume a stopped one, and see your recent sites and the space they use.

### Changed
- Panel: new design with icons, rounded cards, a progress ring for running clones, and a menu at the bottom of the screen on phones.

### Fixed
- Panel: New clone puts the cursor in the address field.

## 1.5.0

After updating, run `npm install`: this version has a new dependency, esbuild.

### Added
- The panel says when Site Mimic was updated and the panel needs a restart.
- Panel: Open folder on a site's page shows its files in Finder or your file manager.
- Scripts that load only when a page needs them, such as carousels, maps and pop-ups in sites built with Vite, are saved too.
- Pages with modern (module) scripts now work when you open them straight from the folder. The scripts of each page are joined into one file.
- `--run-scripts`, or Run scripts to find more files in the panel: opens the finished pages in a browser and saves the files whose names scripts build while running. Off by default, because it makes a clone much slower.
- A clone waits up to 10 minutes when the connection drops. Pages that still fail because of the connection get one more try at the end.

### Changed
- Panel: skipped links are one line that opens to a short list.

## 1.4.0

### Added
- Save every page at its original path, with links that open the exact local page (`--save pages`, or What to save on the New clone page). Templates stay the default.
- Project names (`--name`, or Project name on the New clone page), so one site can have several clones.
- Stopped runs that save every page can be resumed (`--resume`).
- Runs show time spent, estimated time left, speed, size, and pages visited, left, found and failed.
- A run that stops at a limit says how many found pages were not visited.
- Protection from endless links such as calendars and filter combinations. Turn it off with `--no-trap-guard`.

### Changed
- There is no page limit by default. A limit can be up to 100,000 pages, and the link depth applies only with a limit.
- Panel: settings are in tabs that show what you changed, and open by themselves on a mistake.
- Panel: New clone shows the replace and resume options only when they apply, and Settings can undo unsaved changes.
- Pages with the same content are saved once.
- Files that a page links to on the same site, such as PDFs, are saved too, and links to them are local.
- Links to a sorted or filtered version of a saved page open that page.
- Pages are kept on disk during a run, so large sites need less memory.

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
