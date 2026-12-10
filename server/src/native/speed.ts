import { db, now } from '../db.js';

/**
 * How fast each model really is on this setup, learned from every reply (and from the speed test on
 * the On-device models page). Auto uses it to put the quickest model first and to send big jobs to the
 * fastest one. Kept as a running average, so a busy moment does not throw it off.
 *
 *   read:  prompt tokens the model takes in per second (how fast it reads a long conversation)
 *   write: tokens it writes per second
 *   wait:  milliseconds before the first word
 */
db.exec(`CREATE TABLE IF NOT EXISTS model_speed (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  read_tps REAL,
  write_tps REAL,
  wait_ms REAL,
  samples INTEGER NOT NULL DEFAULT 0,
  tested_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model)
)`);

export interface Speed { read: number | null; write: number | null; wait: number | null; samples: number; testedAt: number | null; at: number }

const blend = (old: number | null, next: number | undefined, w: number) =>
  next === undefined || !Number.isFinite(next) || next <= 0 ? old : old == null ? next : old * (1 - w) + next * w;

/** Record what one reply showed. `test` marks a run of the speed test. */
export function noteSpeed(provider: string, model: string, s: { read?: number; write?: number; wait?: number }, test = false) {
  if (!provider || !model) return;
  const old = speedOf(provider, model);
  const w = old && old.samples >= 3 ? 0.3 : 0.6;
  const read = blend(old?.read ?? null, s.read, w);
  const write = blend(old?.write ?? null, s.write, w);
  const wait = blend(old?.wait ?? null, s.wait, w);
  db.prepare(`INSERT INTO model_speed(provider,model,read_tps,write_tps,wait_ms,samples,tested_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(provider,model) DO UPDATE SET read_tps=excluded.read_tps, write_tps=excluded.write_tps, wait_ms=excluded.wait_ms,
      samples=excluded.samples, tested_at=COALESCE(excluded.tested_at, model_speed.tested_at), updated_at=excluded.updated_at`)
    .run(provider, model, read, write, wait, (old?.samples ?? 0) + 1, test ? now() : null, now());
}

export function speedOf(provider: string, model: string): Speed | null {
  const r = db.prepare('SELECT * FROM model_speed WHERE provider=? AND model=?').get(provider, model) as any;
  return r ? { read: r.read_tps, write: r.write_tps, wait: r.wait_ms, samples: r.samples, testedAt: r.tested_at, at: r.updated_at } : null;
}

export function allSpeeds(provider?: string): ({ provider: string; model: string } & Speed)[] {
  const rows = (provider ? db.prepare('SELECT * FROM model_speed WHERE provider=?').all(provider) : db.prepare('SELECT * FROM model_speed').all()) as any[];
  return rows.map((r) => ({ provider: r.provider, model: r.model, read: r.read_tps, write: r.write_tps, wait: r.wait_ms, samples: r.samples, testedAt: r.tested_at, at: r.updated_at }));
}

/**
 * Seconds a model would take for a job of this size: reading `readTokens` and writing `writeTokens`.
 * Unknown models get a cautious guess: an on-device model is assumed slow, a server fairly quick.
 */
export function secondsFor(provider: string, model: string, readTokens: number, writeTokens = 300): number {
  const s = speedOf(provider, model);
  const onDevice = provider === 'phone';
  const read = s?.read ?? (onDevice ? 40 : 800);
  const write = s?.write ?? (onDevice ? 8 : 40);
  const wait = (s?.wait ?? (onDevice ? 3000 : 1500)) / 1000;
  return wait + readTokens / read + writeTokens / write;
}

/** The quickest of these for a job of this size (stable: equal ones keep their order). */
export function fastest<T extends { provider: string; model: string }>(list: T[], readTokens: number): T | undefined {
  let best: T | undefined;
  let bestS = Infinity;
  for (const c of list) {
    const s = secondsFor(c.provider, c.model, readTokens);
    if (s < bestS - 0.01) { best = c; bestS = s; }
  }
  return best;
}
