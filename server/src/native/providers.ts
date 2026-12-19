import { isUncensored, uncensoredOnly } from './uncensored.js';
import { db, now } from '../db.js';
import { env, getAppSettings, setKeyLookup } from '../env.js';
import type { EngineProvider } from '../types.js';
import { bridge, pairing, appEngine, refreshAppEngine } from '../device.js';
import { engine as localEngine, installedModels } from './localModels.js';
import { contextFromModelEntry, noteReportedContext } from './context.js';
import { isSlow, noteReportedVision } from './capabilities.js';
import { speedOf } from './speed.js';
import { bestForDevice } from './speedTest.js';

/**
 * Model providers for the built-in engine. Bring any model: Claude through the Anthropic API, or
 * anything that speaks the OpenAI chat-completions protocol (OpenAI, OpenRouter, xAI, Gemini, Groq,
 * a local Ollama, or your own endpoint).
 *
 * A key comes from the app (Settings, stored in the database on this device) or from the environment.
 */

export type Wire = 'anthropic' | 'openai';

export interface ProviderDef {
  id: string;
  name: string;
  wire: Wire;
  baseUrl: string;
  /** Environment variable that can hold the key. */
  envKey: string;
  /** Models offered before the provider's own list has been fetched. The first is the default. */
  models: string[];
  /** Runs without a key (a local server). */
  keyless?: boolean;
  keyHint?: string;
}

export const PROVIDERS: ProviderDef[] = [
  { id: 'anthropic', name: 'Claude (Anthropic)', wire: 'anthropic', baseUrl: process.env.ANTHROPIC_BASE_URL ?? '', envKey: 'ANTHROPIC_API_KEY', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], keyHint: 'sk-ant-…' },
  { id: 'openai', name: 'OpenAI', wire: 'openai', baseUrl: 'https://api.openai.com/v1', envKey: 'OPENAI_API_KEY', models: [], keyHint: 'sk-…' },
  { id: 'openrouter', name: 'OpenRouter', wire: 'openai', baseUrl: 'https://openrouter.ai/api/v1', envKey: 'OPENROUTER_API_KEY', models: [], keyHint: 'sk-or-…' },
  { id: 'xai', name: 'Grok (xAI)', wire: 'openai', baseUrl: 'https://api.x.ai/v1', envKey: 'XAI_API_KEY', models: [env.xaiModel], keyHint: 'xai-…' },
  { id: 'gemini', name: 'Gemini (Google)', wire: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'GEMINI_API_KEY', models: [] },
  { id: 'groq', name: 'Groq', wire: 'openai', baseUrl: 'https://api.groq.com/openai/v1', envKey: 'GROQ_API_KEY', models: [], keyHint: 'gsk_…' },
  // One free endpoint over many free AI tiers (github.com/tashfeenahmed/freellmapi); "auto" lets it route.
  { id: 'freellmapi', name: 'FreeLLMAPI (free models)', wire: 'openai', baseUrl: (process.env.FREELLMAPI_BASE_URL ?? 'http://127.0.0.1:3001/v1').replace(/\/+$/, ''), envKey: 'FREELLMAPI_KEY', models: ['auto', 'auto:fast', 'auto:smart'], keyHint: 'freellmapi-…' },
  { id: 'ollama', name: 'Ollama (local models)', wire: 'openai', baseUrl: (process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1').replace(/\/+$/, ''), envKey: 'OLLAMA_API_KEY', models: [], keyless: true },
  { id: 'custom', name: 'Custom (OpenAI-compatible)', wire: 'openai', baseUrl: (process.env.CUSTOM_BASE_URL ?? process.env.OPENAI_BASE_URL ?? '').replace(/\/+$/, ''), envKey: 'CUSTOM_API_KEY', models: [] },
  // GGUF models downloaded to the phone and run by the YakkBot app (llama.cpp), offline.
  // Last, so a bot with no provider of its own only falls back to it when nothing else is set up.
  { id: 'phone', name: 'On this device (offline)', wire: 'openai', baseUrl: `http://127.0.0.1:${process.env.YAKK_MODEL_PORT ?? 8081}/v1`, envKey: 'PHONE_MODEL_KEY', models: [], keyless: true },
];

db.exec(`CREATE TABLE IF NOT EXISTS provider_keys (
  provider TEXT PRIMARY KEY,
  api_key TEXT NOT NULL DEFAULT '',
  base_url TEXT,
  default_model TEXT,
  updated_at INTEGER NOT NULL
)`);

export const providerDef = (id: string | null | undefined) => PROVIDERS.find((p) => p.id === id) ?? null;

// ---------- Auto: YakkBot picks the model, from the set the user allowed ----------

/**
 * Two "Auto" choices a bot (or the Settings default) can be set to. The bot's setting stays "Auto";
 * each turn picks a model from the allowed set, and the next one if that fails.
 *   auto-local  only models on this device (downloaded GGUF models, or an Ollama on this device)
 *   auto-all    every provider that is set up, starting with the Settings default
 */
export const AUTO_MODES = [
  { id: 'auto-local', name: 'Auto: local models only' },
  { id: 'auto-all', name: 'Auto: everything set up' },
] as const;
export type AutoMode = (typeof AUTO_MODES)[number]['id'];
export const isAuto = (id: string | null | undefined): id is AutoMode => AUTO_MODES.some((m) => m.id === id);
export const autoName = (id: string) => AUTO_MODES.find((m) => m.id === id)?.name ?? id;
/** A provider the app knows: a real one or an Auto choice. */
export const knownChoice = (id: string | null | undefined) => !!providerDef(id) || isAuto(id);

/** Runs on this device: downloaded models, or an Ollama server on this device. */
export function isLocalProvider(id: string): boolean {
  if (id === 'phone') return true;
  if (id !== 'ollama') return false;
  try { return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(providerBaseUrl(id)).hostname); } catch { return false; }
}

