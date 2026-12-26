// YakkBot for Windows. A small window around the same YakkBot server the phone app runs:
//  - "This PC": starts the bundled Node with the YakkBot server, its chat app and a llama.cpp engine
//    built for Vulkan (AMD, NVIDIA and Intel Arc cards), signs the window in, and keeps running in the
//    tray so routines and check-ins still happen with the window closed.
//  - "My cloud server": opens a YakkBot that runs elsewhere (see deploy/cloud), signed in with its passphrase.
'use strict';
const { app, BrowserWindow, Tray, Menu, shell, dialog, nativeImage, clipboard, ipcMain, Notification } = require('electron');
const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const resDir = app.isPackaged ? path.join(process.resourcesPath, 'yakk') : path.join(__dirname, '..', 'app');
const yakkHome = path.resolve(process.env.YAKK_HOME || path.join(os.homedir(), '.yakkbot'));
const configFile = () => path.join(app.getPath('userData'), 'desktop.json');
const logFile = path.join(yakkHome, 'yakkbot-desktop.log');
const startHidden = process.argv.includes('--hidden');

/** mode: 'local' (this PC) or 'cloud'; cloudUrl: the cloud server; lan: phone on the same Wi-Fi may connect. */
let config = { mode: 'local', cloudUrl: '', lan: false, port: 8787, toldAboutTray: false };
try { config = { ...config, ...JSON.parse(fs.readFileSync(configFile(), 'utf8')) }; } catch { /* first run */ }
const saveConfig = () => { fs.mkdirSync(path.dirname(configFile()), { recursive: true }); fs.writeFileSync(configFile(), JSON.stringify(config, null, 2)); };

let win = null;
let tray = null;
let server = null; // { proc, port, external }
let quitting = false;
let restarts = [];

function log(line) {
  try { fs.mkdirSync(yakkHome, { recursive: true }); fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${line}\n`); } catch { /* fine */ }
}

// ---------- settings the server reads ----------

/** KEY=value lines of YAKK_HOME/.env (written by install.ps1, or by hand). */
function dotenv() {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(path.join(yakkHome, '.env'), 'utf8'); } catch { return out; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

const passFile = path.join(yakkHome, 'desktop-passphrase.txt');
/** The passphrase for other devices (the phone, a browser). Made once; .env's YAKK_PASSWORD wins. */
function passphrase() {
  const fromEnv = process.env.YAKK_PASSWORD || dotenv().YAKK_PASSWORD;
  if (fromEnv) return { value: fromEnv, file: null };
  try { const v = fs.readFileSync(passFile, 'utf8').trim(); if (v) return { value: v, file: passFile }; } catch { /* first run */ }
  fs.mkdirSync(yakkHome, { recursive: true });
  const v = crypto.randomBytes(15).toString('base64url').slice(0, 18);
  fs.writeFileSync(passFile, v + '\n', { mode: 0o600 });
  restrictToMe(passFile);
  return { value: v, file: passFile };
}

/** Only this Windows account may read the file (like install.ps1 does for .env). */
function restrictToMe(file) {
  if (process.platform !== 'win32') return;
  execFile('icacls', [file, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(R,W)`], { windowsHide: true }, () => {});
}

/** The key that signs this PC's window in without the passphrase. Only someone who can read YAKK_HOME can make it. */
function ownerKey() {
  let secret = process.env.SESSION_SECRET || dotenv().SESSION_SECRET;
  if (!secret) { try { secret = fs.readFileSync(path.join(yakkHome, 'session.secret'), 'utf8').trim(); } catch { return null; } }
  return crypto.createHmac('sha256', secret).update('owner-login').digest('hex');
}

// ---------- the server on this PC ----------

const health = (port) => fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) })
  .then((r) => (r.ok ? r.json() : null)).then((j) => (j && j.app === 'yakkbot' ? j : null), () => null);

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.once('listening', () => s.close(() => resolve(true)));
  s.listen(port, '0.0.0.0');
});

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
  }
  return null;
}

