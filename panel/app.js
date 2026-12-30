// Titles and URLs come from cloned sites, so the page is only ever built from
// text nodes and properties, never from HTML strings.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith('aria-') || key.startsWith('data-')) node.setAttribute(key, value);
    else node[key] = value;
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
};

const SETTINGS = [
  [
    'Crawling',
    [
      ['maxPages', 'Page limit', 'number', 'Pages visited to find layouts.'],
      ['maxDepth', 'Link depth', 'number', 'Clicks away from the home page.'],
      ['concurrency', 'Parallel requests', 'number', 'Lower is gentler on the site.'],
      ['delay', 'Delay between pages (ms)', 'number', ''],
      ['timeout', 'Timeout (ms)', 'number', ''],
      ['userAgent', 'User agent', 'text', ''],
      ['respectRobots', 'Respect robots.txt', 'checkbox', 'Turn off only for sites you may copy.'],
      ['subdomains', 'Include subdomains', 'checkbox', 'Visit blog.example.com as part of example.com.'],
      ['wholeSite', 'Leave the starting folder', 'checkbox', 'Off: example.com/docs/ visits only pages inside /docs/.'],
    ],
  ],
  [
    'Templates',
    [
      [
        'render',
        'Page loading',
        { auto: 'Automatic', browser: 'Always use a browser', http: 'Never use a browser' },
        'Automatic uses a browser only when a page needs it.',
      ],
      [
        'scripts',
        'JavaScript',
        { auto: 'Automatic', keep: 'Keep', strip: 'Remove' },
        'Automatic removes it from app-style pages, where it breaks offline.',
      ],
      ['similarity', 'Layout similarity', 'number', 'Higher gives more templates, lower merges more pages.'],
      ['maxAssetMb', 'Largest file (MB)', 'number', 'Bigger files stay on the live site.'],
      ['stripTrackers', 'Remove trackers', 'checkbox', 'Analytics, ads and tag managers.'],
      ['format', 'Format HTML and CSS', 'checkbox', 'Indents the code so it is easy to edit.'],
      ['thumbnails', 'Take thumbnails', 'checkbox', 'Screenshots shown in this panel.'],
    ],
  ],
];
const DEVICES = { Desktop: 1440, Tablet: 820, Mobile: 390 };

let info; // version, defaults, limits and saved settings
let state = { jobs: [], sites: [], previewOrigin: '' };
let update = () => {}; // refreshes the current view when the state changes
let device = 'Desktop';
let timer;

async function api(path, method = 'GET', body) {
  let res;
  try {
    res = await fetch(
      `/api/${path}`,
      body ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { method },
    );
  } catch {
    throw new Error('The panel has stopped. Start it again with: mimic panel');
  }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

let toastTimer;
function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => {
    $('toast').hidden = true;
  }, 5000);
}
const guard = (fn) => async (event) => {
  event?.preventDefault?.();
  try {
    await fn(event);
  } catch (e) {
    toast(e.message);
  }
};

