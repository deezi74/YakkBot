import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { githubAccount } from './accounts.js';
import { env } from './env.js';
import { shareApk } from './apkShare.js';
import { bridge, pairing } from './device.js';

/**
 * The github tool: what a bot does in the owner's GitHub account, through GitHub's API with the
 * token from Settings › Accounts. Enough to build an app the way a developer does: make a private
 * repository, push code to a working branch, let GitHub Actions build it, read the build log when it
 * fails, download the finished APK to the phone and install it, and open a pull request.
 *
 * It needs no git on the device: a whole folder goes up as one commit through the API, and a
 * repository comes down as a tarball. The token never appears in anything a bot sees.
 *
 * Pushing to the main branch, merging, deleting, and making anything public always ask the owner
 * first (see the gate in native/tools.ts); those asks have no "Always allow".
 */

const API = () => process.env.YAKK_GITHUB_API ?? 'https://api.github.com';
const headers = (token: string, accept = 'application/vnd.github+json') => ({
  authorization: `Bearer ${token}`, accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'YakkBot',
});

export async function gh(token: string, method: string, p: string, body?: unknown, timeoutMs = 60_000): Promise<any> {
  const r = await fetch(`${API()}${p}`, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: { ...headers(token), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  const j = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!r.ok) {
    const msg = typeof j === 'object' && j?.message ? j.message : String(text).slice(0, 200);
    const more = Array.isArray(j?.errors) ? ` (${j.errors.map((e: any) => e?.message ?? e?.code ?? JSON.stringify(e)).join('; ').slice(0, 300)})` : '';
    throw new Error(`GitHub ${r.status}: ${msg}${more}${hint(r.status, p, msg)}`);
  }
  return j;
}

/** What to do about the errors a missing token permission causes. */
function hint(status: number, p: string, msg: string): string {
  if (status === 401) return '. The GitHub token was refused: the owner needs to add a new one in Settings › Accounts.';
  if (status === 403 && /\/actions\/|workflow/i.test(p + msg)) return '. The token may be missing the workflow (classic) or Actions/Workflows (fine-grained) permission.';
  if (status === 403 && /DELETE|delete/i.test(msg)) return '. Deleting a repository needs the delete_repo permission on the token.';
  if (status === 403 || (status === 404 && /\/user\/repos|\/repos\/[^/]+\/[^/]+$/.test(p))) return '. The token may not have access to this repository or permission for this.';
  return '';
}

/** Raw bytes from GitHub (tarballs, build artifacts, release files, logs). Redirects are followed. */
async function ghBytes(token: string, p: string, accept?: string, timeoutMs = 600_000): Promise<Buffer> {
  const r = await fetch(`${API()}${p}`, { signal: AbortSignal.timeout(timeoutMs), headers: headers(token, accept), redirect: 'follow' });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    let msg = t.slice(0, 200);
    try { msg = JSON.parse(t).message ?? msg; } catch { /* not json */ }
    throw new Error(`GitHub ${r.status}: ${msg}${hint(r.status, p, msg)}`);
  }
  return Buffer.from(await r.arrayBuffer());
}

const acct = () => {
  const a = githubAccount();
  if (!a) throw new Error('GitHub is not connected. The owner can add a token in Settings › Accounts.');
  return a;
};

