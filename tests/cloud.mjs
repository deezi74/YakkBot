// Cloud and network safety: a server others can reach must keep strangers out.
//   node tests/cloud.mjs       (needs a built server: npm run build)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const entry = path.join(root, 'server', 'dist', 'index.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-cloud-'));
let failed = 0, n = 0;
const ok = (cond, what) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}`); if (!cond) failed++; };

/** Starts a server; resolves with { proc, port } once it answers, or { code, output } if it exits. */
function start(env) {
  const port = 18990 + n++;
  const home = path.join(tmp, `h${n}`);
  let output = '';
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
    env: { PATH: process.env.PATH, YAKK_HOME: home, PORT: String(port), NODE_NO_WARNINGS: '1', YAKKBOT_NO_SCHEDULER: '1', YAKK_NO_SERVICE_WATCH: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => (output += d));
  proc.stderr.on('data', (d) => (output += d));
  return new Promise((resolve) => {
    proc.on('exit', (code) => resolve({ code, output }));
    const t = setInterval(async () => {
      if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) { clearInterval(t); resolve({ proc, port, output }); }
    }, 300);
    proc.on('exit', () => clearInterval(t));
  });
}

const tries = async (port, xff, password = 'wrong') => fetch(`http://127.0.0.1:${port}/api/auth/password`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(xff ? { 'x-forwarded-for': xff } : {}) }, body: JSON.stringify({ password }),
}).then((r) => r.status);

try {
  let r = await start({ HOST: '0.0.0.0' });
  ok(r.code === 2 && /no passphrase/.test(r.output), 'reachable from the network with no passphrase: does not start');

  r = await start({ HOST: '0.0.0.0', YAKK_PASSWORD: 'x' });
  if (r.proc) { ok(true, 'a passphrase on the network: starts (outside cloud mode a short one is allowed)'); r.proc.kill(); } else ok(false, `starts with a passphrase: ${r.output.slice(-300)}`);

  r = await start({ HOST: '0.0.0.0', YAKK_PASSWORD: 'long enough passphrase', DEV_LOGIN: '1' });
  ok(r.code === 2 && /DEV_LOGIN/.test(r.output), 'email-only dev sign-in on the network: does not start');

  r = await start({ HOST: '0.0.0.0', YAKK_PLATFORM: 'cloud', YAKK_PASSWORD: 'change-me' });
  ok(r.code === 2 && /12 characters/.test(r.output), 'cloud mode with the example passphrase: does not start');

  r = await start({ HOST: '127.0.0.1' });
  if (r.proc) { ok(true, 'this device only, no passphrase: starts as before'); r.proc.kill(); } else ok(false, 'local start');

  // Wrong guesses are slowed per address. A made-up X-Forwarded-For must not give a fresh address.
  r = await start({ HOST: '0.0.0.0', YAKK_PLATFORM: 'cloud', YAKK_PASSWORD: 'a long cloud passphrase' });
  if (!r.proc) throw new Error(r.output);
  let last;
  for (let i = 0; i < 6; i++) last = await tries(r.port, `203.0.113.${i}`);
  ok(last === 429, 'made-up forwarded addresses do not get around the slow-down');
  r.proc.kill();

  r = await start({ HOST: '0.0.0.0', YAKK_PLATFORM: 'cloud', YAKK_PASSWORD: 'a long cloud passphrase', YAKK_TRUST_PROXY: '1' });
  for (let i = 0; i < 6; i++) await tries(r.port, '198.51.100.7');
  ok((await tries(r.port, '198.51.100.7')) === 429, 'behind a proxy: the client the proxy saw is slowed down');
  ok((await tries(r.port, '198.51.100.9', 'a long cloud passphrase')) === 200, 'behind a proxy: another client can still sign in');
  r.proc.kill();

  // Which graphics card the Windows app's Vulkan engine uses.
  process.env.YAKK_HOME = path.join(tmp, 'unit');
  const { pickVulkanCard } = await import(path.join(root, 'server', 'dist', 'native', 'hardware.js'));
  ok(pickVulkanCard(['AMD Radeon RX 6700 XT']) === 'AMD Radeon RX 6700 XT', 'an RX 6700 XT is used');
  ok(pickVulkanCard(['Intel(R) UHD Graphics 770', 'NVIDIA GeForce RTX 4070']) === 'NVIDIA GeForce RTX 4070', 'the dedicated card wins over the built-in one');
  ok(pickVulkanCard(['AMD Radeon(TM) Graphics']) === null, 'a chip built into the processor is not used');
  ok(pickVulkanCard(['Microsoft Basic Display Adapter']) === null, 'no real card: the processor');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('all cloud checks passed');
process.exit(0);
