import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAppSettings } from './env.js';

/**
 * Small helper programs YakkBot can install and keep running next to itself, the same ones D-Agent
 * starts in Termux, on the same ports, so one copy serves both apps:
 *  - the free natural voice: an OpenAI-style /v1/audio/speech server backed by edge-tts (port 5050)
 *  - FreeLLMAPI: one OpenAI-style endpoint over many free AI tiers (port 3001, ~/freellmapi)
 * They run wherever this server runs: Termux, a Linux PC, or the app's built-in Linux.
 */
export const FREE_VOICE_PORT = Number(process.env.YAKK_FREE_VOICE_PORT ?? 5050);
export const FREELLMAPI_PORT = Number(process.env.YAKK_FREELLMAPI_PORT ?? 3001);
const HOME = os.homedir();
export const VOICE_DIR = path.join(HOME, '.yakkbot', 'voice');
export const FREELLMAPI_DIR = process.env.YAKK_FREELLMAPI_DIR || path.join(HOME, 'freellmapi');

/** The voice server: POST /v1/audio/speech {input, voice, speed} returns MP3. GET /health answers ok. */
export const VOICE_SERVER_PY = `import asyncio, json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import edge_tts

async def speak(text, voice, rate):
    out = bytearray()
    async for chunk in edge_tts.Communicate(text, voice, rate=rate).stream():
        if chunk["type"] == "audio":
            out += chunk["data"]
    return bytes(out)

def rate_of(speed):
    try:
        pct = round((float(speed) - 1.0) * 100)
    except Exception:
        pct = 0
    pct = max(-50, min(100, pct))
    return ("+" if pct >= 0 else "") + str(pct) + "%"

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if not self.path.startswith("/v1/audio/speech"):
            self.send_error(404); return
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        try:
            audio = asyncio.run(speak(body.get("input", ""), body.get("voice") or "en-US-AvaNeural", rate_of(body.get("speed", 1))))
        except Exception as e:
            msg = json.dumps({"error": {"message": str(e)}}).encode()
            self.send_response(500); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(msg); return
        self.send_response(200); self.send_header("Content-Type", "audio/mpeg"); self.send_header("Content-Length", str(len(audio))); self.end_headers()
        self.wfile.write(audio)
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"voice is running")
    def log_message(self, *a): pass

print("Free voice running on http://127.0.0.1:${FREE_VOICE_PORT}")
ThreadingHTTPServer(("127.0.0.1", ${FREE_VOICE_PORT}), Handler).serve_forever()
`;

export async function portOpen(port: number, ms = 1500): Promise<boolean> {
  try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(ms) }); return true; } catch { return false; }
}

/** Installs the package a command needs with whichever package manager this system has. */
export const pkgInstall = (termuxPkgs: string, alpinePkgs: string, debianPkgs: string) =>
  `if command -v pkg >/dev/null && [ -n "$PREFIX" ]; then pkg install -y ${termuxPkgs}; ` +
  `elif command -v apk >/dev/null; then apk add --no-cache ${alpinePkgs}; ` +
  `elif command -v apt-get >/dev/null; then (apt-get update && apt-get install -y ${debianPkgs}) || sudo -n apt-get install -y ${debianPkgs}; ` +
  `elif command -v brew >/dev/null; then brew install ${debianPkgs.split(' ')[0]}; fi`;

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** One-time install, then start, of the free voice. */
export function voiceSetupScript(): string {
  const b64 = Buffer.from(VOICE_SERVER_PY).toString('base64');
  return [
    `mkdir -p ${quote(VOICE_DIR)} && echo ${b64} | base64 -d > ${quote(path.join(VOICE_DIR, 'server.py'))}`,
    `command -v python3 >/dev/null || command -v python >/dev/null || { ${pkgInstall('python', 'python3 py3-pip', 'python3 python3-pip')}; }`,
    `PY=$(command -v python3 || command -v python)`,
    // Pure-Python builds of edge-tts's helpers avoid compiling C on a phone.
    `$PY -c 'import edge_tts' 2>/dev/null || { export AIOHTTP_NO_EXTENSIONS=1 MULTIDICT_NO_EXTENSIONS=1 YARL_NO_EXTENSIONS=1 FROZENLIST_NO_EXTENSIONS=1 PROPCACHE_NO_EXTENSIONS=1; ` +
      `$PY -m pip install --user edge-tts 2>/dev/null || $PY -m pip install --break-system-packages edge-tts || $PY -m pip install edge-tts; }`,
    `$PY -c 'import edge_tts' && echo "edge-tts is installed."`,
  ].join('\n');
}

