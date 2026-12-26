import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { env } from '../env.js';
import { scanHere } from './hardware.js';
import { engineArgs, localSpeed } from './speedSettings.js';

/**
 * GGUF models on this device, run offline by llama.cpp's `llama-server` (Termux: `pkg install llama-cpp`;
 * a PC: install llama.cpp). The server downloads them from Hugging Face into <YAKK_HOME>/models and
 * starts llama-server with the one a bot picked. The YakkBot Android app has its own copy of this
 * (it ships llama-server inside the APK); see device.ts for that path.
 */

export const LOCAL_PORT = Number(process.env.YAKK_MODEL_PORT ?? 8081);
export const modelsDir = path.join(env.dataDir, 'models');

/**
 * id, name, maker, repo, file, bytes, min RAM (GB), tag, note. From D-Agent's list (sizes checked 2026-11-02).
 * `vision` is the model's picture part (its mmproj file in the same repo, sizes checked 2026-12-10): with it
 * downloaded, the model can look at photos and screenshots. It is saved as "mmproj-<model file>".
 */
export const CATALOG: { id: string; name: string; maker: string; repo: string; file: string; bytes: number; minRamGb: number; tag: string; note: string; vision?: string; visionBytes?: number }[] = [
  { id: 'lfm25-1.2b', name: 'LFM2.5 1.2B Instruct', maker: 'Liquid AI', repo: 'LiquidAI/LFM2.5-1.2B-Instruct-GGUF', file: 'LFM2.5-1.2B-Instruct-Q4_K_M.gguf', bytes: 730_895_168, minRamGb: 3, tag: 'Fastest', note: 'Built for phones: replies very fast on the CPU and handles simple tools.' },
  { id: 'qwen35-0.8b', name: 'Qwen3.5 0.8B', maker: 'Qwen', repo: 'bartowski/Qwen_Qwen3.5-0.8B-GGUF', file: 'Qwen_Qwen3.5-0.8B-Q4_K_M.gguf', bytes: 579_615_840, minRamGb: 3, tag: 'Tiny', note: 'The smallest of the 2026 Qwen family. Runs on any phone.' , vision: 'mmproj-Qwen_Qwen3.5-0.8B-f16.gguf', visionBytes: 204_987_104 },
  { id: 'qwen35-2b', name: 'Qwen3.5 2B', maker: 'Qwen', repo: 'bartowski/Qwen_Qwen3.5-2B-GGUF', file: 'Qwen_Qwen3.5-2B-Q4_K_M.gguf', bytes: 1_396_198_496, minRamGb: 4, tag: 'Best balance', note: 'The best pick for most phones: reliable with tools, web search and phone controls.' , vision: 'mmproj-Qwen_Qwen3.5-2B-f16.gguf', visionBytes: 668_227_136 },
  { id: 'lfm25-vl-1.6b', name: 'LFM2.5 VL 1.6B', maker: 'Liquid AI', repo: 'LiquidAI/LFM2.5-VL-1.6B-GGUF', file: 'LFM2.5-VL-1.6B-Q4_K_M.gguf', bytes: 730_896_256, minRamGb: 3, tag: 'Sees pictures', note: 'Small and quick, made for photos and screenshots. Comes with its picture part.', vision: 'mmproj-LFM2.5-VL-1.6b-Q8_0.gguf', visionBytes: 583_109_888 },
  { id: 'lfm25-2.6b', name: 'LFM2.5 2.6B', maker: 'Liquid AI', repo: 'LiquidAI/LFM2.5-2.6B-GGUF', file: 'LFM2.5-2.6B-Q4_K_M.gguf', bytes: 1_674_455_040, minRamGb: 4, tag: 'Quick agent', note: 'Fast like the 1.2B but noticeably smarter.' },
  { id: 'gemma4-e2b', name: 'Gemma 4 E2B', maker: 'Google', repo: 'bartowski/google_gemma-4-E2B-it-GGUF', file: 'google_gemma-4-E2B-it-Q4_K_M.gguf', bytes: 3_462_680_032, minRamGb: 6, tag: 'Natural writer', note: "Google's 2026 phone model with built-in tool calling." , vision: 'mmproj-google_gemma-4-E2B-it-f16.gguf', visionBytes: 985_653_760 },
  { id: 'qwen35-4b', name: 'Qwen3.5 4B', maker: 'Qwen', repo: 'bartowski/Qwen_Qwen3.5-4B-GGUF', file: 'Qwen_Qwen3.5-4B-Q4_K_M.gguf', bytes: 3_013_027_808, minRamGb: 8, tag: 'Smartest for 8 GB', note: 'Much stronger research and planning. Best with 8 GB of RAM or more.' , vision: 'mmproj-Qwen_Qwen3.5-4B-f16.gguf', visionBytes: 672_423_488 },
  { id: 'nemotron-bolt-e4b', name: 'Nemotron 3.5 Bolt E4B', maker: 'NVIDIA', repo: 'unsloth/NVIDIA-Nemotron-3.5-Bolt-E4B-GGUF', file: 'NVIDIA-Nemotron-3.5-Bolt-E4B-UD-Q4_K_XL.gguf', bytes: 5_060_482_240, minRamGb: 8, tag: 'Best tool user', note: 'Tuned for fast, multi-step tool use. Needs 8 GB of RAM or more.' , vision: 'mmproj-Q8_0.gguf', visionBytes: 559_875_776 },
  { id: 'gemma4-e4b', name: 'Gemma 4 E4B', maker: 'Google', repo: 'bartowski/google_gemma-4-E4B-it-GGUF', file: 'google_gemma-4-E4B-it-Q4_K_M.gguf', bytes: 5_405_170_144, minRamGb: 8, tag: 'Best writing', note: 'The most natural chat and writing of these.' , vision: 'mmproj-google_gemma-4-E4B-it-f16.gguf', visionBytes: 990_372_352 },
  { id: 'qwen35-9b', name: 'Qwen3.5 9B', maker: 'Qwen', repo: 'bartowski/Qwen_Qwen3.5-9B-GGUF', file: 'Qwen_Qwen3.5-9B-Q4_K_M.gguf', bytes: 6_169_341_984, minRamGb: 12, tag: 'Flagship only', note: 'Closest to a cloud model. Needs 12 GB of RAM and patience.' , vision: 'mmproj-Qwen_Qwen3.5-9B-f16.gguf', visionBytes: 918_165_952 },
  { id: 'twil-8b', name: 'TwIL 8B', maker: 'webAI', repo: 'webAI-Official/TwIL-8B', file: 'TwIL-8B-Q4_K_M-balanced.gguf', bytes: 5_347_917_568, minRamGb: 10, tag: 'Math and code', note: "webAI's reasoning model built on IBM Granite 4.2 8B: strongest here at math, code and following instructions. It thinks before every answer, so it is slow on a phone. Text only; free for non-commercial use." },
  { id: 'mellum21-12b', name: 'Mellum2.1 Instruct 12B-A2.5B', maker: 'JetBrains', repo: 'JetBrains/Mellum2.1-12B-A2.5B-Instruct-GGUF', file: 'Mellum2.1-12B-A2.5B-Instruct-Q4_K_M.gguf', bytes: 8_071_294_048, minRamGb: 12, tag: 'Coding', note: "Made by JetBrains for coding agents: trained to fix real projects with shell and file tools (JetBrains reports 40% on SWE-bench Verified). Only 2.5B of its 12B parameters work at a time, so it runs about as fast as a 3B model, but it needs about 9 GB of memory. Text only; Apache 2.0." },
  { id: 'qwen35-2b-unc', name: 'Qwen3.5 2B Uncensored', maker: 'huihui-ai (abliterated)', repo: 'mradermacher/Huihui-Qwen3.5-2B-abliterated-GGUF', file: 'Huihui-Qwen3.5-2B-abliterated.Q4_K_M.gguf', bytes: 1_270_809_024, minRamGb: 4, tag: 'Uncensored', note: 'Refusals removed from Qwen3.5 2B. Answers what the normal one turns down; double-check its facts.', vision: 'Huihui-Qwen3.5-2B-abliterated.mmproj-Q8_0.gguf', visionBytes: 364_664_448 },
  { id: 'gemma4-e2b-unc', name: 'Gemma 4 E2B Uncensored', maker: 'huihui-ai (abliterated)', repo: 'huihui-ai/Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-GGUF', file: 'Huihui-gemma-4-E2B-it-qat-q4_0-unquantized-abliterated-Q4_K.gguf', bytes: 3_416_118_240, minRamGb: 6, tag: 'Uncensored', note: 'Refusals removed from Gemma 4 E2B. Natural writing with fewer limits.', vision: 'mmproj-model-bf16.gguf', visionBytes: 986_833_408 },
  { id: 'qwen35-4b-unc', name: 'Qwen3.5 4B Uncensored', maker: 'huihui-ai (abliterated)', repo: 'mradermacher/Huihui-Qwen3.5-4B-abliterated-GGUF', file: 'Huihui-Qwen3.5-4B-abliterated.Q4_K_M.gguf', bytes: 2_707_514_688, minRamGb: 8, tag: 'Uncensored', note: 'Refusals removed from Qwen3.5 4B. Best uncensored pick for 8 GB phones.', vision: 'Huihui-Qwen3.5-4B-abliterated.mmproj-Q8_0.gguf', visionBytes: 366_894_720 },
  { id: 'qwen35-9b-unc', name: 'Qwen3.5 9B Uncensored', maker: 'huihui-ai (abliterated)', repo: 'mradermacher/Huihui-Qwen3.5-9B-abliterated-GGUF', file: 'Huihui-Qwen3.5-9B-abliterated.Q4_K_M.gguf', bytes: 5_627_045_248, minRamGb: 12, tag: 'Uncensored', note: 'Refusals removed from Qwen3.5 9B. Needs 12 GB of RAM and patience.', vision: 'Huihui-Qwen3.5-9B-abliterated.mmproj-Q8_0.gguf', visionBytes: 624_229_760 },
  { id: 'llama32-3b-unc', name: 'Llama 3.2 3B Uncensored', maker: 'Meta (uncensored by chuanli11)', repo: 'bartowski/Llama-3.2-3B-Instruct-uncensored-GGUF', file: 'Llama-3.2-3B-Instruct-uncensored-Q4_K_M.gguf', bytes: 2_241_003_904, minRamGb: 4, tag: 'Uncensored', note: 'The one PrivateLM uses: Llama 3.2 3B with refusals removed. Answers without thinking first, so it replies quickly. Meta’s Llama license.' },
  { id: 'dolphin3-qwen25-1.5b', name: 'Dolphin 3.0 Qwen2.5 1.5B', maker: 'Cognitive Computations', repo: 'bartowski/Dolphin3.0-Qwen2.5-1.5B-GGUF', file: 'Dolphin3.0-Qwen2.5-1.5B-Q4_K_M.gguf', bytes: 986_051_648, minRamGb: 3, tag: 'Uncensored', note: 'Dolphin, trained to follow any instruction, on Qwen2.5 1.5B. Small and fast; simple tools only.' },
  { id: 'smollm2-1.7b-unc', name: 'SmolLM2 1.7B Uncensored', maker: 'Hugging Face (uncensored)', repo: 'mradermacher/SmolLM2-1.7B-Instruct-Uncensored-GGUF', file: 'SmolLM2-1.7B-Instruct-Uncensored.Q4_K_M.gguf', bytes: 1_112_233_344, minRamGb: 3, tag: 'Uncensored', note: 'A tiny, quick chat model with refusals removed. Best for short chats; weak with tools.' },
  { id: 'gemma2-2b-abl', name: 'Gemma 2 2B Abliterated', maker: 'Google (abliterated)', repo: 'bartowski/gemma-2-2b-it-abliterated-GGUF', file: 'gemma-2-2b-it-abliterated-Q4_K_M.gguf', bytes: 1_708_582_784, minRamGb: 4, tag: 'Uncensored', note: 'Gemma 2 2B with refusals removed. Writes well; made for chats up to about 8,000 tokens. Google’s Gemma terms.' },
];

