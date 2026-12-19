import { useEffect, useState } from 'react';
import { PhoneCtxSetting } from './PhoneCtx';

interface Speed {
  threads: number; kvCache: string; load: string; flashAttn: string; batch: number; cacheReuse: number;
  fastCoresOnly: boolean; fullPriority: boolean; maxReply: number; warmStart: boolean; unloadInBackground: boolean;
  shortPrompt: boolean; thinking: string; processor: string;
}
interface Reply { speed: Speed; defaults: Speed; fast: Partial<Speed>; inApp: boolean }

async function save(body: unknown): Promise<Reply> {
  const r = await fetch('/api/phone-models/speed', { method: 'PUT', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json();
  if (!r.ok) throw new Error(d?.error ?? `HTTP ${r.status}`);
  return d;
}

/**
 * Settings › On-device models › Speed, like D-Agent's: each one starts on Auto (how YakkBot ran
 * before), and a change takes effect the next time the model loads.
 */
export function SpeedSettings({ cores, gpu, gpuMissing }: { cores?: number; gpu?: boolean; gpuMissing?: string }) {
  const [d, setD] = useState<Reply | null>(null);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { fetch('/api/phone-models/speed', { credentials: 'include' }).then((r) => r.json()).then(setD).catch(() => {}); }, []);
  if (!d?.speed) return null;
  const s = d.speed;
  const set = (patch: Partial<Speed> | 'fast' | 'reset', said = 'Saved. It applies the next time the model loads.') =>
    save(typeof patch === 'string' ? { preset: patch } : { speed: patch }).then((r) => { setD(r); setNote(said); }).catch((e) => setNote((e as Error).message));
  const changed = Object.keys(d.defaults).some((k) => (s as any)[k] !== (d.defaults as any)[k]);

  const choice = (title: string, sub: string, key: keyof Speed, options: [string | number, string][]) => (
    <div className="cfg-row cfg-row--stack" key={key}>
      <div className="cfg-row__text"><div className="cfg-row__title">{title}</div><div className="cfg-row__sub">{sub}</div></div>
      <select className="text-input" value={String(s[key])} aria-label={title}
        onChange={(e) => { const v = typeof d.defaults[key] === 'number' ? Number(e.target.value) : e.target.value; void set({ [key]: v } as Partial<Speed>); }}>
        {options.map(([v, label]) => <option key={String(v)} value={String(v)}>{label}</option>)}
      </select>
    </div>
  );
  const toggle = (title: string, sub: string, key: keyof Speed) => (
    <label className="cfg-row cfg-row--choice" key={key}>
      <input type="checkbox" checked={!!s[key]} onChange={(e) => void set({ [key]: e.target.checked } as Partial<Speed>)} />
      <div className="cfg-row__text"><div className="cfg-row__title">{title}</div><div className="cfg-row__sub">{sub}</div></div>
    </label>
  );
  const threadChoices: [number, string][] = [[0, 'Auto (the fast cores; fewer when hot or low on battery)'], ...Array.from({ length: Math.max(2, Math.min(16, cores ?? 8)) }, (_, i) => [i + 1, `${i + 1}`] as [number, string])];

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Speed</div>
      <div className="cfg-field__hint">Everything here starts on Auto. A change applies on the next reply (YakkBot reloads the model by itself when it has to).</div>
      <div className="cfg-card">
        <div className="cfg-row">
          <div className="cfg-row__text">
            <div className="cfg-row__title">Fast replies</div>
            <div className="cfg-row__sub">One tap: short prompt, no thinking, smaller working memory (Q8), flash attention, reuse of the cached chat, fast cores only, full priority, and replies capped at about 750 words. Uses a little more battery.</div>
          </div>
          <span style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => void set('fast', 'Fast replies is on. It applies the next time the model loads.')}>Use</button>
            {changed && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void set('reset', 'Back to Auto.')}>Reset to Auto</button>}
          </span>
        </div>
        {note && <div className="cfg-field__hint" role="status">{note}</div>}
        {toggle('Short prompt for quick answers', 'Sends a short prompt with only the tools a message needs (web search always), instead of all of them. The model starts answering in seconds instead of reading for a minute first. It asks for the rest when it needs them. Applies right away.', 'shortPrompt')}
        {choice('Think before answering', 'Thinking models (Qwen3.5, Gemma 4, TwIL) write their reasoning before every step, which on a phone is most of the wait. Auto lets them think only for bots set to High effort.', 'thinking', [['auto', 'Auto (only for High effort bots)'], ['off', 'Never (fastest)'], ['on', 'Always (slowest, most careful)']])}
        {d.inApp && choice('Processor', gpu ? 'Where the model runs. Auto uses the GPU for a model only where Test speed found it faster than the processor; it falls back to the processor if the GPU cannot run it.' : `Where the model runs. ${gpuMissing || 'The GPU is not available on this phone.'} Auto uses the processor.`, 'processor', [['auto', 'Auto (the faster one, from Test speed)'], ['cpu', 'Processor (CPU)'], ['gpu', 'GPU, experimental (like PrivateLM\u2019s GPU Fast)']])}
        {choice('Processor threads', 'How many processor cores the model works on. More is faster up to the number of fast cores; past that it slows down.', 'threads', threadChoices)}
        <PhoneCtxSetting />
        {choice('Working memory (KV cache)', 'Where the model keeps the conversation it has read. Q8 halves the memory it needs with almost no loss and is often faster on phones; Q4 quarters it but can lose some quality.', 'kvCache', [['auto', 'Auto (full size, F16)'], ['f16', 'F16 (full size)'], ['q8_0', 'Q8 (half the memory)'], ['q4_0', 'Q4 (a quarter, some quality loss)']])}
        {choice('Flash attention', 'A faster way to read long conversations, and needed for Q8 or Q4 working memory to shrink fully. Auto turns it on where the engine supports it.', 'flashAttn', [['auto', 'Auto'], ['on', 'On'], ['off', 'Off']])}
        {choice('How the model is loaded', 'Memory-mapped starts fastest. Locking keeps it in memory so Android cannot push it out between replies, but needs the memory free.', 'load', [['auto', 'Auto (memory-mapped)'], ['mmap', 'Memory-mapped'], ['mlock', 'Read fully and lock in memory'], ['mmap+mlock', 'Memory-mapped and locked'], ['none', 'Read fully, not locked']])}
        {choice('Reading batch size', 'How much of a long message the model reads at a time. Bigger can read faster but uses more memory.', 'batch', [[0, 'Auto'], [128, '128'], [256, '256'], [512, '512'], [1024, '1024'], [2048, '2048']])}
        {choice('Reuse the cached chat', 'When only part of the conversation changed (after condensing, for example), reuse what the model already read instead of reading it all again.', 'cacheReuse', [[0, 'Off (Auto)'], [128, 'On, in pieces of 128 tokens'], [256, 'On, in pieces of 256 tokens'], [512, 'On, in pieces of 512 tokens']])}
        {choice('Longest reply', 'Stops a reply after this many tokens (about three quarters of a word each). Thinking models count their thinking too, so keep it high for them.', 'maxReply', [[0, 'No limit (Auto)'], [512, '512 (about 380 words)'], [1024, '1024 (about 750 words)'], [2048, '2048 (about 1,500 words)'], [4096, '4096']])}
        {d.inApp && toggle('Fast cores only', 'Keep the model on the phone\u2019s fast cores so it never waits for a slow one.', 'fastCoresOnly')}
        {d.inApp && toggle('Full priority', 'Let the model use the processor as much as the app itself. By default it runs a little lower so the phone stays smooth while it thinks.', 'fullPriority')}
        {toggle('Load the model when YakkBot starts', 'The first reply then does not wait for the model to load. Uses its memory from the start.', 'warmStart')}
        {d.inApp && toggle('Free memory in the background', 'Stop the model when you leave the app, so other apps get its memory. A bot that answers while you are away loads it again.', 'unloadInBackground')}
      </div>
    </section>
  );
}
