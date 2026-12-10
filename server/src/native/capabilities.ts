import { LlmError } from './llm.js';
import { phoneModelSees } from './providers.js';

/**
 * What a model can do, so Auto can pick the right one for each turn: can it look at pictures, and
 * has it been too slow lately. "Unknown" (null) means we have no reason to think either way; such a
 * model is tried, and what it answers teaches us.
 */

// ---------- pictures ----------

/** What providers' model lists said (OpenRouter's input_modalities and the like), by "provider|model". */
const reported = new Map<string, boolean>();
/** Models that refused a picture. Kept while this server runs. */
const refused = new Set<string>();

const key = (provider: string, model: string) => `${provider}|${model}`;

/** Read whether a model takes pictures from its entry in a provider's model list, when the entry says. */
export function noteReportedVision(provider: string, model: string, entry: any) {
  const mods = entry?.architecture?.input_modalities ?? entry?.input_modalities ?? entry?.modalities?.input;
  if (Array.isArray(mods)) { reported.set(key(provider, model), mods.map(String).includes('image')); return; }
  const modality = entry?.architecture?.modality;
  if (typeof modality === 'string' && modality.includes('->')) { reported.set(key(provider, model), modality.split('->')[0].includes('image')); return; }
  const caps = entry?.capabilities;
  if (Array.isArray(caps)) reported.set(key(provider, model), caps.map(String).includes('vision'));
  else if (caps && typeof caps === 'object' && 'vision' in caps) reported.set(key(provider, model), !!caps.vision);
}

/** Names that are vision models whatever serves them. */
const VISION_NAMES = /llava|vision|[-_.]vl\b|[-_.]vl[-_.]|qwen[\d.]*-?vl|pixtral|minicpm-?v|moondream|gemma-?[34]\b|gemma-?[34][-_.]|llama-?4|smolvlm|internvl|molmo|phi-?[34][.\d]*-?(vision|multimodal)/i;

/**
 * Can this model look at pictures? true or false when we know, null when we cannot tell.
 * Models on this device can when their picture part (mmproj) is downloaded, and only then.
 */
export function canSeeImages(provider: string, model: string): boolean | null {
  if (refused.has(key(provider, model))) return false;
  if (provider === 'phone') return phoneModelSees(model);
  const said = reported.get(key(provider, model));
  if (said !== undefined) return said;
  const m = model.toLowerCase();
  switch (provider) {
    case 'anthropic': return /claude/.test(m) ? true : null;
    case 'gemini': return /gemini|gemma/.test(m) ? true : null;
    case 'openai': return /gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-5|^o[134]\b|^o[134]-|chatgpt-4o/.test(m) ? true : /gpt-3\.5|embedding|whisper|tts|dall-e/.test(m) ? false : null;
    case 'xai': return /vision|grok-4|grok-[5-9]/.test(m) ? true : null;
    // FreeLLMAPI's "auto" routes a request with pictures to a model that can see them, when one is set up.
    case 'freellmapi': return /^auto/.test(m) ? null : VISION_NAMES.test(m) ? true : null;
    default: return VISION_NAMES.test(m) ? true : null;
  }
}

/** The model said it cannot take a picture. */
export function isImageRefusal(e: unknown): boolean {
  if (!(e instanceof LlmError) || e.status === 429 || e.status === 401 || e.status === 403) return false;
  return /image|vision|multimodal|mmproj|modalit|image_url|lacks vision/i.test(e.message);
}

export function noteRefusedImages(provider: string, model: string) { refused.add(key(provider, model)); }

/** Does what is about to be sent hold a picture? */
export const hasImages = (items: { role: string; images?: unknown[]; image?: unknown }[]) =>
  items.some((it) => (it.role === 'user' && !!(it as any).images?.length) || (it.role === 'tool' && !!(it as any).image));

// ---------- speed ----------

/** Models that were too slow, until when they are tried last. */
const slowUntil = new Map<string, number>();
const SLOW_MEMORY_MS = 30 * 60_000;

export function noteSlow(provider: string, model: string) { slowUntil.set(key(provider, model), Date.now() + SLOW_MEMORY_MS); }
export function isSlow(provider: string, model: string): boolean {
  const until = slowUntil.get(key(provider, model));
  if (!until) return false;
  if (until < Date.now()) { slowUntil.delete(key(provider, model)); return false; }
  return true;
}

/**
 * How long Auto waits for a model to start answering before it tries the next one. A model on this
 * device gets longer: the first reply also loads it. YAKK_AUTO_SLOW_SECS / YAKK_AUTO_SLOW_SECS_PHONE.
 */
export function slowAfterMs(provider: string): number {
  const secs = Number(provider === 'phone' ? process.env.YAKK_AUTO_SLOW_SECS_PHONE ?? 240 : process.env.YAKK_AUTO_SLOW_SECS ?? 90);
  return Math.max(5, Number.isFinite(secs) ? secs : 90) * 1000;
}
