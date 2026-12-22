import { learnInBackground, shouldLearn } from './learn.js';
import crypto from 'node:crypto';
import { db } from '../db.js';
import { env, getAppSettings } from '../env.js';
import { appendRow } from '../store.js';
import { conversationBudget, isContextOverflow, learnOverflow } from './context.js';
import { canSeeImages, hasImages, isImageRefusal, noteRefusedImages, noteSlow, slowAfterMs } from './capabilities.js';
import { CATALOG } from './localModels.js';
import { fastest, secondsFor } from './speed.js';
import { composioTools } from '../composio.js';
import { callAppTool } from '../mcp.js';
import { claimToolRow, noteToolOutcome, requestApproval } from '../agent/loop.js';
import { TOOLS, toolMap } from '../agent/tools.js';
import { ensureHome, memoryBlock } from './home.js';
import { callModel, isThinkingMismatch, LlmError, type Call, type Item, type ToolSpec } from './llm.js';
import { autoCandidates, autoName, defaultModel, defaultProvider, isAuto, isLocalProvider, phoneModels, providerConnected, providerDef } from './providers.js';
import { deviceTools, policyMode, type DeviceResult } from './tools.js';
import { leanSpecs, leanToolNames, MORE_TOOLS } from './leanTools.js';
import { allowedNow, uncensoredOnly } from './uncensored.js';
import { localSpeed, phoneThinks } from './speedSettings.js';

/**
 * YakkBot's own agent loop: model call, tool calls, repeat. It reports progress in the same event
 * vocabulary a Hermes gateway streams (response.output_text.delta, response.output_item.added, ...),
 * so the turn code in agent/loop.ts treats both engines alike.
 */

export interface StreamEvent { type: string; data: any }

db.exec(`CREATE TABLE IF NOT EXISTS native_sessions (
  bot_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  prefix_hash TEXT NOT NULL,
  system TEXT NOT NULL,
  PRIMARY KEY (bot_id, generation)
)`);

const DECLINED = 'The user declined this action. Do not retry it. Find another way, or tell the user what you could not do.';
const SKIPPED = 'Skipped: the user did not approve this (they sent a new message or did not answer in time). Do not retry unless they ask.';

// ---------- history ----------

const botRow = (botId: string) => db.prepare('SELECT * FROM bots WHERE id=?').get(botId) as any;

function loadItems(botId: string, generation: number): Item[] {
  return (db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx ASC').all(botId, generation) as any[]).map((r) => JSON.parse(r.item));
}

function appendItems(botId: string, generation: number, items: Item[]) {
  if (!items.length) return;
  const start = ((db.prepare('SELECT MAX(idx) m FROM llm_items WHERE bot_id=? AND generation=?').get(botId, generation) as any).m ?? -1) + 1;
  const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)');
  db.transaction(() => items.forEach((it, i) => ins.run(botId, generation, start + i, JSON.stringify(it))))();
}

function replaceItems(botId: string, generation: number, items: Item[]) {
  db.transaction(() => {
    db.prepare('DELETE FROM llm_items WHERE bot_id=? AND generation=?').run(botId, generation);
    const ins = db.prepare('INSERT INTO llm_items(bot_id,generation,idx,item) VALUES (?,?,?,?)');
    items.forEach((it, i) => ins.run(botId, generation, i, JSON.stringify(it)));
  })();
}

/** An interrupted turn can leave tool calls without results; every provider rejects that. */
function repair(items: Item[]): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    out.push(it);
    if (it.role !== 'assistant' || !it.calls.length) continue;
    const answered = new Set<string>();
    for (let j = i + 1; j < items.length && items[j].role === 'tool'; j++) answered.add((items[j] as any).id);
    const missing = it.calls.filter((c) => !answered.has(c.id));
    if (!missing.length) continue;
    // Copy the results that exist, then fill the gaps, so they stay next to their calls.
    let j = i + 1;
    for (; j < items.length && items[j].role === 'tool'; j++) out.push(items[j]);
    for (const c of missing) out.push({ role: 'tool', id: c.id, name: c.name, output: 'Interrupted before this finished.', isError: true });
    i = j - 1;
  }
  return out;
}

const size = (items: Item[]) => items.reduce((n, it) => n + (it.role === 'user' ? it.text.length + (it.images?.length ?? 0) * 1500 : it.role === 'assistant' ? it.text.length + JSON.stringify(it.calls).length : it.output.length + (it.image ? 1500 : 0)), 0);