export const repoName = (login: string, repo: unknown) => {
  const r = String(repo ?? '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!r) throw new Error('Say which repository (repo).');
  if (!/^[\w.-]+(\/[\w.-]+)?$/.test(r)) throw new Error(`"${r}" is not a repository name.`);
  return r.includes('/') ? r : `${login}/${r}`;
};
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
const encRef = (b: string) => b.split('/').map(encodeURIComponent).join('/');
const cleanPath = (p: unknown) => {
  const s = String(p ?? '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/');
  if (!s || s.split('/').some((x) => x === '..' || x === '.')) throw new Error(`"${p}" is not a file path inside the repository.`);
  return s;
};

/** Branch names that count as the main branch: pushing there asks the owner. */
export const MAIN_BRANCHES = /^(main|master)$/i;
/** Whether a write lands on the main branch (no branch given means the default branch). */
export const writesMain = (a: any) => !String(a?.branch ?? '').trim() || MAIN_BRANCHES.test(String(a.branch).trim());

// ---------- where files go on this device ----------

const workspace = (botId: string) => { const d = path.join(env.libraryRoot, botId); fs.mkdirSync(d, { recursive: true }); return d; };
const inside = (dir: string, p: string) => p === dir || p.startsWith(dir + path.sep);

/** A folder in the bot's Library to put downloads in. Never outside it. */
export function outDir(botId: string, folder: unknown, fallback: string): string {
  const ws = workspace(botId);
  const want = String(folder ?? '').trim() || fallback;
  const p = path.resolve(ws, want.replace(/^~\/?/, ''));
  if (!inside(ws, p)) throw new Error(`Downloads go in your Library (${ws}). Give a folder inside it.`);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

/** A folder to push: anywhere the bot works, but never YakkBot's own data (its database and secrets). */
export function srcDir(botId: string, folder: unknown): string {
  const ws = workspace(botId);
  const raw = String(folder ?? '').trim();
  if (!raw) throw new Error('Say which folder to push (folder), for example "myapp" in your Library.');
  const p = path.resolve(ws, raw.startsWith('~') ? path.join(process.env.HOME ?? '/root', raw.slice(1)) : raw);
  if (inside(env.dataDir, p) && !inside(env.libraryRoot, p)) throw new Error("That folder holds YakkBot's own data and can't be pushed.");
  if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new Error(`There is no folder ${p}.`);
  return p;
}

const safeJoin = (dest: string, rel: string) => {
  const out = path.resolve(dest, rel);
  if (!inside(dest, out)) throw new Error(`Refused a file outside the folder: ${rel}`);
  return out;
};
const show = (botId: string, p: string) => { const ws = workspace(botId); return inside(ws, p) ? path.relative(ws, p) || '.' : p; };

// ---------- archives, without needing tar or unzip on the device ----------

/** Unpacks a .tar (GitHub's tarballs are gzipped; pass the gunzipped bytes). Drops the top folder. */
export function untar(buf: Buffer, dest: string, strip = 1): number {
  let off = 0; let n = 0; let longName: string | null = null; let paxPath: string | null = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (s: number, l: number) => h.subarray(s, s + l).toString('utf8').replace(/\0[\s\S]*$/, '');
    let name = str(0, 100);
    const prefix = str(345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(str(124, 12).trim() || '0', 8) || 0;
    const mode = parseInt(str(100, 8).trim() || '644', 8) || 0o644;
    const type = String.fromCharCode(h[156] || 48);
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8')); paxPath = m ? m[1] : null; continue; }
    if (type === 'g') continue;
    if (type === 'L') { longName = body.toString('utf8').replace(/\0[\s\S]*$/, ''); continue; }
    const full = paxPath ?? longName ?? name;
    paxPath = longName = null;
    const rel = full.split('/').filter(Boolean).slice(strip).join('/');
    if (!rel) continue;
    const out = safeJoin(dest, rel);
    if (type === '5') { fs.mkdirSync(out, { recursive: true }); continue; }
    if (type !== '0' && type !== '7') continue; // links and devices are skipped
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, body);
    if (mode & 0o111) fs.chmodSync(out, 0o755);
    n++;
  }
  return n;
}

/** Unpacks a .zip (build artifacts come as zips). Returns the files written. */
export function unzip(buf: Buffer, dest: string): string[] {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('The download is not a zip file.');
  const count = buf.readUInt16LE(e + 10);
  let cd = buf.readUInt32LE(e + 16);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('The zip file is damaged.');
    const method = buf.readUInt16LE(cd + 10);
    const csize = buf.readUInt32LE(cd + 20);
    const nameLen = buf.readUInt16LE(cd + 28);
    const extraLen = buf.readUInt16LE(cd + 30);
    const commentLen = buf.readUInt16LE(cd + 32);
    const local = buf.readUInt32LE(cd + 42);
    const name = buf.toString('utf8', cd + 46, cd + 46 + nameLen);
    cd += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    const content = method === 0 ? data : method === 8 ? zlib.inflateRawSync(data) : null;
    if (!content) throw new Error(`${name} is packed in a way this can't unpack.`);
    const file = safeJoin(dest, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    out.push(file);
  }
  return out;
}

// ---------- commits through the API ----------

export interface FileChange { path: string; content?: string; base64?: string; exec?: boolean; remove?: boolean }

async function branchHead(T: string, repo: string, branch: string): Promise<string | null> {
  try { return (await gh(T, 'GET', `/repos/${repo}/git/ref/heads/${encRef(branch)}`)).object.sha; }
  catch (e: any) { if (/GitHub (404|409)/.test(e.message)) return null; throw e; }
}

async function repoInfo(T: string, repo: string) { return gh(T, 'GET', `/repos/${repo}`); }

/** Refuse writing to the default branch under another name than main/master, which the ask wouldn't catch. */
function guardMain(a: any, def: string) {
  const b = String(a?.branch ?? '').trim();
  if (b && b === def && !MAIN_BRANCHES.test(b)) throw new Error(`"${b}" is this repository's main branch. Leave branch out so the owner is asked first, or use a working branch.`);
}

/** All the changes as one commit on a branch (made from `from`, or the default branch, when it doesn't exist). */
export async function commitFiles(T: string, repo: string, branch: string | undefined, files: FileChange[], message: string, from?: string) {
  const info = await repoInfo(T, repo);
  const def: string = info.default_branch || 'main';
  const target = String(branch ?? '').trim() || def;
  let head = await branchHead(T, repo, target);
  let created = false;
  if (!head) {
    let base = await branchHead(T, repo, from || def);
    if (!base) {
      // An empty repository has no commit to build on: start it with a README.
      await gh(T, 'PUT', `/repos/${repo}/contents/README.md`, { message: 'Start the repository', content: Buffer.from(`# ${info.name}\n`).toString('base64'), branch: def });
      base = await branchHead(T, repo, def);
      if (!base) throw new Error('Could not start the empty repository.');
      if (target === def) head = base;
    }
    if (!head) { await gh(T, 'POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${target}`, sha: base }); head = base; created = true; }
  }
  const parent = await gh(T, 'GET', `/repos/${repo}/git/commits/${head}`);
  const tree: any[] = [];
  let i = 0;
  const work = files.slice();
  const one = async () => {
    for (;;) {
      const f = work[i++];
      if (!f) return;
      const p = cleanPath(f.path);
      if (f.remove) { tree.push({ path: p, mode: '100644', type: 'blob', sha: null }); continue; }
      const blob = await gh(T, 'POST', `/repos/${repo}/git/blobs`, f.base64 !== undefined ? { content: f.base64, encoding: 'base64' } : { content: f.content ?? '', encoding: 'utf-8' }, 180_000);
      tree.push({ path: p, mode: f.exec ? '100755' : '100644', type: 'blob', sha: blob.sha });
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, work.length || 1) }, one));
  const t = await gh(T, 'POST', `/repos/${repo}/git/trees`, { base_tree: parent.tree.sha, tree }, 180_000);
  if (t.sha === parent.tree.sha) return { sha: head, changed: false, created, branch: target, def };
  const c = await gh(T, 'POST', `/repos/${repo}/git/commits`, { message, tree: t.sha, parents: [head] });
  await gh(T, 'PATCH', `/repos/${repo}/git/refs/heads/${encRef(target)}`, { sha: c.sha });
  return { sha: c.sha as string, changed: true, created, branch: target, def };
}

// ---------- reading a folder to push ----------

const SKIP_DIRS = new Set(['.git', 'node_modules', '.gradle', 'build', '.idea', '.cxx', '.externalNativeBuild', '__pycache__', '.venv', '.next']);
/** Files that usually hold secrets: never pushed. */
const SECRET_FILE = /^(\.env(\..*)?|local\.properties|.*\.(jks|keystore|p12|pem|key)|google-services\.json|id_rsa.*|id_ed25519.*)$/i;
const MAX_FILES = 1500;
const MAX_FILE = 50 * 1024 * 1024;
const MAX_TOTAL = 150 * 1024 * 1024;

export function readFolder(root: string) {
  const files: FileChange[] = [];
  const skipped: string[] = [];
  let total = 0;
  const walk = (dir: string) => {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (d.isDirectory()) { if (SKIP_DIRS.has(d.name)) skipped.push(`${rel}/`); else walk(full); continue; }
      if (!d.isFile()) continue;
      if (SECRET_FILE.test(d.name)) { skipped.push(`${rel} (may hold secrets)`); continue; }
      const st = fs.statSync(full);
      if (st.size > MAX_FILE) { skipped.push(`${rel} (over 50 MB)`); continue; }
      if (files.length >= MAX_FILES) throw new Error(`The folder has more than ${MAX_FILES} files. Push a smaller folder, or leave out generated files.`);
      total += st.size;
      if (total > MAX_TOTAL) throw new Error('The folder is over 150 MB. Leave out build output and large media.');
      files.push({ path: rel, base64: fs.readFileSync(full).toString('base64'), exec: (st.mode & 0o111) !== 0 || d.name === 'gradlew' || d.name.endsWith('.sh') });
    }
  };
  walk(root);
  return { files, skipped };
}

