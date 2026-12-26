import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { db, now } from './db.js';
import { env, features } from './env.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { createSession, destroySession, isOwnerKey, requireUser, userFromCookieHeader, type AuthVars } from './lib/auth.js';
import { addConnection, allLive, appendRow, clearConversation, deleteConversation, listConnections, listConversations, openConversation, removeConnection, emitBot, getBot, getBotRow, getRow, listBots, listRoutines, listRows, listTasks, toRoutine, updateRow } from './store.js';
import { enqueue, interrupt, resolveApproval } from './agent/loop.js';
import { computerState, ensureComputer, forgetBotFiles, localScreenshot, readyScreen, refreshComputer, releaseScreen, suspendComputer } from './computer.js';
import { assignEngine, engineHome, engineKind, provisionEngine, removeEngine, syncPersona } from './engine.js';
import { readHomeFile, writeHomeFile } from './native/home.js';
import { deleteMemory, listMemories, memoryBot } from './engine-memory.js';
import { orgo } from './orgo.js';
import { catalog, connectedToolkits, deleteConnection, disconnect, googleProfile, startConnect, startGoogleLogin, toolkitInfo } from './composio.js';
import { runRoutine, scheduleRoutine, unscheduleRoutine } from './routines.js';
import { deleteEventTrigger } from './triggers.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import { attachedNote, checkAttached, MAX_UPLOAD, saveUpload } from './native/workfiles.js';
import { voiceApi } from './voice.js';
import { speechApi } from './speech.js';
import type { AvatarColor, AvatarShape, Toolkit } from './types.js';

export const api = new Hono<AuthVars>();

const SHAPES: AvatarShape[] = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star'];
const COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

/** Thrown for things the user can fix; the message is shown to them. */
class UserError extends Error {}

const agentCount = () => (db.prepare("SELECT COUNT(*) n FROM bots WHERE COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0").get() as any).n as number;

/** A text field from the New Bot form: a string, trimmed, no longer than the Bot settings allow. */
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function createBot(userId: string, b: { name: string; label?: string; description?: string; instructions?: string; avatarShape?: string; avatarColor?: string; mode?: string; isPrimary?: boolean }) {
  if (agentCount() >= env.maxBots) throw new UserError(`The team is full (${env.maxBots} bots). Remove one to add another.`);
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, SHAPES.slice(0, 13));
  const color = COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, COLORS.filter((c) => c !== 'black'));
  db.prepare(
    'INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
  ).run(id, userId, String(b.name ?? '').trim().slice(0, 60) || 'New Bot', text(b.label, 60), text(b.description, 500), text(b.instructions, 8000), shape, color, b.mode === 'teammate' ? 'teammate' : 'personal', b.isPrimary ? 1 : 0, now(), now());
  // The first bot is the agent that already runs on the computer; the others get an engine of their own.
  // On the Hermes engine the first bot is the agent that already runs; the others get a gateway of their own.
  if (assignEngine(id) === 'managed') provisionEngine(id);
  hub.emit(userId, { type: 'roster' });
  return getBot(id)!;
}

function findOrCreateUser(email: string, name?: string, preferId?: string, trusted = false) {
  const existing = db.prepare('SELECT * FROM users WHERE lower(email)=lower(?)').get(email) as any;
  if (existing) return { id: existing.id as string, isNew: false };
  if (!trusted && env.allowedEmails.length && !env.allowedEmails.includes(email.toLowerCase())) throw new UserError('This account is not allowed to sign in here.');
  const id = preferId ?? newId('usr');
  db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(id, email, name ?? email.split('@')[0], now());
  createBot(id, { name: env.primaryBotName, label: env.primaryBotLabel, description: 'Your main point of contact. Checks in proactively and coordinates work with your other Bots.', avatarShape: 'blob', avatarColor: 'black', isPrimary: true });
  return { id, isNew: true };
}

// ---------- auth ----------