/** Only the newest screenshots are worth their tokens; older ones become a note. */
function pruneImages(items: Item[], keep = 3): { items: Item[]; pruned: boolean } {
  let seen = 0;
  let pruned = false;
  const out = [...items];
  for (let i = out.length - 1; i >= 0; i--) {
    const it = out[i];
    if (it.role === 'tool' && it.image) {
      if (++seen > keep) { out[i] = { ...it, image: undefined, output: `${it.output}\n[older image left out]` }; pruned = true; }
    } else if (it.role === 'user' && it.images?.length) {
      if ((seen += it.images.length) > keep + 2) { out[i] = { role: 'user', text: `${it.text}\n[older image left out]` }; pruned = true; }
    }
  }
  return { items: out, pruned };
}

/**
 * Results of tools from earlier requests are rarely needed word for word again. When the
 * conversation is getting full, send them shortened (the stored history keeps them whole).
 */
function clipOldTools(items: Item[], max = 1500): { items: Item[]; clipped: boolean } {
  let lastUser = -1;
  for (let i = items.length - 1; i >= 0; i--) if (items[i].role === 'user') { lastUser = i; break; }
  let clipped = false;
  const out = items.map((it, i) => {
    if (i >= lastUser || it.role !== 'tool' || it.output.length <= max) return it;
    clipped = true;
    return { ...it, output: `${it.output.slice(0, Math.floor(max * 0.7))}\n…(${it.output.length - max} characters of this older result left out)…\n${it.output.slice(-Math.floor(max * 0.3))}` };
  });
  return { items: out, clipped };
}

/** Longest tool result a model on this device is sent (about 1,700 tokens; the rest is left out). */
const PHONE_TOOL_CHARS = 6000;

/** Tool results over max characters, shortened: the start, and a little of the end. */
export function clipLongTools(items: Item[], max: number): { items: Item[]; clipped: boolean } {
  let clipped = false;
  const out = items.map((it) => {
    if (it.role !== 'tool' || it.output.length <= max) return it;
    clipped = true;
    return { ...it, output: `${it.output.slice(0, Math.floor(max * 0.85))}\n…(${it.output.length - max} characters left out to keep this quick on the phone)…\n${it.output.slice(-Math.floor(max * 0.15))}` };
  });
  return { items: out, clipped };
}

/** The same request with its pictures taken out, and a note in their place for the model. */
function withoutImages(items: Item[], who: string): Item[] {
  const note = `[A picture was here, but ${who} cannot see pictures, so it was left out. Say so if the request depends on it.]`;
  return items.map((it) => {
    if (it.role === 'user' && it.images?.length) return { role: 'user', text: `${it.text}\n${note}` };
    if (it.role === 'tool' && it.image) return { ...it, image: undefined, output: `${it.output}\n${note}` };
    return it;
  });
}

/** What would let this bot look at pictures, in plain words. */
function noVisionAdvice(active: { provider: string; model: string }, auto: string | null): string {
  if (uncensoredOnly()) return 'None of the uncensored models here can see pictures yet, so the picture was left out. In Settings › AI models › On-device models, tap Add picture support on one of the Uncensored models (Qwen3.5 2B Uncensored needs about 360 MB more).';
  if (active.provider === 'phone' || auto === 'auto-local') {
    const vl = CATALOG.find((m) => m.id === 'lfm25-vl-1.6b')!;
    const addable = auto === 'auto-local' || active.provider === 'phone' ? CATALOG.find((m) => m.vision && m.file === active.model) : undefined;
    const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
    return `None of the models on this device can see pictures yet, so the picture was left out. In Settings › AI models › On-device models, ${addable ? `tap Add picture support on ${addable.name} (${gb(addable.visionBytes!)}), or ` : ''}download ${vl.name} (${gb(vl.bytes + vl.visionBytes!)}), a small model made for photos.`;
  }
  const vl = CATALOG.find((m) => m.id === 'lfm25-vl-1.6b')!;
  return `${providerDef(active.provider)?.name ?? active.provider} (${active.model}) cannot see pictures, and no model on this device can either, so the picture was left out. Download ${vl.name} in Settings › AI models › On-device models (a small model made for photos) and it will look at pictures for this bot, or pick a model that can see.`;
}

function transcriptFor(items: Item[]): string {
  return items.map((it) => {
    if (it.role === 'user') return `USER: ${it.text}`;
    if (it.role === 'assistant') return `ASSISTANT: ${it.text}${it.calls.length ? `\n[called ${it.calls.map((c) => `${c.name}(${JSON.stringify(c.args).slice(0, 300)})`).join(', ')}]` : ''}`;
    return `TOOL ${it.name}: ${it.output.slice(0, 1500)}`;
  }).join('\n\n');
}

/**
 * A summary put together without a model, for when the only model allowed is slow (a model on a
 * phone takes minutes to read a long conversation). Keeps the requests, the latest answers, and what
 * the tools did and found, newest first when it has to cut.
 */
