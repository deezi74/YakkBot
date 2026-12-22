import { db, now } from '../db.js';
import { callModel, onDeviceNow } from './llm.js';
import { noteGpuFailed, noteProcessorSpeed, type Processor } from './processor.js';
import { allSpeeds, speedOf } from './speed.js';
import { CATALOG } from './localModels.js';

/**
 * The speed test on the On-device models page: each downloaded model reads a page of text and writes
 * a short answer, and llama.cpp reports how fast it did both. Results feed Auto (quickest first, big
 * jobs to the fastest) and the page's pick of the best model for this device. Real replies keep the
 * numbers current afterwards; the page asks for a new test after an app update or a new download.
 */

db.exec(`CREATE TABLE IF NOT EXISTS speed_test_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
const meta = (k: string) => (db.prepare('SELECT value FROM speed_test_meta WHERE key=?').get(k) as any)?.value as string | undefined;
const setMeta = (k: string, v: string) => db.prepare('INSERT INTO speed_test_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);

const PAGE = 'YakkBot runs AI models right on this phone. A model reads everything in the conversation before it writes a word, so how fast it reads matters as much as how fast it writes. '.repeat(18);

const job: { running: boolean; current: string; done: string[]; failed: { file: string; error: string }[]; at: number; ctrl: AbortController | null } =
  { running: false, current: '', done: [], failed: [], at: 0, ctrl: null };

export function speedTestState() {
  return { running: job.running, current: job.current, done: job.done, failed: job.failed, at: job.at };
}

/**
 * Test these models one after another, in the background. With the app's GPU engine part, each model
 * is timed on the processor and on the GPU, and Speed › Processor › Auto then uses whichever was faster.
 */
export function startSpeedTest(files: string[], appVersion = '', gpu = false) {
  if (job.running) return;
  Object.assign(job, { running: true, current: '', done: [], failed: [], at: now(), ctrl: new AbortController() });
  void (async () => {
    for (const file of files) {
      if (job.ctrl?.signal.aborted) break;
      job.current = file;
      const run = (processor?: Processor) => callModel({
        provider: 'phone', model: file, system: 'You are taking a speed test. Answer in two sentences.', tools: [], effort: 'low',
        items: [{ role: 'user', text: `${PAGE}\n\nIn two sentences: why does reading speed matter?` }],
        keepThinking: false, noThinking: true, maxTokens: 96, speedTest: true, signal: job.ctrl!.signal, onDelta: () => {}, processor,
      });
      try {
        await run(gpu ? 'cpu' : undefined);
        job.done.push(file);
      } catch (e: any) {
        job.failed.push({ file, error: String(e?.message ?? e).slice(0, 200) });
        continue;
      }
      if (!gpu || job.ctrl?.signal.aborted) continue;
      // The same on the GPU. A failure there only means this model stays on the processor.
      try {
        const r = await run('gpu');
        if (onDeviceNow()?.processor === 'gpu' && r.speed?.read && r.speed?.write) noteProcessorSpeed(file, 'gpu', r.speed);
      } catch (e: any) {
        if (!job.ctrl?.signal.aborted) noteGpuFailed(file, String(e?.message ?? e));
      }
    }
    setMeta('tested', JSON.stringify({ files: [...files].sort(), appVersion, at: now() }));
    Object.assign(job, { running: false, current: '', ctrl: null });
  })();
}

export function stopSpeedTest() { job.ctrl?.abort(); }

/**
 * Whether the page should suggest a speed test: a model has never been timed here, or the app was
 * updated since the last test (a new engine can be faster or slower).
 */
export function needsSpeedTest(files: string[], appVersion = ''): boolean {
  if (!files.length || job.running) return false;
  if (files.some((f) => !speedOf('phone', f)?.write)) return true;
  const last = meta('tested');
  if (!last) return false;
  try { const l = JSON.parse(last); return !!appVersion && !!l.appVersion && l.appVersion !== appVersion; } catch { return false; }
}

/**
 * The best model for this device: the biggest (smartest) one that still writes at a comfortable pace
 * here (6 tokens a second, about as fast as you read), or else the quickest one.
 */
/** Models made for one job (coding) are never Auto's everyday pick; a bot set to one uses it. */
const specialist = (file: string) => CATALOG.some((c) => c.file === file && c.tag === 'Coding');

export function bestForDevice(installed: { file: string; bytes: number }[]): { file: string; why: string } | null {
  const everyday = installed.filter((m) => !specialist(m.file));
  const timed = (everyday.length ? everyday : installed).map((m) => ({ ...m, s: speedOf('phone', m.file) })).filter((m) => m.s?.write);
  if (!timed.length) return null;
  const comfy = timed.filter((m) => (m.s!.write ?? 0) >= 6).sort((a, b) => b.bytes - a.bytes);
  if (comfy.length) return { file: comfy[0].file, why: 'the smartest one that still answers at a comfortable pace here' };
  const quick = [...timed].sort((a, b) => (b.s!.write ?? 0) - (a.s!.write ?? 0))[0];
  return { file: quick.file, why: 'the quickest one here (all of them are slow on this device)' };
}

export const phoneSpeeds = () => Object.fromEntries(allSpeeds('phone').map((s) => [s.model, { read: s.read, write: s.write, wait: s.wait, testedAt: s.testedAt }]));