/** The first account on this server (made on first sign-in): the owner's. */
function ownerAccount(): { id: string } {
  const existing = db.prepare('SELECT id FROM users ORDER BY created_at ASC LIMIT 1').get() as any;
  return existing ? { id: existing.id } : { id: findOrCreateUser(env.ownerEmail, env.ownerName, undefined, true).id };
}

api.get('/auth/me', (c) => {
  const user = userFromCookieHeader(c.req.header('cookie'));
  return c.json({ user, devLogin: env.devLogin, features: features() });
});

// Single-owner sign-in: the passphrase the installer wrote to the settings file. Wrong guesses are
// slowed down per address, so a passphrase cannot be tried at speed from the local network.
const attempts = new Map<string, { n: number; until: number }>();
api.post('/auth/password', async (c) => {
  if (!env.password) return c.json({ error: 'Passphrase sign-in is not set up on this server.' }, 403);
  // X-Forwarded-For is only believed behind a proxy (YAKK_TRUST_PROXY): otherwise anyone could send a
  // new made-up address with each guess and never be slowed down.
  const socketIp = (c.env as any)?.incoming?.socket?.remoteAddress || 'local';
  const ip = (env.trustProxy && c.req.header('x-forwarded-for')?.split(',').pop()?.trim()) || socketIp;
  const a = attempts.get(ip);
  if (a && a.until > Date.now()) return c.json({ error: `Too many tries. Wait ${Math.ceil((a.until - Date.now()) / 1000)} seconds.` }, 429);
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({} as { password?: string }));
  const given = crypto.createHash('sha256').update(String(password ?? '')).digest();
  const want = crypto.createHash('sha256').update(env.password).digest();
  if (!crypto.timingSafeEqual(given, want)) {
    const n = (a?.n ?? 0) + 1;
    attempts.set(ip, { n, until: n >= 5 ? Date.now() + Math.min(2 ** (n - 5) * 30_000, 15 * 60_000) : 0 });
    return c.json({ error: 'That passphrase is not right.' }, 401);
  }
  attempts.delete(ip);
  createSession(c, ownerAccount().id);
  return c.json({ ok: true });
});

api.get('/auth/google/start', async (c) => {
  if (!env.composioKey) return c.redirect(`${env.appUrl}/?login=failed`);
  const attemptId = newId('login');
  const provisional = newId('usr');
  const cb = `${env.serverUrl}/api/auth/google/callback?attempt=${attemptId}`;
  const { redirectUrl, connectedAccountId } = await startGoogleLogin(provisional, cb);
  db.prepare('INSERT INTO login_attempts(id,provisional_user_id,connected_account_id,created_at) VALUES (?,?,?,?)').run(attemptId, provisional, connectedAccountId ?? null, now());
  return c.redirect(redirectUrl);
});

api.get('/auth/google/callback', async (c) => {
  const attempt = db.prepare('SELECT * FROM login_attempts WHERE id=?').get(c.req.query('attempt') ?? '') as any;
  const caId = c.req.query('connected_account_id') ?? attempt?.connected_account_id;
  if (!attempt || c.req.query('status') === 'failed' || !caId) return c.redirect(`${env.appUrl}/?login=failed`);
  if (attempt.connected_account_id && caId !== attempt.connected_account_id) return c.redirect(`${env.appUrl}/?login=failed`);
  db.prepare('DELETE FROM login_attempts WHERE id=?').run(attempt.id);
  try {
    const profile = await googleProfile(caId);
    const { id, isNew } = findOrCreateUser(profile.email, profile.name, attempt.provisional_user_id);
    // Existing user: the Gmail connection made for sign-in belongs to a throwaway id; remove it.
    if (!isNew && id !== attempt.provisional_user_id) await deleteConnection(caId);
    createSession(c, id);
    return c.redirect(`${env.appUrl}/`);
  } catch (e: any) {
    console.error('[auth] google callback', e);
    return c.redirect(`${env.appUrl}/?login=failed`);
  }
});

