import { engineArgs, localSpeed } from './speedSettings.js';
import { ensureFreellmapi, FREELLMAPI_PORT } from '../services.js';
import { noteSpeed } from './speed.js';
import { startsThinking, thinkSplitter } from './thinkSplit.js';
import { bumpPhoneCtx, phoneCtx } from './phoneCtx.js';
import Anthropic from '@anthropic-ai/sdk';
import http from 'node:http';
import { Readable } from 'node:stream';
import { providerBaseUrl, providerDef, providerKey } from './providers.js';
import { bridge, appEngine } from '../device.js';
import { env } from '../env.js';
import { useModel } from './localModels.js';
import { noteGpuFailed, noteProcessorSpeed, processorFor, type Processor } from './processor.js';

/**
 * One model call, streamed. The conversation is kept in a provider-neutral form (Item) and turned
 * into the provider's own messages here, so a bot can change model mid-conversation.
 */

export interface Image { mime: string; data: string }
export interface Call { id: string; name: string; args: any }

export type Item =
  | { role: 'user'; text: string; images?: Image[] }
  | {
      role: 'assistant'; text: string; calls: Call[];
      /** Anthropic only: the response's content blocks exactly as returned (thinking blocks must be replayed unchanged). */
      raw?: any[];
      /** Model that produced `raw`; another model gets the plain form. */
      model?: string;
    }
  | { role: 'tool'; id: string; name: string; output: string; isError?: boolean; image?: Image };

export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }

export type Delta =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'reasoning-start' };

export interface Reply {
  text: string;
  calls: Call[];
  raw?: any[];
  stop: 'end' | 'tools' | 'length' | 'refusal';
  note?: string;
  usage?: { input?: number; output?: number; cacheRead?: number };
  /** Tokens a second it read and wrote, where the server reports them (llama.cpp does). */
  speed?: { read?: number; write?: number };
}

export interface LlmRequest {
  provider: string;
  model: string;
  system: string;
  items: Item[];
  tools: ToolSpec[];
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  signal: AbortSignal;
  /** Replay Anthropic thinking blocks (only valid while system, tools and earlier messages are unchanged). */
  keepThinking: boolean;
  onDelta: (d: Delta) => void;
  /** Most the reply may write (default: the model's own limit). */
  maxTokens?: number;
  /** Answer straight away, without a thinking pass (summaries and other quick side jobs). */
  noThinking?: boolean;
  /** This call is the speed test. */
  speedTest?: boolean;
  /** A model on this device: run it on this processor (the speed test tries both). */
  processor?: Processor;
}

export class LlmError extends Error {
  constructor(message: string, public status?: number, public retryable = false) { super(message); }
}

// ---------- Anthropic ----------

/** Claude 4.6 and later: adaptive thinking and the effort setting. Older models take neither in this form. */
const adaptive = (model: string) => /claude-(fable|mythos)-|claude-(opus|sonnet|haiku)-(4-[6-9]|[5-9])/.test(model);
/** Models where a safety decline can be re-run on a fallback model inside the same request. */
const hasFallbacks = (model: string) => /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/.test(model);

function anthropicMessages(items: Item[], model: string, keepThinking: boolean): any[] {
  const out: any[] = [];
  const push = (role: 'user' | 'assistant', blocks: any[]) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const it of items) {
    if (it.role === 'user') {
      push('user', [
        ...(it.images ?? []).map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } })),
        { type: 'text', text: it.text || '(empty)' },
      ]);
    } else if (it.role === 'assistant') {
      if (it.raw && it.model === model) {
        const blocks = keepThinking ? it.raw : it.raw.filter((b) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking');
        if (blocks.length) { out.push({ role: 'assistant', content: blocks }); continue; }
      }
      const blocks: any[] = [];
      if (it.text.trim()) blocks.push({ type: 'text', text: it.text });
      for (const c of it.calls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    } else {
      const content: any[] = [{ type: 'text', text: it.output || '(no output)' }];
      if (it.image) content.push({ type: 'image', source: { type: 'base64', media_type: it.image.mime, data: it.image.data } });
      // All results of one assistant turn go back in a single user message.
      push('user', [{ type: 'tool_result', tool_use_id: it.id, content, ...(it.isError ? { is_error: true } : {}) }]);
    }
  }
  return out;
}

