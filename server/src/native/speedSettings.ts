import { getAppSettings, setAppSettings } from '../env.js';

/**
 * Speed settings for models on this device, like D-Agent's: each starts on Auto, which is exactly how
 * YakkBot ran before they existed, so nothing changes until a setting is picked.
 *
 *   threads       processor threads (0 = Auto: the fast cores, fewer when hot or low on battery)
 *   kvCache       how the model's working memory is stored: f16, or q8_0 / q4_0 to halve or quarter it
 *   load          auto, mmap, mlock (keep the model in memory), mmap+mlock, none (read it fully first)
 *   flashAttn     auto, on, off
 *   batch         how much of a prompt is read at once (0 = Auto, llama.cpp's own size)
 *   cacheReuse    reuse the cached conversation when only part of it changed (0 = off, the default)
 *   fastCoresOnly keep the model on the fast cores only (Android)
 *   fullPriority  run at normal priority instead of the gentle one YakkBot uses by default (Android)
 *   maxReply      most tokens a reply may write (0 = no limit)
 *   warmStart     load the model when YakkBot starts, so the first reply does not wait for it
 *   unloadInBackground  free the model's memory when the app goes to the background (Android)
 *   shortPrompt   send a short prompt with only the tools a message needs (on by default since 0.9.9)
 *   thinking      think before answering: auto (only when the bot's effort is High), on, off
 *   processor     auto (the GPU for a model where the speed test found it faster), cpu, gpu
 */
export interface LocalSpeed {
  threads: number;
  kvCache: 'auto' | 'f16' | 'q8_0' | 'q4_0';
  load: 'auto' | 'mmap' | 'mlock' | 'mmap+mlock' | 'none';
  flashAttn: 'auto' | 'on' | 'off';
  batch: number;
  cacheReuse: number;
  fastCoresOnly: boolean;
  fullPriority: boolean;
  maxReply: number;
  warmStart: boolean;
  unloadInBackground: boolean;
  shortPrompt: boolean;
  thinking: 'auto' | 'on' | 'off';
  processor: 'auto' | 'cpu' | 'gpu';
}

export const SPEED_DEFAULTS: LocalSpeed = {
  threads: 0, kvCache: 'auto', load: 'auto', flashAttn: 'auto', batch: 0, cacheReuse: 0,
  fastCoresOnly: false, fullPriority: false, maxReply: 0, warmStart: false, unloadInBackground: false,
  shortPrompt: true, thinking: 'auto', processor: 'auto',
};

/** One tap toward quicker replies on a phone; each part can still be changed afterwards. */
export const FAST_PRESET: Partial<LocalSpeed> = { kvCache: 'q8_0', flashAttn: 'on', cacheReuse: 256, fastCoresOnly: true, fullPriority: true, maxReply: 1024, shortPrompt: true, thinking: 'off' };

const KV = ['auto', 'f16', 'q8_0', 'q4_0'] as const;
const LOAD = ['auto', 'mmap', 'mlock', 'mmap+mlock', 'none'] as const;
const FA = ['auto', 'on', 'off'] as const;
const THINK = ['auto', 'on', 'off'] as const;
const PROC = ['auto', 'cpu', 'gpu'] as const;
const BATCH = [0, 128, 256, 512, 1024, 2048];
const pick = <T>(list: readonly T[], v: unknown, d: T): T => (list.includes(v as T) ? (v as T) : d);
const int = (v: unknown, lo: number, hi: number, d: number) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : d; };

/** Keep only known settings with allowed values. */
export function cleanSpeed(raw: any): LocalSpeed {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    threads: int(r.threads, 0, 64, 0),
    kvCache: pick(KV, r.kvCache, 'auto'),
    load: pick(LOAD, r.load, 'auto'),
    flashAttn: pick(FA, r.flashAttn, 'auto'),
    batch: pick(BATCH, Number(r.batch), 0),
    cacheReuse: int(r.cacheReuse, 0, 4096, 0),
    fastCoresOnly: r.fastCoresOnly === true,
    fullPriority: r.fullPriority === true,
    maxReply: int(r.maxReply, 0, 32768, 0),
    warmStart: r.warmStart === true,
    unloadInBackground: r.unloadInBackground === true,
    shortPrompt: r.shortPrompt !== false,
    thinking: pick(THINK, r.thinking, 'auto'),
    processor: pick(PROC, r.processor, 'auto'),
  };
}

export const localSpeed = (): LocalSpeed => cleanSpeed(getAppSettings().localSpeed);

/**
 * Whether a model on this device thinks before it answers. Thinking models (Qwen3.5, Gemma 4, TwIL)
 * otherwise write hundreds of words of reasoning before every step, which on a phone is most of the
 * wait. Auto keeps that for bots set to High effort.
 */
export function phoneThinks(effort: string | null | undefined, s: LocalSpeed = localSpeed()): boolean {
  return s.thinking === 'on' || (s.thinking === 'auto' && effort === 'high');
}

export function setLocalSpeed(patch: Partial<LocalSpeed> | 'reset' | 'fast'): LocalSpeed {
  const next = patch === 'reset' ? SPEED_DEFAULTS : patch === 'fast' ? { ...localSpeed(), ...FAST_PRESET } : { ...localSpeed(), ...patch };
  const clean = cleanSpeed(next);
  // Only what differs from Auto is stored, so a later change of a default reaches everyone on Auto.
  const stored = Object.fromEntries(Object.entries(clean).filter(([k, v]) => (SPEED_DEFAULTS as any)[k] !== v));
  setAppSettings({ localSpeed: Object.keys(stored).length ? stored : undefined });
  return clean;
}

/**
 * llama-server options for these settings (threads, priority and core pinning are handled where the
 * engine is started, since they depend on the device). `legacy` is for an older llama-server that
 * still takes --mlock / --no-mmap and a bare -fa (Termux or a PC may have one).
 */
export function engineArgs(s: LocalSpeed, legacy = false): string[] {
  const a: string[] = [];
  if (s.kvCache !== 'auto') {
    a.push('--cache-type-k', s.kvCache);
    // A compressed V cache needs flash attention; keep V at f16 unless flash attention can be on.
    if (s.kvCache === 'f16' || s.flashAttn !== 'off') a.push('--cache-type-v', s.kvCache);
  }
  if (s.flashAttn !== 'auto') {
    if (!legacy) a.push('--flash-attn', s.flashAttn);
    else if (s.flashAttn === 'on') a.push('-fa');
  }
  if (s.load !== 'auto') {
    if (!legacy) a.push('--load-mode', s.load);
    else {
      if (s.load === 'mlock' || s.load === 'mmap+mlock') a.push('--mlock');
      if (s.load === 'none' || s.load === 'mlock') a.push('--no-mmap');
    }
  }
  if (s.batch) a.push('-b', String(s.batch), '-ub', String(Math.min(s.batch, 512)));
  if (s.cacheReuse) a.push('--cache-reuse', String(s.cacheReuse));
  return a;
}