export function quickSummary(items: Item[], max: number): string {
  const one = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
  const earlier = items.filter((it) => it.role === 'user' && it.text.startsWith('[The conversation so far was condensed')).map((it) => (it as any).text.replace(/^\[[^\]]*\]\n?/, ''));
  const asks = items.filter((it) => it.role === 'user' && !/^\[(The conversation so far|Carry on)/.test((it as any).text)).map((it) => one((it as any).text.replace(/^\[\d{4}-[^\]]*\]\n?/, ''), 400));
  const said = items.filter((it) => it.role === 'assistant' && it.text.trim()).map((it) => one((it as any).text, 500));
  const done: string[] = [];
  for (const it of items) {
    if (it.role !== 'tool') continue;
    done.push(`${it.name}${it.isError ? ' (failed)' : ''}: ${one(it.output, 220)}`);
  }
  const parts: string[] = [];
  const add = (title: string, list: string[], keep: number) => { if (list.length) parts.push(`${title}\n${list.slice(-keep).map((x) => `- ${x}`).join('\n')}`); };
  if (earlier.length) parts.push(`Earlier summary:\n${one(earlier[earlier.length - 1], 2500)}`);
  add('What the user asked:', asks, 12);
  add('What the agent did and found (tool results, oldest first):', done, 15);
  add('What the agent said last:', said, 4);
  let out = parts.join('\n\n');
  if (out.length > max) out = `…${out.slice(-max)}`;
  return out || '(nothing to summarise)';
}

/** A request for bulk work: all or thousands of emails, messages, files or photos. */
export function isBigJob(text: string): boolean {
  const t = text.toLowerCase();
  const many = /\b(all|every|each|entire|whole|thousands?|hundreds?|\d{1,3}(,\d{3})+|\d{3,}|\d+\s?k)\b/.test(t);
  const things = /\b(e-?mails?|inbox|spam|messages|texts|files|photos|pictures|folder|contacts|notifications|repos?|pages)\b/.test(t);
  return many && things;
}

// ---------- tools ----------

interface Toolbox { specs: ToolSpec[]; device: Map<string, ReturnType<typeof deviceTools>[number]> }

async function toolbox(userId: string): Promise<Toolbox> {
  const device = deviceTools();
  // x_search needs an xAI key; the rest of the app's tools always work.
  const app = TOOLS.filter((t) => (t.name === 'x_search' ? !!env.xaiKey : t.name.includes('event') || t.name === 'request_app_connection' ? !!env.composioKey : true));
  const apps = (await composioTools(userId))
    .filter((t: any) => t?.type === 'function' && typeof t.name === 'string' && !toolMap.has(t.name))
    .map((t: any): ToolSpec => ({ name: t.name, description: String(t.description ?? ''), parameters: t.parameters ?? { type: 'object', properties: {} } }));
  const specs: ToolSpec[] = [
    ...device.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    ...app.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    ...apps,
  ].sort((a, b) => a.name.localeCompare(b.name));
  return { specs, device: new Map(device.map((t) => [t.name, t])) };
}

async function runDeviceTool(box: Toolbox, who: { userId: string; botId: string; small?: boolean }, call: Call, signal: AbortSignal): Promise<DeviceResult> {
  const tool = box.device.get(call.name)!;
  const rowSeq = await claimToolRow(who.botId, call.name);
  try {
    if (call.args?.__invalid_json !== undefined) throw new Error('The arguments were not valid JSON. Send them again.');
    const gate = tool.gate?.(call.args) ?? null;
    if (gate) {
      const mode = policyMode(who.userId, gate.key) ?? 'needs_approval';
      if (mode === 'blocked') {
        noteToolOutcome(who.botId, rowSeq, { status: 'denied', summary: 'Not allowed' });
        return { output: DECLINED, isError: true };
      }
      if (mode !== 'always_allow' || gate.noAlways) {
        const answer = await requestApproval(who, gate, call.args, rowSeq);
        if (answer !== 'allow') return { output: answer === 'deny' ? DECLINED : SKIPPED, isError: true };
      }
    }
    const r = await tool.impl(call.args ?? {}, { userId: who.userId, botId: who.botId, small: who.small, signal });
    noteToolOutcome(who.botId, rowSeq, { status: r.isError ? 'error' : 'done', summary: r.summary ?? (r.isError ? r.output.split('\n').pop()?.slice(0, 120) : undefined) });
    return r;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    noteToolOutcome(who.botId, rowSeq, { status: 'error', summary: msg.slice(0, 200) });
    return { output: `Tool error: ${msg}`, isError: true };
  }
}

// ---------- the model for a bot ----------

export interface ModelPick { provider: string; model: string }

/**
 * The provider and model a bot runs on: exactly the one picked for it, or the Settings default when
 * it has none. It never moves to another provider on its own; when the pick cannot run, the turn
 * says why instead.
 */
