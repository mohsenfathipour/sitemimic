# Site Mimic

Clones a website into a clean, offline theme. It visits the site, groups pages that share a layout, and saves **one HTML template per layout** with its CSS, JavaScript, images and fonts. Trackers are removed.

Use it on sites you own or have permission to copy.

## Install

Needs Node.js 22.18 or later.

```sh
npm install
npx playwright install chromium   # for sites that need JavaScript; an installed Chrome also works
npm link                          # makes the `mimic` command available
```

## Use

```sh
mimic example.com        # clone into ./mimics/example.com
mimic panel              # web panel at http://127.0.0.1:4321
mimic list               # sites you have cloned
mimic zip example.com    # save a clone as a ZIP file
mimic --help             # all options
```

```
mimics/example.com/
├── home.html
├── blog-list.html
├── blog-post.html       one stands in for every post
├── partials/            the header and footer that templates share
├── assets/{css,js,img,fonts,media,other}/
└── mimic.json           which pages each template covers, and anything that failed
```

A second clone of the same site is refused unless you pass `--force`, because it would replace your edits.

For scripts, `--json` prints the full result and `--quiet` prints only the output folder. The exit code is 0 on success, 1 on failure and 130 when cancelled.

## Settings

The panel's Settings page writes `mimic.config.json` in the current folder. The command line reads the same file, and flags override it.

| Problem | Try |
| --- | --- |
| Different layouts were merged | Raise `--similarity` (for example `0.8`) |
| Too many near-identical templates | Lower `--similarity` (for example `0.5`) |
| A layout is missing | Raise `--max-pages` or `--max-depth` |
| Content is missing | `--render browser` |
| Menus or sliders do not work | `--scripts keep` |

## Good to know

- Templates are complete pages. Files in `partials/` are copies for reuse in a CMS or framework, and their paths are relative to the main folder.
- Links go to the template that stands in for the target page. Unknown targets become `#`, with the original in `data-mimic-href`.
- Forms are disconnected so a copy never submits to the live site. The original is in `data-mimic-action`.
- App-style pages (React, Vue, Next.js) are saved as rendered HTML without their scripts.
- Files that only JavaScript requests are not saved. Embedded frames such as YouTube still need a connection.
- Browsers block JavaScript modules in files opened from disk. Use the panel's preview for those sites.
- Sites behind a login or bot protection are not supported.

## Develop

```sh
npm run dev -- example.com   # run from source
npm run check                # lint, types and tests
npm run fix                  # apply formatting and safe lint fixes
```