// ---------- the starter build workflows ----------

export const WORKFLOWS: Record<string, { file: string; text: string; what: string }> = {
  android: {
    file: '.github/workflows/yakkbot-build.yml',
    what: 'builds a debug APK of the Android app with Gradle on every push and keeps it as the "app-debug" artifact',
    text: `# Added by YakkBot. Builds a debug APK (installable, signed with a debug key) on every push.
name: Build APK
on:
  push:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'
      - uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: '8.10.2'
      - name: Build
        run: |
          if [ -f gradlew ]; then chmod +x gradlew; ./gradlew assembleDebug --stacktrace; else gradle assembleDebug --stacktrace; fi
      - uses: actions/upload-artifact@v4
        with:
          name: app-debug
          path: '**/build/outputs/apk/**/*.apk'
          if-no-files-found: error
`,
  },
  node: {
    file: '.github/workflows/yakkbot-build.yml',
    what: 'installs and builds the Node/web project on every push and keeps dist/ as the "build" artifact',
    text: `# Added by YakkBot. Installs, tests and builds on every push.
name: Build
on:
  push:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - run: if [ -f package-lock.json ]; then npm ci; else npm install; fi
      - run: npm test --if-present
      - run: npm run build --if-present
      - uses: actions/upload-artifact@v4
        with:
          name: build
          path: |
            dist
            build
          if-no-files-found: warn
`,
  },
};