const clients = new Map<string, Anthropic>();
function anthropicClient(provider: string): Anthropic {
  const key = providerKey(provider);
  const base = providerBaseUrl(provider);
  const id = `${key}|${base}`;
  let c = clients.get(id);
  if (!c) {
    c = new Anthropic({ apiKey: key, ...(base ? { baseURL: base } : {}), maxRetries: 3 });
    clients.set(id, c);
  }
  return c;
}

async function callAnthropic(req: LlmRequest): Promise<Reply> {
  const client = anthropicClient(req.provider);
  const firstParty = !providerBaseUrl(req.provider);
  const fallbacks = firstParty && hasFallbacks(req.model) && process.env.ANTHROPIC_FALLBACKS !== '0';
  const params: any = {
    model: req.model,
    max_tokens: Math.min(32000, req.maxTokens ?? 32000),
    // The system prompt is frozen for the conversation, so it and the growing history stay cached.
    system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
    cache_control: { type: 'ephemeral' },
    messages: anthropicMessages(req.items, req.model, req.keepThinking),
    ...(req.tools.length ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
    ...(adaptive(req.model) && !req.noThinking ? { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: req.effort } } : {}),
    // A request the safety system declines is re-run on a fallback model in the same call.
    ...(fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
  };
  try {
    const stream: any = fallbacks ? (client.beta.messages as any).stream(params, { signal: req.signal }) : (client.messages as any).stream(params, { signal: req.signal });
    for await (const ev of stream as AsyncIterable<any>) {
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') req.onDelta({ type: 'reasoning-start' });
      else if (ev.type === 'content_block_delta') {
        if (ev.delta?.type === 'text_delta') req.onDelta({ type: 'text', text: ev.delta.text });
        else if (ev.delta?.type === 'thinking_delta') req.onDelta({ type: 'reasoning', text: ev.delta.thinking });
      }
    }
    const msg: any = await stream.finalMessage();
    const blocks: any[] = msg.content ?? [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const calls: Call[] = blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, args: b.input ?? {} }));
    const usage = { input: msg.usage?.input_tokens, output: msg.usage?.output_tokens, cacheRead: msg.usage?.cache_read_input_tokens };
    if (msg.stop_reason === 'refusal') {
      return { text, calls: [], stop: 'refusal', note: msg.stop_details?.explanation ?? undefined, usage };
    }
    if (msg.stop_reason === 'max_tokens') return { text, calls: [], stop: 'length', usage };
    // Fallback blocks and anything else the API returned are replayed as they came.
    return { text, calls, raw: blocks, stop: calls.length ? 'tools' : 'end', usage };
  } catch (e: any) {
    if (req.signal.aborted) throw e;
    if (e instanceof Anthropic.AuthenticationError) throw new LlmError('Anthropic did not accept the API key. Check it in Settings.', 401);
    if (e instanceof Anthropic.RateLimitError) throw new LlmError('Anthropic is rate limiting this key. Try again in a moment.', 429, true);
    if (e instanceof Anthropic.APIError) throw new LlmError(String(e.message).slice(0, 400), e.status, (e.status ?? 0) >= 500);
    throw e;
  }
}

/** A replayed thinking block no longer fits the conversation (history, system or tools changed since). */
export const isThinkingMismatch = (e: unknown) => e instanceof LlmError && e.status === 400 && /signature|thinking/i.test(e.message);

// ---------- OpenAI-compatible chat completions ----------

function openaiMessages(system: string, items: Item[]): any[] {
  const out: any[] = [{ role: 'system', content: system }];
  for (const it of items) {
    if (it.role === 'user') {
      out.push(it.images?.length
        ? { role: 'user', content: [{ type: 'text', text: it.text || '(empty)' }, ...it.images.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } }))] }
        : { role: 'user', content: it.text || '(empty)' });
    } else if (it.role === 'assistant') {
      if (!it.text.trim() && !it.calls.length) continue;
      out.push({
        role: 'assistant',
        content: it.text || null,
        ...(it.calls.length ? { tool_calls: it.calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) } : {}),
      });
    } else {
      out.push({ role: 'tool', tool_call_id: it.id, content: it.output || '(no output)' });
      // Tool messages carry text only; a screenshot follows as a user message.
      if (it.image) out.push({ role: 'user', content: [{ type: 'text', text: `[image returned by ${it.name}]` }, { type: 'image_url', image_url: { url: `data:${it.image.mime};base64,${it.image.data}` } }] });
    }
  }
  return out;
}

async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body as any as AsyncIterable<Uint8Array>) {
    buf = (buf + dec.decode(chunk, { stream: true })).replace(/\r\n/g, '\n');
    let end: number;
    while ((end = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, end).trim();
      buf = buf.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try { yield JSON.parse(raw); } catch { /* a partial or foreign line */ }
    }
  }
}

