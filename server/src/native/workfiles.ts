import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Files the user hands a bot to take apart, fix and improve.
 *
 * An upload lands in uploads/ in the Library (the group's Library in a group chat), a .zip unpacked
 * into its own folder. A copy of what came in is kept under uploads/.originals/, so the bots (and the
 * user) can see exactly what was changed, and the work goes back as a .zip.
 */

export const UPLOADS = 'uploads';
export const ORIGINALS = path.join(UPLOADS, '.originals');
/** Biggest single upload, and most an unpacked .zip may hold. */
export const MAX_UPLOAD = 200 * 1024 * 1024;
const MAX_UNPACKED = 500 * 1024 * 1024;
const MAX_FILES = 5000;

const inside = (root: string, p: string) => { const r = path.relative(root, p); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };

/** A file or folder name as the user gave it, made safe to keep (no folders, no odd characters). */
export function cleanName(name: string): string {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? '';
  const n = base.replace(/[\0-\x1f<>:"|?*]+/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
  return n || 'file';
}

/** A path inside an upload (a folder picked as a whole sends its own paths), made safe. */
export function cleanRel(rel: string): string | null {
  const parts = String(rel ?? '').replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  if (!parts.length || parts.some((s) => s === '..')) return null;
  return parts.map(cleanName).join('/');
}

/** A name that is not taken yet in dir: "app.zip", then "app (2).zip"... */
function freeName(dir: string, name: string): string {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 2; ; i++) { const n = `${stem} (${i})${ext}`; if (!fs.existsSync(path.join(dir, n))) return n; }
}

export interface Saved { path: string; files: number; bytes: number; unpacked: boolean }

/**
 * Keep one upload under uploads/ in root. A .zip is unpacked into a folder of its own name; a file
 * from a folder the user picked keeps its place in that folder (rel, e.g. "myapp/src/main.js"; the
 * whole folder is then one upload). Everything also goes into uploads/.originals/ as it came.
 */
export function saveUpload(root: string, name: string, data: Buffer, rel?: string): Saved {
  if (data.length > MAX_UPLOAD) throw new Error(`${name} is over ${MAX_UPLOAD / 1024 / 1024} MB.`);
  const up = path.join(root, UPLOADS);
  const orig = path.join(root, ORIGINALS);
  fs.mkdirSync(up, { recursive: true });
  const keep = (relPath: string, buf: Buffer) => {
    for (const base of [up, orig]) {
      const f = path.resolve(base, relPath);
      if (!inside(base, f)) throw new Error(`Refused a file outside the uploads folder: ${relPath}`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, buf);
    }
  };
  if (rel) {
    const r = cleanRel(rel);
    if (!r) throw new Error(`Refused the path ${rel}.`);
    keep(r, data);
    return { path: `${UPLOADS}/${r}`, files: 1, bytes: data.length, unpacked: false };
  }
  const clean = cleanName(name);
  if (/\.zip$/i.test(clean) && isZip(data)) {
    const folder = freeName(up, clean.replace(/\.zip$/i, '') || 'upload');
    const entries = readZip(data);
    // A zip that holds one folder with everything in it: drop that extra level.
    const tops = new Set(entries.map((e) => e.name.split('/')[0]));
    const strip = tops.size === 1 && entries.every((e) => e.name.includes('/'));
    let bytes = 0;
    for (const e of entries) {
      const r = cleanRel(strip ? e.name.split('/').slice(1).join('/') : e.name);
      if (!r || /(^|\/)__MACOSX(\/|$)|(^|\/)\.DS_Store$/.test(r)) continue;
      keep(`${folder}/${r}`, e.data);
      bytes += e.data.length;
    }
    return { path: `${UPLOADS}/${folder}`, files: entries.length, bytes, unpacked: true };
  }
  const file = freeName(up, clean);
  keep(file, data);
  return { path: `${UPLOADS}/${file}`, files: 1, bytes: data.length, unpacked: false };
}

// ---------- zip, without needing zip or unzip on the device ----------

const isZip = (b: Buffer) => b.length >= 22 && b.readUInt32LE(0) === 0x04034b50;

/** The files in a .zip, unpacked in memory, with limits so a zip bomb can't fill the phone. */
export function readZip(buf: Buffer): { name: string; data: Buffer }[] {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('That is not a zip file, or it is damaged.');
  const count = buf.readUInt16LE(e + 10);
  if (count > MAX_FILES) throw new Error(`The zip holds ${count} files; the most is ${MAX_FILES}.`);
  let cd = buf.readUInt32LE(e + 16);
  const out: { name: string; data: Buffer }[] = [];
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (cd + 46 > buf.length || buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('The zip file is damaged.');
    const flags = buf.readUInt16LE(cd + 8);
    const method = buf.readUInt16LE(cd + 10);
    const csize = buf.readUInt32LE(cd + 20);
    const size = buf.readUInt32LE(cd + 24);
    const nameLen = buf.readUInt16LE(cd + 28);
    const extraLen = buf.readUInt16LE(cd + 30);
    const commentLen = buf.readUInt16LE(cd + 32);
    const local = buf.readUInt32LE(cd + 42);
    const name = buf.toString('utf8', cd + 46, cd + 46 + nameLen);
    cd += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new Error(`${name} is password-protected; send the zip without a password.`);
    total += size;
    if (total > MAX_UNPACKED) throw new Error(`Unpacked, the zip is over ${MAX_UNPACKED / 1024 / 1024} MB.`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    const content = method === 0 ? Buffer.from(data) : method === 8 ? zlib.inflateRawSync(data, { maxOutputLength: Math.max(size, 1) }) : null;
    if (!content) throw new Error(`${name} is packed in a way YakkBot can't unpack (use plain zip).`);
    out.push({ name, data: content });
  }
  return out;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Every file under dir (no hidden ones such as .git, no node_modules), as paths relative to it. */
export function walk(dir: string, max = MAX_FILES): string[] {
  const out: string[] = [];
  const go = (rel: string) => {
    for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (out.length >= max) return;
      if (d.name.startsWith('.') || d.name === 'node_modules') continue;
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) go(r);
      else if (d.isFile()) out.push(r);
    }
  };
  go('');
  return out.sort();
}

/** A .zip of a folder (or of one file). */
export function zipPaths(base: string, files: string[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let off = 0;
  for (const rel of files) {
    const data = fs.readFileSync(path.join(base, rel));
    const packed = zlib.deflateRawSync(data);
    const store = packed.length >= data.length;
    const body = store ? data : packed;
    const name = Buffer.from(rel, 'utf8');
    const crc = crc32(data);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(store ? 0 : 8, 8);
    h.writeUInt32LE(0, 10); h.writeUInt32LE(crc, 14); h.writeUInt32LE(body.length, 18); h.writeUInt32LE(data.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(0, 28);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(store ? 0 : 8, 10);
    c.writeUInt32LE(0, 12); c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    locals.push(h, name, body);
    central.push(c, name);
    off += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, ...central, end]);
}

// ---------- reading big files a piece at a time ----------

/** Lines that start something worth finding again: functions, classes, sections, headings. */
const LANDMARK = new RegExp([
  String.raw`^\s*(export\s+)?(default\s+)?(async\s+)?function\*?\s+[\w$]+`,
  String.raw`^\s*(export\s+)?(default\s+)?(abstract\s+)?(class|interface|enum|struct|trait|impl|object|record)\s+[\w$]+`,
  String.raw`^\s*(export\s+)?(const|let|var)\s+[\w$]+\s*=\s*(async\s*)?(\([^)]*\)|[\w$]+)\s*=>`,
  String.raw`^\s*(async\s+)?def\s+\w+`,
  String.raw`^\s*(pub\s+)?(async\s+)?fn\s+\w+`,
  String.raw`^\s*func\s+(\([^)]*\)\s*)?\w+`,
  String.raw`^\s*((public|private|protected|internal|static|final|override|suspend|open|abstract|synchronized)\s+)+[\w<>\[\],.?]+\s+\w+\s*\(`,
  String.raw`^\s*fun\s+[\w.<>]+`,
  String.raw`^\s*(local\s+)?function\s+[\w.:]+`,
  String.raw`^\s*(RegisterNetEvent|RegisterCommand|AddEventHandler|RegisterServerEvent|exports)\b`,
  String.raw`^#{1,4}\s+\S`,
  String.raw`^\s*\[[\w .-]+\]\s*$`,
  String.raw`^\s*<(section|template|script|style|main|header|footer|nav|form|body|head)\b`,
  String.raw`^\s*@(media|keyframes)\b`,
].join('|'));

export interface Outline { lines: number; chars: number; landmarks: { line: number; text: string }[]; parts: { from: number; to: number }[] }

/** Where things are in a text file, and how to read it in parts of about partChars characters each. */
export function outline(text: string, partChars: number): Outline {
  const lines = text.split('\n');
  const landmarks: { line: number; text: string }[] = [];
  lines.forEach((l, i) => { if (l.length < 300 && LANDMARK.test(l)) landmarks.push({ line: i + 1, text: l.trim().slice(0, 100) }); });
  const parts: { from: number; to: number }[] = [];
  let from = 1; let size = 0;
  lines.forEach((l, i) => {
    size += l.length + 1;
    if (size >= partChars && i + 1 > from) { parts.push({ from, to: i + 1 }); from = i + 2; size = 0; }
  });
  if (from <= lines.length) parts.push({ from, to: lines.length });
  return { lines: lines.length, chars: text.length, landmarks, parts };
}

// ---------- what changed ----------

/** A unified diff of two texts (line by line), with a little context around each change. */
export function diffText(a: string, b: string, nameA: string, nameB: string, context = 2): string {
  if (a === b) return '';
  const A = a.split('\n'); const B = b.split('\n');
  // The same start and end are not compared, so a change in a big file stays cheap.
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf); const b2 = B.slice(pre, B.length - suf);
  let ops: { t: ' ' | '-' | '+'; s: string }[];
  if (a2.length * b2.length > 4_000_000) {
    ops = [...a2.map((s) => ({ t: '-' as const, s })), ...b2.map((s) => ({ t: '+' as const, s }))];
  } else {
    // Longest common subsequence, then walk it.
    const n = a2.length; const m = b2.length;
    const L: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = a2[i] === b2[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    ops = [];
    let i = 0; let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a2[i] === b2[j]) { ops.push({ t: ' ', s: a2[i] }); i++; j++; }
      else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) ops.push({ t: '+', s: b2[j++] });
      else ops.push({ t: '-', s: a2[i++] });
    }
  }
  const all = [...A.slice(0, pre).map((s) => ({ t: ' ' as const, s })), ...ops, ...A.slice(A.length - suf).map((s) => ({ t: ' ' as const, s }))];
  // Hunks: the changed lines with `context` unchanged lines around them.
  const out = [`--- ${nameA}`, `+++ ${nameB}`];
  let k = 0;
  let la = 1; let lb = 1;
  const pos: { a: number; b: number }[] = all.map((o) => { const p = { a: la, b: lb }; if (o.t !== '+') la++; if (o.t !== '-') lb++; return p; });
  while (k < all.length) {
    if (all[k].t === ' ') { k++; continue; }
    const start = Math.max(0, k - context);
    let end = k;
    while (end < all.length) {
      if (all[end].t !== ' ') { end++; continue; }
      let run = 0;
      while (end + run < all.length && all[end + run].t === ' ') run++;
      if (end + run >= all.length || run > context * 2) { end = Math.min(all.length, end + context); break; }
      end += run;
    }
    const slice = all.slice(start, end);
    out.push(`@@ -${pos[start].a},${slice.filter((o) => o.t !== '+').length} +${pos[start].b},${slice.filter((o) => o.t !== '-').length} @@`);
    for (const o of slice) out.push(`${o.t}${o.s}`);
    k = end;
  }
  return out.join('\n');
}

// ---------- telling the bot what came with a message ----------

/** Library paths sent with a message that really are uploads in that Library. */
export function checkAttached(root: string, paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const out: string[] = [];
  for (const raw of paths.slice(0, 20)) {
    const r = cleanRel(String(raw ?? ''));
    if (!r || !r.startsWith(`${UPLOADS}/`) || r.startsWith(`${UPLOADS}/.originals`)) continue;
    const f = path.join(root, r);
    if (fs.existsSync(f) && !out.includes(r)) out.push(r);
  }
  return out;
}

/** "[Files attached: …]" for the bot, with where they are (absolute: a group's files are in the group's Library). */
export function attachedNote(root: string, paths: string[], absolute: boolean): string {
  if (!paths.length) return '';
  const parts = paths.map((r) => {
    const f = path.join(root, r);
    const shown = absolute ? f : r;
    try {
      if (fs.statSync(f).isDirectory()) return `${shown}/ (folder, ${walk(f).length} files)`;
      return `${shown} (${fs.statSync(f).size} bytes)`;
    } catch { return shown; }
  });
  return `[Files attached: ${parts.join('; ')}. A copy of how they came in is kept, so show_changes can compare. Look before you change anything: file_outline, then read_file a part at a time.]`;
}
