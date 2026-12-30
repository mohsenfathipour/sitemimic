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

const svg = (tag, props = {}, ...children) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, value);
  node.append(...children);
  return node;
};
/** An icon from the set in index.html. */
const icon = (name) => svg('svg', { class: 'icon', 'aria-hidden': 'true' }, svg('use', { href: `#i-${name}` }));

// Each group is a tab on the Settings page and in the Advanced part of New clone.
const SETTINGS = [
  [
    'General',
    [
      [
        'save',
        'What to save',
        {
          cards: {
            templates: ['Templates', 'One clean file per layout. Best for reusing the design.'],
            pages: ['Every page', 'A full copy at the original paths. Can be stopped and resumed.'],
          },
        },
        '',
      ],
      ['maxPages', 'Page limit', 'limit', 'With no limit, every page in the site or folder is visited.'],
      [
        'render',
        'Page loading',
        { auto: 'Automatic', browser: 'Always use a browser', http: 'Never use a browser' },
        'Automatic uses a browser only when a page needs it.',
      ],
    ],
  ],
  [
    'Pages',
    [
      ['include', 'Visit only these pages', 'list', 'One pattern per line, such as /blog/*. Leave empty to visit all.'],
      ['exclude', 'Never visit these pages', 'list', 'One pattern per line, such as /forum/*. These always win over the pages to visit.'],
      ['alsoVisit', 'Extra pages to visit', 'list', 'One address per line. They can be outside the starting folder.'],
      ['maxDepth', 'Link depth', 'number', 'Clicks away from the home page. Used only with a page limit.'],
      ['wholeSite', 'Leave the starting folder', 'checkbox', 'Off: example.com/docs/ visits only pages inside /docs/.'],
      ['subdomains', 'Include subdomains', 'checkbox', 'Visit blog.example.com as part of example.com.'],
      ['trapGuard', 'Skip endless links', 'checkbox', 'Such as calendars and filter combinations. The run lists what it skipped.'],
      ['respectRobots', 'Respect robots.txt', 'checkbox', 'Turn off only for sites you may copy.'],
    ],
  ],
  [
    'Limits',
    [
      ['maxMinutes', 'Time limit (minutes)', 'number', 'Stops visiting pages, then builds templates. 0 means no limit.'],
      ['maxTotalMb', 'Total size limit (MB)', 'number', 'CSS and scripts are still saved after it. 0 means no limit.'],
      ['maxAssetMb', 'Largest file (MB)', 'number', 'Bigger files stay on the live site.'],
    ],
  ],
  [
    'Connection',
    [
      ['concurrency', 'Parallel requests', 'number', 'Lower is gentler on the site.'],
      ['delay', 'Delay between pages (ms)', 'number', ''],
      ['timeout', 'Timeout (ms)', 'number', ''],
      ['retries', 'Retries', 'number', 'Extra attempts when the site is busy or the connection drops.'],
      ['bandwidth', 'Speed limit (KB per second)', 'number', '0 means no limit.'],
      ['userAgent', 'User agent', 'text', ''],
      ['language', 'Language', 'text', 'Such as fr or fr-FR,fr;q=0.9. Empty lets the site choose.'],
      ['proxy', 'Proxy', 'text', 'Such as http://proxy.example.com:8080. Empty means none.'],
    ],
  ],
  [
    'Output',
    [
      [
        'scripts',
        'JavaScript',
        { auto: 'Automatic', keep: 'Keep', strip: 'Remove' },
        'Automatic removes it from app-style pages, where it breaks offline.',
      ],
      ['similarity', 'Layout similarity', 'number', 'Higher gives more templates, lower merges more pages.'],
      [
        'skipTypes',
        'Leave on the live site',
        { set: { images: 'Images', fonts: 'Fonts', media: 'Video and audio', other: 'Other files' } },
        'These need a connection to show.',
      ],
      [
        'runScripts',
        'Run scripts to find more files',
        'checkbox',
        'Opens each finished page in a browser and saves what its scripts ask for. Makes a clone much slower.',
      ],
      ['stripTrackers', 'Remove trackers', 'checkbox', 'Analytics, ads and tag managers.'],
      ['format', 'Format HTML and CSS', 'checkbox', 'Indents the code so it is easy to edit.'],
      ['thumbnails', 'Take thumbnails', 'checkbox', 'Screenshots shown in this panel.'],
    ],
  ],
];
const BASIC = ['save', 'maxPages', 'render']; // always visible on New clone
const PER_RUN = ['alsoVisit']; // belongs to one site, so it is not a default
const OPTIONAL = ['language', 'proxy']; // may be left empty
// Sent with one run and never saved, so these are not settings.
const ACCESS = [
  ['username', 'Username', 'text', 'For sites where the browser itself asks for a login.'],
  ['password', 'Password', 'password', ''],
  ['cookies', 'Cookies', 'password', 'Such as session=abc; theme=dark.'],
  ['headers', 'Extra headers', 'list', 'One per line, such as X-Preview: yes.'],
  ['proxyUsername', 'Proxy username', 'text', ''],
  ['proxyPassword', 'Proxy password', 'password', ''],
];
const DEVICES = { Desktop: 1440, Tablet: 820, Mobile: 390 };