/**
 * Load a model on this device: in the YakkBot app's engine, or llama-server here. The Speed settings go
 * with it; the app turns them into engine options (and decides threads, priority and core pinning).
 */
export async function loadOnDevice(model: string, ctx: number, processor?: Processor): Promise<unknown> {
  const speed = localSpeed();
  if (!appEngine()) { const r = await useModel(model, ctx); onDevice = { model, processor: 'cpu' }; return r; }
  const want = processor ?? processorFor(model, speed);
  const r = await bridge('/models/use', { file: model, ctx, speed: { ...speed, processor: want }, args: engineArgs(speed) }, 240_000);
  const got: Processor = r?.processor === 'gpu' ? 'gpu' : 'cpu';
  // The GPU could not take this model: the app ran it on the processor instead. Remember that.
  if (want === 'gpu' && got === 'cpu') noteGpuFailed(model, String(r?.gpuError || 'the GPU part of the engine could not load it'));
  onDevice = { model, processor: got };
  return r;
}

/** The model the engine on this device has loaded, and on which processor. */
let onDevice: { model: string; processor: Processor } | null = null;
export const onDeviceNow = () => onDevice;

/** The FreeLLMAPI that YakkBot runs on this device (not one on another computer). */
function isOwnFreellmapi(base: string): boolean {
  try { const u = new URL(base); return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname) && Number(u.port || 80) === FREELLMAPI_PORT; } catch { return false; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait for p, but give up as soon as the signal aborts (p keeps going on its own). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

/**
 * fetch() for the engine on this device, without fetch's five-minute limits: a phone can take longer
 * than that to read a long conversation before it sends anything, and fetch then cut the reply off
 * ("terminated"). Plain node:http has no such limit; a stop still ends it through the signal.
 */
function longFetch(url: string, init: { method: string; body: string; headers: Record<string, string>; signal: AbortSignal }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const r = http.request(url, { method: init.method, headers: { ...init.headers, 'content-length': String(Buffer.byteLength(init.body)) }, signal: init.signal }, (res) => {
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode ?? 502, headers }));
    });
    r.on('error', reject);
    r.end(init.body);
  });
}