// ---------- builds ----------

const runLine = (r: any) => `#${r.id} ${r.name ?? r.workflow_id} on ${r.head_branch}: ${r.status === 'completed' ? r.conclusion : r.status} (${String(r.created_at ?? '').replace('T', ' ').slice(0, 16)}) ${r.html_url ?? ''}`;

async function latestRun(T: string, repo: string, branch?: string, onlyDone = false) {
  const q = `?per_page=20${branch ? `&branch=${encodeURIComponent(branch)}` : ''}`;
  const runs = (await gh(T, 'GET', `/repos/${repo}/actions/runs${q}`)).workflow_runs ?? [];
  return runs.find((r: any) => !onlyDone || (r.status === 'completed' && r.conclusion === 'success')) ?? null;
}

async function describeRun(T: string, repo: string, id: number | string) {
  const r = await gh(T, 'GET', `/repos/${repo}/actions/runs/${id}`);
  const jobs = (await gh(T, 'GET', `/repos/${repo}/actions/runs/${id}/jobs?per_page=50`)).jobs ?? [];
  const lines = [runLine(r)];
  for (const j of jobs) {
    const bad = (j.steps ?? []).filter((s: any) => s.conclusion === 'failure').map((s: any) => s.name);
    lines.push(`- job ${j.name}: ${j.status === 'completed' ? j.conclusion : j.status}${bad.length ? ` (failed at: ${bad.join(', ')})` : ''}`);
  }
  return { run: r, jobs, text: lines.join('\n') };
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('Stopped.')); }, { once: true });
});