const ramGb = () => os.totalmem() / 1e9;
const recommended = () => (ramGb() >= 7.5 ? 'qwen35-4b' : ramGb() >= 3.6 ? 'qwen35-2b' : 'lfm25-1.2b');

let engineBin: string | null | undefined;
/** The llama-server program: LLAMA_SERVER, or on the PATH. */
export function engine(): string | null {
  if (engineBin !== undefined) return engineBin;
  const want = process.env.LLAMA_SERVER || 'llama-server';
  try {
    engineBin = path.isAbsolute(want) ? (fs.existsSync(want) ? want : null) : execFileSync(process.platform === 'win32' ? 'where' : 'which', [want], { encoding: 'utf8' }).split('\n')[0].trim() || null;
  } catch { engineBin = null; }
  return engineBin;
}
export const forgetEngine = () => { engineBin = undefined; };

// ---------- downloads ----------

interface Download { file: string; done: number; total: number; failed: boolean; error?: string; ctrl: AbortController }
const downloads = new Map<string, Download>();

const safeName = (f: string) => /^[\w.+-]+\.gguf$/i.test(f) && !f.includes('..');

export function startDownload(url: string, file: string) {
  if (!url.startsWith('https://huggingface.co/')) throw new Error('Models download from huggingface.co only.');
  if (!safeName(file)) throw new Error('Not a .gguf file name.');
  fs.mkdirSync(modelsDir, { recursive: true });
  if (fs.existsSync(path.join(modelsDir, file))) throw new Error(`${file} is already downloaded.`);
  if (downloads.get(file) && !downloads.get(file)!.failed) return;
  const d: Download = { file, done: 0, total: 0, failed: false, ctrl: new AbortController() };
  downloads.set(file, d);
  const part = path.join(modelsDir, `${file}.part`);
  void (async () => {
    try {
      const r = await fetch(url, { signal: d.ctrl.signal, headers: { 'user-agent': 'YakkBot' } });
      if (!r.ok || !r.body) throw new Error(`Hugging Face answered HTTP ${r.status}`);
      d.total = Number(r.headers.get('content-length') ?? 0);
      const body = Readable.fromWeb(r.body as any);
      body.on('data', (chunk: Buffer) => { d.done += chunk.length; });
      await pipeline(body, fs.createWriteStream(part));
      fs.renameSync(part, path.join(modelsDir, file));
      downloads.delete(file);
    } catch (e: any) {
      fs.rmSync(part, { force: true });
      if (d.ctrl.signal.aborted) { downloads.delete(file); return; }
      d.failed = true;
      d.error = String(e?.message ?? e);
    }
  })();
}