async function callOpenAI(req: LlmRequest): Promise<Reply> {
  const def = providerDef(req.provider)!;
  // A model on the phone: the app loads it first (the first time can take a minute).
  if (def.id === 'phone') {
    req.onDelta({ type: 'reasoning-start' });
    const ctx = phoneCtx();
    // Loading can take a while; a stop (or Auto giving up on a slow model) should not have to wait for it.
    await untilAborted(loadOnDevice(req.model, ctx, req.processor), req.signal);
  }
  const base = providerBaseUrl(req.provider);
  if (!base) throw new LlmError(`${def.name} has no address yet. Set it in Settings.`);
  // FreeLLMAPI on this device that is not running: start it now, or say why it cannot start.
  if (def.id === 'freellmapi' && isOwnFreellmapi(base)) {
    const why = await untilAborted(ensureFreellmapi(), req.signal);
    if (why) throw new LlmError(why, 503, true);
  }
  const key = providerKey(req.provider);
  const body = JSON.stringify({
    model: req.model,
    stream: true,
    messages: openaiMessages(req.system, req.items),
    ...(req.maxTokens ? (def.id === 'openai' ? { max_completion_tokens: req.maxTokens } : { max_tokens: req.maxTokens })
      : def.id === 'phone' && localSpeed().maxReply ? { max_tokens: localSpeed().maxReply } : {}),
    // llama.cpp: skip the thinking pass (Qwen3.5, Gemma 4 and others otherwise think at length first).
    ...(req.noThinking && def.id === 'phone' ? { chat_template_kwargs: { enable_thinking: false }, reasoning_format: 'none' } : {}),
    ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
  });

  let res: Response | null = null;
  const sentAt = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      res = await ((def.id === 'phone' && /^http:\/\//.test(base) ? longFetch : fetch) as typeof longFetch)(`${base}/chat/completions`, {
        method: 'POST', signal: req.signal, body,
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...(key ? { authorization: `Bearer ${key}` } : {}), ...(def.id === 'openrouter' ? { 'X-Title': 'YakkBot' } : {}) },
      });
    } catch (e: any) {
      if (req.signal.aborted) throw e;
      const code = e?.cause?.code ?? e?.code ?? '';
      // The model engine on this device stopped (often: the phone closed it to free memory). Start it again once.
      if (def.id === 'phone' && attempt === 0 && /ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET/.test(code)) {
        try { await untilAborted(loadOnDevice(req.model, phoneCtx()), req.signal); }
        catch (again: any) { if (req.signal.aborted) throw again; throw new LlmError(`The model engine on this device stopped and could not be started again: ${String(again?.message ?? again).slice(0, 300)}`, undefined, true); }
        continue;
      }
      if (def.id === 'freellmapi' && isOwnFreellmapi(base) && /ECONNREFUSED/.test(code)) {
        const why = await ensureFreellmapi();
        if (why) throw new LlmError(why, 503, true);
        if (attempt < 2) continue;
      }
      if (attempt >= 2) throw new LlmError(`Could not reach ${def.name} at ${base}: ${code || e?.message || e}`, undefined, true);
      await sleep(800 * (attempt + 1));
      continue;
    }
    if (res.ok && res.body) break;
    const raw = await res.text().catch(() => '');
    let msg = raw.slice(0, 400);
    try { const j = JSON.parse(raw); msg = String(j?.error?.message ?? j?.message ?? j?.error ?? msg).slice(0, 400); } catch { /* plain text */ }
    // The engine on this device is still loading the model: wait for it (up to three minutes).
    if (def.id === 'phone' && res.status === 503 && /loading model/i.test(msg) && Date.now() - sentAt < 180_000) { attempt = -1; await untilAborted(sleep(1500), req.signal); continue; }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) { await sleep(1500 * (attempt + 1)); continue; }
    if (res.status === 401 || res.status === 403) throw new LlmError(`${def.name} did not accept the API key. Check it in Settings.`, res.status);
    throw new LlmError(`${def.name}: ${msg || `HTTP ${res.status}`}`, res.status, res.status >= 500);
  }

  let text = '';
  let finish = '';
  let reasoningOpen = false;
  let thought = '';
  const showThink = (t: string) => {
    if (!reasoningOpen) { reasoningOpen = true; req.onDelta({ type: 'reasoning-start' }); }
    thought += t;
    req.onDelta({ type: 'reasoning', text: t });
  };
  // Thinking written into the reply between <think> tags: shown as thinking, kept out of the answer.
  // When the server already sends it separately (reasoning_content), the reply is left as it is.
  let separate = false;
  const split = thinkSplitter({
    forcedOpen: startsThinking(req.model) && !req.noThinking,
    onThink: showThink,
    onText: (t) => { text += t; req.onDelta({ type: 'text', text: t }); },
  });
  const acc: { id: string; name: string; args: string }[] = [];
  let usage: Reply['usage'];
  let firstAt = 0;
  let outChars = 0;
  let timings: any = null;
  let measured: Reply['speed'];
  for await (const ev of sseData(res!.body!)) {
    if (ev?.timings) timings = ev.timings;
    if (ev?.error) throw new LlmError(`${def.name}: ${String(ev.error?.message ?? ev.error).slice(0, 400)}`);
    if (ev?.usage) usage = { input: ev.usage.prompt_tokens, output: ev.usage.completion_tokens, cacheRead: ev.usage.prompt_tokens_details?.cached_tokens };
    const ch = ev?.choices?.[0];
    if (!ch) continue;
    const d = ch.delta ?? {};
    const think = d.reasoning_content ?? d.reasoning;
    if (!firstAt && ((typeof think === 'string' && think) || d.content || d.tool_calls)) firstAt = Date.now();
    outChars += (typeof think === 'string' ? think.length : 0) + (typeof d.content === 'string' ? d.content.length : 0) + (d.tool_calls ? JSON.stringify(d.tool_calls).length : 0);
    if (typeof think === 'string' && think) {
      separate = true;
      if (!reasoningOpen) { reasoningOpen = true; req.onDelta({ type: 'reasoning-start' }); }
      req.onDelta({ type: 'reasoning', text: think });
    }
    if (typeof d.content === 'string' && d.content) {
      if (separate) { text += d.content; req.onDelta({ type: 'text', text: d.content }); }
      else split.push(d.content);
    }
    for (const tc of d.tool_calls ?? []) {
      const i = typeof tc.index === 'number' ? tc.index : acc.length ? acc.length - 1 : 0;
      const slot = (acc[i] ??= { id: '', name: '', args: '' });
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.name += tc.function.name;
      if (typeof tc.function?.arguments === 'string') slot.args += tc.function.arguments;
    }
    if (ch.finish_reason) finish = ch.finish_reason;
  }
  // Thinking that never closed and no answer: the "thinking" was the answer after all.
  if (!separate && split.end() && !text.trim() && thought.trim()) {
    text = thought.trim();
    req.onDelta({ type: 'text', text });
  }
  // How fast this model really was: llama.cpp reports it exactly; for others, time it ourselves.
  try {
    const end = Date.now();
    if (timings?.prompt_per_second || timings?.predicted_per_second) {
      const read = Number(timings.prompt_n) >= 64 ? Number(timings.prompt_per_second) : undefined;
      const write = Number(timings.predicted_n) >= 8 ? Number(timings.predicted_per_second) : undefined;
      noteSpeed(req.provider, req.model, { read, write, wait: firstAt ? firstAt - sentAt : undefined }, req.speedTest);
      measured = { read, write };
      if (def.id === 'phone' && onDevice?.model === req.model && read && write) noteProcessorSpeed(req.model, onDevice.processor, { read, write });
    } else if (firstAt) {
      const outTokens = usage?.output ?? outChars / 4;
      const writeSecs = (end - firstAt) / 1000;
      noteSpeed(req.provider, req.model, { write: outTokens >= 16 && writeSecs > 0.2 ? outTokens / writeSecs : undefined, wait: firstAt - sentAt, read: usage?.input && usage.input >= 2000 && firstAt - sentAt > 300 ? usage.input / ((firstAt - sentAt) / 1000) : undefined }, req.speedTest);
    }
  } catch { /* speed notes are best-effort */ }
  const calls: Call[] = acc.filter((c) => c && c.name).map((c, i) => {
    let args: any = {};
    try { args = c.args.trim() ? JSON.parse(c.args) : {}; } catch { args = { __invalid_json: c.args.slice(0, 2000) }; }
    return { id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, args };
  });
  if (finish === 'length' && !calls.length) return { text, calls: [], stop: 'length', usage, speed: measured };
  if (finish === 'content_filter') return { text, calls: [], stop: 'refusal', usage, speed: measured };
  return { text, calls, stop: calls.length ? 'tools' : 'end', usage, speed: measured };
}