async function startServer() {
  if (server) return server;
  const want = Number(config.port) || 8787;
  // A YakkBot already running here (started with install.ps1's yakkbot.cmd): use it.
  if (await health(want)) { server = { proc: null, port: want, external: true }; log(`using the YakkBot already running on ${want}`); return server; }
  let port = want;
  while (!(await portFree(port)) && port < want + 12) port++;
  const nodeBin = fs.existsSync(path.join(resDir, 'node', 'node.exe')) ? path.join(resDir, 'node', 'node.exe') : (process.env.YAKK_NODE || 'node');
  const engine = path.join(resDir, 'engine', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server');
  const pass = passphrase();
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: undefined,
    YAKK_PLATFORM: 'windows-app',
    YAKK_HOME: yakkHome,
    YAKK_WEB_DIST: path.join(resDir, 'web'),
    PORT: String(port),
    HOST: config.lan ? '0.0.0.0' : '127.0.0.1',
    APP_URL: `http://localhost:${port}`,
    SERVER_URL: `http://localhost:${port}`,
    YAKK_ENGINE_GPU: 'vulkan',
    NODE_NO_WARNINGS: '1',
  };
  if (fs.existsSync(engine)) env.LLAMA_SERVER = engine;
  if (pass.file) env.YAKK_PASSWORD_FILE = pass.file;
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  fs.mkdirSync(yakkHome, { recursive: true });
  const out = fs.openSync(path.join(yakkHome, 'yakkbot-server.log'), 'a');
  const proc = spawn(nodeBin, ['--disable-warning=ExperimentalWarning', path.join(resDir, 'server', 'server.mjs')], { cwd: resDir, env, windowsHide: true, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  server = { proc, port, external: false };
  log(`started the server (pid ${proc.pid}) on ${env.HOST}:${port}`);
  proc.on('exit', (code) => {
    log(`the server stopped (code ${code})`);
    if (server?.proc === proc) server = null;
    if (quitting || proc.planned) return;
    // Crashed: start it again, unless it keeps crashing.
    restarts = restarts.filter((t) => Date.now() - t < 60_000).concat(Date.now());
    if (restarts.length > 4) { showError('YakkBot stopped several times in a row. The log may say why.'); return; }
    setTimeout(() => openLocal().catch((e) => showError(e.message)), 1500);
  });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    if (!server || server.proc !== proc) throw new Error(lastLogLines() || 'YakkBot could not start.');
    if (await health(port)) return server;
  }
  throw new Error('YakkBot took too long to start.');
}

function lastLogLines() {
  try { return fs.readFileSync(path.join(yakkHome, 'yakkbot-server.log'), 'utf8').trim().split(/\r?\n/).slice(-6).join('\n'); } catch { return ''; }
}

/** Stops the server and the model engine it started (the whole process tree). */
function stopServer() {
  const s = server;
  server = null;
  if (!s?.proc || s.proc.exitCode !== null) return Promise.resolve();
  s.proc.planned = true;
  return new Promise((resolve) => {
    if (process.platform === 'win32') execFile('taskkill', ['/pid', String(s.proc.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    else { s.proc.kill('SIGTERM'); s.proc.once('exit', () => resolve()); setTimeout(resolve, 5000); }
  });
}

// ---------- the window ----------

function page(title, body) {
  const html = `<!doctype html><meta charset="utf-8"><title>YakkBot</title><style>
    body{font:15px system-ui,Segoe UI,sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
    main{max-width:520px;padding:24px;text-align:center} pre{white-space:pre-wrap;text-align:left;background:#222;padding:12px;border-radius:8px;font-size:12px;color:#bbb}
  </style><main><h2>${title}</h2>${body}</main>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function showError(message) {
  log(`error: ${message}`);
  if (!win) createWindow();
  win.loadURL(page('YakkBot could not start', `<pre>${esc(message)}</pre><p>Use the YakkBot icon in the tray to try again, open the log, or connect to your cloud server.</p>`));
  win.show();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200, height: 820, minWidth: 380, minHeight: 500, title: 'YakkBot', show: !startHidden, backgroundColor: '#111111',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // Links to other sites open in the normal browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    const here = currentOrigin();
    if (here && /^https?:/i.test(url) && new URL(url).origin !== here) { e.preventDefault(); shell.openExternal(url); }
  });
  // Closing the window keeps YakkBot running in the tray (routines, check-ins, Telegram).
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!config.toldAboutTray && Notification.isSupported()) {
      new Notification({ title: 'YakkBot is still running', body: 'It keeps working in the tray. Right-click the YakkBot icon to quit.' }).show();
      config.toldAboutTray = true; saveConfig();
    }
  });
  win.loadURL(page('Starting YakkBot…', '<p>One moment.</p>'));
}

function currentOrigin() {
  if (config.mode === 'cloud' && config.cloudUrl) { try { return new URL(config.cloudUrl).origin; } catch { return null; } }
  return server ? `http://localhost:${server.port}` : null;
}

// YAKK_DESKTOP_SELFTEST=1: start, sign the window in, write what loaded to the log and quit (CI uses it).
const selfTest = process.env.YAKK_DESKTOP_SELFTEST === '1';
function watchSelfTest() {
  if (!selfTest || !win) return;
  const fail = setTimeout(() => { log('selftest: FAIL (timed out)'); quitting = true; stopServer().then(() => app.exit(1)); }, 150_000);
  win.webContents.on('did-finish-load', async () => {
    const url = win.webContents.getURL();
    if (url.startsWith('data:')) return;
    // The chat app asks who is signed in; signed in, it shows the chats instead of the sign-in page.
    const me = await win.webContents.executeJavaScript("fetch('/api/auth/me').then(r => r.json()).then(j => !!(j.user && j.user.id))").catch(() => false);
    log(`selftest: loaded ${new URL(url).pathname} signedIn=${me}`);
    clearTimeout(fail);
    quitting = true;
    await stopServer();
    app.exit(me ? 0 : 1);
  });
}

async function openLocal() {
  const s = await startServer();
  const base = `http://localhost:${s.port}`;
  let url = base;
  const key = ownerKey();
  if (key) {
    try {
      const r = await fetch(`${base}/api/auth/owner`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ first: true, link: true }) });
      const j = await r.json();
      if (j.url) url = j.url.replace(/^https?:\/\/[^/]+/, base);
    } catch (e) { log(`auto sign-in failed: ${e.message}`); }
  }
  if (!win) createWindow();
  await win.loadURL(url);
}

async function openCloud() {
  if (!config.cloudUrl) return askCloudUrl();
  if (!win) createWindow();
  await win.loadURL(config.cloudUrl).catch((e) => showError(`Could not reach ${config.cloudUrl}\n${e.message}`));
}

async function openYakk() {
  try {
    if (config.mode === 'cloud') { await stopServer(); await openCloud(); } else await openLocal();
  } catch (e) { showError(e.message); }
  refreshTray();
}

// ---------- the cloud server's address ----------

function askCloudUrl() {
  return new Promise((resolve) => {
    const ask = new BrowserWindow({
      width: 480, height: 300, resizable: false, minimizable: false, maximizable: false, title: 'Your cloud YakkBot', parent: win || undefined, modal: !!win,
      autoHideMenuBar: true, backgroundColor: '#111111',
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'ask-preload.cjs') },
    });
    ask.loadFile(path.join(__dirname, 'ask.html'), { query: { url: config.cloudUrl || '' } });
    const done = async (e, raw) => {
      if (ask.isDestroyed() || e.sender !== ask.webContents) return;
      ipcMain.removeListener('cloud-url', done);
      if (!ask.isDestroyed()) ask.close();
      const url = cleanUrl(raw);
      if (url === null) return resolve(false);
      if (!url) { dialog.showErrorBox('YakkBot', 'That is not a web address. It starts with https:// (or http:// on your own network).'); return resolve(false); }
      if (url.startsWith('http://') && !isPrivateHost(new URL(url).hostname)) {
        const { response } = await dialog.showMessageBox({ type: 'warning', buttons: ['Use it anyway', 'Cancel'], defaultId: 1, cancelId: 1, message: 'This address is not https', detail: 'Your passphrase and chats would cross the internet unencrypted. The cloud setup (deploy/cloud) gives you https with your own domain.' });
        if (response !== 0) return resolve(false);
      }
      config.cloudUrl = url; config.mode = 'cloud'; saveConfig();
      await openYakk();
      resolve(true);
    };
    ipcMain.on('cloud-url', done);
    ask.on('closed', () => { if (ipcMain.listenerCount('cloud-url')) { ipcMain.removeListener('cloud-url', done); resolve(false); } });
  });
}