let info; // version, defaults, limits and saved settings
let state = { jobs: [], sites: [], unfinished: [], previewOrigin: '' };
let update = () => {}; // refreshes the current view when the state changes
let device = 'Desktop';
let draft; // unsaved changes on the Settings page
const openTab = {}; // the last tab used on each page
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
  if (!res.ok) {
    if (path !== 'state') refresh().catch(() => {}); // an update may be the reason
    throw new Error(data.error);
  }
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
const size = (bytes) => {
  if (bytes < 1048576) return `${Math.ceil(bytes / 1024)} KB`;
  return bytes < 1073741824 ? `${(bytes / 1048576).toFixed(1)} MB` : `${(bytes / 1073741824).toFixed(1)} GB`;
};
const when = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const duration = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  return s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};
/** Rows of a label and a value; empty values are left out. */
const facts = (rows) =>
  rows
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([label, value]) => el('div', {}, el('dt', { textContent: label }), el('dd', { textContent: String(value) })));
/** Links left out on purpose, in one line that opens to the full list. */
const skippedLinks = (traps) => {
  const count = traps.reduce((sum, t) => sum + t.count, 0);
  const text =
    count === 1 ? '1 similar link, such as a shop filter, was skipped.' : `${count} similar links, such as shop filters, were skipped.`;
  return el(
    'details',
    { className: 'notice' },
    el('summary', {}, `${text} `, el('span', { className: 'more', textContent: 'Show details' })),
    el('p', {
      className: 'muted',
      textContent: 'They lead to nearly the same pages again. To visit them too, turn off "Skip endless links" for the next clone.',
    }),
    el('ul', {}, ...traps.map((t) => el('li', {}, `${plural(t.count, 'link')} like ${t.example}`))),
  );
};
const resumeLink = (u) => `#/new/${encodeURIComponent(u.source)}/unfinished/${encodeURIComponent(u.name)}`;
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

/** A circle that fills up, with the percentage in the middle. */
function ring(label) {
  const circle = (name) => svg('circle', { class: name, cx: 50, cy: 50, r: 43, pathLength: 100 });
  const value = circle('value');
  const text = el('strong');
  const node = el(
    'div',
    { className: 'ring', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100' },
    svg('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' }, circle('track'), value),
    text,
  );
  return {
    node,
    set(done, total) {
      const percent = total ? Math.min(100, Math.floor((done / total) * 100)) : 0;
      value.setAttribute('stroke-dasharray', `${percent} 100`);
      value.classList.toggle('none', !percent); // round ends would leave a dot
      text.textContent = `${percent}%`;
      node.setAttribute('aria-valuenow', percent);
    },
  };
}
/** What a running clone is doing now. */
const stepText = ({ options, progress: p }) =>
  ({
    crawling: `Visiting pages, ${p.done} of ${p.total}`,
    building: `Building ${options.save === 'pages' ? 'pages' : 'templates'}, ${p.done} of ${p.total}`,
    checking: `Running scripts, ${p.done} of ${p.total}`,
    capturing: `Taking screenshots, ${p.done} of ${p.total}`,
    done: 'Finishing',
  })[p.phase];
const siteCard = (s) =>
  el(
    'a',
    { className: 'site', href: siteLink(s.name) },
    thumb(s.name, s.thumbnail, s.createdAt),
    el(
      'div',
      {},
      el('h3', { textContent: s.title }),
      s.title !== s.name && el('p', { className: 'muted', textContent: new URL(s.source).host }),
      el('p', {
        className: 'muted',
        textContent: `${s.save === 'pages' ? '' : `${plural(s.templates, 'template')} from `}${plural(s.stats.pages, 'page')}, ${size(s.stats.bytes)}`,
      }),
      el('p', { className: 'muted', textContent: when(s.createdAt) }),
    ),
  );