export function cancelDownload(file: string) {
  const d = downloads.get(file);
  if (d) { d.ctrl.abort(); downloads.delete(file); }
  fs.rmSync(path.join(modelsDir, `${file}.part`), { force: true });
}

export function deleteModel(file: string) {
  if (!safeName(file)) throw new Error('Not a model file.');
  if (running?.file === file) stopModel();
  fs.rmSync(path.join(modelsDir, file), { force: true });
  fs.rmSync(path.join(modelsDir, visionFile(file)), { force: true });
}

/** Where a model's picture part (mmproj) is kept. */
export const visionFile = (model: string) => `mmproj-${model}`;
const isVisionFile = (f: string) => f.startsWith('mmproj-');

/** Download a catalog model, with its picture part when it has one; `visionOnly` adds just the picture part. */
export function downloadCatalog(id: string, visionOnly = false) {
  const m = CATALOG.find((x) => x.id === id);
  if (!m) throw new Error('No such model in the list.');
  if (!visionOnly && !fs.existsSync(path.join(modelsDir, m.file))) startDownload(`https://huggingface.co/${m.repo}/resolve/main/${m.file}`, m.file);
  if (m.vision && !fs.existsSync(path.join(modelsDir, visionFile(m.file)))) startDownload(`https://huggingface.co/${m.repo}/resolve/main/${m.vision}`, visionFile(m.file));
  else if (visionOnly) throw new Error(m.vision ? 'Its picture part is already downloaded.' : `${m.name} cannot look at pictures.`);
}

