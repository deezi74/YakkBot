import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { env } from '../env.js';

/**
 * What this device is and what it can give a model right now: kind, processor layout, memory,
 * storage, battery and heat, and graphics. The YakkBot app reports the phone's side itself (it can
 * see the battery and heat, which Linux inside the app cannot); here we look on our own for Termux,
 * Linux, macOS and Windows.
 */
export interface HardwareProfile {
  kind: 'phone' | 'tablet' | 'computer';
  os: string;
  chip?: string;
  cores: number;
  /** Cores of the fast kind (phones mix fast and power-saving cores). */
  fastCores: number;
  ramGb: number;
  freeRamGb: number;
  storageFreeGb?: number;
  battery?: { percent: number; charging: boolean; tempC?: number } | null;
  /** 0 cool … 6 shutting down (Android's thermal status), when known. */
  heat?: number | null;
  gpu?: { kind: 'vulkan' | 'cuda' | 'metal' | 'none'; name?: string; used: boolean };
  /** Threads the model engine should use right now, and why. */
  threads: number;
  threadsWhy: string;
}

const read = (p: string): string | null => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return null; } };

/** Highest speed (kHz) of each core, from Linux's cpufreq; empty when it is not readable. */
function coreSpeeds(): number[] {
  const out: number[] = [];
  for (let i = 0; i < 64; i++) {
    const v = read(`/sys/devices/system/cpu/cpu${i}/cpufreq/cpuinfo_max_freq`);
    if (v === null) { if (i >= os.cpus().length) break; continue; }
    out.push(Number(v) || 0);
  }
  return out;
}

/** Cores within 70% of the fastest one: the ones worth giving a model. */
export function countFastCores(speeds: number[], total: number): number {
  const known = speeds.filter((s) => s > 0);
  if (known.length < 2) return total;
  const top = Math.max(...known);
  return Math.max(1, known.filter((s) => s >= top * 0.7).length);
}

function freeRam(): number {
  const m = read('/proc/meminfo');
  const avail = m && /MemAvailable:\s+(\d+)/.exec(m);
  return avail ? Number(avail[1]) / 1e6 : os.freemem() / 1e9;
}

function storageFree(): number | undefined {
  try { const s = (fs as any).statfsSync(env.dataDir); return (s.bavail * s.bsize) / 1e9; } catch { return undefined; }
}

function battery(): HardwareProfile['battery'] {
  const base = ['/sys/class/power_supply/battery', '/sys/class/power_supply/BAT0', '/sys/class/power_supply/BAT1'].find((p) => fs.existsSync(`${p}/capacity`));
  if (!base) return null;
  const percent = Number(read(`${base}/capacity`));
  const status = read(`${base}/status`) ?? '';
  const temp = Number(read(`${base}/temp`));
  return Number.isFinite(percent) ? { percent, charging: /charging|full/i.test(status) && !/discharging/i.test(status), ...(temp ? { tempC: temp / 10 } : {}) } : null;
}