/** FreeLLMAPI: clone once into ~/freellmapi and install its packages. */
export function freellmapiSetupScript(): string {
  return [
    `command -v git >/dev/null || { ${pkgInstall('git', 'git', 'git')}; }`,
    `command -v npm >/dev/null || { ${pkgInstall('nodejs', 'nodejs npm', 'nodejs npm')}; }`,
    `[ -d ${quote(FREELLMAPI_DIR)}/.git ] || git clone --depth 1 https://github.com/tashfeenahmed/freellmapi ${quote(FREELLMAPI_DIR)}`,
    `cd ${quote(FREELLMAPI_DIR)} && git pull --ff-only || true`,
    // Its database (better-sqlite3) compiles on systems without a ready-made copy: have the tools for that.
    `command -v make >/dev/null && command -v g++ >/dev/null || { ${pkgInstall('python make clang', 'python3 make g++', 'python3 make g++')}; } || true`,
    `cd ${quote(FREELLMAPI_DIR)} && npm install`,
    // Build the server once: started with plain node it needs far less memory than the watch-mode dev server.
    `cd ${quote(FREELLMAPI_DIR)} && npm run build -w server`,
    // And the dashboard, so http://127.0.0.1:3001 shows it.
    `cd ${quote(FREELLMAPI_DIR)} && (npm run build -w client || echo "Dashboard build skipped; FreeLLMAPI still works.")`,
    `echo "FreeLLMAPI is installed."`,
  ].join('\n');
}

export const voiceInstalled = () => fs.existsSync(path.join(VOICE_DIR, 'server.py'));
export const freellmapiInstalled = () => fs.existsSync(path.join(FREELLMAPI_DIR, 'node_modules'));

const running = new Map<string, ReturnType<typeof spawn>>();
/** What went wrong the last time a helper would not start, in a line, from its own log. */
const lastError = new Map<string, string>();
const starting = new Map<string, Promise<{ ok: boolean; message: string }>>();

const logPath = (name: 'voice' | 'freellmapi') => path.join(name === 'voice' ? VOICE_DIR : FREELLMAPI_DIR, name === 'voice' ? 'server.log' : 'yakkbot.log');
const pidPath = (name: 'voice' | 'freellmapi') => path.join(name === 'voice' ? VOICE_DIR : FREELLMAPI_DIR, 'yakkbot.pid');
const MARK = '--- YakkBot started it at ';

/**
 * Why a helper stopped, from what it wrote since YakkBot last started it: the last line that reads
 * like an error (out-of-memory, a missing module, the port taken, an unsupported Node), in plain words
 * where we know them.
 */
export function startFailure(name: 'voice' | 'freellmapi', exitCode: number | null = null): string {
  let text = '';
  try { text = fs.readFileSync(logPath(name), 'utf8'); } catch { return 'It wrote no log.'; }
  const since = text.lastIndexOf(MARK);
  const lines = (since >= 0 ? text.slice(since) : text.slice(-8000)).split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter((l) => l && !l.startsWith(MARK));
  const all = lines.join('\n');
  if (/EADDRINUSE/.test(all)) return `Port ${name === 'voice' ? FREE_VOICE_PORT : FREELLMAPI_PORT} is taken by another program (maybe a FreeLLMAPI started in Termux). Stop that one, or use it: it answers on the same address.`;
  if (/heap out of memory|ENOMEM|Killed|signal SIGKILL/i.test(all) || exitCode === 137) return 'The phone ran out of memory starting it. Close other apps, or stop the on-device model, and try again.';
  if (/Unsupported engine|requires node|node: bad option|SyntaxError: Unexpected token/i.test(all)) return `This Node.js (${process.version}) is too old or too new for it; FreeLLMAPI needs Node 20.18 to 24.`;
  if (/better.sqlite3|node-gyp|gyp ERR/i.test(all)) return 'Its database part (better-sqlite3) did not build. Tap Set up FreeLLMAPI here again; it now installs the build tools first.';
  if (/Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND/.test(all)) return `Part of it is missing (${(/Cannot find (?:module|package) '([^']+)'/.exec(all)?.[1] ?? 'a module')}). Tap Set up FreeLLMAPI here again to reinstall it.`;
  if (/ENOSPC/.test(all)) return 'The phone is out of storage.';
  const why = errorFromLog(lines);
  return why ? `It stopped: ${why}` : (exitCode !== null ? `It stopped right away (exit code ${exitCode}).` : 'It did not answer in time.');
}