export async function modelFor(bot: any): Promise<ModelPick> {
  return (await modelPlan(bot)).primary;
}

/**
 * The model for this turn and the ones to try, in order, if it fails. A bot set to one model gets
 * the backup from Settings (if any). A bot set to Auto gets the rest of the models Auto may use; for
 * "local models only" that never includes a cloud provider, the backup included.
 */
export async function modelPlan(bot: any): Promise<{ primary: ModelPick; fallbacks: ModelPick[]; auto: string | null }> {
  const choice: string | null = bot.provider || defaultProvider();
  if (isAuto(choice)) {
    const list = await autoCandidates(choice, bot.provider === choice ? bot.model : null);
    if (!list.length) {
      if (uncensoredOnly()) {
        throw new LlmError(`Uncensored models only is on, and ${choice === 'auto-local' ? 'no uncensored model is downloaded to this device' : 'no uncensored model is set up'}. Download one in Settings › AI models › On-device models (the ones marked Uncensored), mark a model you have as uncensored there, or turn the option off in Settings › AI models.`);
      }
      throw new LlmError(choice === 'auto-local'
        ? 'Auto (local models only) found no model on this device. Download one in Settings › AI models › On this device. It will not use a cloud model.'
        : 'Auto found no model that is set up. Download a model to this device or add an API key in Settings › AI models.');
    }
    const b = backupModel(list[0]);
    const fallbacks = list.slice(1);
    if (b && !fallbacks.some((f) => f.provider === b.provider && f.model === b.model) && (choice === 'auto-all' || isLocalProvider(b.provider))) fallbacks.push(b);
    return { primary: list[0], fallbacks, auto: choice };
  }
  const primary = await pinnedModel(bot, choice);
  // Uncensored models only: a bot set to another model says so (its setting stays as it is).
  if (!allowedNow(primary.provider, primary.model)) {
    throw new LlmError(`${bot.name} is set to ${modelName(primary)}, which is not an uncensored model, and Uncensored models only is on. Pick an uncensored model or Auto in ${bot.name}'s Engine panel, mark ${primary.model} as uncensored in Settings › AI models, or turn the option off there. ${bot.name}'s setting was not changed.`);
  }
  const b = backupModel(primary);
  return { primary, fallbacks: b ? [b] : [], auto: null };
}

async function pinnedModel(bot: any, provider: string | null): Promise<ModelPick> {
  if (!provider) throw new LlmError('No model is set up yet. Open Settings › AI models to download a model to this device or add an API key.');
  const def = providerDef(provider);
  if (!def) throw new LlmError(`This bot is set to "${provider}", which this version of YakkBot does not know. Pick a model in its Engine panel.`);
  let model = (bot.provider === provider && bot.model) || defaultModel(provider);
  if (!model && provider === 'phone') { await phoneModels(); model = defaultModel(provider); }
  if (!model) {
    throw new LlmError(provider === 'phone'
      ? 'No model is downloaded to this device yet. Open Settings › AI models › On this device to download one.'
      : `Pick a model for ${def.name} in this bot's Engine panel.`);
  }
  if (provider !== 'phone' && !providerConnected(provider)) {
    throw new LlmError(`${def.name} is not set up on this device yet (${def.keyless || provider === 'custom' ? 'no address' : 'no API key'}). This bot stays on ${def.name}: set it up in Settings › AI models, or pick another model in the bot's Engine panel.`);
  }
  return { provider, model };
}

/** The backup model from Settings, if one was chosen. Off unless the user picks one. */
export function backupModel(primary: ModelPick): ModelPick | null {
  const s = getAppSettings();
  if (!s.backupProvider || !providerDef(s.backupProvider)) return null;
  const model = s.backupModel || defaultModel(s.backupProvider);
  if (!model || (s.backupProvider === primary.provider && model === primary.model)) return null;
  // Uncensored models only: a backup that is not one is not used.
  if (!allowedNow(s.backupProvider, model)) return null;
  return { provider: s.backupProvider, model };
}

const modelName = (m: ModelPick) => `${providerDef(m.provider)?.name ?? m.provider} (${m.model})`;

function stamp(): string {
  const d = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `[${d.toLocaleString('en-CA', { hour12: false }).replace(',', '')} ${tz}]`;
}

// ---------- the turn ----------

export interface NativeTurn {
  botId: string;
  userId: string;
  input: string;
  /** Photos the user sent with this message. */
  images?: { mime: string; data: string }[];
  /**
   * Builds the system prompt around the conversation's memory snapshot. Called once per turn, and once
   * more with lean set for the short prompt a model on this device gets (Speed › Short prompt).
   */
  system: (memory: string, lean?: boolean) => Promise<string>;
  signal: AbortSignal;
  /** A tool ended the turn (asked the user, stayed silent). */
  ended: () => boolean;
}

