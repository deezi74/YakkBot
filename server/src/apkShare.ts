import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'hono';
import { env } from './env.js';

/**
 * A built app (APK) handed to the YakkBot Android app for installing. The Android side downloads it
 * from this server over 127.0.0.1 with a one-off link, which works whether the server runs inside
 * the app's own Linux or in Termux. Links are random, last 30 minutes, and only serve .apk files.
 */

const shares = new Map<string, { file: string; until: number }>();
const TTL = 30 * 60_000;

export function shareApk(file: string): string {
  for (const [k, v] of shares) if (v.until < Date.now()) shares.delete(k);
  const token = crypto.randomBytes(24).toString('hex');
  shares.set(token, { file, until: Date.now() + TTL });
  return `http://127.0.0.1:${env.port}/apk/${token}/${encodeURIComponent(path.basename(file))}`;
}

export function apkRoute(c: Context) {
  const s = shares.get(c.req.param('token') ?? '');
  if (!s || s.until < Date.now() || !s.file.endsWith('.apk') || !fs.existsSync(s.file)) return c.text('Not found', 404);
  const body = fs.readFileSync(s.file);
  return c.body(body, 200, { 'content-type': 'application/vnd.android.package-archive', 'content-length': String(body.length), 'cache-control': 'no-store' });
}
