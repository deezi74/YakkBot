import { Hono } from 'hono';
import { db, now } from './db.js';
import './db-config.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { env, getAppSettings, setAppSettings } from './env.js';
import { PHONE_CTX_CHOICES, autoPhoneCtx, phoneCtx } from './native/phoneCtx.js';
import { deskApps, installApp, launchApp } from './deskLocal.js';
import { EMAIL_PRESETS, addEmail, addGithub, listAccounts, removeAccount } from './accounts.js';
import { resetComposio } from './composio.js';
import { SKILL_LIBRARY, librarySkill } from './skillLibrary.js';
import { saveSkill } from './skills.js';
import net from 'node:net';
import { relayLog } from './vnc.js';
import { jobStatus, startJob, type JobId } from './setupJobs.js';
import { emitBot, getBotRow, listRoutines, listTasks } from './store.js';
import { computerState, readyScreen, resetBotScreen } from './computer.js';
import { box } from './box.js';
import { orgo } from './orgo.js';
import { openTerminal } from './desk.js';
import path from 'node:path';
import { walk, zipPaths } from './native/workfiles.js';
import { addGitServer } from './gitserver.js';
import { engineHome, engineInfo, engineKind, forgetEngineOptions, restartEngine, stopOwnScreen } from './engine.js';
import { MEMORY_LIMIT, USER_LIMIT, readHomeFile, writeHomeFile, type HomeFile } from './native/home.js';
import { bridge, BridgeError, bridgeStatus, pair, unpair, appEngine, refreshAppEngine, pairFromEnv } from './device.js';
import { forgetPhoneModels } from './native/providers.js';
import { scanHere } from './native/hardware.js';
import { FAST_PRESET, SPEED_DEFAULTS, localSpeed, setLocalSpeed } from './native/speedSettings.js';
import { allProcessorSpeeds } from './native/processor.js';
import { isUncensored, setUncensored, uncensoredMarks, uncensoredOnly } from './native/uncensored.js';
import { bestForDevice, needsSpeedTest, phoneSpeeds, speedTestState, startSpeedTest, stopSpeedTest } from './native/speedTest.js';
import { cancelDownload, deleteModel, downloadCatalog, hubFiles, localStatus, searchHub, startDownload, stopModel } from './native/localModels.js';
import { PROVIDERS, defaultModel, defaultProvider, isAuto, knownChoice, listProviders, removeProviderKey, setProviderKey } from './native/providers.js';
import { listMemories } from './engine-memory.js';
import { idleConfig, viewerCount } from './idle.js';
import type { LibraryFile, Skill } from './types.js';

/**
 * Bot settings, skills, library, computer controls and memory maintenance.
 * Mounted next to routes.ts in index.ts; every path here needs a signed-in user.
 */
export const configApi = new Hono<AuthVars>();

for (const p of ['/bots/*', '/skills/*', '/computer/*', '/providers', '/providers/*', '/device', '/device/*', '/phone-models', '/phone-models/*', '/desktop', '/desktop/*', '/setup/*', '/learning', '/phone-ctx', '/skill-library', '/accounts', '/accounts/*']) configApi.use(p, requireUser);

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

const toSkill = (s: any): Skill => ({ id: s.id, botId: s.bot_id, name: s.name, description: s.description ?? '', body: s.body, createdAt: s.created_at, updatedAt: s.updated_at ?? s.created_at, source: s.source ?? 'user' });
const listSkills = (botId: string) => (db.prepare('SELECT * FROM skills WHERE bot_id=? ORDER BY created_at ASC').all(botId) as any[]).map(toSkill);

// ---------- settings bundle ----------

configApi.get('/bots/:id/settings', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({
    memories: listMemories(b.id),
    skills: listSkills(b.id),
    routines: listRoutines(b.id),
    tasks: listTasks(b.id),
    // The agent keeps its own memory and trims its own context; there is nothing for the app to maintain.
    memory: { lastConsolidatedAt: null, historyChars: 0, compactAtChars: 0, lastCompaction: null },
  });
});

// ---------- skills ----------

function cleanSkill(p: any, partial = false): { name?: string; description?: string; body?: string } | string {
  const out: { name?: string; description?: string; body?: string } = {};
  if (p.name !== undefined || !partial) {
    const name = String(p.name ?? '').trim();
    if (!name) return 'Give the skill a name';
    out.name = name.slice(0, 80);
  }
  if (p.body !== undefined || !partial) {
    const body = String(p.body ?? '').trim();
    if (!body) return 'Write the steps for this skill';
    out.body = body.slice(0, 20_000);
  }
  if (p.description !== undefined) out.description = String(p.description).trim().slice(0, 300);
  return out;
}

configApi.get('/bots/:id/skills', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ skills: listSkills(b.id) }) : c.json({ error: 'not found' }, 404);
});