/** A labelled input for one setting, with read() for its value and mark() to flag a change. */
function settingField([key, label, type, hint], value) {
  const id = `f-${key}`;
  const tag = el('span', { className: 'tag', textContent: 'Changed', hidden: true });
  const mark = (changed) => {
    tag.hidden = !changed;
  };
  const caption = el('div', { className: 'caption' }, el('label', { htmlFor: id, textContent: label }), tag);
  const help = hint && el('span', { className: 'muted', id: `${id}-hint`, textContent: hint });
  const described = hint ? { 'aria-describedby': `${id}-hint` } : {};
  if (type === 'checkbox') {
    const input = el('input', { type, id, checked: value, ...described });
    return { key, mark, read: () => input.checked, node: el('div', { className: 'check' }, input, el('div', {}, caption, help)) };
  }
  if (type.cards) {
    const cards = Object.entries(type.cards).map(([v, [name, text]]) => {
      const input = el('input', { type: 'radio', name: id, value: v, checked: v === value });
      return {
        input,
        node: el(
          'label',
          { className: 'card' },
          input,
          el('span', {}, el('strong', { textContent: name }), el('span', { className: 'muted', textContent: text })),
        ),
      };
    });
    return {
      key,
      mark,
      read: () => cards.find((c) => c.input.checked).input.value,
      node: el(
        'fieldset',
        { className: 'field wide' },
        el('legend', { className: 'caption' }, label, tag),
        el('div', { className: 'cards' }, ...cards.map((c) => c.node)),
      ),
    };
  }
  if (type.set) {
    const boxes = Object.entries(type.set).map(([v, text]) => {
      const input = el('input', { type: 'checkbox', value: v, checked: value.includes(v) });
      return { input, node: el('label', { className: 'check' }, input, text) };
    });
    const legend = el('legend', { className: 'caption' }, label, tag);
    return {
      key,
      mark,
      read: () => boxes.filter((b) => b.input.checked).map((b) => b.input.value),
      node: el('fieldset', { className: 'field', ...described }, legend, ...boxes.map((b) => b.node), help),
    };
  }
  if (type === 'limit') {
    const [, max] = info.ranges[key];
    const number = el('input', {
      type: 'number',
      id,
      min: 1,
      max,
      step: 1,
      required: true,
      value: value || 100,
      ...described,
    });
    const none = el('input', { type: 'checkbox', checked: value === 0 });
    let last = number.value;
    const sync = () => {
      number.disabled = none.checked;
      if (none.checked) {
        last = number.value || last;
        number.value = '';
      } else number.value ||= last;
    };
    none.oninput = sync; // before the form compares values
    sync();
    return {
      key,
      mark,
      read: () => (none.checked ? 0 : number.valueAsNumber),
      node: el('div', { className: 'field' }, caption, number, el('label', { className: 'check' }, none, 'No limit'), help),
    };
  }
  let input;
  let read = () => input.value;
  if (type === 'list') {
    input = el('textarea', { id, rows: 3, spellcheck: false, autocapitalize: 'off', ...described });
    read = () =>
      input.value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
  } else if (typeof type === 'object') {
    input = el('select', { id, ...described }, ...Object.entries(type).map(([v, text]) => el('option', { value: v, textContent: text })));
  } else {
    const [min, max, whole] = info.ranges[key] ?? [];
    input = el('input', {
      type,
      id,
      required: !OPTIONAL.includes(key) && !ACCESS.some(([k]) => k === key),
      ...(ACCESS.some(([k]) => k === key)
        ? { autocomplete: type === 'password' ? 'new-password' : 'off', spellcheck: false, autocapitalize: 'off' }
        : {}),
      ...described,
      ...(type === 'number' ? { min, max, step: whole ? 1 : 'any' } : {}),
    });
    if (type === 'number') read = () => input.valueAsNumber;
  }
  input.value = type === 'list' ? value.join('\n') : value;
  return { key, mark, read, node: el('div', { className: 'field' }, caption, input, help) };
}
/** Text fields first, then the switches, so that rows line up. */
function fieldGrid(fields) {
  const isSwitch = (f) => f.node.classList.contains('check');
  const inputs = fields.filter((f) => !isSwitch(f));
  const switches = fields.filter(isSwitch);
  return el(
    'div',
    { className: 'group' },
    inputs.length > 0 && el('div', { className: 'fields' }, ...inputs.map((f) => f.node)),
    switches.length > 0 && el('div', { className: 'fields switches' }, ...switches.map((f) => f.node)),
  );
}

/** Tabs for `[title, node]` pairs. `page` names where they are, so the open tab is remembered. */
function tabs(page, label, items) {
  const parts = items.map(([title, node]) => {
    const id = `${page}-${title.toLowerCase()}`;
    const badge = el('span', { className: 'count', hidden: true });
    const tab = el(
      'button',
      { type: 'button', role: 'tab', id: `tab-${id}`, 'aria-controls': `panel-${id}`, onclick: () => open(title) },
      title,
      badge,
    );
    const body = el('div', { role: 'tabpanel', id: `panel-${id}`, 'aria-labelledby': `tab-${id}` }, node);
    return { title, tab, body, badge };
  });
  const open = (title) => {
    openTab[page] = title;
    for (const p of parts) {
      const isOpen = p.title === title;
      p.tab.setAttribute('aria-selected', String(isOpen));
      p.tab.tabIndex = isOpen ? 0 : -1;
      p.body.hidden = !isOpen;
    }
  };
  const bar = el('div', { className: 'tabs', role: 'tablist', 'aria-label': label }, ...parts.map((p) => p.tab));
  bar.onkeydown = (event) => {
    const at = parts.findIndex((p) => p.tab === document.activeElement);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: parts.length - 1 }[event.key];
    if (to === undefined || at < 0) return;
    event.preventDefault();
    const next = parts.at(to % parts.length);
    open(next.title);
    next.tab.focus();
  };
  const node = el('div', { className: 'tabbed' }, bar, ...parts.map((p) => p.body));
  // The browser cannot point at a mistake in a closed tab. Only the first one counts.
  let shown = false;
  node.addEventListener(
    'invalid',
    (event) => {
      if (shown) return;
      shown = true;
      setTimeout(() => {
        shown = false;
      });
      open(parts.find((p) => p.body.contains(event.target)).title);
    },
    true,
  );
  open(parts.some((p) => p.title === openTab[page]) ? openTab[page] : parts[0].title);
  return {
    node,
    open,
    /** Shows how many settings in a tab differ from the saved ones. */
    count(title, n) {
      const part = parts.find((p) => p.title === title);
      if (!part) return;
      part.badge.hidden = !n;
      part.badge.textContent = n;
      part.badge.title = `${n} changed`;
    },
  };
}
const groupOf = (key) => SETTINGS.find(([, fields]) => fields.some((f) => f[0] === key))[0];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const setting = (key) => SETTINGS.flatMap(([, fields]) => fields).find((f) => f[0] === key);
const read = (fields) => Object.fromEntries(fields.map((f) => [f.key, f.read()]));