api.post('/auth/dev', async (c) => {
  if (!env.devLogin) return c.json({ error: 'disabled' }, 403);
  const { email, name } = await c.req.json<{ email: string; name?: string }>();
  if (!email?.includes('@')) return c.json({ error: 'email required' }, 400);
  try {
    const { id } = findOrCreateUser(email, name);
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

/** One-time sign-in links made by the owner endpoint. Kept in memory: a restart drops them. */
const signInLinks = new Map<string, { userId: string; expires: number }>();

// Sign-in for whoever runs the server, without Google: the key only exists on the machine (see isOwnerKey).
// With `link`, it answers with a link that signs one browser in, once (scripts/sign-in-link.sh).
api.post('/auth/owner', async (c) => {
  if (!isOwnerKey((c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, ''))) return c.json({ error: 'forbidden' }, 403);
  const { email, name, link, first } = await c.req.json<{ email?: string; name?: string; link?: boolean; first?: boolean }>().catch(() => ({} as { email?: string; name?: string; link?: boolean; first?: boolean }));
  // first: the owner account, the same one the passphrase signs in to (the Windows app uses this).
  if (!first && !email?.includes('@')) return c.json({ error: 'email required' }, 400);
  try {
    const { id } = first ? ownerAccount() : findOrCreateUser(email!, name);
    if (link) {
      const token = crypto.randomBytes(24).toString('base64url');
      signInLinks.set(token, { userId: id, expires: Date.now() + 15 * 60_000 });
      return c.json({ ok: true, url: `${env.appUrl}/api/auth/link/${token}` });
    }
    createSession(c, id);
    return c.json({ ok: true });
  } catch (e: any) {
    return c.json({ error: e instanceof UserError ? e.message : 'could not sign in' }, 403);
  }
});

api.get('/auth/link/:token', (c) => {
  const token = c.req.param('token');
  const l = signInLinks.get(token);
  signInLinks.delete(token);
  if (!l || l.expires < Date.now()) return c.text('This sign-in link was already used or has expired. Ask for a new one.', 410);
  createSession(c, l.userId);
  return c.redirect('/');
});

api.post('/auth/logout', (c) => { destroySession(c); return c.json({ ok: true }); });

// everything below requires a session
api.use('/*', async (c, next) => {
  if (c.req.path.startsWith('/api/auth/') || c.req.path.startsWith('/api/apps/callback') || c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// ---------- events (SSE) ----------

api.get('/events', (c) => {
  const user = c.get('user');
  return streamSSE(c, async (stream) => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    const unsub = hub.subscribe(user.id, (ev) => { queue.push(JSON.stringify(ev)); wake?.(); });
    stream.onAbort(() => { unsub(); wake?.(); });
    await stream.writeSSE({ data: JSON.stringify({ type: 'hello', serverTime: now() }) });
    while (!stream.aborted) {
      if (!queue.length) {
        await Promise.race([new Promise<void>((r) => (wake = r)), new Promise((r) => setTimeout(r, 20_000))]);
        wake = null;
        if (!queue.length) { await stream.writeSSE({ data: JSON.stringify({ type: 'ping' }) }); continue; }
      }
      while (queue.length) await stream.writeSSE({ data: queue.shift()! });
    }
    unsub();
  });
});

// ---------- bots ----------

const ownBot = (userId: string, id: string) => {
  const b = getBotRow(id);
  return b && b.user_id === userId ? b : null;
};

api.get('/bots', (c) => c.json({ bots: listBots(c.get('user').id), live: allLive(c.get('user').id) }));

api.post('/bots', async (c) => {
  const body = await c.req.json();
  try {
    return c.json({ bot: createBot(c.get('user').id, body) });
  } catch (e: any) {
    if (e instanceof UserError) return c.json({ error: e.message }, 409);
    throw e;
  }
});

api.patch('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const p = await c.req.json();
  const cols: Record<string, string> = { name: 'name', label: 'label', description: 'description', instructions: 'instructions', avatarShape: 'avatar_shape', avatarColor: 'avatar_color', mode: 'mode', effort: 'effort', pinned: 'pinned', voice: 'voice', voiceSpeed: 'voice_speed', voiceLanguage: 'voice_language' };
  for (const [k, col] of Object.entries(cols)) {
    if (p[k] !== undefined) db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(typeof p[k] === 'boolean' ? (p[k] ? 1 : 0) : p[k], now(), b.id);
  }
  if (b.kind !== 'room') {
    if (['name', 'label', 'description'].some((k) => p[k] !== undefined)) syncPersona(b.id);
    // Its desktop carries its name and colour: dress the screen again, if it has one.
    const looks = ['name', 'label', 'avatarShape', 'avatarColor'].some((k) => p[k] !== undefined);
    if (looks && db.prepare('SELECT 1 FROM screens WHERE bot_id=?').get(b.id)) {
      readyScreen(b.user_id, b.id, { redress: true }).catch((e) => console.warn('[computer] redress failed', e?.message ?? e));
    }
  }
  emitBot(b.id);
  return c.json({ bot: getBot(b.id) });
});

api.delete('/bots/:id', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  for (const r of listRoutines(b.id)) {
    unscheduleRoutine(r.id);
    await deleteEventTrigger(r.id).catch(() => {});
  }
  if (b.kind !== 'room') {
    await removeEngine(b.id).catch((e) => console.warn('[engine] remove failed', e?.message ?? e));
    await releaseScreen(b.id).catch((e) => console.warn('[computer] release failed', e?.message ?? e));
    await forgetBotFiles(b.id).catch((e) => console.warn('[computer] cleanup failed', e?.message ?? e));
  }
  db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
  db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
  hub.emit(c.get('user').id, { type: 'roster' });
  return c.json({ ok: true });
});

// ---------- bot cards: share a bot with a friend, or bring one in ----------
// A card carries who the bot is (look, role, instructions, soul, skills), never its chats or memories,
// unless the owner ticks "include memories".

const CARD_FORMAT = 'yakkbot-bot/1';
const clip = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');

api.get('/bots/:id/card', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b || b.kind === 'room') return c.json({ error: 'not found' }, 404);
  const home = engineHome(b.id);
  const withMemory = c.req.query('memory') === '1' && engineKind(b.id) !== 'primary';
  const card = {
    format: CARD_FORMAT,
    name: b.name, label: b.label, description: b.description, instructions: b.instructions,
    avatarShape: b.avatar_shape, avatarColor: b.avatar_color, effort: b.effort, voice: b.voice ?? 'luna',
    soul: home && engineKind(b.id) !== 'primary' ? readHomeFile(home, 'soul') : '',
    skills: (db.prepare('SELECT name, description, body FROM skills WHERE bot_id=? ORDER BY created_at').all(b.id) as any[]).map((s) => ({ name: s.name, description: s.description ?? '', body: s.body })),
    ...(withMemory && home ? { memory: readHomeFile(home, 'memory') } : {}),
    sharedAt: new Date().toISOString(),
  };
  const file = `${String(b.name).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'bot'}.yakkbot.json`;
  return c.body(JSON.stringify(card, null, 2), 200, { 'Content-Type': 'application/json', 'Content-Disposition': `attachment; filename="${file}"` });
});

api.post('/bots/import', async (c) => {
  const user = c.get('user');
  const { card } = await c.req.json<{ card?: any }>().catch(() => ({ card: null }));
  if (!card || card.format !== CARD_FORMAT || typeof card.name !== 'string' || !card.name.trim()) return c.json({ error: 'That is not a YakkBot bot card.' }, 400);
  try {
    const bot = createBot(user.id, {
      name: clip(card.name, 60), label: clip(card.label, 60), description: clip(card.description, 1000), instructions: clip(card.instructions, 8000),
      avatarShape: clip(card.avatarShape, 20), avatarColor: clip(card.avatarColor, 20), mode: 'personal',
    });
    if (['low', 'medium', 'high', 'xhigh'].includes(card.effort)) db.prepare('UPDATE bots SET effort=? WHERE id=?').run(card.effort, bot.id);
    if (typeof card.voice === 'string' && /^[\w-]{1,40}$/.test(card.voice)) db.prepare('UPDATE bots SET voice=? WHERE id=?').run(card.voice, bot.id);
    const home = engineHome(bot.id);
    if (home && engineKind(bot.id) === 'native') {
      if (clip(card.soul, 20000).trim()) writeHomeFile(home, 'soul', clip(card.soul, 20000));
      if (clip(card.memory, 6000).trim()) writeHomeFile(home, 'memory', clip(card.memory, 6000));
    }
    const ins = db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
    for (const s of (Array.isArray(card.skills) ? card.skills : []).slice(0, 50)) {
      if (typeof s?.name === 'string' && typeof s?.body === 'string' && s.name.trim() && s.body.trim()) ins.run(newId('skl'), bot.id, clip(s.name, 80), clip(s.body, 20000), clip(s.description, 300), now(), now());
    }
    emitBot(bot.id);
    return c.json({ bot: getBot(bot.id) });
  } catch (e: any) {
    if (e instanceof UserError) return c.json({ error: e.message }, 409);
    throw e;
  }
});

api.post('/bots/:id/primary', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, user.id);
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true });
});

