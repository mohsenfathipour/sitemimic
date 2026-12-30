<p align="center">
  <img src="panel/icons/icon.svg" width="80" height="80" alt="Site Mimic logo">
</p>

<h1 align="center">Site Mimic</h1>

<p align="center">
  <b>Turn a website into a clean, offline theme.</b><br>
  One HTML template per layout, from the command line or a local web panel.
</p>

<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-6366f1"></a>
  <img alt="Node.js 22.18+" src="https://img.shields.io/badge/node-22.18%2B-3c873a">
  <a href="https://github.com/mohsenfathipour/sitemimic/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/mohsenfathipour/sitemimic/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://sitemimic.mohsenfathipour.com/"><img alt="Website" src="https://img.shields.io/badge/website-sitemimic-0ea5e9"></a>
</p>

![Site Mimic showing a cloned bookshop: three templates with thumbnails, and a desktop preview of the home page](docs/screenshots/templates.png)

Tools like HTTrack save every page of a site. Site Mimic visits the site, works out which pages share a layout, and keeps one tidy template for each. A blog with 200 posts becomes a single `blog-post.html`, with its CSS, JavaScript, images and fonts beside it.

Use it for redesigns, migrations and backups of sites you own or have permission to copy.

## What you can do

### Clone a site with one command

```bash
mimic example.com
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

Links between pages point to the right template, trackers are removed, and the HTML and CSS are formatted so they are easy to edit. Pages that need JavaScript are opened in a headless browser automatically.

### Run it from a web panel

`mimic panel` opens a panel on your own machine. Start a clone, follow it live and cancel it if you need to.

![Runs page: a clone in progress with a progress bar and a list of fetched pages](docs/screenshots/runs.png)

### Browse and export your clones

Every clone is listed with a thumbnail. Open one to preview its templates at desktop, tablet and mobile widths, see which pages each template covers, or download everything as a ZIP file.

![Sites page: three cloned sites with thumbnails, template counts and sizes](docs/screenshots/sites.png)

## Install

You need Node.js 22.18 or newer.

```bash
git clone https://github.com/mohsenfathipour/sitemimic.git
cd sitemimic
npm install
npx playwright install chromium
npm link
```

Chromium is used for pages that need JavaScript and for thumbnails. If Google Chrome is installed, you can skip that step. `npm link` makes the `mimic` command available everywhere.

## Commands

| Command | What it does |
|---|---|
| `mimic <url>` | Clone a site into `./mimics/<site>` |
| `mimic panel` | Open the web panel at `http://127.0.0.1:4321` |
| `mimic list` | List the sites you have cloned |
| `mimic zip <site>` | Save a clone as a ZIP file |
| `mimic --help` | Show every option |

If the address includes a folder, such as `example.com/docs/`, only pages inside it are visited. End the folder with a slash. Add `--whole-site` to visit everything.

A second clone of the same site is refused unless you add `--force`, because it would replace your edits.

For scripts, `--json` prints the full result and `--quiet` prints only the output folder. The exit code is 0 on success, 1 on failure and 130 when cancelled.

## Configuration

The panel's Settings page saves your defaults to `mimic.config.json` in the current folder. The command line reads the same file, and flags override it. To change something for one run only, use flags or the **Advanced** section on the panel's New clone page. **Clone again** reuses the settings of that clone.

