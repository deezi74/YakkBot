// Checks desktop/app/ the way the Windows app uses it, without a window:
// starts its Node with the packed server, waits for it, checks the chat app is served, signs in the way
// the window does (owner key, the owner account), and asks the model engine for its version.
//   node desktop/scripts/check.mjs
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const app = path.resolve(import.meta.dirname, '..', 'app');
const win = process.platform === 'win32';
const nodeExe = path.join(app, 'node', 'node.exe');
const node = win && fs.existsSync(nodeExe) ? nodeExe : process.execPath;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-desk-check-'));
const PORT = 18977;
const base = `http://127.0.0.1:${PORT}`;
let failed = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failed++; };

const log = path.join(home, 'server.log');
const out = fs.openSync(log, 'w');
const proc = spawn(node, ['--disable-warning=ExperimentalWarning', path.join(app, 'server', 'server.mjs')], {
  cwd: app, stdio: ['ignore', out, out], windowsHide: true,
  env: { ...process.env, YAKK_PLATFORM: 'windows-app', YAKK_HOME: home, YAKK_WEB_DIST: path.join(app, 'web'), PORT: String(PORT), HOST: '127.0.0.1', YAKK_PASSWORD: 'desk-check-pass', YAKK_ENGINE_GPU: 'vulkan', NODE_NO_WARNINGS: '1', YAKKBOT_NO_SCHEDULER: '1' },
});

try {
  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    up = await fetch(`${base}/api/health`).then((r) => r.ok, () => false);
    if (proc.exitCode !== null) break;
  }
  ok(up, 'the server starts with the bundled Node');
  if (!up) throw new Error(fs.readFileSync(log, 'utf8').slice(-2000));
  const health = await (await fetch(`${base}/api/health`)).json();
  ok(health.platform === 'windows-app', 'it knows it runs in the Windows app');
  const html = await (await fetch(`${base}/`)).text();
  ok(/<div id="root"|<script/i.test(html), 'the chat app is served');
  const deep = await fetch(`${base}/settings/anything`);
  ok(deep.status === 200, 'app pages load directly');

  const secret = fs.readFileSync(path.join(home, 'session.secret'), 'utf8').trim();
  const key = crypto.createHmac('sha256', secret).update('owner-login').digest('hex');
  const r = await fetch(`${base}/api/auth/owner`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ first: true, link: true }) });
  const j = await r.json();
  ok(r.ok && typeof j.url === 'string' && j.url.includes('/api/auth/link/'), 'the window can make a sign-in link');
  const link = await fetch(j.url.replace(/^https?:\/\/[^/]+/, base), { redirect: 'manual' });
  const cookie = (link.headers.get('set-cookie') ?? '').split(';')[0];
  ok(link.status === 302 && cookie.startsWith('yakkbot_session='), 'the link signs the window in');
  const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json();
  ok(!!me.user?.id, 'signed in as the owner');
  const pw = await fetch(`${base}/api/auth/password`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'desk-check-pass' }) });
  const cookie2 = (pw.headers.get('set-cookie') ?? '').split(';')[0];
  const me2 = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: cookie2 } })).json();
  ok(me2.user?.id === me.user?.id, 'the passphrase (phone, browser) signs in to the same account');
  const bad = await fetch(`${base}/api/auth/owner`, { method: 'POST', headers: { authorization: 'Bearer 00', 'content-type': 'application/json' }, body: '{"first":true}' });
  ok(bad.status === 403, 'a wrong owner key is refused');

  const engine = path.join(app, 'engine', win ? 'llama-server.exe' : 'llama-server');
  if (fs.existsSync(engine)) {
    const r = spawnSync(engine, ['--version'], { encoding: 'utf8', timeout: 60_000, cwd: path.dirname(engine) });
    const text = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    if (!/version|build/i.test(text)) console.log(`engine exit ${r.status} ${r.error?.message ?? ''}\nfiles: ${fs.readdirSync(path.dirname(engine)).join(', ')}\n${text.slice(-800)}`);
    ok(/version|build/i.test(text), `the model engine runs (${text.trim().split('\n').pop()})`);
  } else console.log('skip the model engine (not in desktop/app)');
} finally {
  if (win) { try { execFileSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ } } else proc.kill();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* Windows may still hold a file */ }
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all desktop checks passed');