api.post('/bots/:id/read', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  db.prepare('UPDATE bots SET unread=0 WHERE id=?').run(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

// ---------- conversation ----------

api.get('/bots/:id/rows', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const beforeSeq = c.req.query('beforeSeq') ? Number(c.req.query('beforeSeq')) : undefined;
  return c.json({ generation: b.generation, rows: listRows(b.id, { beforeSeq, limit: Number(c.req.query('limit') ?? 200) }) });
});

api.post('/bots/:id/messages', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json<{ text?: string; images?: { mime?: string; data?: string }[]; files?: string[] }>();
  const text = String(body.text ?? '').trim();
  // Files uploaded first (POST /bots/:id/uploads), sent with the message by their Library paths.
  const libRoot = path.join(env.libraryRoot, b.id);
  const files = env.engine === 'native' ? checkAttached(libRoot, body.files) : [];
  // Photos sent with the message (up to 3; JPEG, PNG or WebP). Group chats take text only.
  const pics = b.kind === 'room' ? [] : (Array.isArray(body.images) ? body.images : [])
    .filter((im) => /^image\/(jpeg|png|webp)$/.test(String(im?.mime)) && typeof im?.data === 'string' && im.data.length > 0 && im.data.length < 8_000_000 && /^[A-Za-z0-9+/]+=*$/.test(im.data))
    .slice(0, 3) as { mime: string; data: string }[];
  if (!text && !pics.length && !files.length) return c.json({ error: 'empty' }, 400);
  // Each photo is kept in the bot's Library, where the chat shows it and the bot can find it again.
  const saved = pics.length && env.engine === 'native' ? savePhotos(b.id, pics) : [];
  const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text, ...(saved.length ? { images: saved.map((p) => ({ path: p })) } : {}), ...(files.length ? { files: files.map((p) => ({ path: p, ...(fs.statSync(path.join(libRoot, p)).isDirectory() ? { dir: true } : {}) })) } : {}) });
  // Group chats dispatch to their member Bots instead of running their own loop (the files show in the group's transcript).
  if (b.kind === 'room') dispatchRoomMessage(b.id, text, enqueue);
  // Any pending question card is answered by a free-text message.
  else {
    const notes = [saved.length ? `[Photo${saved.length > 1 ? 's' : ''} attached, also saved in your Library as ${saved.join(', ')}]` : '', attachedNote(libRoot, files, false)].filter(Boolean);
    enqueue(b.id, { type: 'user', text: [text, ...notes].filter(Boolean).join('\n'), ...(pics.length ? { images: pics } : {}) });
  }
  return c.json({ row });
});