/** The part of a build log worth reading: lines that look like errors, and the end. */
export function logGist(raw: string, max = 12_000): string {
  const lines = raw.split(/\r?\n/).map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, '').replace(/\x1b\[[0-9;]*m/g, ''));
  const hits = new Set<number>();
  lines.forEach((l, i) => { if (/(error|failed|failure|exception|cannot find|unresolved|not found|What went wrong|e: |FAILURE:)/i.test(l) && !/^##\[group\]/.test(l)) for (let k = Math.max(0, i - 2); k <= Math.min(lines.length - 1, i + 3); k++) hits.add(k); });
  const picked = [...hits].sort((x, y) => x - y).map((i) => lines[i]);
  const tail = lines.slice(-60);
  let out = `${picked.length ? `Lines about errors:\n${picked.slice(0, 200).join('\n')}\n\n` : ''}End of the log:\n${tail.join('\n')}`;
  if (out.length > max) out = `${out.slice(0, max * 0.6)}\n…\n${out.slice(-max * 0.4)}`;
  return out;
}

// ---------- the tool ----------

export interface GithubCtx { botId: string; signal?: AbortSignal }

export async function githubTool(a: any, ctx: GithubCtx): Promise<{ output: string; isError?: boolean }> {
  const account = acct();
  const T = account.token;
  const R = () => repoName(account.login, a.repo);
  switch (a.action) {
    case 'whoami': return { output: `Signed in as ${account.login}.` };
    case 'list_repos': {
      const list = await gh(T, 'GET', '/user/repos?per_page=100&sort=updated');
      return { output: list.map((r: any) => `${r.full_name}${r.private ? ' (private)' : ' (public)'}${r.has_pages ? ' [pages]' : ''}: ${r.description ?? ''}`).join('\n') || 'No repositories.' };
    }
    case 'repo_info': {
      const r = await repoInfo(T, R());
      return { output: `${r.full_name} (${r.private ? 'private' : 'public'}), main branch ${r.default_branch}, ${r.html_url}${r.description ? `\n${r.description}` : ''}` };
    }
    case 'create_repo': {
      const name = String(a.name ?? a.repo ?? '').trim().replace(/^.*\//, '');
      if (!/^[\w.-]{1,100}$/.test(name)) return { output: 'Give the new repository a name (letters, digits, - _ .).', isError: true };
      const priv = a.private !== false;
      const r = await gh(T, 'POST', '/user/repos', { name, description: a.description ?? '', private: priv, auto_init: true });
      return { output: `Created ${r.full_name} (${priv ? 'private' : 'public'}), main branch ${r.default_branch}: ${r.html_url}\nNext: write the code in a folder in your Library, then push_folder to a working branch (for example "yakkbot").` };
    }
    case 'set_visibility': {
      const repo = R();
      const pub = String(a.visibility ?? '').toLowerCase() === 'public' || a.private === false;
      const r = await gh(T, 'PATCH', `/repos/${repo}`, { private: !pub });
      return { output: `${r.full_name} is now ${r.private ? 'private' : 'public'}.` };
    }
    case 'delete_repo': {
      const repo = R();
      await gh(T, 'DELETE', `/repos/${repo}`);
      return { output: `Deleted ${repo}.` };
    }
    case 'list_files': {
      const repo = R();
      const list = await gh(T, 'GET', `/repos/${repo}/contents/${enc(String(a.path ?? '').replace(/^\/+/, ''))}${a.branch ? `?ref=${encodeURIComponent(a.branch)}` : ''}`);
      return { output: (Array.isArray(list) ? list : [list]).map((f: any) => `${f.type === 'dir' ? '[dir] ' : ''}${f.path}${f.size ? ` (${f.size} bytes)` : ''}`).join('\n') || '(empty)' };
    }
    case 'read_file': {
      const repo = R();
      const f = await gh(T, 'GET', `/repos/${repo}/contents/${enc(cleanPath(a.path))}${a.branch ? `?ref=${encodeURIComponent(a.branch)}` : ''}`);
      return { output: Buffer.from(f.content ?? '', 'base64').toString('utf8').slice(0, 60_000) };
    }
    case 'write_files': {
      const repo = R();
      const files: FileChange[] = (Array.isArray(a.files) ? a.files : a.path ? [{ path: a.path, content: a.content ?? '' }] : [])
        .slice(0, 300).map((f: any) => ({ path: cleanPath(f.path), content: String(f.content ?? ''), exec: /(^|\/)gradlew$|\.sh$/.test(String(f.path)) }));
      for (const p of (Array.isArray(a.delete) ? a.delete : [])) files.push({ path: cleanPath(p), remove: true });
      if (!files.length) return { output: 'Give files: [{path, content}].', isError: true };
      guardMain(a, (await repoInfo(T, repo)).default_branch);
      const c = await commitFiles(T, repo, a.branch, files, String(a.message || `Update ${files.length} file(s)`), a.from);
      return { output: c.changed ? `Committed ${files.length} file(s) to ${repo} on ${c.branch}${c.created ? ' (new branch)' : ''}: ${c.sha.slice(0, 7)}.` : `Nothing changed on ${c.branch}: the files were already like that.` };
    }
    case 'push_folder': {
      const repo = R();
      const dir = srcDir(ctx.botId, a.folder);
      const { files, skipped } = readFolder(dir);
      if (!files.length) return { output: `${show(ctx.botId, dir)} has no files to push.`, isError: true };
      const info = await repoInfo(T, repo);
      guardMain(a, info.default_branch);
      let removed = 0;
      if (a.delete_missing) {
        const head = await branchHead(T, repo, String(a.branch || info.default_branch));
        if (head) {
          const top = (await gh(T, 'GET', `/repos/${repo}/git/commits/${head}`)).tree.sha;
          const tree = await gh(T, 'GET', `/repos/${repo}/git/trees/${top}?recursive=1`);
          const local = new Set(files.map((f) => f.path));
          for (const t of tree.tree ?? []) {
            if (t.type !== 'blob' || local.has(t.path) || t.path.startsWith('.github/')) continue;
            files.push({ path: t.path, remove: true }); removed++;
          }
        }
      }
      const c = await commitFiles(T, repo, a.branch, files, String(a.message || `Push ${path.basename(dir)}`), a.from);
      const out = c.changed
        ? `Pushed ${files.length - removed} file(s) from ${show(ctx.botId, dir)} to ${repo} on ${c.branch}${c.created ? ' (new branch)' : ''}${removed ? `, removed ${removed}` : ''}: ${c.sha.slice(0, 7)}. If the repository has a build workflow, a build has started: use run_status.`
        : `Nothing changed on ${c.branch}: the repository already has these files.`;
      return { output: skipped.length ? `${out}\nLeft out: ${skipped.slice(0, 20).join(', ')}${skipped.length > 20 ? ` and ${skipped.length - 20} more` : ''}.` : out };
    }
    case 'download_repo': {
      const repo = R();
      const dest = outDir(ctx.botId, a.folder, repo.split('/')[1]);
      const tgz = await ghBytes(T, `/repos/${repo}/tarball${a.branch ? `/${encRef(String(a.branch))}` : ''}`);
      const n = untar(zlib.gunzipSync(tgz), dest);
      return { output: `Downloaded ${repo}${a.branch ? ` (${a.branch})` : ''}: ${n} files in ${show(ctx.botId, dest)}. Edit them there, then push_folder.` };
    }
    case 'delete_file': {
      const repo = R();
      const c = await commitFiles(T, repo, a.branch, [{ path: cleanPath(a.path), remove: true }], String(a.message || `Delete ${a.path}`));
      return { output: c.changed ? `Deleted ${a.path} on ${c.branch}.` : `${a.path} was not there.` };
    }
    case 'list_branches': {
      const list = await gh(T, 'GET', `/repos/${R()}/branches?per_page=100`);
      return { output: list.map((b: any) => b.name).join('\n') || 'No branches.' };
    }
    case 'create_branch': {
      const repo = R();
      const name = String(a.branch ?? a.name ?? '').trim();
      if (!name || MAIN_BRANCHES.test(name)) return { output: 'Give the new branch a name (not main).', isError: true };
      const base = await branchHead(T, repo, String(a.from || (await repoInfo(T, repo)).default_branch));
      if (!base) return { output: `There is no branch ${a.from} to start from.`, isError: true };
      await gh(T, 'POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${name}`, sha: base });
      return { output: `Made branch ${name} in ${repo}.` };
    }
    case 'open_pr': {
      const repo = R();
      const head = String(a.branch ?? a.head ?? '').trim();
      if (!head) return { output: 'Say which branch has the changes (branch).', isError: true };
      const base = String(a.base || (await repoInfo(T, repo)).default_branch);
      const pr = await gh(T, 'POST', `/repos/${repo}/pulls`, { title: String(a.title || `Changes from ${head}`), head, base, body: String(a.body ?? '') });
      return { output: `Opened pull request #${pr.number} (${head} into ${base}): ${pr.html_url}. Merging asks the owner first.` };
    }
    case 'list_prs': {
      const list = await gh(T, 'GET', `/repos/${R()}/pulls?state=${a.state === 'closed' || a.state === 'all' ? a.state : 'open'}&per_page=50`);
      return { output: list.map((p: any) => `#${p.number} ${p.title} (${p.head?.ref} into ${p.base?.ref}${p.draft ? ', draft' : ''}) ${p.html_url}`).join('\n') || 'No pull requests.' };
    }
    case 'merge_pr': {
      const repo = R();
      const n = Number(a.number);
      if (!Number.isInteger(n) || n < 1) return { output: 'Say which pull request (number).', isError: true };
      const method = ['merge', 'squash', 'rebase'].includes(a.method) ? a.method : 'squash';
      const r = await gh(T, 'PUT', `/repos/${repo}/pulls/${n}/merge`, { merge_method: method });
      return { output: r.merged ? `Merged pull request #${n} into its base branch (${method}).` : `GitHub did not merge #${n}: ${r.message ?? ''}` };
    }
    case 'add_build_workflow': {
      const repo = R();
      const kind = String(a.kind || 'android');
      const wf = WORKFLOWS[kind];
      if (!wf) return { output: `Kinds: ${Object.keys(WORKFLOWS).join(', ')}.`, isError: true };
      guardMain(a, (await repoInfo(T, repo)).default_branch);
      const c = await commitFiles(T, repo, a.branch, [{ path: wf.file, content: wf.text }], 'Add the YakkBot build workflow');
      return { output: `${c.changed ? 'Added' : 'Already had'} ${wf.file} on ${c.branch}: it ${wf.what}.${c.changed ? ' A build has started; use run_status with wait to follow it.' : ''}` };
    }
    case 'list_workflows': {
      const list = (await gh(T, 'GET', `/repos/${R()}/actions/workflows?per_page=100`)).workflows ?? [];
      return { output: list.map((w: any) => `${w.id} ${w.name} (${w.path}, ${w.state})`).join('\n') || 'No workflows. add_build_workflow adds one.' };
    }
    case 'run_workflow': {
      const repo = R();
      const wf = String(a.workflow || 'yakkbot-build.yml').replace(/^\.github\/workflows\//, '');
      const ref = String(a.branch || (await repoInfo(T, repo)).default_branch);
      await gh(T, 'POST', `/repos/${repo}/actions/workflows/${encodeURIComponent(wf)}/dispatches`, { ref, ...(a.inputs && typeof a.inputs === 'object' ? { inputs: a.inputs } : {}) });
      return { output: `Started ${wf} on ${ref}. Use run_status (with wait) to follow it.` };
    }
    case 'list_runs': {
      const repo = R();
      const q = `?per_page=${Math.min(Math.max(Number(a.limit) || 10, 1), 50)}${a.branch ? `&branch=${encodeURIComponent(a.branch)}` : ''}`;
      const runs = (await gh(T, 'GET', `/repos/${repo}/actions/runs${q}`)).workflow_runs ?? [];
      return { output: runs.map(runLine).join('\n') || 'No builds yet.' };
    }
    case 'run_status': {
      const repo = R();
      let id = a.run_id;
      if (!id) {
        // A push takes a few seconds to start its build.
        let r = await latestRun(T, repo, a.branch);
        for (let k = 0; !r && k < 6 && Number(a.wait) > 0; k++) { await sleep(5000, ctx.signal); r = await latestRun(T, repo, a.branch); }
        if (!r) return { output: `No builds yet${a.branch ? ` on ${a.branch}` : ''}. Does the repository have a workflow? (list_workflows, add_build_workflow)` };
        id = r.id;
      }
      const until = Date.now() + Math.min(Math.max(Number(a.wait) || 0, 0), 900) * 1000;
      let d = await describeRun(T, repo, id);
      while (d.run.status !== 'completed' && Date.now() < until) {
        await sleep(Math.min(15_000, Math.max(1000, until - Date.now())), ctx.signal);
        d = await describeRun(T, repo, id);
      }
      const next = d.run.status !== 'completed' ? 'Still running: call run_status again with wait.'
        : d.run.conclusion === 'success' ? 'It worked. download_artifact gets what it built; for an app, install_apk puts it on the phone.'
        : 'It failed. run_logs shows why; fix the code, push again, and a new build starts.';
      return { output: `${d.text}\n${next}` };
    }
    case 'run_logs': {
      const repo = R();
      const id = a.run_id ?? (await latestRun(T, repo, a.branch))?.id;
      if (!id) return { output: 'No builds yet.' };
      const d = await describeRun(T, repo, id);
      const failed = d.jobs.filter((j: any) => j.conclusion === 'failure');
      const pick = (failed.length ? failed : d.jobs).slice(0, 2);
      const parts = [d.text];
      for (const j of pick) {
        try { parts.push(`\n=== ${j.name} ===\n${logGist((await ghBytes(T, `/repos/${repo}/actions/jobs/${j.id}/logs`, undefined, 120_000)).toString('utf8'))}`); }
        catch (e: any) { parts.push(`\n=== ${j.name} ===\nCould not read the log: ${e.message}`); }
      }
      return { output: parts.join('\n').slice(0, 30_000) };
    }
    case 'list_artifacts': {
      const repo = R();
      const id = a.run_id ?? (await latestRun(T, repo, a.branch, true))?.id;
      if (!id) return { output: 'No finished builds yet.' };
      const list = (await gh(T, 'GET', `/repos/${repo}/actions/runs/${id}/artifacts`)).artifacts ?? [];
      return { output: list.map((x: any) => `${x.id} ${x.name} (${Math.round(x.size_in_bytes / 1024)} KB${x.expired ? ', expired' : ''})`).join('\n') || `Build #${id} kept nothing.` };
    }
    case 'download_artifact': {
      const repo = R();
      const id = a.run_id ?? (await latestRun(T, repo, a.branch, true))?.id;
      if (!id && !a.artifact_id) return { output: `No successful build yet${a.branch ? ` on ${a.branch}` : ''}.`, isError: true };
      let arts: any[] = a.artifact_id ? [{ id: a.artifact_id, name: String(a.artifact_id) }] : (await gh(T, 'GET', `/repos/${repo}/actions/runs/${id}/artifacts`)).artifacts ?? [];
      if (a.name) arts = arts.filter((x) => x.name === a.name);
      arts = arts.filter((x) => !x.expired).slice(0, 5);
      if (!arts.length) return { output: `Build #${id} has nothing to download${a.name ? ` called ${a.name}` : ''} (or it expired).`, isError: true };
      const base = outDir(ctx.botId, a.folder, path.join('builds', repo.split('/')[1]));
      const got: string[] = [];
      for (const x of arts) {
        const zip = await ghBytes(T, `/repos/${repo}/actions/artifacts/${x.id}/zip`);
        got.push(...unzip(zip, path.join(base, String(x.name).replace(/[^\w.-]+/g, '_'))));
      }
      const apks = got.filter((f) => f.endsWith('.apk'));
      return { output: `Downloaded ${got.length} file(s) from build #${id ?? '?'} to ${show(ctx.botId, base)}:\n${got.slice(0, 30).map((f) => `- ${show(ctx.botId, f)}`).join('\n')}${apks.length ? `\nTo put the app on the phone: install_apk with path "${show(ctx.botId, apks[0])}".` : ''}` };
    }
    case 'download_release': {
      const repo = R();
      const rel = await gh(T, 'GET', `/repos/${repo}/releases/${a.tag ? `tags/${encodeURIComponent(a.tag)}` : 'latest'}`);
      const base = outDir(ctx.botId, a.folder, path.join('builds', repo.split('/')[1], `release-${String(rel.tag_name).replace(/[^\w.-]+/g, '_')}`));
      const got: string[] = [];
      for (const x of (rel.assets ?? []).slice(0, 10)) {
        if (a.name && x.name !== a.name) continue;
        const file = safeJoin(base, String(x.name).replace(/[\\/]/g, '_'));
        fs.writeFileSync(file, await ghBytes(T, `/repos/${repo}/releases/assets/${x.id}`, 'application/octet-stream'));
        got.push(file);
      }
      if (!got.length) return { output: `Release ${rel.tag_name} has no files${a.name ? ` called ${a.name}` : ''}.`, isError: true };
      const apks = got.filter((f) => f.endsWith('.apk'));
      return { output: `Downloaded release ${rel.tag_name}:\n${got.map((f) => `- ${show(ctx.botId, f)}`).join('\n')}${apks.length ? `\nTo put the app on the phone: install_apk with path "${show(ctx.botId, apks[0])}".` : ''}` };
    }
    case 'install_apk': {
      const ws = workspace(ctx.botId);
      const file = path.resolve(ws, String(a.path ?? ''));
      if (!inside(ws, file) || !file.endsWith('.apk') || !fs.existsSync(file)) return { output: `There is no APK at ${a.path} in your Library. download_artifact or download_release first.`, isError: true };
      if (!pairing()) return { output: `The APK is in the Library at ${show(ctx.botId, file)}. Installing needs the YakkBot Android app; the owner can open the file from the Library instead.`, isError: true };
      const url = shareApk(file);
      const r = await bridge('/apk/install', { url, name: path.basename(file) }, 30_000);
      return { output: r?.needsPermission
        ? 'Android asked the owner to let YakkBot install apps (a settings page opened on the phone). Once they turn it on, call install_apk again.'
        : `Downloading ${path.basename(file)} to Android's installer. Android shows its own install screen on the phone; the owner taps Install there.` };
    }
    case 'publish_site': {
      const repo = R();
      const branch = a.branch || (await repoInfo(T, repo)).default_branch;
      try { await gh(T, 'POST', `/repos/${repo}/pages`, { source: { branch, path: a.path === '/docs' ? '/docs' : '/' } }); }
      catch (e: any) { if (!/409|already/i.test(e.message)) throw e; }
      const p = await gh(T, 'GET', `/repos/${repo}/pages`);
      return { output: `Publishing ${repo} at ${p.html_url} (it can take a minute or two to appear).` };
    }
    case 'create_issue': {
      const i = await gh(T, 'POST', `/repos/${R()}/issues`, { title: a.title, body: a.body ?? '' });
      return { output: `Opened ${i.html_url}` };
    }
    default: return { output: `Actions: ${GITHUB_ACTIONS.join(', ')}.`, isError: true };
  }
}

export const GITHUB_ACTIONS = [
  'whoami', 'list_repos', 'repo_info', 'create_repo', 'set_visibility', 'delete_repo',
  'list_files', 'read_file', 'write_files', 'push_folder', 'download_repo', 'delete_file',
  'list_branches', 'create_branch', 'open_pr', 'list_prs', 'merge_pr',
  'add_build_workflow', 'list_workflows', 'run_workflow', 'list_runs', 'run_status', 'run_logs',
  'list_artifacts', 'download_artifact', 'download_release', 'install_apk',
  'publish_site', 'create_issue',
];

/**
 * The calls that always ask the owner, every time (no "Always allow"): anything on the main branch,
 * merging, deleting, and making something public. Installing an app asks too, and that one may be
 * always allowed (Android's own install screen still asks).
 */
export function githubGate(a: any): { key: string; title: string; noAlways?: boolean } | null {
  const repo = String(a?.repo ?? a?.name ?? 'a repository');
  switch (a?.action) {
    case 'write_files': case 'push_folder': case 'add_build_workflow':
      return writesMain(a) ? { key: 'GITHUB_PUSH_MAIN', title: `GitHub: push to the main branch of ${repo}`, noAlways: true } : null;
    case 'delete_file': return { key: 'GITHUB_DELETE', title: `GitHub: delete ${a.path ?? 'a file'} from ${repo}${writesMain(a) ? ' (main branch)' : ` (${a.branch})`}`, noAlways: true };
    case 'delete_repo': return { key: 'GITHUB_DELETE_REPO', title: `GitHub: delete the whole repository ${repo} (this can't be undone)`, noAlways: true };
    case 'merge_pr': return { key: 'GITHUB_MERGE', title: `GitHub: merge pull request #${a.number ?? '?'} in ${repo}`, noAlways: true };
    case 'set_visibility':
      return String(a.visibility ?? '').toLowerCase() === 'public' || a.private === false ? { key: 'GITHUB_PUBLIC', title: `GitHub: make ${repo} public (anyone can see the code)`, noAlways: true } : null;
    case 'create_repo': return a.private === false ? { key: 'GITHUB_PUBLIC', title: `GitHub: create ${repo} as a public repository`, noAlways: true } : null;
    case 'publish_site': return { key: 'GITHUB_PUBLIC', title: `GitHub: publish ${repo} as a public website`, noAlways: true };
    case 'install_apk': return { key: 'APK_INSTALL', title: `Install ${path.basename(String(a.path ?? 'the app'))} on this phone` };
    default: return null;
  }
}