/** The models an Auto choice may use right now, best first. `preferred` is a model the bot asked for. */
export async function autoCandidates(mode: AutoMode, preferred?: string | null): Promise<{ provider: string; model: string }[]> {
  const phone = await phoneModels();
  const out: { provider: string; model: string }[] = [];
  const add = (provider: string, model: string | null | undefined) => {
    if (model && !out.some((c) => c.provider === provider && c.model === model)) out.push({ provider, model });
  };
  const local = () => {
    // The bot's own pick, else the one chosen in Settings, else the best one the speed test found here.
    const best = bestForDevice(phone.map((f) => ({ file: f, bytes: phoneCache.bytes.get(f) ?? 0 })))?.file;
    if (phone.length) add('phone', preferred && phone.includes(preferred) ? preferred : stored('phone')?.default_model && phone.includes(stored('phone').default_model) ? stored('phone').default_model : best ?? defaultModel('phone'));
    // The rest of the phone's models, quickest first (as measured on this phone).
    const pace = (f: string) => speedOf('phone', f)?.write ?? 0;
    for (const f of [...phone].sort((a, b) => pace(b) - pace(a))) add('phone', f);
    if (providerConnected('ollama') && isLocalProvider('ollama')) add('ollama', defaultModel('ollama'));
  };
  // Models that were too slow lately go last (stable: the order stays otherwise).
  const fastFirst = () => [...out.filter((c) => !isSlow(c.provider, c.model)), ...out.filter((c) => isSlow(c.provider, c.model))];
  // Uncensored models only: Auto picks from those alone (a provider's default model, or the first
  // uncensored one it lists, for the cloud).
  const only = (list: { provider: string; model: string }[]) => (uncensoredOnly() ? list.filter((c) => isUncensored(c.provider, c.model)) : list);
  if (mode === 'auto-local') { local(); return only(fastFirst()); }
  const chosen = getAppSettings().aiProvider;
  if (chosen && providerDef(chosen) && providerConnected(chosen)) add(chosen, defaultModel(chosen));
  local();
  for (const p of PROVIDERS) {
    if (p.id === 'phone' || !providerConnected(p.id)) continue;
    const d = defaultModel(p.id);
    if (!uncensoredOnly() || isUncensored(p.id, d)) add(p.id, d);
    else add(p.id, (await providerModels(p.id).catch(() => [] as string[])).find((m) => isUncensored(p.id, m)));
  }
  return only(fastFirst());
}

const stored = (id: string) => db.prepare('SELECT * FROM provider_keys WHERE provider=?').get(id) as any;

export function providerKey(id: string): string {
  const def = providerDef(id);
  if (!def) return '';
  return stored(id)?.api_key || process.env[def.envKey] || '';
}

setKeyLookup((id) => { try { return stored(id)?.api_key || ''; } catch { return ''; } });