configApi.post('/bots/:id/skills', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})));
  if (typeof s === 'string') return c.json({ error: s }, 400);
  const id = newId('skl');
  db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(id, b.id, s.name, s.body, s.description ?? '', now(), now());
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(id)) });
});

const ownSkill = (userId: string, id: string) =>
  db.prepare('SELECT s.* FROM skills s JOIN bots b ON b.id=s.bot_id WHERE s.id=? AND b.user_id=?').get(id, userId) as any;

configApi.patch('/skills/:id', async (c) => {
  const cur = ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  const s = cleanSkill(await c.req.json().catch(() => ({})), true);
  if (typeof s === 'string') return c.json({ error: s }, 400);
  db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(s.name ?? cur.name, s.body ?? cur.body, s.description ?? cur.description ?? '', now(), cur.id);
  return c.json({ skill: toSkill(db.prepare('SELECT * FROM skills WHERE id=?').get(cur.id)) });
});

configApi.delete('/skills/:id', (c) => {
  const cur = ownSkill(c.get('user').id, c.req.param('id'));
  if (!cur) return c.json({ error: 'not found' }, 404);
  db.prepare('DELETE FROM skills WHERE id=?').run(cur.id);
  return c.json({ ok: true });
});

// ---------- memory maintenance (now the agent's own job; kept so older clients get an answer) ----------

configApi.post('/bots/:id/memories/consolidate', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ added: [], skipped: 0, considered: 0 });
});

configApi.post('/bots/:id/compact', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ itemsBefore: 0, itemsAfter: 0, compacted: false });
});

// ---------- the agent behind a bot: model, sign-in, restart ----------

configApi.get('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ engine: await engineInfo(b.id) });
});

/** Which model this bot's turns ask for. Empty values go back to the agent's own default. */
configApi.patch('/bots/:id/engine', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json<{ provider?: string | null; model?: string | null }>().catch(() => ({} as { provider?: string | null; model?: string | null }));
  const clean = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);
  if (p.provider !== undefined) db.prepare('UPDATE bots SET provider=?, updated_at=? WHERE id=?').run(clean(p.provider), now(), b.id);
  if (p.model !== undefined) db.prepare('UPDATE bots SET model=?, updated_at=? WHERE id=?').run(clean(p.model), now(), b.id);
  emitBot(b.id);
  return c.json({ engine: await engineInfo(b.id) });
});

/**
 * Sign in to a model provider (a Claude, ChatGPT or Grok subscription, or an API key). Hermes does
 * the sign-in itself; we open its command in a terminal on the bot's screen, where the user
 * finishes it through the live view.
 */