export async function* nativeTurn(t: NativeTurn): AsyncGenerator<StreamEvent> {
  const bot = botRow(t.botId);
  const gen: number = bot.generation;
  const plan = await modelPlan(bot);
  const primary = plan.primary;
  const fallbacks = [...plan.fallbacks];
  // The model this turn runs on. It changes only to a fallback (Auto's next pick, or the backup
  // chosen in Settings), and only for this turn: the bot's own setting is never changed.
  let active: ModelPick = primary;
  const home = ensureHome(t.botId);
  const box = await toolbox(t.userId);

  // Memory is read once per conversation and then held still: notes saved along the way are already
  // in the conversation, and a prompt that does not change stays cached. The rest of the system
  // prompt only changes when something real does (an edited persona, a new routine, a connected app);
  // then the new text is used and Claude's earlier thinking blocks, bound to the old one, are dropped.
  const session = db.prepare('SELECT * FROM native_sessions WHERE bot_id=? AND generation=?').get(t.botId, gen) as any;
  const memory: string = session?.system ?? memoryBlock(home);
  const system = await t.system(memory);
  const prefixHash = crypto.createHash('sha256').update(system).update(JSON.stringify(box.specs)).digest('hex');
  let keepThinking = !session || session.prefix_hash === prefixHash;
  if (!session || session.prefix_hash !== prefixHash) {
    db.prepare('INSERT OR REPLACE INTO native_sessions(bot_id,generation,prefix_hash,system) VALUES (?,?,?,?)').run(t.botId, gen, prefixHash, memory);
  }

  const saved = loadItems(t.botId, gen);
  let items = repair(saved);
  if (items.length !== saved.length) { replaceItems(t.botId, gen, items); keepThinking = false; }

  // A model on this device gets a short prompt and only the tools this message needs (see leanTools.ts),
  // unless Speed › Short prompt is off or it asked for every tool (more_tools).
  const speed = localSpeed();
  let leanSystem: string | null = null;
  let allTools = false;
  const toolNames = box.specs.map((s) => s.name);

  const promptChars = system.length + JSON.stringify(box.specs).length;
  const budget = () => conversationBudget(active.provider, active.model, promptChars);
  /**
   * What is sent: older tool results shortened once the conversation is getting full. A model on this
   * device also gets long tool results (a whole web page) shortened: it reads a few hundred tokens a
   * second, and the start of a page holds most of what it needs.
   */
  const prepare = (list: Item[]) => {
    const r = size(list) > budget() * 0.6 ? clipOldTools(list) : { items: list, clipped: false };
    if (active.provider !== 'phone') return r;
    const c = clipLongTools(r.items, PHONE_TOOL_CHARS);
    return { items: c.items, clipped: r.clipped || c.clipped };
  };

  /** The model failed before it wrote anything: carry on with the next one allowed, if there is one. */
  const switchToBackup = (e: unknown, needsImages = false): boolean => {
    if (t.signal.aborted || !fallbacks.length || isThinkingMismatch(e) || isContextOverflow(e)) return false;
    // With a picture to look at, the next model that can see one goes first.
    const seeing = needsImages ? fallbacks.findIndex((f) => canSeeImages(f.provider, f.model) !== false) : -1;
    const next = fallbacks.splice(Math.max(0, seeing), 1)[0];
    const why = String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 160);
    const text = plan.auto
      ? `${modelName(active)} did not answer (${why}). ${autoName(plan.auto)} tried ${modelName(next)} for this reply. ${bot.name} stays on ${autoName(plan.auto)}.`
      : `${modelName(active)} did not answer (${why}). Used your backup, ${modelName(next)}, for this reply. ${bot.name} stays set to ${modelName(primary)}.`;
    appendRow(t.botId, 'notice', { type: 'notice', text, tone: 'info' } as any);
    active = next;
    keepThinking = false;
    return true;
  };

  /**
   * Fold the conversation into a summary the bot can carry on from. A generator: it reports how it is
   * getting on while it works, so a long summary never looks stuck.
   *
   * Who writes the summary matters. A model on this phone reads a long conversation slowly (a big
   * one can take many minutes), so with nothing faster allowed the summary is put together right here
   * from the conversation itself: what was asked, what was said and what the tools found. Instant.
   * Under Auto: everything, the quickest model it may use writes it instead.
   */
  async function* condense(list: Item[], midTurn: boolean): AsyncGenerator<StreamEvent, Item[]> {
    const chars = Math.min(env.contextChars, budget());
    const writer = summaryWriter(Math.ceil(Math.min(size(list), chars) / 3));
    let text = '';
    if (writer) {
      const ctrl = new AbortController();
      const stop = () => ctrl.abort();
      t.signal.addEventListener('abort', stop, { once: true });
      // Never let a summary hold the bot up for long: past this, use the quick one.
      const limitMs = writer.provider === 'phone' ? 120_000 : 180_000;
      const timer = setTimeout(() => ctrl.abort(), limitMs);
      let written = 0;
      const ask = (n: number) => callModel({
        provider: writer.provider, model: writer.model, effort: 'low', signal: ctrl.signal, keepThinking: false, tools: [],
        maxTokens: 1500, noThinking: true,
        system: 'You condense a long working conversation between a user and an AI agent so the agent can continue from your summary alone. Keep: what the user asked for and prefers, decisions made, facts found, file paths, commands that worked, what is finished, what is still open. Be specific and brief; do not address anyone.',
        items: [{ role: 'user', text: transcriptFor(list).slice(-n) }],
        onDelta: (d) => { if (d.type === 'text') written += d.text.length; },
      });
      const job = ask(chars).catch((e) => (isContextOverflow(e) && !ctrl.signal.aborted ? ask(Math.floor(chars / 2)) : Promise.reject(e)));
      let settled = false;
      let result: string | null = null;
      job.then((r) => { result = r.text.trim(); }, () => { result = null; }).finally(() => { settled = true; });
      const began = Date.now();
      for (let tick = 1; !settled; tick++) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!settled && tick % 5 === 0) {
          const secs = Math.round((Date.now() - began) / 1000);
          yield { type: 'hermes.status', data: { text: `Condensing the conversation so far (${secs}s${written ? `, ${Math.round(written / 5)} words written` : ', reading it'}, ${modelName(writer)})` } };
        }
      }
      clearTimeout(timer);
      t.signal.removeEventListener('abort', stop);
      if (t.signal.aborted) throw new Error('interrupted');
      text = result ?? '';
    }
    if (!text) text = quickSummary(list, Math.max(2000, Math.min(8000, Math.floor(budget() * 0.5))));
    const out: Item[] = [
      { role: 'user', text: `[The conversation so far was condensed to save space. Summary:]\n${text}` },
      { role: 'assistant', text: 'Understood. Continuing from there.', calls: [] },
    ];
    if (midTurn) out.push({ role: 'user', text: `[Carry on from where you left off. The request you are working on:]\n${t.input}` });
    replaceItems(t.botId, gen, out);
    keepThinking = false;
    return out;
  }

  /** The model that writes a summary, or null to put one together here without a model. */
  function summaryWriter(readTokens: number): ModelPick | null {
    const options = [active, ...fallbacks].filter((m) => m.provider !== 'phone');
    // A model on this phone, unless it is quick enough for this much reading (under half a minute).
    if (active.provider === 'phone') {
      const quick = plan.auto === 'auto-all' ? fastest(options, readTokens) : undefined;
      if (quick) return quick;
      return secondsFor('phone', active.model, readTokens, 400) < 30 ? active : null;
    }
    return active;
  }

  // Too long to keep sending: fold everything so far into a summary and carry on from that.
  // Each model holds its own amount (free and on-device models far less than big cloud ones).
  if (size(prepare(items).items) > budget() && items.length > 4) {
    yield { type: 'hermes.status', data: { text: 'Condensing the conversation so far' } };
    items = yield* condense(items, false);
  }

  const userItem: Item = { role: 'user', text: `${stamp()}\n${t.input}`, ...(t.images?.length ? { images: t.images } : {}) };
  appendItems(t.botId, gen, [userItem]);
  items.push(userItem);

  /**
   * Auto: everything, and a big job on a model on this phone (thousands of emails, a very long
   * conversation, a long run of tool calls): hand it to the fastest model Auto may use. Quick turns
   * stay on the phone. The bot's own setting does not change.
   */
  const bigJobMove = (why: string): boolean => {
    if (plan.auto !== 'auto-all' || active.provider !== 'phone') return false;
    const readTokens = Math.ceil(Math.max(size(items), 20_000) / 3);
    const pick = fastest(fallbacks.filter((f) => f.provider !== 'phone'), readTokens);
    if (!pick || secondsFor(pick.provider, pick.model, readTokens) >= secondsFor(active.provider, active.model, readTokens)) return false;
    fallbacks.splice(fallbacks.indexOf(pick), 1);
    fallbacks.push(active);
    appendRow(t.botId, 'notice', { type: 'notice', text: `${why}, so ${autoName(plan.auto)} is using ${modelName(pick)}, which is faster than the model on this phone. ${bot.name} stays on ${autoName(plan.auto)}.`, tone: 'info' } as any);
    active = pick;
    keepThinking = false;
    return true;
  };
  if (isBigJob(t.input)) bigJobMove('This is a big job');
  else if (size(items) > 60_000) bigJobMove('This conversation is long');

  let overflows = 0;
  let imageRetries = 0;
  let toldNoVision = false;
  let triedHelper = false;
  for (let step = 0; step < env.maxSteps; step++) {
    if (t.signal.aborted) throw new Error('interrupted');
    if (step === 8) bigJobMove('This is taking many steps');
    const queue: StreamEvent[] = [];
    let wake: (() => void) | null = null;
    const emit = (e: StreamEvent) => { queue.push(e); wake?.(); };
    let streamed = '';

    const prepared = prepare(items);
    const pruned = pruneImages(prepared.items);
    let sending = pruned.items;
    let stripped = false;
    // A picture to look at, and a model that cannot see: Auto moves to one of its models that can.
    // Otherwise the picture is left out (the model is told), and the user hears once what would help.
    // Only pictures from this turn steer Auto; older ones are just left out for a model that cannot see.
    const turnFrom = Math.max(0, items.indexOf(userItem));
    const freshImages = hasImages(sending.slice(turnFrom));
    if (!freshImages && hasImages(sending) && canSeeImages(active.provider, active.model) === false) {
      sending = withoutImages(sending, modelName(active));
      stripped = true;
    } else if (freshImages && canSeeImages(active.provider, active.model) === false) {
      const sure = plan.auto ? fallbacks.findIndex((f) => canSeeImages(f.provider, f.model) === true) : -1;
      const i = sure >= 0 ? sure : plan.auto ? fallbacks.findIndex((f) => canSeeImages(f.provider, f.model) === null) : -1;
      if (i >= 0) {
        const next = fallbacks.splice(i, 1)[0];
        fallbacks.push(active);
        appendRow(t.botId, 'notice', { type: 'notice', text: `${autoName(plan.auto!)} switched to ${modelName(next)} to look at the picture.`, tone: 'info' } as any);
        active = next;
        keepThinking = false;
        continue;
      }
      // Not on Auto: a model on this device that can see takes this one picture; the bot's setting stays.
      if (!plan.auto && !triedHelper) {
        triedHelper = true;
        const helper = (await phoneModels()).find((f) => canSeeImages('phone', f) === true && !(active.provider === 'phone' && active.model === f) && allowedNow('phone', f));
        if (helper) {
          const pick = { provider: 'phone', model: helper };
          appendRow(t.botId, 'notice', { type: 'notice', text: `${modelName(active)} cannot see pictures, so ${modelName(pick)} looked at this one. ${bot.name} stays set to ${modelName(primary)}.`, tone: 'info' } as any);
          fallbacks.push(active);
          active = pick;
          keepThinking = false;
          continue;
        }
      }
      sending = withoutImages(sending, modelName(active));
      stripped = true;
      if (!toldNoVision) {
        toldNoVision = true;
        appendRow(t.botId, 'notice', { type: 'notice', text: noVisionAdvice(active, plan.auto), tone: 'info' } as any);
      }
    }
    const { provider, model } = active;
    const names = provider === 'phone' && speed.shortPrompt && !allTools ? leanToolNames(t.input, items, toolNames) : null;
    if (names && leanSystem === null) leanSystem = await t.system(memory, true);
    const sendSystem = names ? leanSystem! : system;
    const sendTools = names ? leanSpecs(box.specs, names) : box.specs;

    // Auto, with somewhere else to go: a model that has not started answering in time is too slow.
    const stepCtrl = new AbortController();
    const stopStep = () => stepCtrl.abort();
    t.signal.addEventListener('abort', stopStep, { once: true });
    let tooSlow = false;
    const slowMs = slowAfterMs(provider);
    let slowTimer: NodeJS.Timeout | null = plan.auto && fallbacks.length ? setTimeout(() => { tooSlow = true; stepCtrl.abort(); }, slowMs) : null;
    const started = () => { if (slowTimer) { clearTimeout(slowTimer); slowTimer = null; } };

    const request = (thinking: boolean) => callModel({
      provider, model, system: sendSystem, items: sending, tools: sendTools, effort: bot.effort ?? 'medium', signal: stepCtrl.signal,
      keepThinking: thinking && !pruned.pruned && !prepared.clipped && !stripped,
      // A thinking model on this device thinks only when asked to (Speed › Think first).
      noThinking: provider === 'phone' && !phoneThinks(bot.effort, speed),
      onDelta: (d) => {
        started();
        if (d.type === 'text') { streamed += d.text; emit({ type: 'response.output_text.delta', data: { delta: d.text } }); }
        else if (d.type === 'reasoning') emit({ type: 'response.reasoning_summary_text.delta', data: { delta: d.text } });
        else emit({ type: 'response.output_item.added', data: { item: { type: 'reasoning' } } });
      },
    });

    let done = false;
    let failure: unknown = null;
    let reply: Awaited<ReturnType<typeof callModel>> | null = null;
    const pending = request(keepThinking)
      .catch((e) => {
        // Thinking blocks that no longer fit the conversation: send it again without them.
        if (!isThinkingMismatch(e) || streamed) throw e;
        keepThinking = false;
        return request(false);
      })
      .then((r) => { reply = r; }, (e) => { failure = e; })
      .finally(() => { done = true; wake?.(); });

    while (!done || queue.length) {
      if (!queue.length) await new Promise<void>((r) => { wake = r; });
      wake = null;
      while (queue.length) yield queue.shift()!;
    }
    await pending;
    started();
    t.signal.removeEventListener('abort', stopStep);
    if (failure) {
      if (t.signal.aborted || streamed) throw failure;
      // Too slow: remember it for a while (Auto tries it last) and carry on with the next model.
      if (tooSlow) {
        noteSlow(provider, model);
        if (switchToBackup(new LlmError(`nothing after ${Math.round(slowMs / 1000)} seconds`), hasImages(sending))) continue;
        throw new LlmError(`${modelName(active)} did not start answering within ${Math.round(slowMs / 1000)} seconds.`);
      }
      // It cannot take pictures after all: remember that and look again (another model, or leave them out).
      if (hasImages(sending) && isImageRefusal(failure) && ++imageRetries <= 3) {
        noteRefusedImages(provider, model);
        continue;
      }
      // Too long for this model: remember its size, condense, and send it again.
      if (isContextOverflow(failure)) {
        if (++overflows > 2) throw new LlmError(`${modelName(active)} could not fit this conversation even after condensing it. Pick a model that holds more for this bot, or start a new chat.`);
        learnOverflow(provider, model, failure as LlmError, size(pruned.items), promptChars);
        yield { type: 'hermes.status', data: { text: 'Condensing the conversation to fit the model' } };
        items = yield* condense(items, true);
        continue;
      }
      if (switchToBackup(failure, hasImages(sending))) continue;
      throw failure;
    }
    const r = reply!;

    const assistant: Item = { role: 'assistant', text: r.text, calls: r.calls, ...(r.raw ? { raw: r.raw, model } : {}) };
    if (r.text.trim() || r.calls.length) {
      appendItems(t.botId, gen, [assistant]);
      items.push(assistant);
    }
    // Close the text written so far as a message of its own.
    yield { type: 'response.output_item.done', data: { item: { type: 'message', content: [{ text: r.text }] } } };

    if (r.stop === 'refusal') throw new LlmError(r.note ? `The model declined this request: ${r.note}` : 'The model declined this request.');
    if (r.stop === 'length') throw new LlmError('The reply was cut off at the length limit. Ask me to continue.');
    if (!r.calls.length) {
      // Look back over this piece of work and keep what helps next time (in the background).
      const userTurns = items.filter((it) => it.role === 'user' && !it.text.startsWith('[The conversation so far')).length;
      if (shouldLearn({ userText: t.input, toolRounds: step, userTurns })) {
        learnInBackground({ userId: t.userId, botId: t.botId, provider: active.provider, model: active.model, turn: items.slice(Math.max(0, items.indexOf(userItem) - 2)) });
      }
      return;
    }

    for (const call of r.calls) {
      if (t.signal.aborted) throw new Error('interrupted');
      // The short prompt's way back to every tool: nothing to show, just send them all from now on.
      if (call.name === MORE_TOOLS.name && !box.device.has(call.name)) {
        allTools = true;
        const toolItem: Item = { role: 'tool', id: call.id, name: call.name, output: 'Every tool is available now. Carry on with the request.' };
        appendItems(t.botId, gen, [toolItem]);
        items.push(toolItem);
        continue;
      }
      yield { type: 'response.output_item.added', data: { item: { type: 'function_call', name: call.name, call_id: call.id, arguments: call.args } } };
      let result: DeviceResult;
      if (box.device.has(call.name)) result = await runDeviceTool(box, { userId: t.userId, botId: t.botId, small: active.provider === 'phone' }, call, t.signal);
      else {
        const res = await callAppTool(t.botId, call.name, call.args ?? {});
        result = { output: res.content.map((c) => c.text).join('\n'), isError: !!res.isError };
      }
      const toolItem: Item = { role: 'tool', id: call.id, name: call.name, output: result.output, ...(result.isError ? { isError: true } : {}), ...(result.image ? { image: result.image } : {}) };
      appendItems(t.botId, gen, [toolItem]);
      items.push(toolItem);
      yield { type: 'response.output_item.done', data: { item: { type: 'function_call_output', call_id: call.id, output: result.isError ? JSON.stringify({ error: result.output.slice(0, 300) }) : result.output.slice(0, 2000) } } };
    }
    if (t.ended()) return;
  }
  throw new LlmError(`Stopped after ${env.maxSteps} steps without finishing. Say "continue" to keep going.`);
}