/**
 * The error a log ends with, in one line. A program often prints a heading such as
 * "[server] Failed to start:" and the reason on the lines after it, so those lines come with it.
 */
const CODES: Record<string, string> = {
  ECONNREFUSED: 'something it connects to at start was not running',
  ENOTFOUND: 'it could not look up an address; check the internet connection',
  EACCES: 'it was not allowed to open a file or port',
  EADDRINUSE: 'its port is taken by another program',
  ENOENT: 'a file it needs is missing',
};

export function errorFromLog(lines: string[]): string {
  // Lines of a printed error object (its code, the list of inner errors, braces) are not the reason.
  const detail = (l: string) => /^(at\s|code:|errno:|syscall:|address:|port:|\[errors\]|[{}\[\]],?$)/.test(l);
  const isErr = (l: string) => !detail(l) && /error|cannot|failed|not found|denied|unsupported|exception/i.test(l);
  let i = -1;
  for (let k = lines.length - 1; k >= 0; k--) if (isErr(lines[k])) { i = k; break; }
  // Within a stack trace, go back to the line that names the error, and then to its heading.
  while (i > 0 && /^at\s/.test(lines[i])) i--;
  if (i > 0 && /^at\s/.test(lines[i + 1] ?? '') && /:\s*$/.test(lines[i - 1]) && isErr(lines[i - 1])) i--;
  if (i < 0) return lines[lines.length - 1]?.slice(0, 300) ?? '';
  const parts = [lines[i]];
  // A heading that ends in ":" takes the next lines that are not stack frames (the reason is often there).
  if (/:\s*$/.test(lines[i])) {
    for (let k = i + 1; k < lines.length && parts.length < 3; k++) if (!detail(lines[k])) parts.push(lines[k]);
  }
  // Node prints some errors with no message at all (AggregateError, a failed connection): name their code.
  const code = /\bcode:\s*'([A-Z][A-Z0-9_]+)'/.exec(lines.slice(i).join('\n'))?.[1];
  let text = parts.join(' ').replace(/\s+/g, ' ').trim();
  const bare = /:$/.test(text);
  text = text.replace(/:$/, '');
  const meaning = code ? [text.includes(code) ? '' : code, CODES[code] ?? ''].filter(Boolean).join(': ') : '';
  if (meaning) text += ` (${meaning})`;
  else if (bare) text += ' (it gave no reason)';
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/** The command that runs FreeLLMAPI: its built server with plain Node, else the server alone in dev mode. */
function freellmapiCommand(): string {
  const dir = quote(FREELLMAPI_DIR);
  const built = fs.existsSync(path.join(FREELLMAPI_DIR, 'server', 'dist', 'index.js'));
  const env = `PORT=${FREELLMAPI_PORT}`;
  // FreeLLMAPI encrypts saved API keys. In production it wants ENCRYPTION_KEY; otherwise it makes its own
  // key file next to its database (server/data/.encryption-key) and keeps using it. So: with that file,
  // run in production with its key; without it, start once without production, which creates the file
  // (or moves an older key out of its database), so the keys already saved there keep working.
  const keyed = `if [ -s server/data/.encryption-key ]; then export NODE_ENV=production ENCRYPTION_KEY="$(tr -d ' \\n\\r' < server/data/.encryption-key)"; fi`;
  return `cd ${dir} && ([ -d node_modules ] || npm install) && ${keyed} && ` + (built
    ? `${env} exec node server/dist/index.js`
    : `(npm run build -w server && ${env} exec node server/dist/index.js) || ${env} exec npm run dev -w server`);
}

/** Starts a helper in the background (once), logging next to it. It keeps running if YakkBot restarts. */
export function startService(name: 'voice' | 'freellmapi'): Promise<{ ok: boolean; message: string }> {
  const busy = starting.get(name);
  if (busy) return busy;
  const p = doStart(name).finally(() => starting.delete(name));
  starting.set(name, p);
  return p;
}

async function doStart(name: 'voice' | 'freellmapi'): Promise<{ ok: boolean; message: string }> {
  const port = name === 'voice' ? FREE_VOICE_PORT : FREELLMAPI_PORT;
  if (await portOpen(port)) { lastError.delete(name); return { ok: true, message: 'Already running.' }; }
  if (name === 'voice' && !voiceInstalled()) return { ok: false, message: 'Set up the free voice first.' };
  if (name === 'freellmapi' && !fs.existsSync(FREELLMAPI_DIR)) return { ok: false, message: 'Set up FreeLLMAPI first.' };
  fs.appendFileSync(logPath(name), `\n${MARK}${new Date().toISOString()} ---\n`);
  const log = fs.openSync(logPath(name), 'a');
  const cmd = name === 'voice'
    ? `exec "$(command -v python3 || command -v python)" ${quote(path.join(VOICE_DIR, 'server.py'))}`
    : freellmapiCommand();
  const child = spawn('sh', ['-c', `command -v termux-wake-lock >/dev/null && termux-wake-lock; ${cmd}`], { detached: true, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  child.unref();
  running.set(name, child);
  try { if (child.pid) fs.writeFileSync(pidPath(name), String(child.pid)); } catch { /* best effort */ }
  // A first start on a phone can build the server first: give it a few minutes.
  for (let i = 0; i < (name === 'voice' ? 20 : 160); i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if (await portOpen(port)) { lastError.delete(name); return { ok: true, message: 'Running.' }; }
    if (child.exitCode !== null) break;
  }
  const why = startFailure(name, child.exitCode);
  lastError.set(name, why);
  if (child.exitCode === null) { try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ } }
  return { ok: false, message: `It did not start. ${why}` };
}

/** Stops a helper YakkBot started (here or before a restart of YakkBot). */
export async function stopService(name: 'voice' | 'freellmapi'): Promise<void> {
  const pids = new Set<number>();
  const child = running.get(name);
  if (child?.pid && child.exitCode === null) pids.add(child.pid);
  try { const p = Number(fs.readFileSync(pidPath(name), 'utf8')); if (p > 1) pids.add(p); } catch { /* none */ }
  for (const pid of pids) { try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } } }
  running.delete(name);
  try { fs.rmSync(pidPath(name), { force: true }); } catch { /* none */ }
  for (let i = 0; i < 10 && (await portOpen(name === 'voice' ? FREE_VOICE_PORT : FREELLMAPI_PORT, 500)); i++) await new Promise((r) => setTimeout(r, 500));
}