/**
 * The engine on this device runs one model, and one reply, at a time. Bots that use it (two in a group,
 * a bot and its backup) take turns: before, a second bot loaded its own model under the first one's
 * reply, which stopped it ("stopped in the middle of the reply", "Loading model"), and the two kept
 * swapping models back and forth.
 */
let deviceTurn: Promise<void> = Promise.resolve();
export async function withDevice<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const before = deviceTurn;
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  deviceTurn = before.then(() => mine);
  try {
    await (signal ? untilAborted(before, signal) : before);
    return await fn();
  } finally { release(); }
}

export function callModel(req: LlmRequest): Promise<Reply> {
  const def = providerDef(req.provider);
  if (!def) throw new LlmError(`Unknown model provider "${req.provider}".`);
  if (def.id !== 'phone') return def.wire === 'anthropic' ? callAnthropic(req) : callOpenAI(req);
  // Waiting for another bot's turn counts as working on it (not as a model too slow to answer).
  req.onDelta({ type: 'reasoning-start' });
  return withDevice(req.signal, () => callPhone(req));
}

function callPhone(req: LlmRequest): Promise<Reply> {
  // Whether any of the reply reached the user (then it cannot simply be asked for again).
  let shown = false;
  const watched: LlmRequest = { ...req, onDelta: (d) => { if (d.type === 'text') shown = true; req.onDelta(d); } };
  const first = plainTemplate.has(req.model) ? plainRequest(watched) : watched;
  const attempt = (r: LlmRequest, restarts: number, why: string): Promise<Reply> => callOpenAI(r).catch(async (e: unknown) => {
    const msg = String((e as Error)?.message ?? e);
    // A model on this device whose context is too small for this conversation: give it more and try again.
    if (/exceeds the available context size|context size|n_ctx/i.test(msg) && bumpPhoneCtx()) {
      req.onDelta({ type: 'reasoning-start' });
      return attempt(r, restarts, why);
    }
    // A model whose chat template cannot take tool calls (llama.cpp cannot build a parser for it): from
    // now on it gets the conversation as plain text and no tools, so it can at least answer.
    if (/Unable to generate parser for this template|Automatic parser generation failed/i.test(msg) && !plainTemplate.has(req.model)) {
      plainTemplate.add(req.model);
      return attempt(plainRequest(r), restarts, why);
    }
    // The engine stopped in the middle of a reply (it crashed, or the phone closed it): start it again
    // (the app starts it a safer way after a crash: no GPU, then the standard engine, then no Speed
    // options) and ask once more, twice at most, if nothing was shown yet.
    if (!req.signal.aborted && isEngineStop(e)) {
      if (onDevice?.processor === 'gpu' && onDevice.model === req.model) noteGpuFailed(req.model, 'it stopped while answering');
      let reason = why;
      try {
        const back: any = await untilAborted(loadOnDevice(req.model, phoneCtx()), req.signal);
        reason = engineExitWords(back?.crash) || reason || (await engineStopReason());
      } catch (again: any) {
        if (req.signal.aborted) throw again;
        throw new LlmError(`The model engine on this device stopped${reason ? ` (${reason})` : ''} and could not be started again: ${String(again?.message ?? again).slice(0, 300)}`, undefined, true);
      }
      if (shown) throw new LlmError(`The model engine on this device stopped in the middle of the reply${reason ? ` (${reason})` : ''}. It is running again; ask me to continue.`, undefined, true);
      if (restarts >= 2) throw new LlmError(`The model engine on this device stopped three times on ${req.model}${reason ? ` (${reason})` : ''}, even in its safest settings. Try another model, or a smaller context in Settings › On-device models › Speed.`, undefined, true);
      req.onDelta({ type: 'reasoning-start' });
      return attempt(r, restarts + 1, reason);
    }
    throw e;
  });
  return attempt(first, 0, '');
}