/**
 * A file for the bot (or a group's bots) to work on: the raw bytes as the body, ?name= the file's name,
 * and ?rel= its place in a folder when a whole folder is sent (one request per file). A .zip is unpacked.
 * Returns the Library path to send with the message.
 */
api.post('/bots/:id/uploads', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (env.engine !== 'native') return c.json({ error: "Sending files needs YakkBot's built-in engine." }, 409);
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_UPLOAD) return c.json({ error: `That file is over ${MAX_UPLOAD / 1024 / 1024} MB.` }, 413);
  const data = Buffer.from(await c.req.arrayBuffer());
  if (!data.length) return c.json({ error: 'The file is empty.' }, 400);
  try {
    const saved = saveUpload(path.join(env.libraryRoot, b.id), String(c.req.query('name') ?? 'file'), data, c.req.query('rel') || undefined);
    return c.json(saved);
  } catch (e: any) {
    return c.json({ error: String(e?.message ?? e).slice(0, 300) }, 400);
  }
});

/** Save photos sent in the chat under photos/ in the bot's Library; returns their Library paths. */
function savePhotos(botId: string, pics: { mime: string; data: string }[]): string[] {
  const dir = path.join(env.libraryRoot, botId, 'photos');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return pics.map((p, i) => {
    const name = `photo-${stamp}${pics.length > 1 ? `-${i + 1}` : ''}.${p.mime === 'image/png' ? 'png' : p.mime === 'image/webp' ? 'webp' : 'jpg'}`;
    fs.writeFileSync(path.join(dir, name), Buffer.from(p.data, 'base64'));
    return `photos/${name}`;
  });
}

