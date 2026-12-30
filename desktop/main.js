import { fork } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app, BrowserWindow, dialog, Menu, nativeTheme, shell, utilityProcess } from 'electron';

const WEBSITE = 'https://sitemimic.mohsenfathipour.com/';
const SOURCE = 'https://github.com/mohsenfathipour/sitemimic';
const NAME = 'Site Mimic';

let window;
let server;
let url;
let isQuitting = false;
let isDownloading = false;

app.setName(NAME);
if (!app.requestSingleInstanceLock()) app.exit();
app.on('second-instance', () => show());

const home = () => app.getPath('userData');

const defaultFolder = () => process.env.SITE_MIMIC_FOLDER || path.join(app.getPath('documents'), NAME);
const api = async (route, init) => (await fetch(`${url}/api/${route}`, init)).json();

/** Starts the panel's server and waits for its address. */
function startServer() {
  return new Promise((done, fail) => {
    server = utilityProcess.fork(path.join(import.meta.dirname, 'server.js'), [], {
      cwd: home(), // where the settings are saved
      env: { ...process.env, SITE_MIMIC_FOLDER: defaultFolder() },
      serviceName: `${NAME} engine`,
    });
    server.on('message', (message) => {
      if (message.url) done(message.url);
      if (message.error) fail(new Error(message.error));
    });
    server.once('exit', (code) => {
      fail(new Error(`The engine stopped (${code})`));
      if (!isQuitting && url) stopped();
    });
  });
}

async function stopped() {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    message: 'Site Mimic stopped working',
    detail: 'Finished clones are safe. A clone that saves every page can be resumed.',
    buttons: ['Restart', 'Quit'],
  });
  isQuitting = true;
  if (response === 0) app.relaunch();
  app.quit();
}

const isOurs = (address) => URL.canParse(address) && new URL(address).origin === url;
const openOutside = (address) => {
  if (/^https?:/.test(address)) shell.openExternal(address);
};

function createWindow() {
  window = new BrowserWindow({
    width: 1240,
    height: 860,
    minWidth: 420,
    minHeight: 500,
    title: NAME,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e100f' : '#eef1f0',
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    window = undefined;
  });
  // Previews and links to other sites open in the normal browser.
  window.webContents.setWindowOpenHandler(({ url: address }) => {
    openOutside(address);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, address) => {
    if (isOurs(address)) return;
    event.preventDefault();
    openOutside(address);
  });
  // Cloned pages in the preview get no access to the camera, location and so on.
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
  window.loadURL(url);
}

function show(hash) {
  if (!url) return;
  if (!window) createWindow();
  else {
    if (window.isMinimized()) window.restore();
    window.focus();
  }
  if (hash) window.loadURL(`${url}/${hash}`);
}

const clonesFolder = async () => (await api('config')).out;

async function openFolder() {
  const folder = await clonesFolder();
  await mkdir(folder, { recursive: true });
  const error = await shell.openPath(folder);
  if (error) dialog.showErrorBox('Could not open the folder', `${folder}\n${error}`);
}

async function changeFolder() {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    title: 'Choose where to save clones',
    buttonLabel: 'Save clones here',
    defaultPath: await clonesFolder(),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (canceled) return;
  const result = await api('config', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ out: filePaths[0] }),
  });
  if (result.error) return dialog.showErrorBox('Could not change the folder', result.error);
  window?.reload();
  dialog.showMessageBox({
    message: 'New clones will be saved here',
    detail: `${filePaths[0]}\n\nClones in the old folder stay where they are.`,
  });
}

/** Asks the engine, which starts a browser for a moment to be sure. */
const hasBrowser = () =>
  new Promise((done) => {
    const answer = (message) => {
      if (message.hasBrowser === undefined) return;
      server.off('message', answer);
      done(message.hasBrowser);
    };
    server.on('message', answer);
    server.postMessage('has-browser');
  });

async function downloadBrowser() {
  if (isDownloading) return;
  isDownloading = true;
  window?.setProgressBar(2);
  const cli = path
    .join(import.meta.dirname, '../node_modules/playwright/cli.js')
    .replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  const code = await new Promise((done) => {
    fork(cli, ['install', 'chromium'], { stdio: 'ignore' })
      .on('exit', done)
      .on('error', () => done(1));
  });
  isDownloading = false;
  window?.setProgressBar(-1);
  if (code === 0) dialog.showMessageBox({ message: 'The browser is ready', detail: 'New clones will use it.' });
  else
    dialog.showErrorBox(
      'The browser could not be downloaded',
      'Check your connection and try Help > Download a Browser, or install Google Chrome.',
    );
}

/** Offers a browser once when the computer has none that can be used. */
async function checkBrowser() {
  const file = path.join(home(), 'app.json');
  const seen = await readFile(file, 'utf8').then(JSON.parse, () => ({}));
  if (seen.askedForBrowser || (await hasBrowser())) return;
  await writeFile(file, JSON.stringify({ ...seen, askedForBrowser: true }));
  const { response } = await dialog.showMessageBox({
    message: 'Download a browser?',
    detail:
      'Site Mimic uses Google Chrome or Microsoft Edge for sites that need JavaScript, and neither was found. It can download a browser for itself, which takes a few hundred MB. Other sites work without it.',
    buttons: ['Download', 'Not Now'],
    cancelId: 1,
  });
  if (response === 0) downloadBrowser();
}

function createMenu() {
  const isMac = process.platform === 'darwin';
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: 'appMenu' }] : []),
      {
        label: 'File',
        submenu: [
          { label: 'New Clone', accelerator: 'CmdOrCtrl+N', click: () => show('#/new') },
          { type: 'separator' },
          { label: 'Open Clones Folder', click: openFolder },
          { label: 'Change Clones Folder…', click: changeFolder },
          { type: 'separator' },
          { role: isMac ? 'close' : 'quit' },
        ],
      },
      { role: 'editMenu' },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      { role: 'windowMenu' },
      {
        role: 'help',
        submenu: [
          { label: 'Website', click: () => shell.openExternal(WEBSITE) },
          { label: 'Source Code', click: () => shell.openExternal(SOURCE) },
          { type: 'separator' },
          { label: 'Download a Browser', click: downloadBrowser },
        ],
      },
    ]),
  );
}

app.on('activate', () => show());
app.on('window-all-closed', () => {
  // On a Mac, apps stay open without a window, and so do running clones.
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', async (event) => {
  if (isQuitting || !url) return;
  event.preventDefault();
  const { jobs = [] } = await api('state').catch(() => ({}));
  const running = jobs.filter((j) => j.status === 'running').length;
  if (running) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: running === 1 ? 'A clone is still running' : `${running} clones are still running`,
      detail: 'Quitting stops it. Clones that save every page can be resumed later; others start over.',
      buttons: ['Keep Running', 'Quit'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response === 0) return show();
  }
  isQuitting = true;
  server?.kill();
  app.quit();
});

async function start() {
  app.setAboutPanelOptions({ applicationName: NAME, applicationVersion: app.getVersion(), website: WEBSITE });
  await mkdir(home(), { recursive: true });
  createMenu();
  url = await startServer();
  createWindow();
  await checkBrowser();
}

// Not awaited: Electron is ready only after this file has finished loading.
app
  .whenReady()
  .then(start)
  .catch((e) => {
    isQuitting = true;
    dialog.showErrorBox('Site Mimic could not start', e.message);
    app.quit();
  });
