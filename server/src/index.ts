import { deskApi, deskToken, writeBrowserPolicy } from './deskLocal.js';
import { autostartServices, watchServices } from './services.js';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Server } from 'node:http';
import { env, getAppSettings, startProblem } from './env.js';
import { api } from './routes.js';
import { attachVncRelay } from './vnc.js';
import { initRoutines } from './routines.js';
import { initTriggers } from './triggers.js';
import { initProactive } from './proactive.js';
import { initSubagents } from './agent/subagents.js';
import { initRooms } from './agent/rooms.js';
import { checkinsApi } from './routes-proactive.js';
import { roomsApi } from './routes-rooms.js';
import { enqueue, expireStaleApprovals } from './agent/loop.js';
import { desSelfTest } from './lib/des.js';
import { configApi } from './routes-config.js';
import { startIdleWatcher } from './idle.js';
import { mcpApi } from './mcp.js';
import { initEngines } from './engine.js';
import { initTelegram } from './channels/telegram.js';
import { pairFromEnv } from './device.js';
import { apkRoute } from './apkShare.js';

if (!desSelfTest()) throw new Error('DES self-test failed');
// Refuse to start open to the network with no way to keep strangers out.
const problem = startProblem({ host: env.host, password: env.password, devLogin: env.devLogin, allowOpen: env.allowOpen, platform: env.platform, allowedEmails: env.allowedEmails, composio: !!env.composioKey });
if (problem) { console.error(`[yakkbot] not starting: ${problem}`); process.exit(2); }
initSubagents();
initRooms();
// Approvals wait in memory; whatever was still open when the last process stopped can no longer be answered.
expireStaleApprovals();

const app = new Hono();
// A built app handed to the Android installer (one-off random link, see apkShare.ts).
app.get('/apk/:token/:name', apkRoute);
app.get('/api/health', (c) => c.json({ ok: true, app: 'yakkbot', platform: process.env.YAKK_PLATFORM ?? '', engine: env.engine, computer: env.computerMode }));
// The app's tools for the agent engines (MCP).
app.route('/mcp', mcpApi);
// The home page of the computer on this device (its browser has no sign-in; a token guards it).
app.route('/desk', deskApi);
deskToken();
// Always on the phone: the desktop may be installed while YakkBot runs, and its browser reads this at start.
if (env.computerMode === 'local' || process.env.YAKK_DESKTOP_BIN) writeBrowserPolicy();
app.route('/api/checkins', checkinsApi);
app.route('/api/rooms', roomsApi);
app.route('/api', api);
app.route('/api', configApi);

// Serve the built web app in production.
// YAKK_WEB_DIST: where the built app is (the Android app ships it beside the bundled server).
const webDist = process.env.YAKK_WEB_DIST ? path.resolve(process.env.YAKK_WEB_DIST) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
if (fs.existsSync(webDist)) {
  // Without these headers a browser (the app's WebView included) may keep using an old index.html for
  // hours after an update, and with it the old screens. The page itself is always checked again;
  // the hashed files under /assets never change, so those are kept for good.
  app.use('/*', async (c, next) => {
    await next();
    if (c.req.path.startsWith('/api/') || c.res.headers.has('Cache-Control')) return;
    c.res.headers.set('Cache-Control', c.req.path.startsWith('/assets/') && c.res.status === 200 ? 'public, max-age=31536000, immutable' : 'no-cache');
  });
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), webDist) }));
  app.get('*', (c) => c.html(fs.readFileSync(path.join(webDist, 'index.html'), 'utf8')));
}

const server = serve({ fetch: app.fetch, port: env.port, hostname: env.host }, (info) => {
  console.log(`[yakkbot] ready on http://${env.host === '0.0.0.0' ? 'localhost' : env.host}:${info.port}  (engine: ${env.engine}, computer: ${env.computerMode}, data: ${env.dataDir})`);
  if (env.host !== '127.0.0.1' && env.host !== 'localhost' && !env.password) console.warn('[yakkbot] note: reachable from the network. Sign-in is by Google only, or open (YAKK_ALLOW_OPEN).');
});
attachVncRelay(server as unknown as Server);
// YAKKBOT_NO_SCHEDULER=1 for extra dev/test servers sharing a database copy, so routines and triggers don't fire twice.
if (process.env.YAKKBOT_NO_SCHEDULER !== '1') {
  initRoutines(enqueue);
  void initTriggers(enqueue);
initProactive(enqueue);
} else console.log('[yakkbot] scheduler disabled (YAKKBOT_NO_SCHEDULER=1)');
startIdleWatcher();
// Stopped by Docker, systemd or the Windows app: leave cleanly, so the 'exit' handlers stop the model engine.
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => process.exit(0));
initEngines();
initTelegram();
pairFromEnv();
// Bring back the free voice and FreeLLMAPI if they were set up.
{ const s = getAppSettings(); autostartServices({ voice: s.autostartVoice, freellmapi: s.autostartFreellmapi }); }
// Speed › Load the model when YakkBot starts: the first reply then does not wait for it.
setTimeout(() => { void (async () => {
  const { localSpeed } = await import('./native/speedSettings.js');
  if (!localSpeed().warmStart) return;
  const { phoneModels, defaultModel } = await import('./native/providers.js');
  const { loadOnDevice, withDevice } = await import('./native/llm.js');
  const { phoneCtx } = await import('./native/phoneCtx.js');
  await phoneModels();
  const m = defaultModel('phone');
  if (m) await withDevice(undefined, () => loadOnDevice(m, phoneCtx())).catch((e) => console.log('[yakkbot] could not load the model at start:', e?.message ?? e));
})(); }, Number(process.env.YAKK_WARM_START_DELAY_MS ?? 10_000)).unref();
if (process.env.YAKK_NO_SERVICE_WATCH !== '1') watchServices(() => ({ freellmapi: getAppSettings().autostartFreellmapi }));