/** A web address with its path dropped, '' when it is not one, null when cancelled. */
function cleanUrl(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try { const u = new URL(s); return /^https?:$/.test(u.protocol) && u.hostname ? u.origin : ''; } catch { return ''; }
}

function isPrivateHost(h) {
  return h === 'localhost' || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || h.endsWith('.local') || h.endsWith('.ts.net');
}

// ---------- tray ----------

async function setLan(on) {
  config.lan = on; saveConfig();
  if (config.mode !== 'local') { refreshTray(); return; }
  if (server?.external) {
    dialog.showMessageBox({ type: 'info', message: 'YakkBot was started outside this app', detail: 'Change HOST in .yakkbot\\.env (0.0.0.0 for your network) and run: yakkbot restart' });
    return;
  }
  await stopServer();
  await openYakk();
  if (on) showPhoneInfo();
}

function showPhoneInfo() {
  const ip = lanAddress();
  const port = server?.port ?? config.port;
  const addr = ip ? `http://${ip}:${port}` : `(no network address found) port ${port}`;
  const pass = passphrase().value;
  dialog.showMessageBox({
    type: 'info', buttons: ['Copy address', 'Copy passphrase', 'Done'], defaultId: 2,
    message: 'Open YakkBot on your phone',
    detail: `On the same Wi-Fi, open this in your phone's browser:\n\n${addr}\n\nSign in with the passphrase:\n${pass}\n\nIf Windows asks whether Node.js may use the network, allow it on private networks only. Turn this off on public Wi-Fi.`,
  }).then(({ response }) => { if (response === 0) clipboard.writeText(addr); if (response === 1) clipboard.writeText(pass); });
}