function confirmAction(title, text, action) {
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-yes').textContent = action;
  $('confirm').returnValue = 'no';
  $('confirm').showModal();
  return new Promise((done) => $('confirm').addEventListener('close', () => done($('confirm').returnValue === 'yes'), { once: true }));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const size = (bytes) => (bytes < 1048576 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const siteLink = (name, file) => `#/sites/${encodeURIComponent(name)}${file ? `/${encodeURIComponent(file)}` : ''}`;
const previewUrl = (site, file) =>
  `${state.previewOrigin}/${encodeURIComponent(site)}/${file.split('/').map(encodeURIComponent).join('/')}`;
const thumb = (site, file, version) =>
  file
    ? el('img', { className: 'thumb', alt: '', loading: 'lazy', src: `${previewUrl(site, file)}?v=${encodeURIComponent(version)}` })
    : el('div', { className: 'thumb' });
const heading = (title, sub, ...actions) =>
  el(
    'header',
    { className: 'head' },
    el('div', {}, el('h1', { textContent: title }), sub && el('p', { className: 'muted', textContent: sub })),
    actions.length > 0 && el('div', { className: 'actions' }, ...actions),
  );

/** A labelled input for one setting, with a read() that validates it. */
function settingField([key, label, type, hint], value) {
  const id = `f-${key}`;
  const caption = el('label', { htmlFor: id, textContent: label });
  const help = hint && el('span', { className: 'muted', id: `${id}-hint`, textContent: hint });
  const described = hint ? { 'aria-describedby': `${id}-hint` } : {};
  if (type === 'checkbox') {
    const input = el('input', { type, id, checked: value, ...described });
    return { key, input, read: () => input.checked, node: el('div', { className: 'check' }, input, el('div', {}, caption, help)) };
  }
  let input;
  if (typeof type === 'object') {
    input = el('select', { id, ...described }, ...Object.entries(type).map(([v, text]) => el('option', { value: v, textContent: text })));
  } else {
    const [min, max, whole] = info.ranges[key] ?? [];
    input = el('input', { type, id, required: true, ...described, ...(type === 'number' ? { min, max, step: whole ? 1 : 'any' } : {}) });
  }
  input.value = value;
  return {
    key,
    input,
    read: () => (type === 'number' ? input.valueAsNumber : input.value),
    node: el('div', { className: 'field' }, caption, input, help),
  };
}
const setting = (key) => SETTINGS.flatMap(([, fields]) => fields).find((f) => f[0] === key);
const read = (fields) => Object.fromEntries(fields.map((f) => [f.key, f.read()]));

const views = {
  sites() {
    const list = el('div');
    let last;
    update = () => {
      const key = JSON.stringify(state.sites);
      if (key === last) return;
      last = key;
      list.className = state.sites.length ? 'sites' : 'panel empty';
      list.replaceChildren(
        ...(state.sites.length
          ? state.sites.map((s) =>
              el(
                'a',
                { className: 'site', href: siteLink(s.name) },
                thumb(s.name, s.thumbnail, s.createdAt),
                el(
                  'div',
                  {},
                  el('h3', { textContent: s.name }),
                  el('p', {
                    className: 'muted',
                    textContent: `${plural(s.templates, 'template')} from ${plural(s.stats.pages, 'page')}, ${size(s.stats.bytes)}`,
                  }),
                  el('p', { className: 'muted', textContent: when(s.createdAt) }),
                ),
              ),
            )
          : [
              el('h2', { textContent: 'No sites yet' }),
              el('p', { className: 'muted', textContent: 'Clone a site and its templates will appear here.' }),
              el('a', { className: 'button primary', href: '#/new', textContent: 'New clone' }),
            ]),
      );
    };
    return ['Sites', heading('Sites', info.out), list];
  },

  new(url = '') {
    const address = el('input', {
      id: 'url',
      className: 'address',
      placeholder: 'example.com',
      value: url,
      required: true,
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: false,
    });
    const fields = ['maxPages', 'render'].map((key) => settingField(setting(key), info.config[key]));
    const force = el('input', { type: 'checkbox', id: 'force', checked: Boolean(url) });
    const error = el('p', { className: 'bad', role: 'alert' });
    const button = el('button', { className: 'button primary', textContent: 'Start clone' });
    const form = el(
      'form',
      { className: 'panel narrow' },
      el('div', { className: 'field' }, el('label', { htmlFor: 'url', textContent: 'Site address' }), address),
      el('div', { className: 'fields' }, ...fields.map((f) => f.node)),
      el(
        'div',
        { className: 'check' },
        force,
        el(
          'div',
          {},
          el('label', { htmlFor: 'force', textContent: 'Replace an earlier clone of this site' }),
          el('span', { className: 'muted', textContent: 'Any edits you made to it are lost.' }),
        ),
      ),
      error,
      el('div', { className: 'actions' }, button),
    );
    form.onsubmit = async (event) => {
      event.preventDefault();
      error.textContent = '';
      button.disabled = true;
      try {
        await api('jobs', 'POST', { url: address.value, force: force.checked, options: read(fields) });
        await refresh();
        location.hash = '#/runs';
      } catch (e) {
        error.textContent = e.message;
        button.disabled = false;
      }
    };
    queueMicrotask(() => address.focus());
    return [
      'New clone',
      heading('New clone', 'Everything else follows your saved settings. Copy only sites you own or have permission to use.'),
      form,
    ];
  },

  runs() {
    const list = el('div', { className: 'panel empty' });
    const nodes = new Map();
    const labels = { running: 'Running', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
    const create = (job) => {
      const n = {
        status: el('span'),
        detail: el('p', { className: 'muted' }),
        bar: el('progress', { 'aria-label': `Progress for ${job.url}` }),
        log: el('pre', { className: 'log', tabIndex: 0 }),
        actions: el('div', { className: 'actions' }),
        last: '',
      };
      n.root = el(
        'article',
        { className: 'panel' },
        el('div', { className: 'head' }, el('div', {}, el('h2', { textContent: job.url }), n.status, n.detail), n.actions),
        n.bar,
        el('details', { open: job.status === 'running' }, el('summary', { textContent: 'Activity' }), n.log),
      );
      return n;
    };
    const draw = (job, n) => {
      const p = job.progress;
      n.status.className = `status ${job.status}`;
      n.status.textContent = labels[job.status];
      const seconds = Math.round((Date.parse(job.finishedAt) - Date.parse(job.startedAt)) / 1000);
      n.detail.textContent =
        job.status === 'running'
          ? {
              crawling: `Visiting pages, ${p.done} of ${p.total}`,
              building: `Building templates, ${p.done} of ${p.total}, ${plural(p.assets, 'asset')} saved`,
              capturing: `Taking screenshots, ${p.done} of ${p.total}`,
              done: 'Finishing',
            }[p.phase]
          : job.status === 'done'
            ? `${plural(p.pages, 'page')} and ${plural(p.assets, 'asset')} in ${plural(seconds, 'second')}`
            : job.status === 'failed'
              ? job.error
              : 'Nothing was saved.';
      n.bar.hidden = job.status !== 'running';
      n.bar.max = p.total || 1;
      n.bar.value = p.done;
      if (n.last !== job.status) {
        n.last = job.status;
        n.actions.replaceChildren(
          ...{
            running: [
              el('button', {
                className: 'button',
                type: 'button',
                textContent: 'Cancel',
                onclick: guard(async () => {
                  await api(`jobs/${job.id}/cancel`, 'POST', {});
                  await refresh();
                }),
              }),
            ],
            done: [el('a', { className: 'button', href: siteLink(job.site ?? ''), textContent: 'View templates' })],
            failed: [el('a', { className: 'button', href: `#/new/${encodeURIComponent(job.url)}`, textContent: 'Try again' })],
            cancelled: [el('a', { className: 'button', href: `#/new/${encodeURIComponent(job.url)}`, textContent: 'Try again' })],
          }[job.status],
        );
      }
      const text = job.logs.map((l) => (l.level === 'warn' ? '! ' : '  ') + l.message).join('\n') || '  Connecting';
      if (n.log.textContent !== text) {
        const atEnd = n.log.scrollHeight - n.log.scrollTop - n.log.clientHeight < 40;
        n.log.textContent = text;
        if (atEnd) n.log.scrollTop = n.log.scrollHeight;
      }
    };
    update = () => {
      if (!state.jobs.length) {
        list.replaceChildren(
          el('h2', { textContent: 'No runs yet' }),
          el('p', { className: 'muted', textContent: 'Runs from this session are listed here. Finished clones stay under Sites.' }),
          el('a', { className: 'button primary', href: '#/new', textContent: 'New clone' }),
        );
        return;
      }
      if (!nodes.size) {
        list.className = 'stack';
        list.replaceChildren();
      }
      for (const job of [...state.jobs].reverse()) {
        if (!nodes.has(job.id)) {
          nodes.set(job.id, create(job));
          list.prepend(nodes.get(job.id).root);
        }
        draw(job, nodes.get(job.id));
      }
    };
    return ['Runs', heading('Runs', 'Since the panel was started'), list];
  },

  settings() {
    let fields;
    const form = el('form', { className: 'stack' });
    const save = el('button', { className: 'button primary', textContent: 'Save settings', disabled: true });
    const build = (values) => {
      fields = [];
      form.replaceChildren(
        ...SETTINGS.map(([title, group]) => {
          const made = group.map((f) => settingField(f, values[f[0]]));
          fields.push(...made);
          return el(
            'section',
            { className: 'panel' },
            el('h2', { textContent: title }),
            el('div', { className: 'fields' }, ...made.map((f) => f.node)),
          );
        }),
        el(
          'div',
          { className: 'savebar actions' },
          save,
          el('button', {
            className: 'button',
            type: 'button',
            textContent: 'Restore defaults',
            onclick: () => {
              build(info.defaults);
              changed();
            },
          }),
        ),
      );
    };
    const changed = () => {
      save.disabled = !fields.some((f) => f.read() !== info.config[f.key]);
    };
    form.oninput = changed;
    form.onsubmit = guard(async () => {
      info.config = (await api('config', 'PUT', read(fields))).config;
      changed();
      toast('Settings saved. The command line uses them too.');
    });
    build(info.config);
    return ['Settings', heading('Settings', 'Saved in mimic.config.json and shared with the command line'), form];
  },

  async site(name, file) {
    const { dir, manifest: m } = await api(`sites/${encodeURIComponent(name)}`);
    const current = m.templates.find((t) => t.file === file) ?? m.templates[0];
    const frame = el('iframe', { title: `Preview of ${current.file}`, src: previewUrl(name, current.file) });
    // Safe with allow-same-origin: the preview runs on a different port, so it cannot reach this page.
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    const stage = el('div', { className: 'stage' }, frame);
    const fit = () => {
      const width = DEVICES[device];
      const scale = Math.min(1, stage.clientWidth / width);
      Object.assign(frame.style, {
        width: `${width}px`,
        height: `${stage.clientHeight / scale}px`,
        transform: `scale(${scale})`,
        marginLeft: `${Math.max(0, (stage.clientWidth - width) / 2)}px`,
      });
    };
    new ResizeObserver(fit).observe(stage);
    const segments = el(
      'div',
      { className: 'segments', role: 'group', 'aria-label': 'Preview size' },
      ...Object.keys(DEVICES).map((d) =>
        el('button', {
          type: 'button',
          textContent: d,
          'aria-pressed': String(d === device),
          onclick: (e) => {
            device = d;
            for (const b of segments.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
            fit();
          },
        }),
      ),
    );
    const failed = [...m.failedPages, ...m.failedAssets];
    const remove = guard(async () => {
      if (
        !(await confirmAction(
          `Delete ${name}?`,
          `This deletes the folder ${dir}, including any edits you made. It cannot be undone.`,
          'Delete site',
        ))
      )
        return;
      await api(`sites/${encodeURIComponent(name)}`, 'DELETE');
      await refresh();
      location.hash = '#/sites';
      toast(`${name} was deleted.`);
    });
    const list = (title, items) =>
      el(
        'details',
        { className: 'panel' },
        el('summary', { textContent: title }),
        el('ul', { className: 'urls' }, ...items.map((text) => el('li', { textContent: text }))),
      );
    return [
      name,
      heading(
        name,
        dir,
        el('a', { className: 'button primary', href: `/api/sites/${encodeURIComponent(name)}/zip`, textContent: 'Download ZIP' }),
        el('a', { className: 'button', href: `#/new/${encodeURIComponent(m.source)}`, textContent: 'Clone again' }),
        el('button', { className: 'button danger', type: 'button', textContent: 'Delete', onclick: remove }),
      ),
      el('p', {
        className: 'muted',
        textContent: `${plural(m.templates.length, 'template')} from ${plural(m.stats.pages, 'page')}, ${plural(m.stats.assets, 'asset')}, ${size(m.stats.bytes)}. Cloned ${when(m.createdAt)}.`,
      }),
      el(
        'div',
        { className: 'workspace' },
        el(
          'nav',
          { className: 'templates', 'aria-label': 'Templates' },
          ...m.templates.map((t) =>
            el(
              'a',
              { className: 'template', href: siteLink(name, t.file), 'aria-current': t === current ? 'true' : undefined },
              thumb(name, t.thumbnail, m.createdAt),
              el('strong', { textContent: t.file }),
              el('span', { className: 'muted', textContent: `Covers ${plural(t.pages.length, 'page')}` }),
            ),
          ),
        ),
        el(
          'div',
          {},
          el(
            'div',
            { className: 'toolbar' },
            segments,
            el('a', { href: previewUrl(name, current.file), target: '_blank', rel: 'noopener', textContent: 'Open in new tab' }),
          ),
          stage,
        ),
      ),
      list(`Pages covered by ${current.file} (${current.pages.length})`, current.pages),
      failed.length > 0 &&
        list(
          `Could not be saved (${failed.length})`,
          failed.map((f) => `${f.url}: ${f.error}`),
        ),
    ];
  },
};

let navigation = 0;
async function route() {
  const turn = ++navigation;
  const [view = 'sites', ...args] = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const name = view === 'sites' && args.length ? 'site' : Object.hasOwn(views, view) && view !== 'site' ? view : 'sites';
  update = () => {};
  let content;
  try {
    content = await views[name](...args);
  } catch (e) {
    content = [
      'Not found',
      heading('This page could not be opened', e.message, el('a', { className: 'button', href: '#/sites', textContent: 'Back to Sites' })),
    ];
  }
  if (turn !== navigation) return; // the user has already moved on
  const [title, ...nodes] = content;
  document.title = `${title} - Site Mimic`;
  $('view').replaceChildren(...nodes.filter(Boolean));
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === (name === 'site' ? 'sites' : name)) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  update();
}

async function refresh() {
  clearTimeout(timer);
  const next = await api('state');
  clearTimeout(timer);
  for (const job of next.jobs) {
    const before = state.jobs.find((j) => j.id === job.id);
    if (before?.status === 'running' && job.status === 'done') toast(`${job.site} is ready.`);
  }
  state = next;
  const running = state.jobs.filter((j) => j.status === 'running').length;
  $('running').textContent = running;
  $('running').hidden = !running;
  update();
  if (running) timer = setTimeout(() => refresh().catch((e) => toast(e.message)), 700);
}

guard(async () => {
  info = await api('config');
  $('version').textContent = `Version ${info.version}`;
  await refresh();
  addEventListener('hashchange', () => {
    route();
    $('view').focus({ preventScroll: true });
  });
  await route();
})();