api.post('/bots/:id/interrupt', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  return c.json({ ok: true });
});

// Conversations: every chat with a bot is kept; reopen or delete earlier ones.
api.get('/bots/:id/conversations', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ conversations: listConversations(b.id) });
});
api.post('/bots/:id/conversations/:gen/open', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  try { openConversation(b.id, Number(c.req.param('gen'))); } catch (e: any) { return c.json({ error: e.message }, 404); }
  emitBot(b.id);
  return c.json({ ok: true });
});
api.delete('/bots/:id/conversations/:gen', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  if (Number(c.req.param('gen')) === b.generation) interrupt(b.id);
  deleteConversation(b.id, Number(c.req.param('gen')));
  emitBot(b.id);
  return c.json({ ok: true });
});

// Social connections: the bots a bot is friends with and the people it knows.
api.get('/bots/:id/connections', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ connections: listConnections(b.id) });
});
api.post('/bots/:id/connections', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json<any>().catch(() => ({}));
  if (body.kind === 'bot' && !ownBot(user.id, String(body.otherBotId ?? ''))) return c.json({ error: 'Pick another Bot.' }, 400);
  try { addConnection(b.id, { kind: body.kind === 'bot' ? 'bot' : 'person', otherBotId: body.otherBotId, name: body.name, relation: body.relation, note: body.note }); }
  catch (e: any) { return c.json({ error: e.message }, 400); }
  hub.emit(user.id, { type: 'social', botId: b.id });
  return c.json({ connections: listConnections(b.id) });
});
api.delete('/bots/:id/connections/:cid', (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  removeConnection(b.id, c.req.param('cid'));
  hub.emit(user.id, { type: 'social', botId: b.id });
  return c.json({ connections: listConnections(b.id) });
});

api.post('/bots/:id/fresh', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  interrupt(b.id);
  clearConversation(b.id);
  emitBot(b.id);
  return c.json({ ok: true });
});

api.post('/approvals/:id', async (c) => {
  const { decision } = await c.req.json<{ decision: 'allow' | 'always' | 'deny' }>();
  try { resolveApproval(c.get('user').id, c.req.param('id'), decision); } catch { return c.json({ error: 'not found' }, 404); }
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/answer', async (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  const { answer } = await c.req.json<{ answer: string }>();
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return c.json({ error: 'not a question' }, 400);
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer });
  enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  return c.json({ ok: true });
});