/** Models on this device whose chat template cannot take tools: they get plain text instead. */
const plainTemplate = new Set<string>();

/**
 * The same request for a model whose template cannot take tool calls: no tools, and tool steps
 * written into the conversation as plain text, turns alternating as such templates insist.
 */
export function plainRequest(req: LlmRequest): LlmRequest {
  const out: Item[] = [];
  const push = (role: 'user' | 'assistant', text: string) => {
    const last = out[out.length - 1];
    if (last && last.role === role) (last as any).text = `${(last as any).text}\n\n${text}`;
    else out.push(role === 'user' ? { role: 'user', text } : { role: 'assistant', text, calls: [] });
  };
  for (const it of req.items) {
    if (it.role === 'user') push('user', it.text);
    else if (it.role === 'assistant') push('assistant', [it.text, ...it.calls.map((c) => `[used ${c.name} ${JSON.stringify(c.args ?? {}).slice(0, 300)}]`)].filter((x) => x && x.trim()).join('\n') || '(no text)');
    else push('user', `[${it.name} result]\n${it.output}`);
  }
  if (out[0]?.role === 'assistant') out.unshift({ role: 'user', text: '(conversation so far)' });
  return { ...req, items: out, tools: [] };
}

/** The connection to the engine on this device broke while it was answering. */
export function isEngineStop(e: unknown): boolean {
  const m = `${(e as any)?.message ?? ''} ${(e as any)?.code ?? ''} ${(e as any)?.cause?.code ?? ''} ${(e as any)?.cause?.message ?? ''}`;
  return /\bterminated\b|\baborted\b|other side closed|ECONNRESET|ECONNREFUSED|UND_ERR_SOCKET|socket hang up|premature close/i.test(m) && !(e instanceof LlmError) && (e as any)?.name !== 'AbortError';
}

/** Why the engine on this device stopped, in plain words, from the app (empty when it cannot tell). */
async function engineStopReason(): Promise<string> {
  if (!appEngine()) return '';
  try {
    const s = await bridge('/models/status', {}, 5000);
    return engineExitWords(s?.exited);
  } catch { return ''; }
}

/** The app's report of how the engine ended (exit code and the end of its log), in plain words. */
export function engineExitWords(x: any): string {
  if (!x || typeof x !== 'object') return '';
  const code = Number(x.code);
  const tail = String(x.tail ?? '');
  if (code === 137 || code === 9 || /Killed|lowmemorykiller|out of memory|failed to allocate|bad_alloc/i.test(tail)) return 'the phone ran out of memory for it';
  const line = tail.split('\n').map((l) => l.trim()).reverse().find((l) => /GGML_ASSERT|error|abort|fault|failed|exception/i.test(l));
  if (line) return `it crashed: ${line.slice(0, 200)}`;
  if (code === 134 || code === 6) return 'it crashed';
  if (code === 139 || code === 11) return 'it crashed (memory fault)';
  return Number.isFinite(code) && code > 0 ? `exit code ${code}` : '';
}