configApi.post('/bots/:id/engine/login', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (engineKind(b.id) === 'native') return c.json({ error: 'This bot runs on the built-in engine: add an API key in the Engine panel instead.' }, 409);
  const home = engineHome(b.id);
  if (!home) return c.json({ error: 'This bot has no agent.' }, 409);
  // The agent's files are on the machine this server runs on; a terminal on another machine cannot reach them.
  if (!box.local) return c.json({ error: 'Sign-in opens a terminal on the computer. It works once the app runs on that computer.' }, 409);
  const { provider } = await c.req.json<{ provider?: string }>().catch(() => ({} as { provider?: string }));
  if (provider !== undefined && !/^[a-z0-9][a-z0-9._-]{0,40}$/.test(provider)) return c.json({ error: 'bad provider' }, 400);
  const hermes = `HERMES_HOME=${box.quote(home)} ${box.quote(env.hermesBin)}`;
  // Claude subscriptions sign in with OAuth; without the flag Hermes asks for an API key.
  const cmd = !provider ? `${hermes} model` : `${hermes} auth add ${provider}${provider === 'anthropic' ? ' --type oauth' : ''}`;
  try {
    const s = await readyScreen(user.id, b.id);
    await openTerminal(s.screenId, cmd, provider ? `Sign in: ${provider}` : 'Choose a model');
    forgetEngineOptions(b.id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

configApi.post('/bots/:id/engine/restart', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  // The primary agent serves more than this app (its messaging runs through the same process), so it is never restarted from here.
  if (engineKind(b.id) === 'native') return c.json({ engine: await engineInfo(b.id) });
  if (engineKind(b.id) !== 'managed') return c.json({ error: `${b.name} runs on the computer's own agent, which this app does not restart.` }, 409);
  try {
    await restartEngine(b.id);
    forgetEngineOptions(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

/** Stop the private screen Hermes runs for this agent, so its computer work comes back to the screen shown here. */
configApi.post('/bots/:id/engine/screen/stop', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    await stopOwnScreen(b.id);
    return c.json({ engine: await engineInfo(b.id) });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 409);
  }
});

/** The user gives the screen back after taking control; the bot is told on its next turn. */
configApi.post('/bots/:id/handback', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET handback_at=? WHERE id=?').run(now(), b.id);
  return c.json({ ok: true });
});

// ---------- library: files under <LIBRARY_ROOT>/<botId> ----------

const LIB_ROOT = env.libraryRoot;

function safeRel(p: string | undefined): string | null {
  const rel = (p ?? '').replace(/^\/+|\/+$/g, '');
  if (!rel) return '';
  if (rel.split('/').some((s) => !s || s === '.' || s === '..') || /[\0\n\r]/.test(rel)) return null;
  return rel;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Parse `ls -la --time-style=+%s` output. */
export function parseLs(out: string): LibraryFile[] {
  const files: LibraryFile[] = [];
  for (const line of out.split('\n')) {
    const m = line.match(/^([-dlcbps])\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    let name = m[4];
    if (m[1] === 'l') name = name.replace(/ -> .*$/, '');
    if (name === '.' || name === '..') continue;
    files.push({ name, size: Number(m[2]), modifiedAt: Number(m[3]) * 1000, isDir: m[1] === 'd' });
  }
  return files.sort((a, b) => Number(b.isDir) - Number(a.isDir) || b.modifiedAt - a.modifiedAt);
}

configApi.get('/bots/:id/files', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (rel === null) return c.json({ error: 'bad path' }, 400);
  try {
    if (box.local || env.engine === 'native') {
      const root = path.join(LIB_ROOT, b.id);
      fs.mkdirSync(root, { recursive: true });
      const dirPath = path.join(root, rel);
      if (!fs.existsSync(dirPath)) return c.json({ status: 'error', path: rel, files: [], error: 'No such folder' });
      const files: LibraryFile[] = fs.readdirSync(dirPath, { withFileTypes: true }).flatMap((d) => {
        try {
          const st = fs.statSync(path.join(dirPath, d.name));
          return [{ name: d.name, size: st.size, modifiedAt: st.mtimeMs, isDir: st.isDirectory() }];
        } catch { return []; }
      });
      files.sort((x, y) => Number(y.isDir) - Number(x.isDir) || y.modifiedAt - x.modifiedAt);
      return c.json({ status: 'ok', path: rel, files: files.slice(0, 1000) });
    }
    if (computerState(user.id).status !== 'running') return c.json({ status: 'asleep', path: rel, files: [] });
    const dir = `${LIB_ROOT}/${b.id}${rel ? `/${rel}` : ''}`;
    const r = await box.bash(`mkdir -p ${shq(`${LIB_ROOT}/${b.id}`)} && ls -la --time-style=+%s ${shq(dir)} 2>&1`, 30);
    if (r.exit_code !== 0) return c.json({ status: 'error', path: rel, files: [], error: (r.output ?? '').slice(0, 300) });
    return c.json({ status: 'ok', path: rel, files: parseLs(r.output ?? '') });
  } catch (e: any) {
    return c.json({ status: 'error', path: rel, files: [], error: String(e?.message ?? e).slice(0, 300) });
  }
});

configApi.post('/bots/:id/files/download', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { path } = await c.req.json<{ path: string }>().catch(() => ({ path: '' }));
  const rel = safeRel(path);
  if (!rel) return c.json({ error: 'bad path' }, 400);
  // On the computer itself the file is on our own disk: serve it directly.
  if (box.local || env.engine === 'native') return c.json({ url: `/api/bots/${b.id}/files/raw?path=${encodeURIComponent(rel)}` });
  try {
    if (!env.orgoComputerId) return c.json({ error: 'computer unavailable' }, 409);
    const r: any = await orgo.exportFile(env.orgoComputerId, `${LIB_ROOT}/${b.id}/${rel}`);
    const url = r?.url ?? r?.file?.url ?? r?.download_url;
    if (!url) return c.json({ error: 'export returned no link' }, 502);
    return c.json({ url });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

configApi.get('/bots/:id/files/raw', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b || !(box.local || env.engine === 'native')) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const root = `${LIB_ROOT}/${b.id}`;
  let file: string;
  try {
    // Follow links before checking, so a link inside the library cannot point outside it.
    file = fs.realpathSync(path.join(root, rel));
    if (!file.startsWith(fs.realpathSync(root) + path.sep) || !fs.statSync(file).isFile()) throw new Error('outside');
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  const name = rel.split('/').pop()!;
  // ?inline=1 shows a photo in the chat; anything that is not a plain picture is still only downloaded.
  const pic = c.req.query('inline') === '1' ? /\.(jpe?g|png|webp)$/i.exec(name)?.[1].toLowerCase() : undefined;
  return new Response(Readable.toWeb(fs.createReadStream(file)) as ReadableStream, {
    headers: {
      'content-type': pic ? `image/${pic === 'jpg' ? 'jpeg' : pic}` : 'application/octet-stream',
      'content-length': String(fs.statSync(file).size),
      'content-disposition': `${pic ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
      'x-content-type-options': 'nosniff',
    },
  });
});

/** A folder in the Library (or one file) as a .zip: how fixed files go back to the user. */
configApi.get('/bots/:id/files/zip', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b || !(box.local || env.engine === 'native')) return c.json({ error: 'not found' }, 404);
  const rel = safeRel(c.req.query('path'));
  if (!rel) return c.json({ error: 'bad path' }, 400);
  const root = `${LIB_ROOT}/${b.id}`;
  let p: string;
  try {
    p = fs.realpathSync(path.join(root, rel));
    if (!p.startsWith(fs.realpathSync(root) + path.sep)) throw new Error('outside');
  } catch { return c.json({ error: 'not found' }, 404); }
  const dir = fs.statSync(p).isDirectory();
  const files = dir ? walk(p) : [path.basename(p)];
  const zip = zipPaths(dir ? p : path.dirname(p), files);
  const name = `${dir ? path.basename(p) : path.basename(p, path.extname(p))}.zip`;
  return c.body(new Uint8Array(zip), 200, { 'content-type': 'application/zip', 'content-length': String(zip.length), 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'x-content-type-options': 'nosniff' });
});

// ---------- computer: screens, reset, hibernation ----------

configApi.get('/computer/details', (c) => {
  const userId = c.get('user').id;
  const leases = db.prepare('SELECT bot_id, screen_id, last_used_at FROM screens WHERE user_id=? ORDER BY last_used_at DESC').all(userId) as any[];
  return c.json({
    computer: computerState(userId),
    screens: leases.map((l) => ({ botId: l.bot_id, screenId: l.screen_id, lastUsedAt: l.last_used_at })),
    hibernation: { idleMinutes: idleConfig.idleMin, viewers: viewerCount(userId), dryRun: idleConfig.dryRun },
  });
});

/** Give a bot a clean screen: close what is open and bring its browser back to its home screen. Logins stay. */
configApi.post('/bots/:id/screen/reset', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  try {
    await resetBotScreen(user.id, b.id);
    hub.emit(user.id, { type: 'computer', state: computerState(user.id) });
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 502);
  }
});

// ---------- soul and memory files (the bot's persona and notes, editable as text) ----------

const HOME_FILES: Record<HomeFile, { title: string; limit: number }> = {
  soul: { title: 'Soul', limit: 20_000 },
  memory: { title: 'Memory', limit: MEMORY_LIMIT },
  user: { title: 'About you', limit: USER_LIMIT },
};

configApi.get('/bots/:id/home', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const home = engineHome(b.id);
  if (!home) return c.json({ error: 'This bot has no agent.' }, 409);
  // The first bot on the Hermes engine is somebody's own agent: its files are shown, not edited from here.
  const editable = engineKind(b.id) !== 'primary';
  return c.json({ editable, files: (Object.keys(HOME_FILES) as HomeFile[]).map((k) => ({ key: k, ...HOME_FILES[k], text: readHomeFile(home, k) })) });
});

configApi.put('/bots/:id/home/:file', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const key = c.req.param('file') as HomeFile;
  if (!HOME_FILES[key]) return c.json({ error: 'unknown file' }, 400);
  if (engineKind(b.id) === 'primary') return c.json({ error: `${b.name} is the computer's own agent; edit its files in its Hermes home.` }, 409);
  const home = engineHome(b.id);
  if (!home) return c.json({ error: 'This bot has no agent.' }, 409);
  const { text } = await c.req.json<{ text?: string }>().catch(() => ({} as { text?: string }));
  if (typeof text !== 'string') return c.json({ error: 'text required' }, 400);
  if (text.length > HOME_FILES[key].limit) return c.json({ error: `Too long: ${text.length} characters, the limit is ${HOME_FILES[key].limit}.` }, 400);
  writeHomeFile(home, key, text);
  if (key !== 'soul') hub.emit(user.id, { type: 'memories', botId: b.id });
  return c.json({ ok: true });
});

// ---------- model providers of the built-in engine ----------

configApi.get('/providers', async (c) => c.json({ providers: await listProviders() }));

/** The model every bot uses unless it picked its own, chosen in Settings › AI models. */
configApi.get('/providers/defaults', (c) => {
  const s = getAppSettings();
  return c.json({ provider: defaultProvider(), model: defaultProvider() ? defaultModel(defaultProvider()!) : null, chosen: { provider: s.aiProvider ?? null, model: s.aiModel ?? null } });
});
configApi.put('/providers/defaults', async (c) => {
  const p = await c.req.json<{ provider?: string | null; model?: string | null; applyToAll?: boolean }>().catch(() => ({} as any));
  const provider = typeof p.provider === 'string' && knownChoice(p.provider) ? p.provider : undefined;
  const model = typeof p.model === 'string' && p.model.trim() ? p.model.trim().slice(0, 160) : undefined;
  setAppSettings({ aiProvider: provider, aiModel: provider && !isAuto(provider) ? model : undefined });
  // Every bot follows the default: their own picks are cleared.
  if (p.applyToAll) {
    const user = c.get('user');
    const ids = (db.prepare("SELECT id FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'room'").all(user.id) as any[]).map((r) => r.id);
    db.prepare("UPDATE bots SET provider=NULL, model=NULL, updated_at=? WHERE user_id=? AND COALESCE(kind,'agent')<>'room'").run(now(), user.id);
    for (const id of ids) emitBot(id);
  }
  return c.json({ ok: true, provider: defaultProvider(), model: defaultProvider() ? defaultModel(defaultProvider()!) : null });
});

/**
 * The backup model: used only when a bot's own model fails (offline, rate limited, an error), for
 * that one reply. Off unless chosen here. It never changes what a bot is set to.
 */
/**
 * Uncensored models only (off by default): when on, only uncensored models are used and listed. Marks
 * say a model is (or is not) uncensored when its name does not tell. See native/uncensored.ts.
 */
configApi.get('/providers/uncensored', (c) => c.json({ only: uncensoredOnly(), marks: uncensoredMarks() }));
configApi.put('/providers/uncensored', async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  setUncensored({ only: body.only, mark: body.mark });
  return c.json({ only: uncensoredOnly(), marks: uncensoredMarks() });
});

configApi.get('/providers/backup', (c) => {
  const s = getAppSettings();
  return c.json({ provider: s.backupProvider ?? null, model: s.backupProvider ? (s.backupModel ?? defaultModel(s.backupProvider)) : null });
});
configApi.put('/providers/backup', async (c) => {
  const p = await c.req.json<{ provider?: string | null; model?: string | null }>().catch(() => ({} as any));
  const provider = typeof p.provider === 'string' && PROVIDERS.some((x) => x.id === p.provider) ? p.provider : undefined;
  if (p.provider && !provider) return c.json({ error: 'Unknown provider' }, 400);
  const model = provider && typeof p.model === 'string' && p.model.trim() ? p.model.trim().slice(0, 160) : undefined;
  setAppSettings({ backupProvider: provider, backupModel: model });
  const s = getAppSettings();
  return c.json({ provider: s.backupProvider ?? null, model: s.backupProvider ? (s.backupModel ?? defaultModel(s.backupProvider)) : null });
});

configApi.put('/providers/:id', async (c) => {
  const id = c.req.param('id');
  if (!PROVIDERS.some((p) => p.id === id)) return c.json({ error: 'unknown provider' }, 404);
  const p = await c.req.json<{ apiKey?: string | null; baseUrl?: string | null; defaultModel?: string | null }>().catch(() => ({} as any));
  try {
    setProviderKey(id, { apiKey: p.apiKey, baseUrl: p.baseUrl, defaultModel: p.defaultModel });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
  return c.json({ providers: await listProviders() });
});

configApi.delete('/providers/:id', async (c) => {
  removeProviderKey(c.req.param('id'));
  return c.json({ providers: await listProviders() });
});

// ---------- the YakkBot Android app (phone bridge) ----------

configApi.get('/device', async (c) => c.json(await bridgeStatus()));

/** The app, opened by the signed-in owner, hands over where its bridge listens and the token for it. */
configApi.post('/device/pair', async (c) => {
  // Pairing points the bots at a local port, so it is only accepted from this device itself.
  const from = (c.env as any)?.incoming?.socket?.remoteAddress ?? '';
  if (!/^(::1|127\.|::ffff:127\.)/.test(String(from))) return c.json({ error: 'Pairing only works from the phone itself.' }, 403);
  const p = await c.req.json<{ port?: number; token?: string; info?: unknown }>().catch(() => ({} as any));
  try {
    pair(Number(p.port), String(p.token ?? ''), p.info);
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
  return c.json(await bridgeStatus());
});

configApi.delete('/device', (c) => { unpair(); return c.json({ paired: false, reachable: false, info: null }); });

// ---------- models on the phone and the bots' desktop: handled by the Android app ----------

const viaApp = async (c: any, path: string, body: Record<string, unknown> = {}, timeoutMs = 30_000) => {
  try {
    return c.json(await bridge(path, body, timeoutMs));
  } catch (first: any) {
    // The app may have restarted with a new bridge token: pair again from the start-up settings and retry once.
    if (/no longer accepts|not connected/.test(String(first?.message))) {
      pairFromEnv();
      try { return c.json(await bridge(path, body, timeoutMs)); } catch { /* report the first error */ }
    }
    const e = first;
    return c.json({ error: String(e?.message ?? e) }, e instanceof BridgeError ? 409 : 502);
  }
};

// Inside the YakkBot app its own engine runs them; anywhere else (Termux, a PC) this server does, with llama-server.
configApi.get('/phone-models', async (c) => {
  let status: any;
  if (await refreshAppEngine()) {
    try { status = await bridge('/models/status', {}, 30_000); }
    catch { return viaApp(c, '/models/status'); }
  } else status = localStatus();
  // What this device is (from the app, which sees the battery and heat, or from here), how fast each
  // model really is here, and the best one for it.
  const profile = status.profile ?? scanHere();
  const installed: { file: string; bytes: number }[] = status.installed ?? [];
  const files = installed.map((m) => m.file);
  return c.json({
    ...status, profile, speeds: phoneSpeeds(), processors: allProcessorSpeeds(), speedTest: speedTestState(),
    // Which downloaded models count as uncensored, and whether only those are used.
    uncensoredOnly: uncensoredOnly(), uncensored: files.filter((f) => isUncensored('phone', f)),
    best: bestForDevice(installed), needsSpeedTest: needsSpeedTest(files, profile.appVersion ?? ''),
  });
});
// Speed settings for models on this device (all Auto unless picked).
configApi.get('/phone-models/speed', (c) => c.json({ speed: localSpeed(), defaults: SPEED_DEFAULTS, fast: FAST_PRESET, inApp: appEngine() }));
configApi.put('/phone-models/speed', async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  const speed = setLocalSpeed(body.preset === 'fast' ? 'fast' : body.preset === 'reset' ? 'reset' : (body.speed ?? {}));
  // The app keeps the settings it acts on by itself (freeing memory in the background). Best effort:
  // the model picks up the rest when it next loads.
  if (appEngine()) { try { await bridge('/models/speed', { speed }, 5000); } catch { /* older app */ } }
  return c.json({ speed, defaults: SPEED_DEFAULTS, fast: FAST_PRESET, inApp: appEngine() });
});
configApi.post('/phone-models/speed-test', async (c) => {
  const body: any = await c.req.json().catch(() => ({}));
  if (body.stop) { stopSpeedTest(); return c.json({ ok: true }); }
  let files: string[] = [];
  let appVersion = '';
  let gpu = false;
  if (await refreshAppEngine()) {
    try { const s = await bridge('/models/status', {}, 30_000); files = (s.installed ?? []).map((m: any) => String(m.file)); appVersion = s.profile?.appVersion ?? ''; gpu = s.gpu === true; }
    catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 502); }
  } else files = localStatus().installed.map((m) => m.file);
  if (body.file) files = files.filter((f) => f === body.file);
  if (!files.length) return c.json({ error: 'Download a model first.' }, 400);
  startSpeedTest(files, appVersion, gpu);
  return c.json({ ok: true, files });
});
configApi.post('/phone-models/:action', async (c) => {
  const action = c.req.param('action');
  if (!['download', 'cancel', 'delete', 'search', 'files', 'stop'].includes(action)) return c.json({ error: 'unknown action' }, 404);
  const body: any = await c.req.json().catch(() => ({}));
  forgetPhoneModels();
  if (appEngine()) return viaApp(c, `/models/${action}`, body, action === 'search' || action === 'files' ? 45_000 : 30_000);
  try {
    switch (action) {
      case 'download': {
        // A model from the list comes with its picture part; part "vision" adds just that to one already here.
        if (body.id) downloadCatalog(String(body.id), body.part === 'vision');
        else startDownload(String(body.url ?? ''), String(body.file ?? ''));
        return c.json({ ok: true });
      }
      case 'cancel': cancelDownload(String(body.file ?? '')); return c.json({ ok: true });
      case 'delete': deleteModel(String(body.file ?? '')); return c.json({ ok: true });
      case 'search': return c.json({ results: await searchHub(String(body.q ?? '')) });
      case 'files': return c.json({ files: await hubFiles(String(body.repo ?? '')) });
      default: stopModel(); return c.json({ ok: true });
    }
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
});

configApi.get('/desktop', (c) => viaApp(c, '/desktop/status'));
configApi.post('/desktop/install', (c) => viaApp(c, '/desktop/install'));
configApi.post('/desktop/restart', (c) => viaApp(c, '/desktop/restart'));

/** What happens when the screen is opened, step by step: for the "Details" on a screen that will not connect. */
configApi.get('/computer/diagnose', async (c) => {
  const banner = await new Promise<string>((resolve) => {
    const t0 = Date.now();
    const s = net.connect({ host: env.vncHost, port: env.vncPort });
    let got = '';
    const done = (r: string) => { s.destroy(); resolve(r); };
    s.setTimeout(5000, () => done(`no answer after 5s${got ? ` (got "${got.trim()}")` : ''}`));
    s.on('data', (d) => { got += d.toString('latin1'); if (got.length >= 12) done(`answered "${got.slice(0, 12).trim()}" in ${Date.now() - t0}ms`); });
    s.on('error', (e) => done(`cannot connect: ${e.message}`));
  });
  let desktop: any = null;
  if (env.inApp) { try { desktop = await bridge('/desktop/status', {}, 5000); } catch (e: any) { desktop = { error: String(e?.message ?? e) }; } }
  return c.json({
    mode: env.computerMode, screen: `${env.vncHost}:${env.vncPort}`, screenAnswer: banner,
    attempts: relayLog.slice(-8).map((r) => ({ ...r, ago: Math.round((Date.now() - r.at) / 1000) })),
    desktop,
  });
});

// One-tap setup for YakkBot in Termux or on Linux (the app does its own through the bridge).
const JOB_IDS = new Set(['engine', 'desktop', 'voice', 'freellmapi']);
configApi.get('/setup/:job', (c) => {
  const id = c.req.param('job');
  if (!JOB_IDS.has(id)) return c.json({ error: 'not found' }, 404);
  return c.json(jobStatus(id as JobId));
});
configApi.post('/setup/:job', (c) => {
  const id = c.req.param('job');
  if (!JOB_IDS.has(id)) return c.json({ error: 'not found' }, 404);
  try { return c.json(startJob(id as JobId)); } catch (e: any) { return c.json({ error: String(e?.message ?? e) }, 400); }
});

// ---------- the bots' computer: chosen and set up in the app ----------
// One Orgo cloud computer for the whole team, a screen of its own for each bot (Orgo allows 4),
// or the desktop in the YakkBot app's own Linux.

// ---------- the owner's accounts (Settings › Accounts) ----------
configApi.get('/accounts', (c) => c.json({
  accounts: listAccounts(),
  emailPresets: Object.entries(EMAIL_PRESETS).map(([id, p]) => ({ id, name: p.name, help: p.help })),
  composio: { connected: !!env.composioKey, fromServer: !!process.env.COMPOSIO_API_KEY },
}));
configApi.post('/accounts/email', async (c) => {
  const p = await c.req.json<any>().catch(() => ({}));
  try { await addEmail(p); return c.json({ accounts: listAccounts() }); } catch (e: any) { return c.json({ error: e.message }, 400); }
});
configApi.post('/accounts/gitserver', async (c) => {
  const p = await c.req.json<any>().catch(() => ({}));
  try { const g = await addGitServer({ url: String(p.url ?? ''), token: String(p.token ?? ''), username: p.username ? String(p.username) : undefined, password: p.password ? String(p.password) : undefined }); return c.json({ host: g.host, kind: g.kind, login: g.login, accounts: listAccounts() }); }
  catch (e: any) { return c.json({ error: e.message }, 400); }
});
configApi.post('/accounts/github', async (c) => {
  const p = await c.req.json<{ token?: string }>().catch(() => ({} as any));
  try { const login = await addGithub(String(p.token ?? '')); return c.json({ login, accounts: listAccounts() }); } catch (e: any) { return c.json({ error: e.message }, 400); }
});
configApi.put('/accounts/composio', async (c) => {
  const p = await c.req.json<{ key?: string }>().catch(() => ({} as any));
  setAppSettings({ composioKey: String(p.key ?? '').trim() || undefined });
  resetComposio();
  return c.json({ connected: !!env.composioKey });
});
configApi.delete('/accounts/:id', (c) => { removeAccount(c.req.param('id')); return c.json({ accounts: listAccounts() }); });

// The computer on this device: its apps, for the dock under the screen.
configApi.get('/computer/apps', (c) => c.json({ apps: deskApps() }));
configApi.post('/computer/apps/:id/open', (c) => c.json(launchApp(c.req.param('id'))));
configApi.post('/computer/apps/:id/install', (c) => c.json(installApp(c.req.param('id'))));

/** Ready-made skills, shown as cards in each bot's Skills tab. */
configApi.get('/skill-library', (c) => c.json({ skills: SKILL_LIBRARY }));
configApi.post('/bots/:id/skills/library/:skillId', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  const lib = librarySkill(c.req.param('skillId'));
  if (!b || !lib) return c.json({ error: 'not found' }, 404);
  saveSkill(c.get('user').id, b.id, { name: lib.name, description: lib.description, body: lib.body }, 'library');
  return c.json({ ok: true });
});

/** Bots learning on their own after real work (Settings › AI models). */
configApi.get('/phone-ctx', (c) => c.json({ chosen: getAppSettings().phoneCtx ?? 0, auto: autoPhoneCtx(), current: phoneCtx(), choices: PHONE_CTX_CHOICES }));
configApi.put('/phone-ctx', async (c) => {
  const p = await c.req.json<{ ctx?: number }>().catch(() => ({} as any));
  const v = Number(p.ctx) || 0;
  setAppSettings({ phoneCtx: PHONE_CTX_CHOICES.includes(v) ? v : undefined });
  return c.json({ chosen: getAppSettings().phoneCtx ?? 0, auto: autoPhoneCtx(), current: phoneCtx(), choices: PHONE_CTX_CHOICES });
});
configApi.get('/learning', (c) => c.json({ autoLearn: getAppSettings().autoLearn !== false }));
configApi.put('/learning', async (c) => {
  const p = await c.req.json<{ autoLearn?: boolean }>().catch(() => ({} as any));
  setAppSettings({ autoLearn: p.autoLearn !== false });
  return c.json({ autoLearn: getAppSettings().autoLearn !== false });
});

configApi.get('/computer/setup', (c) => {
  const s = getAppSettings();
  return c.json({
    mode: env.computerMode,
    maxBots: env.maxBots,
    orgo: { hasKey: !!env.orgoKey, computerId: s.orgoComputerId ?? (env.computerMode === 'orgo' ? env.orgoComputerId : ''), computerName: s.orgoComputerName ?? '' },
    local: { available: env.vncPort > 0, app: env.inApp, termux: env.isTermux },
  });
});

/** Check an Orgo API key and list the computers it can reach. The key is saved only if it works. */
configApi.post('/computer/orgo/key', async (c) => {
  const { key } = await c.req.json<{ key?: string }>().catch(() => ({} as { key?: string }));
  const k = String(key ?? '').trim() || env.orgoKey;
  if (!k) return c.json({ error: 'Paste your Orgo API key (Orgo > Settings > API keys).' }, 400);
  try {
    const r = await orgo.workspaces(k);
    const list: any[] = Array.isArray(r) ? r : r?.workspaces ?? r?.data ?? [];
    if (key) setAppSettings({ orgoKey: k });
    return c.json({
      workspaces: list.map((w) => ({
        id: String(w.id), name: String(w.name ?? 'Workspace'),
        computers: (w.desktops ?? w.computers ?? []).filter((d: any) => (d.os ?? 'linux') === 'linux').map((d: any) => ({ id: String(d.id), name: String(d.name ?? d.id), status: String(d.status ?? '') })),
      })),
    });
  } catch (e: any) {
    return c.json({ error: e?.status === 401 || e?.status === 403 ? 'Orgo did not accept that key.' : String(e?.message ?? e) }, 400);
  }
});

configApi.post('/computer/orgo/use', async (c) => {
  const { computerId, name } = await c.req.json<{ computerId?: string; name?: string }>().catch(() => ({} as any));
  if (!env.orgoKey) return c.json({ error: 'Add your Orgo API key first.' }, 400);
  if (!/^[\w-]{8,64}$/.test(String(computerId ?? ''))) return c.json({ error: 'Pick a computer.' }, 400);
  setAppSettings({ computer: 'orgo', orgoComputerId: computerId, orgoComputerName: String(name ?? '').slice(0, 80) });
  // Screens leased on another computer mean nothing on this one.
  db.prepare('DELETE FROM screens').run();
  hub.emit(c.get('user').id, { type: 'computer', state: computerState(c.get('user').id) });
  return c.json({ ok: true, mode: env.computerMode });
});

/** A new computer for the team: Orgo's Large size (4 cores, 16 GB), room for four bots with a browser each. */
configApi.post('/computer/orgo/create', async (c) => {
  const { workspaceId } = await c.req.json<{ workspaceId?: string }>().catch(() => ({} as any));
  if (!env.orgoKey) return c.json({ error: 'Add your Orgo API key first.' }, 400);
  if (!workspaceId) return c.json({ error: 'Pick a workspace.' }, 400);
  try {
    const name = 'YakkBot';
    const comp = await orgo.createComputer({ workspace_id: String(workspaceId), name, cpu: 4, ram: 16 });
    setAppSettings({ computer: 'orgo', orgoComputerId: comp.id, orgoComputerName: name });
    db.prepare('DELETE FROM screens').run();
    hub.emit(c.get('user').id, { type: 'computer', state: computerState(c.get('user').id) });
    return c.json({ ok: true, computerId: comp.id });
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e) }, 400);
  }
});

configApi.post('/computer/mode', async (c) => {
  const { mode } = await c.req.json<{ mode?: string }>().catch(() => ({} as any));
  if (mode !== 'none' && mode !== 'local' && mode !== 'orgo') return c.json({ error: 'unknown mode' }, 400);
  if (mode === 'orgo' && !(env.orgoKey && getAppSettings().orgoComputerId)) return c.json({ error: 'Set up the Orgo computer first.' }, 400);
  setAppSettings({ computer: mode });
  hub.emit(c.get('user').id, { type: 'computer', state: computerState(c.get('user').id) });
  return c.json({ ok: true, mode: env.computerMode });
});

configApi.post('/computer/orgo/forget', (c) => {
  setAppSettings({ orgoKey: undefined, orgoComputerId: undefined, orgoComputerName: undefined, computer: getAppSettings().computer === 'orgo' ? undefined : getAppSettings().computer });
  db.prepare('DELETE FROM screens').run();
  hub.emit(c.get('user').id, { type: 'computer', state: computerState(c.get('user').id) });
  return c.json({ ok: true, mode: env.computerMode });
});