function refreshTray() {
  if (!tray) return;
  const local = config.mode === 'local';
  const menu = Menu.buildFromTemplate([
    { label: 'Open YakkBot', click: () => { if (!win) createWindow(); win.show(); win.focus(); } },
    { label: 'Open in my browser', click: () => { const o = currentOrigin(); if (o) shell.openExternal(o); } },
    { type: 'separator' },
    { label: 'Runs on', enabled: false },
    { label: 'This PC', type: 'radio', checked: local, click: () => { config.mode = 'local'; saveConfig(); openYakk(); } },
    { label: config.cloudUrl ? `My cloud server (${new URL(config.cloudUrl).host})` : 'My cloud server…', type: 'radio', checked: !local, click: () => { config.mode = 'cloud'; saveConfig(); openYakk(); } },
    { label: 'Change cloud server address…', click: () => askCloudUrl() },
    { type: 'separator' },
    { label: 'Let my phone use this PC (same Wi-Fi)', type: 'checkbox', checked: !!config.lan, enabled: local, click: (i) => setLan(i.checked) },
    { label: 'Phone address and passphrase…', enabled: local && !!config.lan, click: () => showPhoneInfo() },
    { label: 'Copy the passphrase', enabled: local, click: () => clipboard.writeText(passphrase().value) },
    { type: 'separator' },
    { label: 'Start with Windows', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked, args: ['--hidden'] }) },
    { label: 'Check for updates', click: () => checkUpdates(true) },
    { label: 'Restart YakkBot', enabled: local, click: async () => { await stopServer(); openYakk(); } },
    { label: 'Open data folder', click: () => shell.openPath(yakkHome) },
    { label: 'Open the log', click: () => shell.openPath(path.join(yakkHome, 'yakkbot-server.log')) },
    { type: 'separator' },
    { label: 'Quit YakkBot', click: () => quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(local ? `YakkBot on this PC${config.lan ? ' (phone can connect)' : ''}` : `YakkBot on ${config.cloudUrl || 'your cloud server'}`);
}

// ---------- updates ----------

function checkUpdates(byHand) {
  if (!app.isPackaged) { if (byHand) dialog.showMessageBox({ message: 'Updates work in the installed app.' }); return; }
  let updater;
  try { updater = require('electron-updater').autoUpdater; } catch (e) { log(`updater: ${e.message}`); return; }
  updater.autoDownload = true;
  updater.once('update-downloaded', (info) => {
    dialog.showMessageBox({ type: 'info', buttons: ['Restart now', 'Later'], defaultId: 0, message: `YakkBot ${info.version} is ready`, detail: 'Restart to finish the update.' })
      .then(({ response }) => { if (response === 0) { quitting = true; stopServer().then(() => updater.quitAndInstall()); } });
  });
  if (byHand) updater.once('update-not-available', () => dialog.showMessageBox({ message: `YakkBot ${app.getVersion()} is the newest.` }));
  updater.once('error', (e) => { log(`updater: ${e?.message ?? e}`); if (byHand) dialog.showErrorBox('YakkBot', `Could not check for updates.\n${e?.message ?? e}`); });
  updater.checkForUpdates().catch(() => {});
}

// ---------- app ----------

async function quit() {
  quitting = true;
  await stopServer();
  app.quit();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (!win) createWindow(); win.show(); win.focus(); });
  app.whenReady().then(() => {
    app.setAppUserModelId('ai.yakkbot.desktop');
    tray = new Tray(nativeImage.createFromPath(path.join(__dirname, 'tray.png')));
    tray.on('click', () => { if (!win) createWindow(); win.show(); win.focus(); });
    createWindow();
    watchSelfTest();
    refreshTray();
    openYakk();
    if (!selfTest) setTimeout(() => checkUpdates(false), 20_000);
  });
  // The window is only hidden on close; YakkBot quits from the tray.
  app.on('window-all-closed', (e) => { if (!quitting) e.preventDefault?.(); });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => { if (server?.proc && server.proc.exitCode === null) { try { if (process.platform === 'win32') require('node:child_process').execFileSync('taskkill', ['/pid', String(server.proc.pid), '/T', '/F'], { windowsHide: true }); else server.proc.kill(); } catch { /* gone */ } } });
}