/** Downloaded models (not their picture parts), and whether each can look at pictures. */
export function installedModels(): { file: string; bytes: number; vision: boolean }[] {
  try {
    const all = fs.readdirSync(modelsDir).filter((f) => f.endsWith('.gguf'));
    return all.filter((f) => !isVisionFile(f)).map((f) => ({ file: f, bytes: fs.statSync(path.join(modelsDir, f)).size, vision: all.includes(visionFile(f)) && !visionBroken.has(f) }));
  } catch { return []; }
}

/** Models whose picture part would not load with this engine: they run without it. */
const visionBroken = new Set<string>();

// ---------- Hugging Face ----------

export async function searchHub(q: string) {
  const r = await fetch(`https://huggingface.co/api/models?search=${encodeURIComponent(q.trim())}&filter=gguf&sort=downloads&direction=-1&limit=25`, { headers: { 'user-agent': 'YakkBot' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`Hugging Face answered HTTP ${r.status}`);
  return ((await r.json()) as any[]).map((m) => ({ repo: String(m.id ?? m.modelId), downloads: Number(m.downloads ?? 0), likes: Number(m.likes ?? 0) }));
}

export async function hubFiles(repoOrUrl: string) {
  const parts = repoOrUrl.trim().replace(/^https?:\/\//, '').replace(/^huggingface\.co\//, '').split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('Use owner/name, like bartowski/Qwen_Qwen3.5-2B-GGUF');
  const repo = `${parts[0]}/${parts[1]}`;
  const r = await fetch(`https://huggingface.co/api/models/${repo}/tree/main?recursive=true`, { headers: { 'user-agent': 'YakkBot' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`Hugging Face answered HTTP ${r.status}`);
  return ((await r.json()) as any[])
    .filter((f) => typeof f.path === 'string' && /\.gguf$/i.test(f.path) && !/mmproj/i.test(f.path))
    .map((f) => ({ repo, path: f.path as string, file: (f.path as string).split('/').pop()!, bytes: Number(f.lfs?.size ?? f.size ?? 0), url: `https://huggingface.co/${repo}/resolve/main/${f.path}` }))
    .sort((a, b) => a.bytes - b.bytes);
}

// ---------- running one ----------

let running: { file: string; proc: ChildProcess } | null = null;
/** Models the graphics card could not load this run; they go on the processor. */
const gpuBroken = new Set<string>();
let state: { state: 'stopped' | 'starting' | 'running' | 'failed'; error?: string } = { state: 'stopped' };
let starting: Promise<void> | null = null;
const logFile = path.join(env.dataDir, 'llama-server.log');

const healthy = () => fetch(`http://127.0.0.1:${LOCAL_PORT}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);

// The model engine goes when the server does (a closed window, docker stop), so it never keeps memory on its own.
process.once('exit', () => { try { running?.proc.kill(); } catch { /* gone */ } });

export function stopModel() {
  running?.proc.kill();
  running = null;
  state = { state: 'stopped' };
}

/** An older llama-server (before --load-mode): it takes --mlock / --no-mmap and a bare -fa. Checked once. */
const legacySeen = new Map<string, boolean>();
function legacyEngine(bin: string): boolean {
  if (!legacySeen.has(bin)) {
    let help = '';
    try { help = execFileSync(bin, ['--help'], { timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).toString(); } catch (e: any) { help = String(e?.stdout ?? '') + String(e?.stderr ?? ''); }
    legacySeen.set(bin, !!help && !help.includes('--load-mode'));
  }
  return legacySeen.get(bin)!;
}

/** Starts llama-server with this model unless it already runs it, and waits until it answers. */
export function useModel(file: string, ctx = 12288): Promise<void> {
  const speed = localSpeed();
  // Only what changes how the engine starts (not the prompt, thinking or reply length) restarts it.
  const { shortPrompt: _p, thinking: _t, maxReply: _m, warmStart: _w, unloadInBackground: _u, processor: _c, ...engineSide } = speed;
  const sig = JSON.stringify(engineSide);
  // Defined before it is used below: calling it from the health check's callback crashed before 0.9.9.
  const restart = () => { stopModel(); return useModel(file, ctx); };
  if (running?.file === file && (running as any).ctx === ctx && (running as any).sig === sig && running.proc.exitCode === null && state.state === 'running') return healthy().then((ok) => (ok ? undefined : restart()));
  if (starting) return starting.then(() => useModel(file, ctx));
  starting = (async () => {
    const bin = engine();
    if (!bin) throw new Error(env.isTermux ? 'The model engine is not installed. In Termux run: pkg install llama-cpp' : 'The model engine (llama-server from llama.cpp) is not installed or not on the PATH.');
    const model = path.join(modelsDir, file);
    if (!safeName(file) || !fs.existsSync(model)) throw new Error(`The model ${file} is not downloaded. Download it in Settings > On-device models.`);
    stopModel();
    state = { state: 'starting' };
    // Threads and graphics from a look at this device (fast cores, battery, heat, GPU).
    const hw = scanHere();
    const threads = speed.threads || hw.threads;
    const args = ['-m', model, '--host', '127.0.0.1', '--port', String(LOCAL_PORT), '-c', String(ctx), '-t', String(threads), '--jinja', '-np', '1', '-a', file];
    // The graphics card, when there is one worth using, unless Speed › Processor says CPU or it failed this model.
    const onGpu = !!hw.gpu?.used && speed.processor !== 'cpu' && !gpuBroken.has(file);
    if (onGpu) args.push('-ngl', '999');
    // The Speed settings (all Auto unless picked), in the form this llama-server understands.
    args.push(...engineArgs(speed, legacyEngine(bin)));
    // Its picture part, when downloaded: then the model can look at photos and screenshots.
    const proj = path.join(modelsDir, visionFile(file));
    const withVision = fs.existsSync(proj) && !visionBroken.has(file);
    if (withVision) args.push('--mmproj', proj);
    const out = fs.openSync(logFile, 'w');
    const proc = spawn(bin, args, { stdio: ['ignore', out, out] });
    fs.closeSync(out);
    running = { file, proc, ctx, sig } as any;
    let exited = false;
    proc.on('exit', () => { exited = true; if (running?.proc === proc) { running = null; if (state.state === 'running') state = { state: 'stopped' }; } });
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 700));
      if (exited) {
        const tail = fs.readFileSync(logFile, 'utf8').slice(-600);
        // A picture part this engine cannot load should not stop the model itself: run it without one.
        if (withVision) { visionBroken.add(file); starting = null; return useModel(file, ctx); }
        // Too big for the card's memory, or a driver problem: run it on the processor instead.
        if (onGpu) { gpuBroken.add(file); starting = null; return useModel(file, ctx); }
        state = { state: 'failed', error: tail || 'The model engine stopped.' };
        throw new Error(`The model could not start (often: not enough free memory; try a smaller one). ${tail.slice(-300)}`);
      }
      if (await healthy()) { state = { state: 'running' }; return; }
    }
    stopModel();
    state = { state: 'failed', error: 'Timed out loading the model.' };
    throw new Error('The model took too long to load. Try a smaller one.');
  })().finally(() => { starting = null; });
  return starting;
}

export function localStatus() {
  return {
    engine: !!engine(),
    engineHint: engine() ? null : env.isTermux ? 'pkg install llama-cpp' : 'install llama.cpp (llama-server)',
    ramGb: Math.round(ramGb() * 10) / 10,
    recommended: recommended(),
    state: state.state,
    running: running?.file ?? '',
    ...(state.error ? { error: state.error } : {}),
    catalog: CATALOG.map((m) => ({ ...m, fits: ramGb() >= m.minRamGb - 0.5 })),
    dir: modelsDir,
    installed: installedModels(),
    downloads: [...downloads.values()].map(({ ctrl: _c, ...d }) => d),
  };
}