export function providerBaseUrl(id: string): string {
  const def = providerDef(id);
  if (!def) return '';
  return String(stored(id)?.base_url || def.baseUrl || '').replace(/\/+$/, '');
}

/** A provider can run a turn: it has a key, or it is a local server someone pointed us at. */
export function providerConnected(id: string): boolean {
  const def = providerDef(id);
  if (!def) return false;
  if (def.id === 'phone') { void phoneModels(); return phoneCache.files.length > 0; }
  if (def.id === 'custom') return !!providerBaseUrl(id);
  if (def.keyless) return !!stored(id) || !!process.env.OLLAMA_BASE_URL || !!process.env[def.envKey];
  return !!providerKey(id);
}

export function setProviderKey(id: string, p: { apiKey?: string | null; baseUrl?: string | null; defaultModel?: string | null }) {
  const def = providerDef(id);
  if (!def) throw new Error('Unknown provider');
  const cur = stored(id);
  const next = {
    api_key: p.apiKey === undefined ? cur?.api_key ?? '' : (p.apiKey ?? '').trim(),
    base_url: p.baseUrl === undefined ? cur?.base_url ?? null : (p.baseUrl ?? '').trim() || null,
    default_model: p.defaultModel === undefined ? cur?.default_model ?? null : (p.defaultModel ?? '').trim() || null,
  };
  if (next.base_url && !/^https?:\/\//.test(next.base_url)) throw new Error('The address must start with http:// or https://');
  db.prepare(`INSERT INTO provider_keys(provider,api_key,base_url,default_model,updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(provider) DO UPDATE SET api_key=excluded.api_key, base_url=excluded.base_url, default_model=excluded.default_model, updated_at=excluded.updated_at`)
    .run(id, next.api_key, next.base_url, next.default_model, now());
  modelCache.delete(id);
}

export function removeProviderKey(id: string) {
  db.prepare('DELETE FROM provider_keys WHERE provider=?').run(id);
  modelCache.delete(id);
}

// ---------- model lists ----------

const modelCache = new Map<string, { at: number; models: string[] }>();

/** Ask the provider which models it serves (OpenAI-style GET /models). Falls back to the built-in list. */
export async function providerModels(id: string): Promise<string[]> {
  const def = providerDef(id);
  if (!def) return [];
  if (def.id === 'phone') return phoneModels();
  const pinned = [stored(id)?.default_model, process.env[`${id.toUpperCase()}_MODEL`]].filter(Boolean) as string[];
  if (def.wire === 'anthropic' || !providerConnected(id)) return [...new Set([...pinned, ...def.models])];
  const hit = modelCache.get(id);
  if (hit && Date.now() - hit.at < 10 * 60_000) return [...new Set([...pinned, ...def.models, ...hit.models])];
  let models: string[] = [];
  try {
    const key = providerKey(id);
    const r = await fetch(`${providerBaseUrl(id)}/models`, { headers: key ? { Authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      const j: any = await r.json();
      const entries: any[] = Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : [];
      for (const m of entries) {
        const name = String(m?.id ?? m?.name ?? '').replace(/^models\//, '');
        if (!name) continue;
        models.push(name);
        // How much the model holds, when the provider says so: conversations are condensed to fit it.
        const ctx = contextFromModelEntry(m);
        if (ctx) noteReportedContext(id, name, ctx);
        noteReportedVision(id, name, m);
      }
    }
  } catch { /* offline or not an OpenAI-style server: the built-in list still works */ }
  modelCache.set(id, { at: Date.now(), models });
  return [...new Set([...pinned, ...def.models, ...models])];
}

export function defaultModel(id: string): string | null {
  if (isAuto(id)) return 'auto';
  const def = providerDef(id);
  if (!def) return null;
  const app = getAppSettings();
  if (app.aiProvider === id && app.aiModel) return app.aiModel;
  if (def.id === 'phone') return stored(id)?.default_model || phoneCache.files[0] || null;
  return stored(id)?.default_model || process.env[`${id.toUpperCase()}_MODEL`] || def.models[0] || modelCache.get(id)?.models[0] || null;
}

/**
 * The provider a bot uses when it has not picked one. A provider chosen in Settings (or YAKK_PROVIDER)
 * is always kept, even while it is not answering: a bot never moves to another provider on its own.
 * Only when nothing was ever chosen does it take the first one that is set up.
 */
export function defaultProvider(): string | null {
  const chosen = getAppSettings().aiProvider;
  if (chosen && knownChoice(chosen)) return chosen;
  const preferred = process.env.YAKK_PROVIDER;
  if (preferred && knownChoice(preferred)) return preferred;
  return PROVIDERS.find((p) => providerConnected(p.id))?.id ?? null;
}

export async function listProviders(): Promise<EngineProvider[]> {
  const out: EngineProvider[] = [];
  await phoneModels();
  for (const p of PROVIDERS) {
    // On-device models: the app's engine, or llama-server here.
    // On-device models are always offered: without a model yet, picking it leads to the download page.
    const connected = providerConnected(p.id);
    const all = (connected ? await providerModels(p.id) : p.models).slice(0, 200);
    out.push({
      id: p.id, name: p.name, kind: 'api_key', connected,
      // Uncensored models only: the lists show just those.
      models: uncensoredOnly() ? all.filter((m) => isUncensored(p.id, m)) : all,
      uncensored: all.filter((m) => isUncensored(p.id, m)),
      keyless: !!p.keyless, needsBaseUrl: p.id === 'custom' || p.id === 'ollama' || p.id === 'freellmapi',
      baseUrl: p.id === 'custom' || p.id === 'ollama' || p.id === 'freellmapi' ? providerBaseUrl(p.id) : undefined,
      keyHint: p.keyHint, fromEnv: connected && !stored(p.id)?.api_key && !!process.env[p.envKey],
      defaultModel: defaultModel(p.id),
    });
  }
  // The two Auto choices: ready when they have at least one model to pick from.
  for (const m of AUTO_MODES) {
    const n = (await autoCandidates(m.id)).length;
    out.push({ id: m.id, name: m.name, kind: 'api_key', connected: n > 0, models: ['auto'], keyless: true, defaultModel: 'auto' });
  }
  // Ready providers first, then models on this device (free, no key), then the rest.
  return out.sort((a, b) => Number(b.connected) - Number(a.connected) || Number(isAuto(b.id)) - Number(isAuto(a.id)) || Number(b.id === 'phone') - Number(a.id === 'phone'));
}

// ---------- models on the phone (the YakkBot app's llama.cpp) ----------

const phoneCache: { at: number; files: string[]; vision: Set<string>; bytes: Map<string, number> } = { at: 0, files: [], vision: new Set(), bytes: new Map() };

/** A model on this device that can look at pictures (its picture part is downloaded). */
export const phoneModelSees = (file: string) => phoneCache.vision.has(file);

/** The .gguf files downloaded in the app, cached for a few seconds. Empty without the app. */
export async function phoneModels(): Promise<string[]> {
  // Outside the app: the models this server downloaded, if llama-server is installed.
  if (!(await refreshAppEngineSoon())) {
    if (localEngine()) {
      const inst = installedModels();
      phoneCache.vision = new Set(inst.filter((m) => m.vision).map((m) => m.file));
      phoneCache.bytes = new Map(inst.map((m) => [m.file, m.bytes]));
      return (phoneCache.files = inst.map((m) => m.file));
    }
    // The app is busy (often running the model itself) or briefly not answering: the models it has
    // are still on the phone, so keep the list rather than forgetting them. Only an unpaired app
    // clears it.
    if (!pairing()) phoneCache.files = [];
    return phoneCache.files;
  }
  if (Date.now() - phoneCache.at < 5000) return phoneCache.files;
  phoneCache.at = Date.now();
  try {
    const s = await bridge('/models/status', {}, 4000);
    const inst: any[] = s.engine ? (s.installed ?? []).filter((m: any) => !String(m.file).startsWith('mmproj-')) : [];
    phoneCache.files = inst.map((m) => String(m.file));
    phoneCache.vision = new Set(inst.filter((m) => m.vision).map((m) => String(m.file)));
    phoneCache.bytes = new Map(inst.map((m) => [String(m.file), Number(m.bytes) || 0]));
  } catch { /* the app is not answering: keep what we knew */ }
  return phoneCache.files;
}

/** The app's engine when it is there, checked at most every few seconds. */
async function refreshAppEngineSoon(): Promise<boolean> {
  return appEngine() || (Date.now() - phoneCache.at > 5000 ? refreshAppEngine() : false);
}

export const forgetPhoneModels = () => { phoneCache.at = 0; };
