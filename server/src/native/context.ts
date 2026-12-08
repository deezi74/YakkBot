import { db, now } from '../db.js';
import { env } from '../env.js';
import { LlmError } from './llm.js';
import { phoneCharBudget } from './phoneCtx.js';

/**
 * How much conversation a model can take before it has to be condensed.
 *
 * Cloud models hold very different amounts: a big Claude or GPT model takes hundreds of thousands of
 * tokens, while many free models (Groq, Gemini free tiers, FreeLLMAPI's "auto" routes) hold 8K to 32K.
 * We learn each model's size three ways, best first:
 *   1. the provider's own model list says it (context_length and friends),
 *   2. the model refused a request as too long; we keep what it said (or a safe guess) for a week,
 *   3. otherwise the YAKK_CONTEXT_CHARS ceiling.
 * Sizes are in characters of conversation (about 3 per token), after the system prompt and tools.
 */

db.exec(`CREATE TABLE IF NOT EXISTS model_context (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  conv_chars INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model)
)`);

const CHARS_PER_TOKEN = 3;
/** Room kept free for the model's reply. */
const REPLY_RESERVE_CHARS = 4096 * CHARS_PER_TOKEN;
/** A learned limit is trusted for a week; "auto" routes and model versions change. */
const LEARNED_TTL_MS = 7 * 24 * 3600 * 1000;
/** Never squeeze a conversation below this; a model that small cannot run a bot anyway. */
const FLOOR_CHARS = 4000;

/** Context windows (tokens) the providers' model lists reported, by "provider|model". */
const reported = new Map<string, number>();

/** Remember the context window a provider's model list gave for a model. */
export function noteReportedContext(provider: string, model: string, tokens: unknown) {
  const n = Number(tokens);
  if (Number.isFinite(n) && n >= 1024) reported.set(`${provider}|${model}`, Math.floor(n));
}

/** Context length fields seen in OpenAI-style /models answers (OpenRouter, Groq, vLLM, Together, Gemini...). */
export function contextFromModelEntry(m: any): number | null {
  const v = m?.context_length ?? m?.context_window ?? m?.max_context_length ?? m?.max_model_len ?? m?.top_provider?.context_length ?? m?.inputTokenLimit ?? m?.max_input_tokens;
  const n = Number(v);
  return Number.isFinite(n) && n >= 1024 ? Math.floor(n) : null;
}

function learned(provider: string, model: string): number | null {
  const r = db.prepare('SELECT conv_chars, updated_at FROM model_context WHERE provider=? AND model=?').get(provider, model) as any;
  if (!r) return null;
  if (now() - r.updated_at > LEARNED_TTL_MS) {
    db.prepare('DELETE FROM model_context WHERE provider=? AND model=?').run(provider, model);
    return null;
  }
  return r.conv_chars as number;
}

/** Characters of conversation this model can take, given the size of the system prompt and tools. */
export function conversationBudget(provider: string, model: string, promptChars: number): number {
  if (provider === 'phone') return Math.min(env.contextChars, phoneCharBudget(promptChars));
  let budget = env.contextChars;
  const tokens = reported.get(`${provider}|${model}`);
  if (tokens) budget = Math.min(budget, tokens * CHARS_PER_TOKEN - promptChars - REPLY_RESERVE_CHARS);
  const l = learned(provider, model);
  if (l) budget = Math.min(budget, l);
  return Math.max(FLOOR_CHARS, budget);
}

/** A request the model refused because it does not fit its context (not a rate limit). */
export function isContextOverflow(e: unknown): boolean {
  if (!(e instanceof LlmError)) return false;
  if (e.status === 429 || e.status === 401 || e.status === 403) return false;
  const m = e.message;
  if (/per minute|rate.?limit|quota/i.test(m) && !/context/i.test(m)) return false;
  return /context.{0,40}(length|window|size|limit)|maximum.{0,30}tokens|too many (input )?tokens|prompt is too long|input is too long|request too large|too large for|reduce the length|token limit|exceeds the (maximum|available|model)|n_ctx/i.test(m)
    || e.status === 413;
}

/** Tokens a "too long" message names as the model's limit, if it names one. */
export function tokensFromError(message: string): number | null {
  const m = /(?:maximum context length|context length|context window|context size|max(?:imum)? (?:input )?tokens?|token limit)\D{0,40}?(\d[\d,]{2,8})/i.exec(message);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(n) && n >= 1024 ? n : null;
}

/**
 * The model said the conversation was too long. Keep a smaller limit for it: what it told us, or
 * 60% of what we just sent. Returns the new conversation budget.
 */
export function learnOverflow(provider: string, model: string, e: LlmError, sentConvChars: number, promptChars: number): number {
  const tokens = tokensFromError(e.message);
  let budget = tokens ? tokens * CHARS_PER_TOKEN - promptChars - REPLY_RESERVE_CHARS : Math.floor(sentConvChars * 0.6);
  budget = Math.max(FLOOR_CHARS, Math.min(budget, Math.floor(sentConvChars * 0.8)));
  const prev = learned(provider, model);
  if (prev && prev < budget) budget = prev;
  db.prepare(`INSERT INTO model_context(provider,model,conv_chars,updated_at) VALUES (?,?,?,?)
    ON CONFLICT(provider,model) DO UPDATE SET conv_chars=excluded.conv_chars, updated_at=excluded.updated_at`).run(provider, model, budget, now());
  return budget;
}
