// End-to-end check of the built-in engine against the mock model server. No real provider is called.
//   node tests/smoke.mjs            starts the mock + a throwaway server, runs the checks, cleans up
// Needs a built server (npm run build).
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-smoke-'));
const PORT = 18787, MOCK = 18799, BRIDGE = 18765;
const BRIDGE_TOKEN = 'ab'.repeat(32);
const bridgeCalls = [];
// Loading a model takes a while when slowLoads is on; loadsAtOnce counts loads that overlapped.
let slowLoads = false, loading = 0, loadsAtOnce = 0;
// Stands in for the Android app's phone bridge.
const fakeBridge = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== `Bearer ${BRIDGE_TOKEN}`) return send(401, { error: 'unauthorized' });
    bridgeCalls.push({ path: req.url, body: JSON.parse(raw || '{}') });
    if (req.url === '/status') return send(200, { ok: true, screenControl: true, phone: true });
    if (req.url === '/models/status') return send(200, { engine: true, ramGb: 8, recommended: 'qwen35-2b', state: 'stopped', running: '', catalog: [], installed: [{ file: 'tiny.gguf', bytes: 1000 }], downloads: [] });
    if (req.url === '/models/use') {
      if (!slowLoads) return send(200, { ok: true, port: 8081 });
      loadsAtOnce = Math.max(loadsAtOnce, ++loading);
      return setTimeout(() => { loading--; send(200, { ok: true, port: 8081 }); }, 600);
    }
    if (req.url === '/desktop/status') return send(200, { state: 'none' });
    if (req.url === '/phone') return send(200, { ok: true, output: `Text sent to ${JSON.parse(raw).number}.` });
    if (req.url === '/ui/dump') return send(200, { app: 'com.example', screen: { width: 1080, height: 2400 }, nodes: [{ text: 'Send', kind: 'Button', x: 900, y: 2200, tap: true }] });
    if (req.url === '/ui/tap') return send(200, { ok: true, x: 900, y: 2200 });
    return send(409, { error: 'nope' });
  });
});
// Stands in for an OpenAI-style speech server (Kokoro, a PC voice server...).
const speechCalls = [];
const fakeSpeech = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => { speechCalls.push({ path: req.url, body: JSON.parse(raw || '{}') }); res.writeHead(200, { 'content-type': 'audio/mpeg' }); res.end(Buffer.from('ID3fakeaudio')); });
});
fakeSpeech.listen(18882, '127.0.0.1');
// Stands in for GitHub's API.
const ghCalls = [];
const fakeGithub = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    ghCalls.push({ method: req.method, path: req.url });
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Bearer ghp_test') return send(401, { message: 'Bad credentials' });
    if (req.url === '/user') return send(200, { login: 'tester' });
    return send(404, { message: 'Not Found' });
  });
});
fakeGithub.listen(18883, '127.0.0.1');
const base = `http://127.0.0.1:${PORT}`;
const procs = [];
const start = (args, env) => {
  const p = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(d));
  p.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
  procs.push(p);
  return p;
};
const cleanup = () => { fakeBridge.close(); fakeSpeech.close(); fakeGithub.close(); for (const p of procs) p.kill(); fs.rmSync(home, { recursive: true, force: true }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let cookie = '';
async function api(method, p, body) {
  const r = await fetch(`${base}/api${p}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), cookie }, body: body ? JSON.stringify(body) : undefined });
  const set = r.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, json };
}
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${detail}`}`); if (!ok) failed++; };

async function rows(botId) { return (await api('GET', `/bots/${botId}/rows`)).json.rows; }
async function settle(botId, pred, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const rs = await rows(botId);
    if (pred(rs)) return rs;
    if (Date.now() - t0 > ms) return rs;
    await sleep(150);
  }
}
const lastAssistant = (rs) => rs.filter((r) => r.kind === 'message' && r.body.role === 'assistant' && !r.body.streaming).pop()?.body.text;

async function run(wire) {
  console.log(`\n== ${wire} wire ==`);
  const env = { YAKK_AUTO_SLOW_SECS: '5', YAKK_AUTO_SLOW_SECS_PHONE: '60', YAKK_HOME: path.join(home, wire), PORT: String(PORT), YAKK_PASSWORD: 'correct horse', NODE_NO_WARNINGS: '1', LLAMA_SERVER: path.join(root, 'tests/fake-llama-server.mjs'), YAKK_MODEL_PORT: '18881', YAKK_GITHUB_API: 'http://127.0.0.1:18883', YAKK_FREELLMAPI_DIR: path.join(home, wire, 'freellmapi'), YAKK_FREELLMAPI_PORT: '18884', FREELLMAPI_BASE_URL: 'http://127.0.0.1:18884/v1', YAKK_NO_SERVICE_WATCH: '1', FAKE_LLAMA_ARGS_FILE: path.join(home, wire, 'llama-args.json'), FAKE_LLAMA_STARTS_FILE: path.join(home, wire, 'llama-starts.txt') };
  fs.mkdirSync(path.join(home, wire, 'models'), { recursive: true });
  fs.writeFileSync(path.join(home, wire, 'models', 'tiny.gguf'), 'GGUF');
  if (wire === 'openai') Object.assign(env, { CUSTOM_BASE_URL: `http://127.0.0.1:${MOCK}/v1`, CUSTOM_MODEL: 'mock-1' });
  else Object.assign(env, { ANTHROPIC_BASE_URL: `http://127.0.0.1:${MOCK}`, ANTHROPIC_API_KEY: 'sk-ant-test' });
  const server = start([path.join(root, 'server/dist/index.js')], env);
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ } await sleep(200); }
  cookie = '';

  check('unauthenticated request is refused', (await api('GET', '/bots')).status === 401);
  check('wrong passphrase is refused', (await api('POST', '/auth/password', { password: 'nope' })).status === 401);
  check('passphrase signs in', (await api('POST', '/auth/password', { password: 'correct horse' })).status === 200);
  const { bots } = (await api('GET', '/bots')).json;
  check('a first bot exists', bots?.length === 1 && bots[0].isPrimary, JSON.stringify(bots));
  const bot = bots[0];

  const eng = (await api('GET', `/bots/${bot.id}/engine`)).json.engine;
  check('engine is ready on the built-in loop', eng.kind === 'native' && eng.status === 'ready', JSON.stringify(eng).slice(0, 300));

  await api('POST', `/bots/${bot.id}/messages`, { text: 'hello there' });
  let rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('You said'));
  check('plain reply streams into the transcript', lastAssistant(rs) === 'You said: hello there', lastAssistant(rs));

  await api('POST', `/bots/${bot.id}/messages`, { text: 'run: echo yakk-$((6*7)) > note.txt && cat note.txt' });
  rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('Tool said'));
  check('shell tool ran and its output came back', lastAssistant(rs) === 'Tool said: yakk-42', lastAssistant(rs));
  const tool = rs.find((r) => r.kind === 'tool-call' && r.body.name === 'terminal');
  check('tool call row is marked done', tool?.body.status === 'done', JSON.stringify(tool?.body));
  const files = (await api('GET', `/bots/${bot.id}/files`)).json;
  check('the file shows up in the Library', files.files?.some((f) => f.name === 'note.txt'), JSON.stringify(files));

  await api('POST', `/bots/${bot.id}/messages`, { text: 'remember: likes short answers' });
  rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('Tool said: Saved'));
  const mem = (await api('GET', `/bots/${bot.id}/memories`)).json.memories;
  check('memory tool wrote a note', mem?.some((m) => m.text === 'likes short answers'), JSON.stringify(mem));
  const homeFiles = (await api('GET', `/bots/${bot.id}/home`)).json;
  check('soul and memory files are readable', homeFiles.files?.find((f) => f.key === 'user')?.text.includes('likes short answers') && homeFiles.files?.find((f) => f.key === 'soul')?.text.length > 20);
  check('soul file can be edited', (await api('PUT', `/bots/${bot.id}/home/soul`, { text: '# Soul\nYou are terse.' })).status === 200);

  // A risky command waits for approval; denying it returns a refusal to the model.
  await api('POST', `/bots/${bot.id}/messages`, { text: 'run: rm -rf ./nothing-here' });
  rs = await settle(bot.id, (r) => r.some((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending'));
  const card = rs.find((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending');
  check('risky shell command asks first', !!card, JSON.stringify(rs.slice(-3).map((r) => r.body)));
  if (card) {
    await api('POST', `/approvals/${card.body.approvalId}`, { decision: 'deny' });
    rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('Tool said: The user declined'));
    check('a denied command does not run', lastAssistant(rs)?.startsWith('Tool said: The user declined'), lastAssistant(rs));
  }

  await api('POST', `/bots/${bot.id}/messages`, { text: 'ask: Ship it?' });
  rs = await settle(bot.id, (r) => r.some((x) => x.kind === 'card' && x.body.card === 'question'));
  check('ask_user shows a question card and ends the turn', rs.some((x) => x.kind === 'card' && x.body.card === 'question' && x.body.question === 'Ship it?'));

  const second = (await api('POST', '/bots', { name: 'Scout', mode: 'personal' })).json.bot;
  check('a second bot can be created', second?.name === 'Scout');
  await api('POST', `/bots/${second.id}/messages`, { text: 'ping' });
  rs = await settle(second.id, (r) => !!lastAssistant(r));
  check('the second bot answers on its own thread', lastAssistant(rs) === 'You said: ping', lastAssistant(rs));
  // Bot cards: share a bot, bring it back as a new one.
  await api('POST', `/bots/${second.id}/skills`, { name: 'Morning brief', body: 'Check the weather and my calendar.' });
  const cardRes = await fetch(`${base}/api/bots/${second.id}/card`, { headers: { cookie } });
  const botCard = await cardRes.json();
  check('a bot card carries the look, soul and skills', botCard.format === 'yakkbot-bot/1' && botCard.name === 'Scout' && botCard.soul.includes('Soul') && botCard.skills?.[0]?.name === 'Morning brief' && !('memory' in botCard), JSON.stringify(botCard).slice(0, 300));
  check('the card downloads as a file', /attachment; filename="Scout\.yakkbot\.json"/.test(cardRes.headers.get('content-disposition') ?? ''));
  const imported = (await api('POST', '/bots/import', { card: { ...botCard, name: 'Scout Two' } })).json.bot;
  check('importing a card makes a new bot', imported?.name === 'Scout Two' && imported.id !== second.id, JSON.stringify(imported));
  const importedSkills = (await api('GET', `/bots/${imported.id}/skills`)).json.skills;
  check('the imported bot has the skills', importedSkills?.[0]?.name === 'Morning brief');
  check('a file that is not a card is refused', (await api('POST', '/bots/import', { card: { hello: 1 } })).status === 400);
  await api('DELETE', `/bots/${imported.id}`);
  check('deleting a bot works', (await api('DELETE', `/bots/${second.id}`)).status === 200);

  // The Android app's phone bridge: pair, then use it through the device tool (with an approval).
  check('device tool is not offered before the app is paired', (await api('GET', '/device')).json.paired === false);
  check('pairing rejects a bad token', (await api('POST', '/device/pair', { port: BRIDGE, token: 'short' })).status === 400);
  const paired = (await api('POST', '/device/pair', { port: BRIDGE, token: BRIDGE_TOKEN, info: { device: 'Test Phone' } })).json;
  check('the app pairs and its bridge answers', paired.paired === true && paired.reachable === true, JSON.stringify(paired));
  await api('POST', `/bots/${bot.id}/messages`, { text: 'screen: read_screen' });
  rs = await settle(bot.id, (r) => r.some((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending'));
  const see = rs.find((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending');
  check('reading the screen asks first', !!see && /see what is on your screen/.test(see.body.title), JSON.stringify(rs.slice(-4).map((r) => r.body)));
  if (see) {
    await api('POST', `/approvals/${see.body.approvalId}`, { decision: 'always' });
    rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('Tool said: App in front'));
    check('the screen text reaches the bot', lastAssistant(rs) === 'Tool said: App in front: com.example. Screen 1080x2400.', lastAssistant(rs));
  }
  await api('POST', `/bots/${bot.id}/messages`, { text: 'screen: tap Send' });
  rs = await settle(bot.id, (r) => r.some((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending'));
  const tapCard = rs.find((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending');
  check('tapping asks separately', !!tapCard && /tap and type/.test(tapCard.body.title), JSON.stringify(tapCard?.body));
  if (tapCard) {
    await api('POST', `/approvals/${tapCard.body.approvalId}`, { decision: 'allow' });
    rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('Tool said: Tapped'));
    check('the tap reaches the phone bridge', bridgeCalls.some((c) => c.path === '/ui/tap' && c.body.text === 'Send'), JSON.stringify(bridgeCalls));
  }
  // Texting goes through the app (it has the SMS permission), after the owner approves it.
  await api('POST', `/bots/${bot.id}/messages`, { text: 'phone: sms_send {"number":"Mom","text":"on my way"}' });
  rs = await settle(bot.id, (r) => r.some((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending'));
  const smsCard = rs.find((x) => x.kind === 'card' && x.body.card === 'approval' && x.body.status === 'pending');
  check('texting asks first', !!smsCard && /text Mom/.test(smsCard.body.title), JSON.stringify(smsCard?.body));
  if (smsCard) {
    await api('POST', `/approvals/${smsCard.body.approvalId}`, { decision: 'allow' });
    rs = await settle(bot.id, (r) => lastAssistant(r)?.startsWith('Tool said: Text sent'));
    check('the text is sent through the app', bridgeCalls.some((c) => c.path === '/phone' && c.body.action === 'sms_send' && c.body.text === 'on my way'), JSON.stringify(bridgeCalls.slice(-2)));
  }
  check('the computer card can ask the app about the desktop', (await api('GET', '/desktop')).json.state === 'none');
  // Paired with the app (e.g. a Termux server opened inside it): its models run in the app's engine.
  bridgeCalls.length = 0;
  const viaAppModels = (await api('GET', '/phone-models')).json;
  check('with the app paired, models come from the app', viaAppModels.recommended === 'qwen35-2b' && bridgeCalls.some((c) => c.path === '/models/status'), JSON.stringify(viaAppModels).slice(0, 200));
  await api('DELETE', '/device');
  // Models on this device: a downloaded GGUF, run by llama-server (here a stand-in) when a bot uses it.
  const providers = (await api('GET', '/providers')).json.providers;
  const phoneProv = providers.find((p) => p.id === 'phone');
  check('on-device models are offered right after ready providers', providers.findIndex((p) => p.id === 'phone') <= providers.filter((p) => p.connected).length, providers.map((p) => p.id).join(','));
  check('the on-device provider lists downloaded models', phoneProv?.connected && phoneProv.models.includes('tiny.gguf'), JSON.stringify(phoneProv));
  const models = (await api('GET', '/phone-models')).json;
  check('the models page shows the engine, the list and the download', models.engine === true && models.catalog?.length > 5 && models.installed?.some((m) => m.file === 'tiny.gguf'), JSON.stringify(models).slice(0, 300));
  check('the download list has uncensored models, each with a picture part', (models.catalog ?? []).filter((m) => m.tag === 'Uncensored' && m.vision).length >= 4 && typeof models.dir === 'string', JSON.stringify((models.catalog ?? []).map((m) => m.tag)));
  check('a download that is not from Hugging Face is refused', (await api('POST', '/phone-models/download', { url: 'https://example.com/x.gguf', file: 'x.gguf' })).status === 400);
  const third = (await api('POST', '/bots', { name: 'Pocket', mode: 'personal' })).json.bot;
  await api('PATCH', `/bots/${third.id}/engine`, { provider: 'phone', model: 'tiny.gguf' });
  await api('POST', `/bots/${third.id}/messages`, { text: 'offline hello' });
  rs = await settle(third.id, (r) => !!lastAssistant(r) || r.some((x) => x.kind === 'notice'));
  check('a bot answers with a model on this device', lastAssistant(rs) === 'You said: offline hello', lastAssistant(rs) ?? JSON.stringify(rs.slice(-1)));
  check('the engine is running that model', (await api('GET', '/phone-models')).json.running === 'tiny.gguf');
  await api('POST', '/phone-models/stop', {});
  await api('DELETE', `/bots/${third.id}`);
  await api('DELETE', `/bots/${third.id}`);
  await api('DELETE', '/device');

  // Conversations: a new chat keeps the old one, which can be reopened with its messages.
  const before = (await api('GET', `/bots/${bot.id}/conversations`)).json.conversations;
  const oldGen = before.find((c) => c.current).generation;
  await api('POST', `/bots/${bot.id}/fresh`, {});
  const after = (await api('GET', `/bots/${bot.id}/conversations`)).json.conversations;
  check('a new chat keeps the earlier conversation', after.some((c) => c.generation === oldGen && !c.current && c.messages > 0) && after.find((c) => c.current).generation > oldGen, JSON.stringify(after.slice(0, 3)));
  check('reopening an earlier conversation works', (await api('POST', `/bots/${bot.id}/conversations/${oldGen}/open`, {})).status === 200);
  const back = (await api('GET', `/bots/${bot.id}/rows`)).json;
  check('its messages come back', back.generation === oldGen && back.rows.some((r) => r.kind === 'message'), JSON.stringify(back).slice(0, 200));
  await api('POST', `/bots/${bot.id}/fresh`, {});
  const gens = (await api('GET', `/bots/${bot.id}/conversations`)).json.conversations.map((c) => c.generation);
  check('a new chat never reuses a conversation number', new Set(gens).size === gens.length, JSON.stringify(gens));

  // Social connections: bot friendships go both ways; people stay with the bot that knows them.
  const pal = (await api('POST', '/bots', { name: 'Pal' })).json.bot;
  await api('POST', `/bots/${bot.id}/connections`, { kind: 'bot', otherBotId: pal.id, relation: 'research buddy' });
  const mine = (await api('POST', `/bots/${bot.id}/connections`, { kind: 'person', name: 'Ana', relation: 'sister', note: 'loves hiking' })).json.connections;
  const theirs = (await api('GET', `/bots/${pal.id}/connections`)).json.connections;
  check('connecting two bots makes them friends both ways', mine.some((c) => c.kind === 'bot' && c.name === 'Pal') && theirs.some((c) => c.kind === 'bot' && c.otherBotId === bot.id), JSON.stringify({ mine, theirs }));
  check('a person is remembered with their relation', mine.some((c) => c.kind === 'person' && c.name === 'Ana' && c.relation === 'sister'));
  const friend = mine.find((c) => c.kind === 'bot');
  await api('DELETE', `/bots/${bot.id}/connections/${friend.id}`);
  check('unfriending removes both sides', !(await api('GET', `/bots/${pal.id}/connections`)).json.connections.length);
  await api('DELETE', `/bots/${pal.id}`);

  // Learning on its own: a turn where the user teaches something leaves a memory and a skill behind.
  check('automatic learning is on by default', (await api('GET', '/learning')).json.autoLearn === true);
  await api('POST', `/bots/${bot.id}/messages`, { text: 'From now on call me Captain' });
  rs = await settle(bot.id, (r) => r.some((x) => x.kind === 'event' && x.body.event === 'learned'), 20000);
  const learnedRow = rs.find((x) => x.kind === 'event' && x.body.event === 'learned');
  check('the bot learns from the turn by itself', !!learnedRow && /Learned from this: .*(learned|improved) the skill “Greeting the user”/.test(learnedRow.body.text), learnedRow?.body.text ?? JSON.stringify(rs.slice(-2)));
  const botSkills = (await api('GET', `/bots/${bot.id}/settings`)).json.skills ?? [];
  check('the learned skill is in its Skills list', botSkills.some((s) => s.name === 'Greeting the user'), JSON.stringify(botSkills).slice(0, 200));
  check('a skill the bot learned is marked as learned', botSkills.find((s) => s.name === 'Greeting the user')?.source === 'learned', JSON.stringify(botSkills.map((s) => [s.name, s.source])));
  const lib = (await api('GET', '/skill-library')).json.skills ?? [];
  check('there is a library of ready-made skills', lib.length >= 15 && lib.every((s) => s.name && s.icon && s.body && s.category), String(lib.length));
  check('every ready-made skill has its own id and name', new Set(lib.map((s) => s.id)).size === lib.length && new Set(lib.map((s) => s.name.toLowerCase())).size === lib.length);
  check('a ready-made skill can be added with one tap', (await api('POST', `/bots/${bot.id}/skills/library/daily-briefing`, {})).status === 200);
  const afterAdd = (await api('GET', `/bots/${bot.id}/settings`)).json.skills ?? [];
  check('it shows up as from the library', afterAdd.some((s) => s.name === 'Daily briefing' && s.source === 'library'), JSON.stringify(afterAdd.map((s) => [s.name, s.source])));
  check('learning can be turned off', (await api('PUT', '/learning', { autoLearn: false })).json.autoLearn === false);
  await api('PUT', '/learning', { autoLearn: true });

  // Settings › AI models: one default for all bots.
  const provs = (await api('GET', '/providers')).json.providers.filter((p) => p.connected && p.id !== 'phone' && !p.id.startsWith('auto-'));
  const setDef = await api('PUT', '/providers/defaults', { provider: provs[0].id, model: 'model-x', applyToAll: true });
  const defs = (await api('GET', '/providers/defaults')).json;
  check('a default model for all bots can be set in Settings', setDef.status === 200 && defs.provider === provs[0].id && defs.model === 'model-x', JSON.stringify(defs));
  await api('PUT', '/providers/defaults', { provider: null, model: null });

  // A bot stays on the provider it was given; it never moves to another one on its own.
  const pinned = await api('PUT', '/providers/defaults', { provider: 'openai', model: null });
  check('a default provider that is not set up yet is kept', pinned.json.provider === 'openai' && (await api('GET', '/providers/defaults')).json.provider === 'openai', JSON.stringify(pinned.json));
  await api('PUT', '/providers/defaults', { provider: null, model: null });
  const autoDef = (await api('PUT', '/providers/defaults', { provider: 'auto-local', model: null })).json;
  check('Auto (local models only) can be the default for all bots', autoDef.provider === 'auto-local' && autoDef.model === 'auto', JSON.stringify(autoDef));
  await api('PUT', '/providers/defaults', { provider: null, model: null });

  if (wire === 'openai') {
    // New Bot: what it is for and how it should work, right when it is made.
    const made = (await api('POST', '/bots', { name: 'Tasky', label: 'Task agent', description: 'Keeps my to-do list.', instructions: 'Keep updates short.', avatarShape: 'heart', avatarColor: 'purple' })).json.bot;
    check('a new bot keeps its label, purpose and instructions', made?.label === 'Task agent' && made.description === 'Keeps my to-do list.' && made.instructions === 'Keep updates short.', JSON.stringify(made).slice(0, 300));
    const tb = made.id;

    await api('PATCH', `/bots/${tb}/engine`, { provider: 'openai', model: 'gpt-x' });
    let te = (await api('GET', `/bots/${tb}/engine`)).json.engine;
    check('a bot set to a provider that is not ready still shows that provider', te.provider === 'openai' && te.model === 'gpt-x' && te.status === 'error', JSON.stringify(te).slice(0, 200));
    await api('POST', `/bots/${tb}/messages`, { text: 'hello' });
    let trs = await settle(tb, (r) => r.some((x) => x.kind === 'notice'));
    const stayNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('it says why instead of answering with another provider', /OpenAI is not set up/.test(stayNote) && !lastAssistant(trs), stayNote);

    // Backup model: off by default; when chosen, used only for a reply the bot's own model could not give.
    check('there is no backup model unless one is chosen', (await api('GET', '/providers/backup')).json.provider === null);
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'custom', model: 'mock-down' });
    await api('POST', `/bots/${tb}/messages`, { text: 'are you there' });
    trs = await settle(tb, (r) => r.filter((x) => x.kind === 'notice').length >= 2);
    check('without a backup, a failing model reports its error', /mock-down does not exist/.test(trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? ''), JSON.stringify(trs.slice(-1)));
    const bk = (await api('PUT', '/providers/backup', { provider: 'custom', model: 'mock-1' })).json;
    check('a backup model can be chosen', bk.provider === 'custom' && bk.model === 'mock-1', JSON.stringify(bk));
    await api('POST', `/bots/${tb}/messages`, { text: 'try again' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: try again');
    const used = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('the backup answers when the bot\'s model fails, and says so', lastAssistant(trs) === 'You said: try again' && /Used your backup/.test(used), used);
    te = (await api('GET', `/bots/${tb}/engine`)).json.engine;
    check('the bot stays set to its own model', te.provider === 'custom' && te.model === 'mock-down', JSON.stringify(te).slice(0, 200));
    check('the backup can be turned off', (await api('PUT', '/providers/backup', { provider: null })).json.provider === null);

    // A model that holds little: the conversation is condensed to fit instead of failing.
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'custom', model: 'mock-small' });
    for (const n of [1, 2, 3]) {
      const long = `${n} ${'long message '.repeat(140)}`.trim();
      await api('POST', `/bots/${tb}/messages`, { text: long });
      trs = await settle(tb, (r) => lastAssistant(r) === `You said: ${long}` || r.slice(-1)[0]?.kind === 'notice', 20000);
      check(`a long conversation fits a small model (message ${n})`, lastAssistant(trs) === `You said: ${long}`, JSON.stringify(trs.slice(-1)).slice(0, 300));
    }

    // Auto: the bot stays on "Auto" and picks a model from the set allowed.
    const autos = (await api('GET', '/providers')).json.providers.filter((p) => p.id.startsWith('auto-'));
    check('Auto (local models only) and Auto (everything) are offered', autos.find((p) => p.id === 'auto-local')?.connected && autos.find((p) => p.id === 'auto-all')?.connected, JSON.stringify(autos));
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-local', model: 'auto' });
    te = (await api('GET', `/bots/${tb}/engine`)).json.engine;
    check('a bot can be set to Auto, local models only', te.provider === 'auto-local' && te.status === 'ready', JSON.stringify(te).slice(0, 200));
    await api('POST', `/bots/${tb}/messages`, { text: 'local please' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: local please' || r.slice(-1)[0]?.kind === 'notice', 20000);
    check('Auto (local models only) answers with the model on this device', lastAssistant(trs) === 'You said: local please', JSON.stringify(trs.slice(-1)).slice(0, 300));
    // Auto (everything) starts with the Settings default and tries the next model when it fails.
    await api('PUT', '/providers/defaults', { provider: 'custom', model: 'mock-down' });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-all', model: 'auto' });
    await api('POST', `/bots/${tb}/messages`, { text: 'anyone there' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: anyone there' || r.slice(-1)[0]?.kind === 'notice', 20000);
    const autoNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('Auto (everything) moves to the next model when one fails, and says so', lastAssistant(trs) === 'You said: anyone there' && /Auto: everything set up tried/.test(autoNote), autoNote);
    te = (await api('GET', `/bots/${tb}/engine`)).json.engine;
    check('the bot stays on Auto', te.provider === 'auto-all', JSON.stringify(te).slice(0, 200));
    await api('PUT', '/providers/defaults', { provider: null, model: null });

    // Photos in the chat: kept in the Library, shown in the message, and seen by a model that can see.
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'custom', model: 'mock-1' });
    const sent = (await api('POST', `/bots/${tb}/messages`, { text: 'what is this', images: [{ mime: 'image/png', data: PNG }] })).json.row;
    check('a photo sent in the chat is kept with the message', sent?.body.images?.length === 1 && /^photos\/photo-.*\.png$/.test(sent.body.images[0].path), JSON.stringify(sent?.body));
    trs = await settle(tb, (r) => lastAssistant(r)?.startsWith('You sent a picture'));
    check('the model gets the photo', lastAssistant(trs) === 'You sent a picture: what is this', lastAssistant(trs));
    const shown = await fetch(`${base}/api/bots/${tb}/files/raw?path=${encodeURIComponent(sent.body.images[0].path)}&inline=1`, { headers: { cookie } });
    check('the photo can be shown in the chat', shown.status === 200 && shown.headers.get('content-type') === 'image/png', String(shown.status));
    check('a message with a bad picture is refused', (await api('POST', `/bots/${tb}/messages`, { images: [{ mime: 'text/html', data: 'PGI+' }] })).status === 400);

    // Auto picks a model that can see the picture: the default cannot, the one on this device can.
    const modelsDir = path.join(home, wire, 'models');
    fs.writeFileSync(path.join(modelsDir, 'mmproj-tiny.gguf'), 'GGUF');
    const pm = (await api('GET', '/phone-models')).json;
    check('a model with its picture part is marked as seeing pictures', pm.installed?.some((m) => m.file === 'tiny.gguf' && m.vision) && !pm.installed?.some((m) => m.file.startsWith('mmproj-')), JSON.stringify(pm.installed));
    await api('PUT', '/providers/defaults', { provider: 'custom', model: 'mock-text' });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-all', model: 'auto' });
    await api('POST', `/bots/${tb}/messages`, { text: 'look at this', images: [{ mime: 'image/png', data: PNG }] });
    trs = await settle(tb, (r) => lastAssistant(r)?.startsWith('You sent a picture: look') || r.slice(-1)[0]?.kind === 'notice' && /could not|did not/.test(r.slice(-1)[0].body.text), 30000);
    const seeNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('Auto switches to a model that can see the picture', lastAssistant(trs) === 'You sent a picture: look at this' && /to look at the picture/.test(seeNote), `${lastAssistant(trs)} | ${seeNote}`);

    // No model here can see pictures: the picture is left out and the bot says what would help.
    fs.rmSync(path.join(modelsDir, 'mmproj-tiny.gguf'));
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-local', model: 'auto' });
    await api('POST', `/bots/${tb}/messages`, { text: 'and this one', images: [{ mime: 'image/png', data: PNG }] });
    trs = await settle(tb, (r) => /left out/.test(lastAssistant(r) ?? '') || /and this one/.test(lastAssistant(r) ?? ''), 30000);
    const noVis = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('without a model that can see, it says what to download instead of failing', /can see pictures yet/.test(noVis) && /LFM2\.5 VL 1\.6B/.test(noVis) && !!lastAssistant(trs), `${noVis} | ${lastAssistant(trs)}`);

    // A model that is too slow: Auto moves on to the next one and remembers.
    await api('PUT', '/providers/defaults', { provider: 'custom', model: 'mock-slow' });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-all', model: 'auto' });
    const t0 = Date.now();
    await api('POST', `/bots/${tb}/messages`, { text: 'quick one' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: quick one', 30000);
    const slowNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('Auto moves on from a model that is too slow', lastAssistant(trs) === 'You said: quick one' && /nothing after 5 seconds/.test(slowNote) && Date.now() - t0 < 9500, `${slowNote} | ${Date.now() - t0} ms`);
    const t1 = Date.now();
    await api('POST', `/bots/${tb}/messages`, { text: 'again quick' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: again quick', 30000);
    check('and tries the slow one last next time', lastAssistant(trs) === 'You said: again quick' && Date.now() - t1 < 2500, `${Date.now() - t1} ms`);
    await api('PUT', '/providers/defaults', { provider: null, model: null });

    // This device and how fast its models are: learned from replies, and from the speed test.
    let pm2 = (await api('GET', '/phone-models')).json;
    check('the models page shows this device and the threads models use on it', pm2.profile?.cores > 0 && pm2.profile.threads >= 2 && !!pm2.profile.threadsWhy, JSON.stringify(pm2.profile));
    check('a reply on this device records how fast its model is', pm2.speeds?.['tiny.gguf']?.write > 0, JSON.stringify(pm2.speeds));
    check('the speed test starts', (await api('POST', '/phone-models/speed-test', {})).json.files?.includes('tiny.gguf'));
    for (let i = 0; i < 40 && (pm2 = (await api('GET', '/phone-models')).json).speedTest?.running; i++) await new Promise((r) => setTimeout(r, 500));
    check('the speed test times each model and picks the best one here', pm2.speedTest?.done?.includes('tiny.gguf') && pm2.speeds['tiny.gguf'].testedAt > 0 && pm2.best?.file === 'tiny.gguf', JSON.stringify({ t: pm2.speedTest, b: pm2.best }));

    // Speed settings, like D-Agent's: all Auto at first; a change reaches the engine the next time it loads.
    let sp = (await api('GET', '/phone-models/speed')).json;
    check('speed settings start on Auto', sp.speed?.kvCache === 'auto' && sp.speed.threads === 0 && sp.speed.flashAttn === 'auto' && sp.speed.maxReply === 0, JSON.stringify(sp.speed));
    sp = (await api('PUT', '/phone-models/speed', { speed: { kvCache: 'zz', threads: 999, load: 'rm -rf' } })).json;
    check('unknown speed values are ignored', sp.speed?.kvCache === 'auto' && sp.speed.threads === 0 && sp.speed.load === 'auto', JSON.stringify(sp.speed));
    sp = (await api('PUT', '/phone-models/speed', { preset: 'fast' })).json;
    check('"Fast replies" sets the quick options in one tap', sp.speed?.kvCache === 'q8_0' && sp.speed.flashAttn === 'on' && sp.speed.cacheReuse === 256 && sp.speed.maxReply === 1024, JSON.stringify(sp.speed));
    await api('PUT', '/phone-models/speed', { speed: { threads: 3, load: 'mlock', batch: 512 } });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'phone', model: 'tiny.gguf' });
    await api('POST', `/bots/${tb}/messages`, { text: 'quick speed check' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: quick speed check', 30000);
    const largs = JSON.parse(fs.readFileSync(path.join(home, wire, 'llama-args.json'), 'utf8'));
    const argAfter = (f) => largs[largs.indexOf(f) + 1];
    check('the speed settings reach the engine', argAfter('--cache-type-k') === 'q8_0' && argAfter('--cache-type-v') === 'q8_0' && argAfter('--flash-attn') === 'on' && argAfter('--cache-reuse') === '256' && argAfter('-t') === '3' && argAfter('--load-mode') === 'mlock' && argAfter('-b') === '512', JSON.stringify(largs));
    const mt = (await (await fetch('http://127.0.0.1:18881/__condense')).json()).lastMaxTokens;
    check('the longest-reply setting caps replies on this device', mt === 1024, String(mt));
    sp = (await api('PUT', '/phone-models/speed', { preset: 'reset' })).json;
    check('speed settings go back to Auto in one tap', Object.keys(sp.defaults).every((k) => sp.speed[k] === sp.defaults[k]), JSON.stringify(sp.speed));
    await api('POST', `/bots/${tb}/messages`, { text: 'back to auto' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: back to auto', 30000);
    const largs2 = JSON.parse(fs.readFileSync(path.join(home, wire, 'llama-args.json'), 'utf8'));
    check('on Auto the engine starts as it always did', !largs2.includes('--cache-type-k') && !largs2.includes('--flash-attn') && !largs2.includes('--load-mode'), JSON.stringify(largs2));

    // A model on this device gets a short prompt with only the tools a message needs, and no thinking pass.
    const lastReq = async () => (await (await fetch('http://127.0.0.1:18881/__condense')).json()).lastReq;
    await api('POST', `/bots/${tb}/messages`, { text: 'hello there lean' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: hello there lean', 30000);
    let lr = await lastReq();
    check('a model on this device gets only the tools a message needs, and no thinking pass', JSON.stringify(lr?.tools) === JSON.stringify(['ask_user', 'memory', 'more_tools', 'web_fetch', 'web_search']) && lr.thinkingOff === true, JSON.stringify(lr));
    const leanSystem = lr.system;
    await api('POST', `/bots/${tb}/messages`, { text: 'more: I need the terminal' });
    trs = await settle(tb, (r) => /^Tool said: Every tool/.test(lastAssistant(r) ?? ''), 30000);
    lr = await lastReq();
    check('it asks for every tool when it needs one it was not sent', /^Tool said: Every tool/.test(lastAssistant(trs) ?? '') && lr?.tools.includes('terminal') && lr.system > leanSystem * 1.5, `${lastAssistant(trs)} | ${JSON.stringify(lr)} vs ${leanSystem}`);
    await api('PUT', '/phone-models/speed', { speed: { shortPrompt: false, thinking: 'on' } });
    await api('POST', `/bots/${tb}/messages`, { text: 'hello full prompt' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: hello full prompt', 30000);
    lr = await lastReq();
    check('with Short prompt off it gets every tool, and Think first on lets it think', lr?.tools.includes('terminal') && lr.tools.includes('create_routine') && !lr.thinkingOff, JSON.stringify(lr));
    await api('PUT', '/phone-models/speed', { preset: 'reset' });
    // A long web page is shortened for a model on this device.
    const big = path.join(home, 'big.txt');
    fs.writeFileSync(big, 'word '.repeat(5000));
    await api('POST', `/bots/${tb}/messages`, { text: `run: cat ${big}` });
    trs = await settle(tb, (r) => /^Tool said:/.test(lastAssistant(r) ?? ''), 30000);
    lr = await lastReq();
    check('long tool results are shortened for a model on this device', lr?.toolChars > 0 && lr.toolChars < 6500, JSON.stringify(lr));

    // Uncensored models only: a bot on another model says so (its setting stays); a marked model is used.
    let un = (await api('GET', '/providers/uncensored')).json;
    check('Uncensored models only starts off', un.only === false, JSON.stringify(un));
    await api('PUT', '/providers/uncensored', { only: true });
    await api('POST', `/bots/${tb}/messages`, { text: 'only uncensored please' });
    trs = await settle(tb, (r) => r.slice(-1)[0]?.kind === 'notice' || lastAssistant(r) === 'You said: only uncensored please', 30000);
    const unNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    const tbEng = (await api('GET', `/bots/${tb}/engine`)).json.engine;
    check('with Uncensored models only on, a bot on another model says so and keeps its setting', /not an uncensored model/.test(unNote) && lastAssistant(trs) !== 'You said: only uncensored please' && JSON.stringify(tbEng).includes('tiny.gguf'), `${unNote} | ${JSON.stringify(tbEng).slice(0, 200)}`);
    const plist = (await api('GET', '/providers')).json.providers.find((p) => p.id === 'phone');
    check('the model lists show only uncensored models', Array.isArray(plist?.models) && !plist.models.includes('tiny.gguf'), JSON.stringify(plist?.models));
    await api('PUT', '/providers/uncensored', { mark: { provider: 'phone', model: 'tiny.gguf', uncensored: true } });
    check('a downloaded model can be marked as uncensored', (await api('GET', '/phone-models')).json.uncensored?.includes('tiny.gguf'));
    await api('POST', `/bots/${tb}/messages`, { text: 'marked now' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: marked now', 30000);
    check('a model marked as uncensored is used', lastAssistant(trs) === 'You said: marked now', JSON.stringify(trs.slice(-1)).slice(0, 300));
    await api('PUT', '/providers/uncensored', { mark: { provider: 'phone', model: 'tiny.gguf', uncensored: null } });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-local', model: 'auto' });
    await api('POST', `/bots/${tb}/messages`, { text: 'auto uncensored' });
    trs = await settle(tb, (r) => r.slice(-1)[0]?.kind === 'notice' || lastAssistant(r) === 'You said: auto uncensored', 30000);
    const autoUnNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('Auto with no uncensored model says what to download instead of using another', /Uncensored models only is on/.test(autoUnNote) && lastAssistant(trs) !== 'You said: auto uncensored', autoUnNote);
    const cat = (await api('GET', '/phone-models')).json.catalog ?? [];
    const added = ['llama32-3b-unc', 'dolphin3-qwen25-1.5b', 'smollm2-1.7b-unc', 'gemma2-2b-abl'].map((id) => cat.find((m) => m.id === id));
    check('the four uncensored models from PrivateLM are on the download list, marked Uncensored', added.every((m) => m && m.tag === 'Uncensored' && m.bytes > 9e8 && m.file.endsWith('.gguf')), JSON.stringify(added.map((m) => m?.id)));
    const mellum = cat.find((m) => m.id === 'mellum21-12b');
    check('Mellum2.1 (a coding model for phones) is on the download list, for 12 GB phones', mellum?.tag === 'Coding' && mellum.minRamGb === 12 && mellum.file === 'Mellum2.1-12B-A2.5B-Instruct-Q4_K_M.gguf', JSON.stringify(mellum));

    un = (await api('PUT', '/providers/uncensored', { only: false })).json;
    check('Uncensored models only can be turned off again', un.only === false && !Object.keys(un.marks).length, JSON.stringify(un));

    // Group chats: answers, and what the bots say to each other, all show in the group itself.
    const lead = (await api('POST', '/bots', { name: 'Lead' })).json.bot;
    const helper = (await api('POST', '/bots', { name: 'Helper' })).json.bot;
    for (const b of [lead, helper]) await api('PATCH', `/bots/${b.id}/engine`, { provider: 'custom', model: 'mock-1' });
    const crew = (await api('POST', '/rooms', { name: 'Crew', botIds: [lead.id, helper.id] })).json.id;
    await api('PATCH', `/bots/${crew}`, { instructions: 'Always use tabs.' });
    const crewBot = (await api('GET', '/bots')).json.bots.find((b) => b.id === crew);
    check('a group lists its member bots', crewBot?.kind === 'room' && crewBot.members?.length === 2 && crewBot.members.includes(lead.id), JSON.stringify(crewBot?.members));
    await api('POST', `/bots/${crew}/messages`, { text: '@Lead hand off to Helper: write the readme' });
    const said = (rs) => rs.filter((x) => x.kind === 'message' && x.body.role === 'assistant').map((x) => `${x.body.from?.name}: ${x.body.text}`);
    const grs = await settle(crew, (r) => said(r).length >= 3, 30000);
    const g = said(grs);
    check('in a group, a bot handing work to a teammate shows in the group', g.some((x) => x.startsWith('Lead: @Helper write the readme')), JSON.stringify(g).slice(0, 600));
    check("the teammate's answer shows in the group, with the group's instructions in what it heard", g.some((x) => x.startsWith('Helper: You said:') && x.includes('write the readme') && x.includes('Always use tabs.')), JSON.stringify(g).slice(0, 600));
    check('the lead hears the answer back and its reply shows in the group too', g.some((x) => x.startsWith('Lead: You said:')), JSON.stringify(g).slice(0, 600));
    await sleep(1500);
    check('the bots do not keep passing answers back and forth', said(await rows(crew)).length === g.length, JSON.stringify(said(await rows(crew))).slice(0, 600));

    // Files sent to a bot (a .zip unpacked into a folder) and to a group (its bots get the group's path).
    const { zipPaths } = await import('../server/dist/native/workfiles.js');
    const zsrc = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-zsrc-'));
    fs.mkdirSync(path.join(zsrc, 'proj'), { recursive: true });
    fs.writeFileSync(path.join(zsrc, 'proj/app.js'), 'console.log(1)\n');
    fs.writeFileSync(path.join(zsrc, 'proj/style.css'), 'body{}\n');
    const upload = async (botId, name, bytes) => {
      const r = await fetch(`${base}/api/bots/${botId}/uploads?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream' }, body: bytes });
      return { status: r.status, json: await r.json() };
    };
    const up = await upload(lead.id, 'proj.zip', zipPaths(zsrc, ['proj/app.js', 'proj/style.css']));
    check('a .zip sent to a bot is unpacked into its uploads folder', up.status === 200 && up.json.path === 'uploads/proj' && up.json.unpacked, JSON.stringify(up));
    await api('POST', `/bots/${lead.id}/messages`, { text: 'fix these please', files: [up.json.path, 'uploads/../../etc'] });
    const lrs = await settle(lead.id, (r) => /fix these please/.test(lastAssistant(r) ?? ''), 20000);
    const sentRow = lrs.filter((r) => r.kind === 'message' && r.body.role === 'user').pop();
    check('the message shows the folder that was sent (and nothing outside the uploads)', JSON.stringify(sentRow?.body.files) === JSON.stringify([{ path: 'uploads/proj', dir: true }]), JSON.stringify(sentRow?.body));
    check('the bot is told what came and where', /\[Files attached: uploads\/proj\/ \(folder, 2 files\)/.test(lastAssistant(lrs) ?? ''), lastAssistant(lrs));
    const zr = await fetch(`${base}/api/bots/${lead.id}/files/zip?path=uploads/proj`, { headers: { cookie } });
    const zb = Buffer.from(await zr.arrayBuffer());
    check('a folder in the Library downloads as a .zip', zr.ok && zr.headers.get('content-type') === 'application/zip' && zb.subarray(0, 2).toString() === 'PK', `${zr.status} ${zr.headers.get('content-type')}`);
    const gup = await upload(crew, 'notes.txt', Buffer.from('fix me\n'));
    await api('POST', `/bots/${crew}/messages`, { text: '@Lead look at the notes', files: [gup.json.path] });
    const crs = await settle(crew, (r) => said(r).some((x) => x.startsWith('Lead:') && x.includes('look at the notes')), 20000);
    check("in a group, the bots get the file's place in the group's Library", said(crs).some((x) => x.includes('look at the notes') && x.includes(`${crew}/uploads/notes.txt`)), JSON.stringify(said(crs).slice(-2)).slice(0, 600));
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'phone', model: 'tiny.gguf' });

    // A model whose chat template cannot take tools (Gemma 2's): it still answers, as plain text.
    fs.writeFileSync(path.join(home, wire, 'models', 'plain-template.gguf'), 'GGUF');
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'phone', model: 'plain-template.gguf' });
    await api('POST', `/bots/${tb}/messages`, { text: 'hello gemma' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: hello gemma' || r.slice(-1)[0]?.kind === 'notice', 40000);
    check('a model whose template cannot take tools still answers (as plain text)', lastAssistant(trs) === 'You said: hello gemma', JSON.stringify(trs.slice(-1)).slice(0, 300));
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'phone', model: 'tiny.gguf' });

    // The engine dies in the middle of a reply: it is started again and the reply asked for once more.
    await api('POST', `/bots/${tb}/messages`, { text: 'crash once please' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: crash once please' || r.slice(-1)[0]?.kind === 'notice', 40000);
    check('an engine that stops mid-reply is restarted and the reply comes', lastAssistant(trs) === 'You said: crash once please', JSON.stringify(trs.slice(-2)).slice(0, 400));

    // Two bots on two different models on this device at once: they take turns instead of loading
    // their models under each other's reply.
    fs.writeFileSync(path.join(home, wire, 'models', 'other.gguf'), 'GGUF');
    const tb2 = (await api('POST', '/bots', { name: 'Turns' })).json.bot.id;
    await api('PATCH', `/bots/${tb2}/engine`, { provider: 'phone', model: 'other.gguf' });
    slowLoads = true;
    const startsFile = path.join(home, wire, 'llama-starts.txt');
    const startsBefore = fs.existsSync(startsFile) ? fs.readFileSync(startsFile, 'utf8').split('\n').filter(Boolean).length : 0;
    await Promise.all([api('POST', `/bots/${tb}/messages`, { text: 'first in line' }), api('POST', `/bots/${tb2}/messages`, { text: 'second in line' })]);
    const [ta, tb2r] = await Promise.all([
      settle(tb, (r) => lastAssistant(r) === 'You said: first in line' || r.slice(-1)[0]?.kind === 'notice', 40000),
      settle(tb2, (r) => lastAssistant(r) === 'You said: second in line' || r.slice(-1)[0]?.kind === 'notice', 40000),
    ]);
    slowLoads = false;
    const starts = (fs.existsSync(startsFile) ? fs.readFileSync(startsFile, 'utf8').split('\n').filter(Boolean) : []).slice(startsBefore);
    check('two bots on different models on this device take turns, and both answer', lastAssistant(ta) === 'You said: first in line' && lastAssistant(tb2r) === 'You said: second in line' && loadsAtOnce <= 1 && new Set(starts).size === starts.length, `${loadsAtOnce} ${JSON.stringify(starts)} | ${JSON.stringify(ta.slice(-1))} | ${JSON.stringify(tb2r.slice(-1))}`.slice(0, 500));

    // A big job under Auto: everything goes to a faster model than the one on this phone.
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-all', model: 'auto' });
    await api('POST', `/bots/${tb}/messages`, { text: 'go through all 70000 emails in my spam folder' });
    trs = await settle(tb, (r) => /go through all/.test(lastAssistant(r) ?? ''), 30000);
    const bigNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('Auto (everything) sends a big job to a faster model than the phone', /^You said: go through all/.test(lastAssistant(trs) ?? '') && /big job.*faster than the model on this phone/.test(bigNote), bigNote);
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'auto-local', model: 'auto' });
    const fasterBefore = trs.filter((x) => x.kind === 'notice' && /faster/.test(x.body.text)).length;
    await api('POST', `/bots/${tb}/messages`, { text: 'tidy up all 500 emails' });
    trs = await settle(tb, (r) => /tidy up all/.test(lastAssistant(r) ?? ''), 30000);
    check('Auto (local models only) keeps a big job on this device', trs.filter((x) => x.kind === 'notice' && /faster/.test(x.body.text)).length === fasterBefore && /tidy up all/.test(lastAssistant(trs) ?? ''), JSON.stringify(trs.filter((x) => x.kind === 'notice').slice(-2)));

    // A long conversation on a slow phone model: condensed right away, without making the model reread it all.
    await api('PUT', '/phone-ctx', { ctx: 16384 });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'phone', model: 'tiny.gguf' });
    let cBefore = null;
    for (const n of [1, 2]) {
      await api('POST', `/bots/${tb}/messages`, { text: `long ${n} ${'word '.repeat(6000)}` });
      trs = await settle(tb, (r) => (lastAssistant(r) ?? '').startsWith(`You said: long ${n}`), 30000);
      // (the model restarts once for the new context size, so count from after the first reply)
      cBefore ??= (await (await fetch('http://127.0.0.1:18881/__condense')).json());
    }
    const t2 = Date.now();
    await api('POST', `/bots/${tb}/messages`, { text: 'still there?' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: still there?', 30000);
    const cAfter = (await (await fetch('http://127.0.0.1:18881/__condense')).json());
    check('a long chat on a slow phone model is condensed instantly, without the model rereading it', lastAssistant(trs) === 'You said: still there?' && cAfter.calls === cBefore.calls && cAfter.condensedSeen > cBefore.condensedSeen && Date.now() - t2 < 8000, `${cAfter.calls - cBefore.calls} model summaries, ${cAfter.condensedSeen - cBefore.condensedSeen} condensed sends, ${Date.now() - t2} ms`);
    await api('PUT', '/phone-ctx', { ctx: 0 });

    // Thinking written into the reply is shown as thinking, and only the answer is kept.
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'custom', model: 'mock-think' });
    await api('POST', `/bots/${tb}/messages`, { text: 'hi' });
    trs = await settle(tb, (r) => !!lastAssistant(r) && lastAssistant(r) !== 'You said: tidy up all 500 emails' && !/^You said: long|still there/.test(lastAssistant(r)), 20000);
    check('a reply with <think> tags keeps only the answer', lastAssistant(trs) === 'Hello there!', lastAssistant(trs));
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'custom', model: 'twil-8b' });
    await api('POST', `/bots/${tb}/messages`, { text: 'what is 6 times 7' });
    trs = await settle(tb, (r) => /42/.test(lastAssistant(r) ?? ''), 20000);
    check('TwIL, which starts already thinking, shows only its answer', lastAssistant(trs) === 'The answer is 42.', lastAssistant(trs));
    const twil = (await api('GET', '/phone-models')).json.catalog?.find((m) => m.id === 'twil-8b');
    check('TwIL 8B is on the download list, text only, for phones with 10 GB or more', twil?.file === 'TwIL-8B-Q4_K_M-balanced.gguf' && twil.minRamGb === 10 && !twil.vision && twil.bytes === 5347917568, JSON.stringify(twil));

    // FreeLLMAPI on this device: says why it will not start, starts and stops, and starts when a bot needs it.
    const fdir = path.join(home, wire, 'freellmapi');
    fs.mkdirSync(path.join(fdir, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(fdir, 'server', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(fdir, 'server', 'dist', 'index.js'), "console.error(\"Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'express' imported from /x\"); process.exit(1);\n");
    let fst = await api('POST', '/speech/services/freellmapi/start', {});
    let fopt = (await api('GET', '/speech/options')).json.services?.freellmapi;
    check('FreeLLMAPI that will not start says why, in plain words', fst.status === 400 && /missing \(express\)/.test(fst.json.message) && /missing \(express\)/.test(fopt?.error ?? ''), `${fst.json.message} | ${fopt?.error}`);
    // Its own key file (made outside production) is passed on, so it starts in production with no setup.
    fs.mkdirSync(path.join(fdir, 'server', 'data'), { recursive: true });
    fs.writeFileSync(path.join(fdir, 'server', 'data', '.encryption-key'), `${'ab'.repeat(32)}\n`);
    fs.writeFileSync(path.join(fdir, 'server', 'dist', 'index.js'), `process.argv[2] = process.env.PORT; await import(${JSON.stringify(path.join(root, 'tests/mock-llm.mjs'))});\n`);
    fs.writeFileSync(path.join(fdir, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(fdir, 'server', 'package.json'), '{"type":"module"}');
    // A heading on one line and the reason on the next: both are shown (it used to end at "Failed to start:").
    fs.writeFileSync(path.join(fdir, 'server', 'dist', 'index.js'), "console.error('[server] Failed to start:'); console.error('Error: ENCRYPTION_KEY must be set'); console.error('    at boot (/x/index.js:3:9)'); process.exit(1);\n");
    fst = await api('POST', '/speech/services/freellmapi/start', {});
    check('FreeLLMAPI\'s start error shows the reason from the next line', fst.status === 400 && /Failed to start: Error: ENCRYPTION_KEY must be set/.test(fst.json.message ?? ''), fst.json.message);
    fs.writeFileSync(path.join(fdir, 'server', 'dist', 'index.js'), `(await import('node:fs')).writeFileSync(${JSON.stringify(path.join(fdir, 'env.json'))}, JSON.stringify({ env: process.env.NODE_ENV, key: process.env.ENCRYPTION_KEY })); process.argv[2] = process.env.PORT; await import(${JSON.stringify(path.join(root, 'tests/mock-llm.mjs'))});\n`);
    fst = await api('POST', '/speech/services/freellmapi/start', {});
    fopt = (await api('GET', '/speech/options')).json.services?.freellmapi;
    const fenv = JSON.parse(fs.readFileSync(path.join(fdir, 'env.json'), 'utf8'));
    check('FreeLLMAPI gets its own encryption key, so it starts in production with no setup', fenv.env === 'production' && fenv.key === 'ab'.repeat(32), JSON.stringify(fenv));
    check('FreeLLMAPI starts from Settings and shows as running', fst.status === 200 && fopt?.running === true && fopt.autostart === true, JSON.stringify({ fst: fst.json, fopt }));
    await api('PUT', '/providers/freellmapi', { apiKey: 'freellmapi-test' });
    await api('PATCH', `/bots/${tb}/engine`, { provider: 'freellmapi', model: 'auto' });
    // It stops (as when the phone closes it): the next message starts it again.
    process.kill(-Number(fs.readFileSync(path.join(fdir, 'yakkbot.pid'), 'utf8')), 'SIGTERM');
    await new Promise((r) => setTimeout(r, 800));
    await api('POST', `/bots/${tb}/messages`, { text: 'free models please' });
    trs = await settle(tb, (r) => lastAssistant(r) === 'You said: free models please' || r.slice(-1)[0]?.kind === 'notice', 30000);
    check('a bot set to FreeLLMAPI starts it when it is not running', lastAssistant(trs) === 'You said: free models please', JSON.stringify(trs.slice(-1)).slice(0, 300));
    await api('POST', '/speech/services/freellmapi/stop', {});
    fopt = (await api('GET', '/speech/options')).json.services?.freellmapi;
    check('FreeLLMAPI can be stopped, and then stays off', fopt?.running === false && fopt.autostart === false, JSON.stringify(fopt));
    await api('POST', `/bots/${tb}/messages`, { text: 'again free' });
    trs = await settle(tb, (r) => r.slice(-1)[0]?.kind === 'notice' || !!(lastAssistant(r) === 'You said: again free'), 30000);
    const offNote = trs.filter((x) => x.kind === 'notice').pop()?.body.text ?? '';
    check('switched off, the bot says how to start it instead of a bare connection error', /switched off.*Tap Start/.test(offNote) && !/ECONNREFUSED/.test(offNote), offNote);
    await api('DELETE', '/providers/freellmapi');

    await api('POST', '/phone-models/stop', {});
    await api('DELETE', `/bots/${tb}`);
  }

  // After an update the app must show the new screens: the page is always checked again, assets kept.
  const page = await fetch(`${base}/`);
  const pageHtml = await page.text();
  const asset = /\/assets\/[^"]+\.js/.exec(pageHtml)?.[0];
  const assetRes = asset ? await fetch(`${base}${asset}`) : null;
  check('the web page is always checked for a newer version', page.headers.get('cache-control') === 'no-cache' && (await fetch(`${base}/settings/x`)).headers.get('cache-control') === 'no-cache', page.headers.get('cache-control'));
  check('its hashed files are kept for good', !!assetRes && assetRes.status === 200 && /immutable/.test(assetRes.headers.get('cache-control') ?? ''), `${asset} ${assetRes?.headers.get('cache-control')}`);

  // Voice: several engines; talk mode reads replies with the one chosen in Settings › Voice.
  const sp = (await api('GET', '/speech/options')).json;
  check('voice offers several ways to speak and to listen', sp.tts?.length >= 5 && sp.stt?.length >= 4 && sp.tts.some((t) => t.id === 'free') && sp.settings?.tts === 'device', JSON.stringify(sp).slice(0, 300));
  const saved = (await api('PUT', '/speech/settings', { tts: 'custom', ttsUrl: 'http://127.0.0.1:18882/v1', ttsVoice: 'af_heart' })).json;
  check('a custom voice server can be chosen', saved.settings?.tts === 'custom' && saved.settings.ttsUrl === 'http://127.0.0.1:18882/v1', JSON.stringify(saved.settings));
  const audio = await fetch(`${base}/api/speech/speak`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hello **there**, see https://example.com' }) });
  const said = speechCalls.pop();
  check('a reply is read aloud through it, without markdown or links', audio.status === 200 && (audio.headers.get('content-type') ?? '').includes('audio') && said?.body.input === 'Hello there, see a link' && said.body.voice === 'af_heart', JSON.stringify(said));
  check('a bad voice server address is refused', (await api('PUT', '/speech/settings', { ttsUrl: 'not a url' })).status === 400);
  check('the free voice can be set up from the app', (await api('GET', '/setup/voice')).json.available === true);
  await api('PUT', '/speech/settings', { tts: 'device' });
  const fl = (await api('GET', '/providers')).json.providers.find((p) => p.id === 'freellmapi');
  check('FreeLLMAPI is offered as a provider', !!fl && fl.models.includes('auto') && /^http:\/\/127.0.0.1:(3001|18884)\/v1$/.test(fl.baseUrl), JSON.stringify(fl));
  check('FreeLLMAPI can be set up from the app', (await api('GET', '/setup/freellmapi')).json.available === true);

  // Accounts: GitHub with a token (checked against GitHub first), email needs a real address and app password.
  check('a wrong GitHub token is refused', (await api('POST', '/accounts/github', { token: 'nope' })).status === 400);
  const ghAdd = (await api('POST', '/accounts/github', { token: 'ghp_test' })).json;
  check('GitHub connects with a token', ghAdd.login === 'tester' && ghAdd.accounts?.some((x) => x.kind === 'github' && x.label === 'github.com/tester'), JSON.stringify(ghAdd));
  check('an email without an address is refused', (await api('POST', '/accounts/email', { preset: 'gmail', address: 'nope', password: 'x' })).status === 400);
  const acc = (await api('GET', '/accounts')).json;
  check('accounts lists email providers and app connections', acc.emailPresets?.some((p) => p.id === 'gmail') && typeof acc.composio?.connected === 'boolean', JSON.stringify(acc).slice(0, 200));
  await api('DELETE', `/accounts/${ghAdd.accounts.find((x) => x.kind === 'github').id}`);
  check('an app download link only works with its one-off token', (await fetch(`${base}/apk/nope/app.apk`)).status === 404);

  // The computer's home page and app shelf.
  const ctxInfo = (await api('GET', '/phone-ctx')).json;
  check('on-device context starts at 16K or more', ctxInfo.current >= 16384 && ctxInfo.auto >= 16384, JSON.stringify(ctxInfo));
  check('on-device context can be raised to 32K', (await api('PUT', '/phone-ctx', { ctx: 32768 })).json.current === 32768);
  check('an odd context size is ignored', (await api('PUT', '/phone-ctx', { ctx: 12345 })).json.chosen === 0);

  check('the computer home page needs its token', (await fetch(`${base}/desk/home`)).status === 404);
  const deskT = fs.readFileSync(path.join(home, wire, 'desk.token'), 'utf8').trim();
  const homePage = await (await fetch(`${base}/desk/home?t=${deskT}`)).text();
  check('the computer home page greets the bot', homePage.includes('Welcome back,') && homePage.includes('This is my computer'), homePage.slice(0, 120));
  const deskApps = (await api('GET', '/computer/apps')).json.apps ?? [];
  check('the computer lists its apps', deskApps.length >= 15 && deskApps.some((a) => a.id === 'browser') && deskApps.every((a) => typeof a.installed === 'boolean'), String(deskApps.length));
  check('an unknown app is refused', (await api('POST', '/computer/apps/nope/open', {})).json.ok === false);

  const setup = (await api('GET', '/computer/setup')).json;
  check('the computer page reports where bots work', ['none', 'local', 'orgo'].includes(setup.mode) && setup.maxBots > 0, JSON.stringify(setup));
  check('Orgo setup without a key asks for one', (await api('POST', '/computer/orgo/key', {})).status === 400);
  check('Orgo cannot be chosen before it is set up', (await api('POST', '/computer/mode', { mode: 'orgo' })).status === 400);
  check('switching to no computer works', (await api('POST', '/computer/mode', { mode: 'none' })).json.mode === 'none');
  await api('POST', '/computer/orgo/forget', {});
  const job = (await api('GET', '/setup/engine')).json;
  check('the engine setup job reports its state', job.state === 'idle' && typeof job.available === 'boolean', JSON.stringify(job));
  check('an unknown setup job is refused', (await api('POST', '/setup/rm-rf', {})).status === 404);

  const mcp = await fetch(`${base}/mcp/${bot.id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  check('MCP endpoint refuses a caller without the token', mcp.status === 401);

  server.kill();
  await sleep(400);
}

try {
  await new Promise((r) => fakeBridge.listen(BRIDGE, '127.0.0.1', r));
  start([path.join(root, 'tests/mock-llm.mjs'), String(MOCK)], {});
  await sleep(500);
  await run('openai');
  await run('anthropic');
} catch (e) {
  console.error(e);
  failed++;
} finally {
  cleanup();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