api.post('/bots/:id/cards/:seq/dismiss', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const row = getRow(b.id, Number(c.req.param('seq')));
  if (!row || row.body.type !== 'card') return c.json({ error: 'not a card' }, 400);
  const body: any = { ...row.body, status: row.body.card === 'connect' ? 'skipped' : 'dismissed' };
  updateRow(b.id, row.seq, body);
  if (row.body.card === 'connect') enqueue(b.id, { type: 'system', text: `The user skipped connecting ${row.body.toolkitName}. Continue without it.` });
  return c.json({ ok: true });
});

// ---------- routines / tasks / memories ----------

api.get('/bots/:id/routines', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ routines: listRoutines(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.patch('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  const { enabled } = await c.req.json<{ enabled: boolean }>();
  db.prepare('UPDATE routines SET enabled=? WHERE id=?').run(enabled ? 1 : 0, r.id);
  const next = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(r.id));
  enabled ? scheduleRoutine(next) : unscheduleRoutine(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ routine: next });
});

api.post('/routines/:id/run', (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  runRoutine(r.id);
  return c.json({ ok: true });
});

api.delete('/routines/:id', async (c) => {
  const r = db.prepare('SELECT r.* FROM routines r JOIN bots b ON b.id=r.bot_id WHERE r.id=? AND b.user_id=?').get(c.req.param('id'), c.get('user').id) as any;
  if (!r) return c.json({ error: 'not found' }, 404);
  unscheduleRoutine(r.id);
  await deleteEventTrigger(r.id);
  db.prepare('DELETE FROM routines WHERE id=?').run(r.id);
  hub.emit(c.get('user').id, { type: 'routines', botId: r.bot_id });
  return c.json({ ok: true });
});

api.get('/bots/:id/tasks', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  return b ? c.json({ tasks: listTasks(b.id) }) : c.json({ error: 'not found' }, 404);
});

api.get('/tasks', (c) => {
  const rows = db.prepare('SELECT t.* FROM tasks t JOIN bots b ON b.id=t.bot_id WHERE b.user_id=? ORDER BY t.updated_at DESC LIMIT 200').all(c.get('user').id) as any[];
  return c.json({ tasks: rows.map((r) => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at })) });
});

api.get('/bots/:id/memories', (c) => {
  const b = ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json({ memories: listMemories(b.id) });
});

api.delete('/memories/:id', (c) => {
  const botId = memoryBot(c.req.param('id'));
  if (!botId || !ownBot(c.get('user').id, botId)) return c.json({ error: 'not found' }, 404);
  deleteMemory(c.req.param('id'));
  return c.json({ ok: true });
});

// ---------- computer ----------

api.get('/computer', async (c) => c.json({ computer: await refreshComputer(c.get('user').id) }));

api.post('/computer/ensure', (c) => {
  const userId = c.get('user').id;
  ensureComputer(userId).catch((e) => console.warn('[computer] ensure failed', e.message));
  return c.json({ computer: computerState(userId) });
});

api.post('/computer/suspend', async (c) => {
  await suspendComputer(c.get('user').id);
  return c.json({ computer: computerState(c.get('user').id) });
});

api.get('/bots/:id/screenshot', async (c) => {
  const user = c.get('user');
  const b = ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const scr = db.prepare('SELECT screen_id FROM screens WHERE bot_id=?').get(b.id) as any;
  if (env.computerMode === 'local') {
    if (computerState(user.id).status !== 'running') return c.body(null, 204);
    const shot = await localScreenshot().catch(() => null);
    return shot ? c.body(new Uint8Array(shot.data), 200, { 'Content-Type': shot.mime, 'Cache-Control': 'no-store' }) : c.body(null, 204);
  }
  if (env.computerMode !== 'orgo' || computerState(user.id).status !== 'running' || !scr) return c.body(null, 204);
  try {
    const s = await orgo.screenshot(env.orgoComputerId, scr.screen_id);
    const b64 = s.image.replace(/^data:[^,]+,/, '');
    return c.body(new Uint8Array(Buffer.from(b64, 'base64')), 200, { 'Content-Type': s.mime_type ?? 'image/jpeg', 'Cache-Control': 'no-store' });
  } catch {
    return c.body(null, 204);
  }
});