let gpuSeen: HardwareProfile['gpu'] | undefined;
function gpu(): HardwareProfile['gpu'] {
  if (gpuSeen) return gpuSeen;
  if (process.platform === 'darwin' && process.arch === 'arm64') return (gpuSeen = { kind: 'metal', name: 'Apple GPU', used: true });
  try {
    const name = execFileSync('nvidia-smi', ['--query-gpu=name', '--format=csv,noheader'], { timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n')[0];
    if (name) return (gpuSeen = { kind: 'cuda', name, used: true });
  } catch { /* no NVIDIA card */ }
  // A llama-server built for Vulkan (the Windows app ships one): AMD, NVIDIA and Intel Arc cards.
  if (process.env.YAKK_ENGINE_GPU === 'vulkan') {
    const card = pickVulkanCard(graphicsCards());
    if (card) return (gpuSeen = { kind: 'vulkan', name: card, used: true });
  }
  return (gpuSeen = { kind: 'none', used: false });
}

/** Names of this computer's graphics chips (Windows), or of their makers (Linux). */
function graphicsCards(): string[] {
  try {
    if (process.platform === 'win32') {
      return execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-CimInstance Win32_VideoController).Name'], { timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString().split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    }
    const makers: Record<string, string> = { '0x1002': 'AMD Radeon RX', '0x10de': 'NVIDIA GeForce', '0x8086': 'Intel' };
    return fs.readdirSync('/sys/class/drm').filter((d) => /^card\d+$/.test(d)).map((d) => makers[read(`/sys/class/drm/${d}/device/vendor`) ?? ''] ?? '').filter(Boolean);
  } catch { return []; }
}

/**
 * The card worth giving a model: a dedicated one (Radeon RX, GeForce, Arc...). A chip built into the
 * processor shares the computer's memory and is rarely faster than the processor itself, so it is skipped.
 */
export function pickVulkanCard(names: string[]): string | null {
  const dedicated = /\b(RX|Radeon Pro|Radeon VII|GeForce|RTX|GTX|Quadro|Tesla|Arc)\b/i;
  const builtIn = /Microsoft Basic|Remote Display|Parsec|Virtual|Intel\(R\) (UHD|HD|Iris)/i;
  return names.find((n) => dedicated.test(n) && !builtIn.test(n)) ?? null;
}

/**
 * Threads for the model engine. Phones: the fast cores, fewer when the battery is low or it runs
 * hot, so it does not drain or throttle. Computers: about one per real core, leaving one free.
 */
export function pickThreads(p: Pick<HardwareProfile, 'kind' | 'cores' | 'fastCores' | 'battery' | 'heat'>): { threads: number; why: string } {
  if (p.kind === 'computer') {
    const physical = Math.max(1, Math.floor(p.cores / (p.cores >= 8 && process.platform !== 'darwin' ? 2 : 1)));
    return { threads: Math.max(2, Math.min(16, physical - (physical > 4 ? 1 : 0))), why: 'one per processor core, one left free' };
  }
  const fast = Math.max(2, Math.min(8, p.fastCores));
  const hot = (p.heat ?? 0) >= 3 || (p.battery?.tempC ?? 0) >= 42;
  const low = p.battery && !p.battery.charging && p.battery.percent <= 20;
  if (hot) return { threads: Math.max(2, Math.floor(fast / 2)), why: 'running warm, so it takes it easy' };
  if (low) return { threads: Math.max(2, Math.floor(fast / 2)), why: 'battery low, so it saves power' };
  if (p.battery?.charging) return { threads: fast, why: 'charging, so all the fast cores' };
  return { threads: Math.max(2, Math.min(fast, 6)), why: 'on battery, the fast cores' };
}

/** This device as seen from here (Termux, Linux, macOS, Windows). */
export function scanHere(): HardwareProfile {
  const cores = os.cpus().length || 1;
  const speeds = coreSpeeds();
  const kind: HardwareProfile['kind'] = env.isTermux ? 'phone' : 'computer';
  const b = kind === 'phone' ? battery() : null;
  const base = {
    kind, os: `${os.type()} ${os.release()}`, chip: os.cpus()[0]?.model?.trim() || undefined,
    cores, fastCores: countFastCores(speeds, cores), ramGb: os.totalmem() / 1e9, freeRamGb: freeRam(),
    storageFreeGb: storageFree(), battery: b, heat: null, gpu: kind === 'computer' ? gpu() : { kind: 'none' as const, used: false },
  };
  const t = pickThreads(base);
  return { ...base, threads: t.threads, threadsWhy: t.why };
}

/** Context (tokens) worth giving a model of this size here: more when there is memory to spare. */
export function pickContext(totalGb: number, kind: HardwareProfile['kind']): number {
  if (kind === 'computer') return totalGb >= 15 ? 32768 : totalGb >= 7 ? 24576 : 16384;
  return totalGb >= 11 ? 32768 : totalGb >= 7 ? 24576 : 16384;
}