/** How a helper is doing, for the Settings page. */
export async function serviceState(name: 'voice' | 'freellmapi') {
  const port = name === 'voice' ? FREE_VOICE_PORT : FREELLMAPI_PORT;
  const up = await portOpen(port, 1200);
  return {
    installed: name === 'voice' ? voiceInstalled() : freellmapiInstalled(),
    running: up, starting: !up && starting.has(name), port,
    error: up ? null : lastError.get(name) ?? null,
  };
}

/**
 * A bot is about to use FreeLLMAPI on this device and it is not answering: start it now (once at a
 * time). Returns null when it is up, or why it could not be started.
 */
export async function ensureFreellmapi(): Promise<string | null> {
  if (await portOpen(FREELLMAPI_PORT, 800)) return null;
  if (!fs.existsSync(FREELLMAPI_DIR)) return 'FreeLLMAPI is not set up on this device. Set it up in Settings › AI models › FreeLLMAPI.';
  if (getAppSettings().autostartFreellmapi === false) return 'FreeLLMAPI is switched off on this device. Tap Start under FreeLLMAPI in Settings › AI models.';
  const r = await startService('freellmapi');
  return r.ok ? null : `FreeLLMAPI is not running and could not be started. ${lastError.get('freellmapi') ?? r.message}`;
}

/** At YakkBot start: bring back the helpers that were set up (FreeLLMAPI unless it was switched off). */
export function autostartServices(want: { voice?: boolean; freellmapi?: boolean }) {
  if (want.voice && voiceInstalled()) void startService('voice').catch(() => {});
  if (want.freellmapi !== false && freellmapiInstalled()) void startService('freellmapi').catch(() => {});
}

/**
 * Keeps FreeLLMAPI running while it is switched on: if it stops (the phone closed it to free memory,
 * or it crashed), start it again, at most a few times in a row so a broken install does not loop.
 */
export function watchServices(wanted: () => { freellmapi?: boolean }) {
  let fails = 0;
  let nextTry = 0;
  const timer = setInterval(async () => {
    if (wanted().freellmapi === false || !freellmapiInstalled() || starting.has('freellmapi') || Date.now() < nextTry) return;
    if (await portOpen(FREELLMAPI_PORT, 1000)) { fails = 0; return; }
    const r = await startService('freellmapi').catch(() => ({ ok: false }));
    if (r.ok) fails = 0;
    else nextTry = Date.now() + Math.min(30, 2 ** ++fails) * 60_000;
  }, 60_000);
  timer.unref();
}