const views = {
  home() {
    const address = el('input', {
      className: 'address',
      placeholder: 'example.com',
      'aria-label': 'Site address',
      required: true,
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: false,
    });
    const quick = el(
      'form',
      { className: 'panel quick' },
      el('h2', { textContent: 'Clone a website' }),
      el(
        'div',
        { className: 'ask' },
        address,
        el('button', { className: 'button primary square', 'aria-label': 'Continue', title: 'Continue' }, icon('arrow')),
      ),
      el('p', { className: 'muted', textContent: 'You can name it and choose what to save on the next page.' }),
    );
    quick.onsubmit = (event) => {
      event.preventDefault();
      if (address.value.trim()) location.hash = `#/new/${encodeURIComponent(address.value.trim())}/start`;
    };

    const progress = ring('Progress of the current clone');
    const now = {
      title: el('h2'),
      name: el('p', { className: 'strong' }),
      detail: el('p', { className: 'muted' }),
      action: el('a', { className: 'button' }),
    };
    const current = el(
      'section',
      { className: 'panel tile now' },
      now.title,
      el('div', { className: 'dial' }, progress.node, el('div', {}, now.name, now.detail)),
      now.action,
    );
    const drawNow = () => {
      const running = state.jobs.filter((j) => j.status === 'running');
      const job = running[0];
      const stopped = state.unfinished[0];
      const set = (title, name, detail, action, href, primary) => {
        now.title.textContent = title;
        now.name.textContent = name;
        now.detail.textContent = detail;
        now.action.textContent = action;
        now.action.href = href;
        now.action.className = `button${primary ? ' primary' : ''}`;
      };
      progress.node.hidden = !job && !stopped;
      current.hidden = !job && !stopped && !state.sites.length; // the box above says it all
      if (job) {
        const left = job.progress.secondsLeft;
        progress.set(job.progress.done, job.progress.total);
        set(
          running.length > 1 ? `${running.length} clones running` : 'Running now',
          job.options.name || job.url,
          `${stepText(job)}${left === null ? '' : `. About ${duration(left)} left in this step`}`,
          'View progress',
          '#/runs',
          true,
        );
      } else if (stopped) {
        progress.set(stopped.pages, stopped.pages + stopped.left);
        set(
          'Stopped before the end',
          stopped.options.name || stopped.name,
          `${plural(stopped.pages, 'page')} saved${stopped.left ? `, ${stopped.left} left` : ''}`,
          'Resume',
          resumeLink(stopped),
          true,
        );
      } else {
        const last = state.sites.reduce((a, b) => (a && a.createdAt > b.createdAt ? a : b), undefined);
        set(
          'Nothing running',
          'Ready for the next site',
          last ? `Last clone: ${last.title}, ${when(last.createdAt)}` : '',
          'New clone',
          '#/new',
        );
      }
    };

    const totals = el('section', { className: 'panel tile' });
    const space = el('section', { className: 'panel tile' });
    const recent = el('div', { className: 'sites' });
    const recentHead = el(
      'div',
      { className: 'head' },
      el('h2', { textContent: 'Recent sites' }),
      el('a', { href: '#/sites', textContent: 'All sites' }),
    );
    let last;
    update = () => {
      drawNow();
      const key = JSON.stringify(state.sites);
      if (key === last) return;
      last = key;
      const { sites } = state;
      totals.hidden = recent.hidden = recentHead.hidden = !sites.length;
      space.hidden = sites.length < 2;
      const sum = (key) => sites.reduce((total, s) => total + s.stats[key], 0);
      const stat = (name, label, value) =>
        el('div', { className: 'stat' }, icon(name), el('dt', { textContent: label }), el('dd', { textContent: value }));
      totals.replaceChildren(
        el('h2', { textContent: 'Your library' }),
        el(
          'dl',
          { className: 'stats' },
          stat('sites', 'Sites', sites.length.toLocaleString()),
          stat('pages', 'Pages', sum('pages').toLocaleString()),
          stat('disk', 'Size', size(sum('bytes'))),
        ),
      );
      const largest = [...sites].sort((a, b) => b.stats.bytes - a.stats.bytes);
      const rows = largest.slice(0, 4).map((s) => [s.title, s.stats.bytes, siteLink(s.name)]);
      const others = largest.slice(4);
      if (others.length) rows.push([plural(others.length, 'other site'), others.reduce((n, s) => n + s.stats.bytes, 0), '#/sites']);
      const most = Math.max(...rows.map(([, bytes]) => bytes), 1);
      space.replaceChildren(
        el('h2', { textContent: 'Space used' }),
        el(
          'ul',
          { className: 'bars' },
          ...rows.map(([title, bytes, href]) => {
            const bar = el('span', { className: 'bar' });
            bar.style.width = `${Math.max(1, (bytes / most) * 100)}%`;
            return el('li', {}, el('a', { href, textContent: title, title }), el('span', { textContent: size(bytes) }), bar);
          }),
        ),
      );
      const newest = [...sites].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      recent.replaceChildren(...newest.slice(0, 4).map(siteCard));
    };
    return [
      'Home',
      heading('Home', `Clones are saved in ${info.out}`),
      quick,
      el('div', { className: 'tiles' }, current, totals, space),
      recentHead,
      recent,
    ];
  },

  sites() {
    const list = el('div');
    const stopped = el('div', { className: 'stack' });
    let last;
    update = () => {
      const key = JSON.stringify([state.sites, state.unfinished]);
      if (key === last) return;
      last = key;
      stopped.hidden = !state.unfinished.length;
      stopped.replaceChildren(
        ...state.unfinished.map((u) =>
          el(
            'article',
            { className: 'panel head' },
            el(
              'div',
              {},
              el('h2', { textContent: `Stopped: ${u.options.name || u.name}` }),
              el('p', {
                className: 'muted',
                textContent: `${plural(u.pages, 'page')} saved${u.left ? `, ${u.left} found and not visited` : ''}`,
              }),
            ),
            el(
              'div',
              { className: 'actions' },
              el('a', { className: 'button primary', href: resumeLink(u), textContent: 'Resume' }),
              el('button', {
                className: 'button',
                type: 'button',
                textContent: 'Discard',
                onclick: guard(async () => {
                  const text = `This deletes the ${plural(u.pages, 'page')} it saved. Finished clones are not affected.`;
                  if (!(await confirmAction(`Discard the stopped run of ${u.options.name || u.name}?`, text, 'Discard'))) return;
                  await api(`unfinished/${encodeURIComponent(u.name)}`, 'DELETE');
                  await refresh();
                }),
              }),
            ),
          ),
        ),
      );
      list.className = state.sites.length ? 'sites' : 'panel empty';
      list.replaceChildren(
        ...(state.sites.length
          ? state.sites.map(siteCard)
          : [
              el('h2', { textContent: 'No sites yet' }),
              el('p', { className: 'muted', textContent: 'Clone a site and its templates will appear here.' }),
              el('a', { className: 'button primary', href: '#/new', textContent: 'New clone' }),
            ]),
      );
    };
    return ['Sites', heading('Sites', info.out), stopped, list];
  },

  /** `from` and `id` name an earlier clone or run whose settings are reused; `start` means the address was typed on Home. */
  async new(url = '', from = '', id = '') {
    let earlier;
    if (from === 'site') earlier = (await api(`sites/${encodeURIComponent(id)}`)).manifest;
    if (from === 'run') earlier = state.jobs.find((j) => j.id === id);
    if (from === 'unfinished') earlier = state.unfinished.find((u) => u.name === id);
    const again = Boolean(url) && from !== 'start';
    const reused = earlier?.options;
    const missing = earlier?.access ?? [];
    // An older clone may lack newer settings; those had the built-in behavior.
    const start = reused ? { ...info.defaults, ...reused } : info.config;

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
    const project = el('input', {
      id: 'name',
      className: 'address',
      value: reused?.name ?? '',
      maxLength: 80,
      autocomplete: 'off',
      'aria-describedby': 'name-hint',
    });
    const projectHint = el('span', { className: 'muted', id: 'name-hint' });
    const force = el('input', { type: 'checkbox', id: 'force', checked: again });
    const forceText = el('span', { className: 'muted' });
    const forceRow = el(
      'div',
      { className: 'check' },
      force,
      el('div', {}, el('label', { htmlFor: 'force', textContent: 'Replace the earlier clone' }), forceText),
    );
    const resume = el('input', { type: 'checkbox', id: 'resume', checked: true });
    const resumeText = el('span', { className: 'muted' });
    const resumeRow = el(
      'div',
      { className: 'check' },
      resume,
      el('div', {}, el('label', { htmlFor: 'resume', textContent: 'Continue the stopped run' }), resumeText),
    );
    /** The folder name this project gets, worked out as the server does. */
    const folder = () => {
      const name = project.value.trim();
      if (!name) return host();
      return [
        ...name
          .normalize('NFC')
          .toLowerCase()
          .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-'),
      ]
        .slice(0, 60)
        .join('')
        .replace(/^[-.]+|[-.]+$/g, '');
    };
    const host = () =>
      address.value
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, '')
        .replace(/[/?#].*$/, '')
        .replace(/^www\./, '')
        .replace(/[^a-z\d.-]/g, '_');
    /** The stopped run of that site, if it can be continued with these settings. */
    const stoppedRun = () => read(fields).save === 'pages' && state.unfinished.find((u) => u.name === folder());
    const error = el('p', { className: 'bad', role: 'alert' });
    const button = el('button', { className: 'button primary', textContent: 'Start clone' });
    const basic = el('div', { className: 'fields' });
    const count = el('span', { className: 'muted' });
    const groups = el('div');
    const reset = el('button', { className: 'button', type: 'button', textContent: 'Undo changes' });
    const access = ACCESS.map((field) => settingField(field, field[2] === 'list' ? [] : ''));
    const advanced = el(
      'details',
      { className: 'advanced', open: missing.length > 0 },
      el('summary', {}, 'Advanced ', count),
      el('div', { className: 'head' }, el('p', { className: 'muted', textContent: 'Changes here apply to this run only.' }), reset),
      groups,
    );
    const accessTab = el(
      'div',
      { className: 'group' },
      el('p', { className: 'muted', textContent: 'For private and staging sites. Never saved, and sent only to the site itself.' }),
      missing.length > 0 &&
        el('p', { textContent: `Last time this used: ${missing.join(', ')}. The details were not saved, so enter them again.` }),
      el('div', { className: 'fields' }, ...access.map((f) => f.node)),
    );
    let sections;
    let fields;
    const changed = () => {
      const counts = {};
      let any = false;
      for (const f of fields) {
        const differs = !same(f.read(), info.config[f.key]);
        f.mark(differs);
        any ||= differs;
        if (differs) counts[groupOf(f.key)] = (counts[groupOf(f.key)] ?? 0) + 1;
      }
      counts.Access = access.filter((f) => f.read().length).length;
      for (const [title] of [...SETTINGS, ['Access']]) sections.count(title, counts[title] ?? 0);
      const hidden = Object.entries(counts).reduce((sum, [title, n]) => sum + (title === 'General' ? 0 : n), 0);
      count.textContent = hidden ? `(${hidden} changed)` : '';
      reset.disabled = !any;

      project.placeholder = host() || 'My project';
      projectHint.textContent = folder() ? `Saved in ${info.out}/${folder()}` : 'Optional. Names the folder too.';
      const run = stoppedRun();
      const clone = state.sites.find((site) => site.name === folder());
      resumeRow.hidden = !run;
      if (run) resumeText.textContent = `${plural(run.pages, 'page')} already saved will not be downloaded again.`;
      forceRow.hidden = !clone && !run && !again;
      forceText.textContent = clone
        ? `You cloned ${clone.title} on ${when(clone.createdAt)}. Any edits you made to it are lost.`
        : run
          ? 'Needed to start over, which deletes the saved pages.'
          : 'If there is one, any edits you made to it are lost.';
      button.textContent = run && resume.checked ? 'Resume run' : 'Start clone';
    };
    const build = (values) => {
      fields = [];
      const make = (key) => {
        const field = settingField(setting(key), values[key]);
        fields.push(field);
        return field;
      };
      basic.replaceChildren(...BASIC.map((key) => make(key).node));
      sections = tabs('new', 'Advanced settings', [
        ...SETTINGS.map(([title, group]) => [title, group.map(([key]) => key).filter((key) => !BASIC.includes(key))])
          .filter(([, keys]) => keys.length)
          .map(([title, keys]) => [title, fieldGrid(keys.map(make))]),
        ['Access', accessTab],
      ]);
      groups.replaceChildren(sections.node);
      changed();
    };
    reset.onclick = () => build(info.config);
    build(start);
    if (missing.length) sections.open('Access');
    const form = el(
      'form',
      { className: 'panel form' },
      el(
        'div',
        { className: 'start' },
        el('div', { className: 'field' }, el('label', { htmlFor: 'url', textContent: 'Site address' }), address),
        el('div', { className: 'field' }, el('label', { htmlFor: 'name', textContent: 'Project name' }), project, projectHint),
      ),
      basic,
      resumeRow,
      forceRow,
      advanced,
      error,
      el('div', { className: 'actions' }, button),
    );
    form.oninput = changed;
    // The browser cannot point at a mistake while Advanced is closed.
    advanced.addEventListener(
      'invalid',
      () => {
        advanced.open = true;
      },
      true,
    );
    form.onsubmit = async (event) => {
      event.preventDefault();
      error.textContent = '';
      button.disabled = true;
      try {
        await api('jobs', 'POST', {
          url: address.value,
          force: !forceRow.hidden && force.checked,
          options: { ...read(fields), name: project.value.trim() },
          access: read(access),
          resume: Boolean(stoppedRun()) && resume.checked,
        });
        await refresh();
        location.hash = '#/runs';
      } catch (e) {
        error.textContent = e.message;
        button.disabled = false;
      }
    };
    setTimeout(() => (from === 'start' ? project : address).focus()); // once it is on the page
    const source = {
      site: `Using the settings from the last clone of ${reused?.name || id}.`,
      run: 'Using the settings from that run.',
      unfinished: 'Continues with the settings of the stopped run. Raise the limit if one ended it.',
    }[reused ? from : ''];
    return [
      'New clone',
      heading('New clone', `${source ?? 'Starts from your saved settings.'} Copy only sites you own or have permission to use.`),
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
        notice: el('p', { className: 'notice' }),
        skipped: el('div', { hidden: true }),
        main: el('dl', { className: 'facts main' }),
        facts: el('dl', { className: 'facts' }),
        ring: ring(`Progress for ${job.url}`),
        log: el('pre', { className: 'log', tabIndex: 0 }),
        actions: el('div', { className: 'actions' }),
        last: '',
      };
      n.root = el(
        'article',
        { className: 'panel' },
        el(
          'div',
          { className: 'head run' },
          n.ring.node,
          el(
            'div',
            { className: 'grow' },
            el('h2', { textContent: job.options.name || job.url }),
            job.options.name && el('p', { className: 'muted', textContent: job.url }),
            n.status,
            n.detail,
          ),
          n.actions,
        ),
        n.notice,
        n.skipped,
        n.main,
        n.facts,
        el('details', { open: job.status === 'running' }, el('summary', { textContent: 'Activity' }), n.log),
      );
      return n;
    };
    const draw = (job, n) => {
      const p = job.progress;
      n.status.className = `status ${job.status}`;
      n.status.textContent = labels[job.status];
      const running = job.status === 'running';
      const seconds = ((running ? Date.now() : Date.parse(job.finishedAt)) - Date.parse(job.startedAt)) / 1000;
      const stoppedRun = running ? undefined : state.unfinished.find((u) => u.name === job.name);
      const visiting = p.phase === 'crawling';
      const steps = ['crawling', 'building', job.options.runScripts && 'checking', job.options.thumbnails && 'capturing'].filter(Boolean);
      const step = p.phase === 'done' ? steps.length : steps.indexOf(p.phase) + 1;
      n.notice.hidden = !job.notice;
      n.notice.textContent = job.notice ?? '';
      // Added once, so that it stays open while the page refreshes.
      if (job.traps?.length && n.skipped.hidden) {
        n.skipped.replaceChildren(skippedLinks(job.traps));
        n.skipped.hidden = false;
      }
      n.main.replaceChildren(
        ...facts([
          ['Time spent', duration(seconds)],
          ['Time left, this step', running ? (p.secondsLeft === null ? 'Estimating' : `About ${duration(p.secondsLeft)}`) : null],
          ['Pages visited', p.pages],
          ['Pages left', running && visiting ? p.total - p.done : null],
        ]),
      );
      n.facts.replaceChildren(
        ...facts([
          ['Step', running ? `${step} of ${steps.length}` : null],
          ['Pages found', p.found],
          [
            job.options.save === 'pages' ? 'Pages built' : 'Templates built',
            running && p.phase === 'building' ? `${p.done} of ${p.total}` : null,
          ],
          ['Speed', running && p.perMinute ? `${p.perMinute} per minute` : null],
          ['Files saved', visiting ? null : p.assets],
          ['Size', size(p.bytes)],
          ['Pages failed', p.failed],
          ['Copies skipped', p.duplicates],
        ]),
      );
      n.detail.textContent =
        job.status === 'running'
          ? stepText(job)
          : job.status === 'done'
            ? when(job.finishedAt)
            : job.status === 'failed'
              ? job.error
              : stoppedRun
                ? `${plural(stoppedRun.pages, 'page')} kept. You can resume this run.`
                : 'Nothing was saved.';
      n.ring.node.hidden = !running;
      n.ring.set(p.done, p.total);
      const actions = `${job.status} ${stoppedRun ? resumeLink(stoppedRun) : ''}`;
      if (n.last !== actions) {
        n.last = actions;
        const resume = stoppedRun && el('a', { className: 'button primary', href: resumeLink(stoppedRun), textContent: 'Resume' });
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
            done: [
              resume,
              el('a', {
                className: 'button',
                href: siteLink(job.site ?? ''),
                textContent: job.options.save === 'pages' ? 'View pages' : 'View templates',
              }),
            ],
            failed: [
              resume,
              el('a', { className: 'button', href: `#/new/${encodeURIComponent(job.url)}/run/${job.id}`, textContent: 'Try again' }),
            ],
            cancelled: [
              resume,
              el('a', { className: 'button', href: `#/new/${encodeURIComponent(job.url)}/run/${job.id}`, textContent: 'Try again' }),
            ],
          }[job.status].filter(Boolean),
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
    let sections;
    const form = el('form', { className: 'panel form' });
    const status = el('p', { className: 'muted', role: 'status' });
    const save = el('button', { className: 'button primary', textContent: 'Save settings' });
    const undo = el('button', { className: 'button', type: 'button', textContent: 'Undo changes', onclick: () => build(info.config) });
    const restore = el('button', {
      className: 'button quiet',
      type: 'button',
      textContent: 'Restore defaults',
      onclick: () => build(info.defaults),
    });
    const changed = () => {
      const counts = {};
      for (const f of fields) {
        const differs = !same(f.read(), info.config[f.key]);
        f.mark(differs);
        if (differs) counts[groupOf(f.key)] = (counts[groupOf(f.key)] ?? 0) + 1;
      }
      for (const [title] of SETTINGS) sections.count(title, counts[title] ?? 0);
      const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
      status.textContent = total ? plural(total, 'unsaved change') : 'All changes saved';
      save.disabled = undo.disabled = !total;
      // Kept while looking at another page.
      draft = total ? read(fields) : undefined;
    };
    const build = (values) => {
      fields = [];
      const groups = SETTINGS.map(([title, group]) => {
        const made = group.filter(([key]) => !PER_RUN.includes(key)).map((f) => settingField(f, values[f[0]]));
        fields.push(...made);
        return [title, fieldGrid(made)];
      });
      sections = tabs('settings', 'Settings', groups);
      form.replaceChildren(
        sections.node,
        el('div', { className: 'savebar' }, status, el('div', { className: 'actions' }, restore, undo, save)),
      );
      changed();
    };
    form.oninput = changed;
    form.onsubmit = guard(async () => {
      info.config = (await api('config', 'PUT', read(fields))).config;
      changed();
      toast('Settings saved. The command line uses them too.');
    });
    build(draft ? { ...info.config, ...draft } : info.config);
    return ['Settings', heading('Settings', 'Defaults for new clones and the command line, saved in mimic.config.json'), form];
  },

  async site(name, file) {
    const { dir, manifest: m, notice } = await api(`sites/${encodeURIComponent(name)}`);
    const title = m.options.name || name;
    const everyPage = m.options.save === 'pages';
    const stoppedRun = state.unfinished.find((u) => u.name === name);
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
    const nav = el('nav', { className: everyPage ? 'templates list' : 'templates', 'aria-label': everyPage ? 'Pages' : 'Templates' });
    const search = el('input', { type: 'search', placeholder: 'Find a page', 'aria-label': 'Find a page' });
    const MOST = 100; // a clone can have thousands of pages
    const show = () => {
      const words = search.value.trim().toLowerCase();
      const found = m.templates.filter((t) => !words || `${t.file} ${t.title}`.toLowerCase().includes(words));
      nav.replaceChildren(
        ...found
          .slice(0, everyPage ? MOST : undefined)
          .map((t) =>
            el(
              'a',
              { className: 'template', href: siteLink(name, t.file), 'aria-current': t === current ? 'true' : undefined },
              !everyPage && thumb(name, t.thumbnail, m.createdAt),
              el('strong', { textContent: everyPage ? t.title || t.file : t.file }),
              el('span', { className: 'muted', textContent: everyPage ? t.file : `Covers ${plural(t.pages.length, 'page')}` }),
            ),
          ),
        ...(everyPage && found.length > MOST
          ? [el('p', { className: 'muted', textContent: `${found.length - MOST} more. Search to find them.` })]
          : found.length
            ? []
            : [el('p', { className: 'muted', textContent: 'No page matches.' })]),
      );
    };
    search.oninput = show;
    show();
    const remove = guard(async () => {
      if (
        !(await confirmAction(
          `Delete ${title}?`,
          `This deletes the folder ${dir}, including any edits you made. It cannot be undone.`,
          'Delete site',
        ))
      )
        return;
      await api(`sites/${encodeURIComponent(name)}`, 'DELETE');
      await refresh();
      location.hash = '#/sites';
      toast(`${title} was deleted.`);
    });
    const list = (title, items) =>
      el(
        'details',
        { className: 'panel' },
        el('summary', { textContent: title }),
        el('ul', { className: 'urls' }, ...items.map((text) => el('li', { textContent: text }))),
      );
    return [
      title,
      heading(
        title,
        dir,
        el('a', { className: 'button primary', href: `/api/sites/${encodeURIComponent(name)}/zip`, textContent: 'Download ZIP' }),
        el('button', {
          className: 'button',
          type: 'button',
          textContent: 'Open folder',
          onclick: guard(() => api(`sites/${encodeURIComponent(name)}/open`, 'POST')),
        }),
        el('a', {
          className: 'button',
          href: `#/new/${encodeURIComponent(m.source)}/site/${encodeURIComponent(name)}`,
          textContent: 'Clone again',
        }),
        el('button', { className: 'button danger', type: 'button', textContent: 'Delete', onclick: remove }),
      ),
      el('p', {
        className: 'muted',
        textContent: `${everyPage ? '' : `${plural(m.templates.length, 'template')} from `}${plural(m.stats.pages, 'page')}, ${plural(m.stats.assets, 'asset')}, ${size(m.stats.bytes)}.${m.stats.skipped ? ` ${plural(m.stats.skipped, 'file')} left on the live site by your settings.` : ''} Cloned ${when(m.createdAt)}.`,
      }),
      notice &&
        el(
          'div',
          { className: 'notice' },
          notice,
          stoppedRun &&
            el('div', { className: 'actions' }, el('a', { className: 'button', href: resumeLink(stoppedRun), textContent: 'Resume' })),
        ),
      m.traps?.length > 0 && skippedLinks(m.traps),
      el(
        'div',
        { className: 'workspace' },
        everyPage ? el('div', { className: 'pages' }, search, nav) : nav,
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
      !everyPage && list(`Pages covered by ${current.file} (${current.pages.length})`, current.pages),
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
  const [view = 'home', ...args] = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const name = view === 'sites' && args.length ? 'site' : Object.hasOwn(views, view) && view !== 'site' ? view : 'home';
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
    if (before?.status === 'running' && job.status === 'done') toast(`${job.options.name || job.site} is ready.`);
  }
  state = next;
  // Panels from before this check do not send the value. The message stays until the page is reloaded.
  if (state.outdated !== false) $('outdated').hidden = false;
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
  addEventListener('focus', () => refresh().catch(() => {}));
  addEventListener('hashchange', () => {
    route();
    $('view').focus({ preventScroll: true });
  });
  await route();
})();