| Flag | Default | Meaning |
|---|---|---|
| `--max-pages` | `100` | Pages to visit |
| `--max-minutes` | none | Stop visiting pages after this long, then build the templates |
| `--include` | all | Visit only matching pages. Repeatable. |
| `--exclude` | none | Never visit matching pages. Repeatable, and wins over `--include`. |
| `--also-visit` | none | Extra page to visit, even outside the folder or patterns. Repeatable. |
| `--max-depth` | `5` | Links to follow from the home page |
| `--concurrency` | `4` | Parallel page requests |
| `--delay` | `200` | Milliseconds between page requests |
| `--retries` | `2` | Extra attempts when the site is busy or the connection drops |
| `--bandwidth` | none | Download speed limit in KB per second. With a low limit, raise `--timeout` too. |
| `--language` | none | Preferred language, such as `fr` or `"fr-FR,fr;q=0.9"` |
| `--proxy` | none | HTTP proxy, such as `http://proxy.example.com:8080` |
| `--render` | `auto` | `auto`, `browser` or `http` |
| `--scripts` | `auto` | `auto`, `keep` or `strip` JavaScript |
| `--similarity` | `0.65` | How alike pages must be to share a template, from 0.1 to 1 |
| `--max-asset-mb` | `25` | Largest file to save |
| `--max-total-mb` | none | Stop saving images, fonts and media after this much |
| `--skip-types` | none | Files to leave on the live site: `images`, `fonts`, `media`, `other` |
| `--whole-site` | off | Visit the whole site even when the address is inside a folder |
| `--ignore-robots` | off | Ignore `robots.txt`. Only for sites you may copy. |

### Patterns

In `--include` and `--exclude`, `*` stands for anything. A pattern that starts with `/` is compared with the path, and any other pattern with the address from the host on. Put patterns in quotes so your shell leaves them alone.

```bash
mimic example.com --exclude "/forum/*" --exclude "*/tag/*"
mimic example.com --include "/blog/*" --also-visit /about/
```

Links on pages that are not visited are not followed, so include the pages that lead to the ones you want. The home page is always visited.

### Private and staging sites

For a site that needs a login, use these flags or **Advanced > Access** on the New clone page.

| Flag | Meaning |
|---|---|
| `--login user` | HTTP login, the kind the browser itself asks for. You are asked for the password. |
| `--cookie "name=value"` | Cookies to send, for example copied from a browser where you are signed in |
| `--header "Name: value"` | Extra header. Repeatable. |
| `--proxy-login user` | Login for the proxy |

```bash
mimic staging.example.com --login preview
```

In scripts, put the passwords in `MIMIC_PASSWORD` and `MIMIC_PROXY_PASSWORD`. You can also write `--login user:password`, but your shell keeps that in its history.

- **Never saved.** `mimic.json`, the ZIP file, your settings and the panel's list of runs only note which kinds were used, such as "login".
- **Sent only to the site itself**, on the same host with or without `www`. Other hosts, including its other subdomains and CDNs, do not receive them, and neither does a plain `http` version of an `https` site.
- **Links such as "log out" and "delete" are not followed** while you are logged in. The check goes by the address, so use an account that cannot change anything.

The clone itself contains whatever the login could see. Check it before you share it.

## Security

The panel has no login. It listens only on `127.0.0.1` and refuses requests from other websites, so do not expose it through a proxy. Previews run on a separate port, which keeps scripts in cloned pages away from the panel.

## FAQ

**Different layouts were merged, or one layout was split. What can I do?**
Raise `--similarity` (for example `0.8`) to split more, or lower it (for example `0.5`) to merge more.

**A layout or some content is missing.**
For a missing layout, raise `--max-pages` or `--max-depth`. For missing content, try `--render browser`.

**Why do menus or sliders not work?**
On app-style sites (React, Vue, Next.js), scripts are removed because they usually break without their server. Try `--scripts keep`.

**Is everything available offline?**
Almost. Files that could not be downloaded keep their live address and are listed in `mimic.json`. Embedded frames such as YouTube need a connection, and files that only JavaScript requests are not saved.

**Why do some links go to `#`?**
Their page was not visited, and the visited pages beside it do not share one layout, so any guess could open the wrong page. Raise `--max-pages` to visit more. The original address is kept in `data-mimic-href`. Forms are disconnected too, so a copy never submits to the live site.

**Does it work on sites that need a login?**
Yes, if it uses an HTTP login or you can supply cookies. See [Private and staging sites](#private-and-staging-sites). Site Mimic does not fill in login forms or get past bot protection.

## Contributing

Issues and pull requests are welcome.

```bash
npm run dev -- example.com   # run from source
npm run check                # lint, types and tests
npm run fix                  # apply formatting and safe lint fixes
```

## License

[MIT](LICENSE)
