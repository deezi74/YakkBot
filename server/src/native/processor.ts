import { db, now } from '../db.js';
import type { LocalSpeed } from './speedSettings.js';

/**
 * CPU or GPU for a model on this device (Speed › Processor).
 *
 * The YakkBot app has a second engine part that runs a model on the phone's graphics chip (OpenCL,
 * made for Qualcomm Adreno GPUs). Whether it is faster depends on the phone, the model and its
 * format, so Auto uses it only for a model where the speed test measured it faster than the
 * processor. A GPU that fails to load a model, or crashes while answering, is not tried again for that
 * model until the next speed test.
 */

db.exec(`CREATE TABLE IF NOT EXISTS processor_speed (
  model TEXT NOT NULL,
  processor TEXT NOT NULL,
  read_tps REAL,
  write_tps REAL,
  failed TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (model, processor)
)`);

export type Processor = 'cpu' | 'gpu';
export interface ProcessorSpeed { read: number | null; write: number | null; failed: string | null; at: number }

export function noteProcessorSpeed(model: string, processor: Processor, s: { read?: number; write?: number }) {
  db.prepare(`INSERT INTO processor_speed(model,processor,read_tps,write_tps,failed,at) VALUES (?,?,?,?,NULL,?)
    ON CONFLICT(model,processor) DO UPDATE SET read_tps=excluded.read_tps, write_tps=excluded.write_tps, failed=NULL, at=excluded.at`)
    .run(model, processor, s.read ?? null, s.write ?? null, now());
}

/** The GPU could not run this model (it did not load, or it crashed). Auto then keeps it on the CPU. */
export function noteGpuFailed(model: string, why: string) {
  db.prepare(`INSERT INTO processor_speed(model,processor,read_tps,write_tps,failed,at) VALUES (?,'gpu',NULL,NULL,?,?)
    ON CONFLICT(model,processor) DO UPDATE SET failed=excluded.failed, at=excluded.at`).run(model, why.slice(0, 300), now());
}

export function processorSpeeds(model: string): Partial<Record<Processor, ProcessorSpeed>> {
  const rows = db.prepare('SELECT * FROM processor_speed WHERE model=?').all(model) as any[];
  return Object.fromEntries(rows.map((r) => [r.processor, { read: r.read_tps, write: r.write_tps, failed: r.failed, at: r.at }]));
}

export function allProcessorSpeeds(): Record<string, Partial<Record<Processor, ProcessorSpeed>>> {
  const out: Record<string, Partial<Record<Processor, ProcessorSpeed>>> = {};
  for (const r of db.prepare('SELECT * FROM processor_speed').all() as any[]) (out[r.model] ??= {})[r.processor as Processor] = { read: r.read_tps, write: r.write_tps, failed: r.failed, at: r.at };
  return out;
}

/** Seconds for a typical turn here: reading 3,000 tokens and writing 300. */
const turnSeconds = (s?: ProcessorSpeed) => (s?.read && s?.write ? 3000 / s.read + 300 / s.write : Infinity);

/** Whether the GPU measured clearly faster (10% or more) than the CPU for this model. */
export function gpuFaster(model: string): boolean {
  const s = processorSpeeds(model);
  if (!s.gpu || s.gpu.failed) return false;
  return turnSeconds(s.gpu) < turnSeconds(s.cpu) * 0.9;
}

/** The processor to load this model on, from the setting and what the speed test found. */
export function processorFor(model: string, speed: LocalSpeed): Processor {
  if (speed.processor === 'cpu') return 'cpu';
  if (speed.processor === 'gpu') return 'gpu';
  return gpuFaster(model) ? 'gpu' : 'cpu';
}