// ---------- apps (Composio marketplace) ----------

api.get('/apps', async (c) => {
  const user = c.get('user');
  if (!env.composioKey) return c.json({ apps: [], connected: [], connectedApps: [], categories: [], total: 0, disabled: true });
  const search = (c.req.query('search') ?? '').toLowerCase();
  const category = c.req.query('category') ?? '';
  const [all, connected] = await Promise.all([catalog(), connectedToolkits(user.id).catch(() => new Set<string>())]);
  let items: Toolkit[] = all.map((t) => ({ ...t, connected: connected.has(t.slug) }));
  if (search) items = items.filter((t) => t.name.toLowerCase().includes(search) || t.slug.includes(search) || t.description?.toLowerCase().includes(search));
  if (category) items = items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const categories = [...new Set(all.flatMap((t) => t.categories))].sort();
  const connectedApps = all.filter((t) => connected.has(t.slug)).map((t) => ({ ...t, connected: true }));
  return c.json({ apps: items.slice(0, Number(c.req.query('limit') ?? 120)), connected: [...connected], connectedApps, categories, total: items.length });
});

api.post('/apps/:slug/connect', async (c) => {
  const user = c.get('user');
  if (!env.composioKey) return c.json({ error: 'Connected apps are off. Add a COMPOSIO_API_KEY to turn them on.' }, 503);
  const slug = c.req.param('slug');
  const { botId, seq } = await c.req.json<{ botId?: string; seq?: number }>().catch(() => ({} as any));
  const cb = new URL(`${env.serverUrl}/api/apps/callback`);
  cb.searchParams.set('slug', slug);
  if (botId) cb.searchParams.set('bot', botId);
  if (seq) cb.searchParams.set('seq', String(seq));
  const r = await startConnect(user.id, slug, cb.toString());
  return c.json(r);
});

api.get('/apps/callback', async (c) => {
  const userId = userFromCookieHeader(c.req.header('cookie'))?.id ?? '';
  const slug = c.req.query('slug') ?? '';
  const botId = c.req.query('bot');
  const seq = Number(c.req.query('seq') ?? 0);
  const ok = c.req.query('status') !== 'failed';
  const userExists = db.prepare('SELECT 1 FROM users WHERE id=?').get(userId);
  if (userExists && ok) {
    const connected = await connectedToolkits(userId).catch(() => new Set<string>());
    if (connected.has(slug)) {
      hub.emit(userId, { type: 'connections' });
      if (botId && ownBot(userId, botId)) {
        const info = await toolkitInfo(slug);
        if (seq) {
          const row = getRow(botId, seq);
          if (row?.body.type === 'card' && row.body.card === 'connect') updateRow(botId, seq, { ...row.body, status: 'connected' });
        }
        enqueue(botId, { type: 'system', text: `The user connected ${info?.name ?? slug}. Continue with what you were doing.` });
      }
    }
  }
  return c.html(`<!doctype html><meta charset="utf-8"><title>Connected</title><body style="font-family:system-ui;padding:40px;text-align:center">${ok ? 'Connected. You can close this window.' : 'Connection failed.'}<script>try{window.opener&&window.opener.postMessage({type:'yakkbot-connected',slug:${JSON.stringify(slug)},ok:${ok}},'*')}catch(e){};setTimeout(()=>window.close(),800)</script></body>`);
});

api.delete('/apps/:slug', async (c) => {
  await disconnect(c.get('user').id, c.req.param('slug'));
  hub.emit(c.get('user').id, { type: 'connections' });
  return c.json({ ok: true });
});

api.get('/policies', (c) => c.json({ policies: db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(c.get('user').id) }));
api.delete('/policies/:tool', (c) => {
  db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(c.get('user').id, c.req.param('tool'));
  return c.json({ ok: true });
});

api.route('/voice', voiceApi);
api.route('/speech', speechApi);
