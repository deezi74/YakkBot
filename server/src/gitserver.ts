import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountsOf, saveAccount } from './accounts.js';
import { MAIN_BRANCHES, outDir, readFolder, srcDir, writesMain } from './github.js';
import { readZip } from './native/workfiles.js';

/**
 * A Git server other than GitHub, connected by the owner with its address and a token (Settings ›
 * Accounts › Custom Git server): Gitea and Forgejo (and the community servers built on them), GitLab,
 * or any server that speaks plain Git over HTTPS. Bots get the same kind of tools as on GitHub, with
 * the same asks before the main branch, merging, deleting and going public.
 *
 * The token only ever goes to that server: requests carrying it never follow a redirect to another one.
 */

export type GitKind = 'gitea' | 'gitlab' | 'git';
/** token is the main way in; username and password are the backup (used only when there is no token, or it is refused). */
export interface GitServer { url: string; host: string; token: string; login: string; kind: GitKind; username?: string; password?: string }

export const gitServers = (): (GitServer & { id: string })[] => accountsOf<GitServer>('gitserver');
export const hasGitServer = () => gitServers().length > 0;

const KIND_NAME: Record<GitKind, string> = { gitea: 'Gitea/Forgejo', gitlab: 'GitLab', git: 'plain Git' };

/** The server's address, checked: https (plain http only on this device itself), no login or query in it. */
export function serverUrl(raw: string): URL {
  let s = String(raw ?? '').trim();
  if (!s) throw new Error("Type the server's address, for example https://git.example.com.");
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`"${raw}" is not a web address.`); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('Use an https:// address, so the token is not sent in the clear.');
  if (u.username || u.password) throw new Error('Leave the user name and password out of the address; put the token in its own box.');
  u.search = ''; u.hash = '';
  u.pathname = u.pathname.replace(/\/+$/, '').replace(/\/(api\/v1|api\/v4)$/, '');
  return u;
}
const base = (u: URL) => `${u.origin}${u.pathname}`.replace(/\/+$/, "");

/** A request to the server's API with the token. Redirects are not followed (the token stays with this server). */
async function call(s: Creds & Pick<GitServer, 'url'>, method: string, p: string, body?: unknown, timeoutMs = 60_000, usePassword = false): Promise<any> {
  const api = s.kind === 'gitlab' ? '/api/v4' : '/api/v1';
  const r = await fetch(`${s.url}${api}${p}`, {
    method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    headers: { ...auth(s, usePassword), accept: 'application/json', 'user-agent': 'YakkBot', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  // The token was refused, and there is a password to fall back on.
  if (r.status === 401 && s.token && !usePassword && s.username && s.password && s.kind !== 'gitlab') return call(s, method, p, body, timeoutMs, true);
  if (r.status >= 300 && r.status < 400) throw new Error(`The server sent the request somewhere else (${r.status}). Check the address in Settings › Accounts.`);
  const text = await r.text();
  const j = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!r.ok) {
    const msg = typeof j === 'object' && j ? (j.message ?? j.error ?? JSON.stringify(j)) : String(text).slice(0, 200);
    const why = r.status === 401 && TWO_STEP.test(String(msg)) && (usePassword || !s.token) ? '. Two-step sign-in is on for this account, so the password can\'t be used: make a token on the server instead (usually Settings › Applications › Generate token).'
      : r.status === 401 ? `. The ${usePassword || !s.token ? 'user name and password were' : 'token was'} refused: update them in Settings › Accounts.` : r.status === 403 ? '. The sign-in may not have permission for this.' : '';
    throw new Error(`${hostOf(s.url)} ${r.status}: ${redact(redact(String(msg), s.token), s.password ?? '').slice(0, 300)}${why}`);
  }
  return j;
}
type Creds = Pick<GitServer, 'token' | 'kind' | 'username' | 'password'>;
const basic = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
/** The token when there is one; otherwise the user name and password (GitLab's API takes tokens only). */
const auth = (s: Creds, usePassword = false): Record<string, string> => {
  if (s.token && !usePassword) return s.kind === 'gitlab' ? { 'PRIVATE-TOKEN': s.token } : { authorization: `token ${s.token}` };
  if (s.username && s.password && s.kind !== 'gitlab') return basic(s.username, s.password);
  return {};
};
const TWO_STEP = /two[- ]?factor|2fa|otp|one[- ]time/i;
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const redact = (text: string, token: string) => (token ? text.split(token).join('•••') : text);

/** Bytes from the server (an archive), following redirects only within the same server. */
async function bytes(s: GitServer, p: string): Promise<Buffer> {
  const api = s.kind === 'gitlab' ? '/api/v4' : '/api/v1';
  let url = `${s.url}${api}${p}`;
  const origin = new URL(s.url).origin;
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(600_000), headers: { ...(new URL(url).origin === origin ? auth(s) : {}), 'user-agent': 'YakkBot' } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location')!, url).toString(); continue; }
    if (!r.ok) throw new Error(`${s.host} ${r.status}: ${redact((await r.text().catch(() => '')).slice(0, 200), s.token)}`);
    return Buffer.from(await r.arrayBuffer());
  }
  throw new Error('The server redirected too many times.');
}

/**
 * Connect a server: find out which kind it is from the token (Gitea/Forgejo, then GitLab). A server
 * with neither API is used with plain Git, which needs the user name the token belongs to.
 */
export async function addGitServer(p: { url: string; token?: string; username?: string; password?: string }): Promise<GitServer> {
  const u = serverUrl(p.url);
  const token = String(p.token ?? '').trim();
  const username = String(p.username ?? '').trim();
  const password = String(p.password ?? '');
  if (!token && !(username && password)) throw new Error("Paste a token from the server's settings (Applications or Access tokens), or type your user name and password.");
  const url = base(u);
  const backup = username && password ? { username, password } : {};
  let found: GitServer | null = null;
  const tries: string[] = [];
  for (const kind of ['gitea', 'gitlab'] as const) {
    if (!token && kind === 'gitlab') continue; // GitLab's API takes tokens only
    try {
      const me = await call({ url, token, kind, ...backup }, 'GET', '/user', undefined, 20_000);
      const login = String(me?.login ?? me?.username ?? '');
      if (login) { found = { url, host: u.host, token, login, kind, ...backup }; break; }
    } catch (e: any) { tries.push(String(e?.message ?? e)); }
  }
  if (!found) {
    const twoStep = tries.find((t) => /Two-step sign-in/.test(t));
    if (twoStep) throw new Error(`${u.host}: two-step sign-in is on for this account, so YakkBot can't sign in with the password. Make a token on the server instead (usually Settings › Applications › Generate token) and paste it here.`);
    if (/\b401\b/.test(tries.join(' '))) throw new Error(`${u.host} did not accept ${token ? 'that token' : 'that user name and password'} (${tries.find((t) => /401/.test(t))}).`);
    if (!username) throw new Error(`${u.host} has no Gitea, Forgejo or GitLab API that answered, so it is used with plain Git. Type the user name the token belongs to as well.`);
    found = { url, host: u.host, token, login: username, kind: 'git', ...backup, username };
  }
  saveAccount('gitserver', u.host, found);
  return found;
}

// ---------- the tool ----------

export const GIT_SERVER_ACTIONS = ['whoami', 'list_repos', 'repo_info', 'create_repo', 'download_repo', 'push_folder', 'list_branches', 'open_pr', 'list_prs', 'merge_pr', 'set_visibility', 'delete_repo'];

function pick(a: any): GitServer {
  const all = gitServers();
  if (!all.length) throw new Error('No Git server is connected. The owner can add one in Settings › Accounts › Custom Git server.');
  const want = String(a?.server ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  if (!want) {
    if (all.length > 1) throw new Error(`Say which server (server): ${all.map((s) => s.host).join(', ')}.`);
    return all[0];
  }
  const s = all.find((x) => x.host.toLowerCase() === want);
  if (!s) throw new Error(`${want} is not connected. Connected: ${all.map((x) => x.host).join(', ')}.`);
  return s;
}

const repoOf = (s: GitServer, repo: unknown) => {
  const r = String(repo ?? '').trim().replace(new RegExp(`^https?://${s.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`), '').replace(/\.git$/, '').replace(/\/+$/, '');
  if (!r) throw new Error('Say which repository (repo).');
  if (!/^[\w.-]+(\/[\w.-]+)*$/.test(r)) throw new Error(`"${r}" is not a repository name.`);
  return r.includes('/') ? r : `${s.login}/${r}`;
};
const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
const proj = (r: string) => encodeURIComponent(r);
const webUrl = (s: GitServer, r: string) => `${s.url}/${r}`;

/** Git's own id for a file's content: unchanged files are not sent again. */
const blobSha = (b: Buffer) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');

async function defaultBranch(s: GitServer, r: string): Promise<string> {
  const info = s.kind === 'gitlab' ? await call(s, 'GET', `/projects/${proj(r)}`) : await call(s, 'GET', `/repos/${enc(r)}`);
  return info?.default_branch || 'main';
}
async function branchExists(s: GitServer, r: string, b: string): Promise<boolean> {
  try { await call(s, 'GET', s.kind === 'gitlab' ? `/projects/${proj(r)}/repository/branches/${encodeURIComponent(b)}` : `/repos/${enc(r)}/branches/${encodeURIComponent(b)}`); return true; }
  catch (e: any) { if (/ 404:/.test(e.message)) return false; throw e; }
}
/** path → blob id of every file on a branch (empty for a new branch or an empty repository). */
async function treeOf(s: GitServer, r: string, ref: string): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  try {
    if (s.kind === 'gitlab') {
      for (let page = 1; page <= 100; page++) {
        const list = await call(s, 'GET', `/projects/${proj(r)}/repository/tree?recursive=true&per_page=100&page=${page}&ref=${encodeURIComponent(ref)}`);
        for (const e of list ?? []) if (e.type === 'blob') m.set(e.path, e.id);
        if (!list?.length || list.length < 100) break;
      }
    } else {
      for (let page = 1; page <= 50; page++) {
        const t = await call(s, 'GET', `/repos/${enc(r)}/git/trees/${encodeURIComponent(ref)}?recursive=true&per_page=10000&page=${page}`);
        for (const e of t?.tree ?? []) if (e.type === 'blob') m.set(e.path, e.sha);
        if (!t?.truncated) break;
      }
    }
  } catch (e: any) { if (!/ (404|409):/.test(e.message)) throw e; }
  return m;
}

const lines = (rows: string[], empty: string) => rows.length ? rows.join('\n') : empty;

export interface GitServerCtx { botId: string; signal?: AbortSignal }

export async function gitServerTool(a: any, ctx: GitServerCtx): Promise<{ output: string; isError?: boolean }> {
  const s = pick(a);
  const where = `${s.host} (${KIND_NAME[s.kind]})`;
  if (s.kind === 'git') return plainGit(s, a, ctx);
  const lab = s.kind === 'gitlab';
  const r = () => repoOf(s, a.repo ?? a.name);
  switch (a.action) {
    case 'whoami': return { output: `Signed in to ${where} as ${s.login}.` };
    case 'list_repos': {
      const list: any[] = lab ? await call(s, 'GET', `/projects?membership=true&per_page=50&order_by=last_activity_at${a.query ? `&search=${encodeURIComponent(a.query)}` : ''}`)
        : a.query ? (await call(s, 'GET', `/repos/search?q=${encodeURIComponent(a.query)}&limit=50`))?.data ?? [] : await call(s, 'GET', '/user/repos?limit=50');
      return { output: lines(list.map((x) => `${lab ? x.path_with_namespace : x.full_name}${(lab ? x.visibility !== 'public' : x.private) ? ' (private)' : ' (public)'}${x.description ? ` — ${String(x.description).slice(0, 80)}` : ''}`), `No repositories on ${s.host}.`) };
    }
    case 'repo_info': {
      const x = lab ? await call(s, 'GET', `/projects/${proj(r())}`) : await call(s, 'GET', `/repos/${enc(r())}`);
      return { output: JSON.stringify(lab ? { repo: x.path_with_namespace, url: x.web_url, default_branch: x.default_branch, visibility: x.visibility, description: x.description }
        : { repo: x.full_name, url: x.html_url, default_branch: x.default_branch, private: x.private, description: x.description, empty: x.empty }) };
    }
    case 'create_repo': {
      const name = String(a.name ?? a.repo ?? '').trim().split('/').pop() ?? '';
      if (!/^[\w.-]+$/.test(name)) throw new Error('Give the new repository a name (letters, numbers, - _ .).');
      const priv = a.private !== false;
      const x = lab ? await call(s, 'POST', '/projects', { name, description: a.description ?? '', visibility: priv ? 'private' : 'public', initialize_with_readme: true })
        : await call(s, 'POST', '/user/repos', { name, description: a.description ?? '', private: priv, auto_init: true, default_branch: 'main' });
      return { output: `Made ${priv ? 'private' : 'public'} repository ${lab ? x.path_with_namespace : x.full_name} on ${s.host}: ${lab ? x.web_url : x.html_url}` };
    }
    case 'download_repo': {
      const repo = r();
      const ref = String(a.branch ?? '').trim() || await defaultBranch(s, repo);
      const zip = await bytes(s, lab ? `/projects/${proj(repo)}/repository/archive.zip?sha=${encodeURIComponent(ref)}` : `/repos/${enc(repo)}/archive/${encodeURIComponent(ref)}.zip`);
      const dest = outDir(ctx.botId, a.folder, repo.split('/').pop()!);
      const entries = readZip(zip);
      const strip = new Set(entries.map((e) => e.name.split('/')[0])).size === 1 && entries.every((e) => e.name.includes('/'));
      let n = 0;
      for (const e of entries) {
        const rel = (strip ? e.name.split('/').slice(1).join('/') : e.name).replace(/\\/g, '/');
        if (!rel || rel.split('/').some((p) => p === '..')) continue;
        const f = path.resolve(dest, rel);
        if (!f.startsWith(dest + path.sep)) continue;
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, e.data);
        n++;
      }
      return { output: `Downloaded ${repo} (${ref}) from ${s.host}: ${n} files in ${dest}. Edit them there, then push_folder to a working branch.` };
    }
    case 'push_folder': {
      const repo = r();
      const dir = srcDir(ctx.botId, a.folder);
      const { files, skipped } = readFolder(dir);
      const def = await defaultBranch(s, repo);
      const branch = String(a.branch ?? '').trim() || def;
      if (a.branch && branch === def && !MAIN_BRANCHES.test(branch)) throw new Error(`"${branch}" is this repository's main branch. Leave branch out so the owner is asked first, or use a working branch.`);
      const exists = await branchExists(s, repo, branch);
      const tree = await treeOf(s, repo, exists ? branch : def);
      const changes: { op: 'create' | 'update' | 'delete'; path: string; b64?: string; sha?: string }[] = [];
      const local = new Set<string>();
      for (const f of files) {
        local.add(f.path);
        const buf = Buffer.from(f.base64 ?? '', 'base64');
        const have = tree.get(f.path);
        if (have && have === blobSha(buf)) continue;
        changes.push({ op: have ? 'update' : 'create', path: f.path, b64: f.base64, sha: have });
      }
      if (a.delete_missing) for (const [p, sha] of tree) if (!local.has(p)) changes.push({ op: 'delete', path: p, sha });
      if (!changes.length) return { output: `Nothing to push: ${repo} on ${branch} already has these files.` };
      const message = String(a.message ?? '').trim() || `Update from YakkBot (${changes.length} file${changes.length === 1 ? '' : 's'})`;
      if (lab) {
        await call(s, 'POST', `/projects/${proj(repo)}/repository/commits`, {
          branch, ...(exists ? {} : { start_branch: def }), commit_message: message,
          actions: changes.map((c) => (c.op === 'delete' ? { action: 'delete', file_path: c.path } : { action: c.op, file_path: c.path, content: c.b64, encoding: 'base64' })),
        }, 600_000);
      } else {
        await call(s, 'POST', `/repos/${enc(repo)}/contents`, {
          ...(exists ? { branch } : { branch: def, new_branch: branch }), message,
          files: changes.map((c) => ({ operation: c.op, path: c.path, ...(c.b64 !== undefined ? { content: c.b64 } : {}), ...(c.sha ? { sha: c.sha } : {}) })),
        }, 600_000);
      }
      return { output: `Pushed ${changes.length} change${changes.length === 1 ? '' : 's'} to ${repo} on ${branch}${exists ? '' : ' (new branch)'} at ${s.host}: ${webUrl(s, repo)}/${lab ? '-/tree' : 'src/branch'}/${encodeURIComponent(branch)}${skipped.length ? `\nLeft out: ${skipped.slice(0, 20).join(', ')}` : ''}` };
    }
    case 'list_branches': {
      const repo = r();
      const list: any[] = lab ? await call(s, 'GET', `/projects/${proj(repo)}/repository/branches?per_page=100`) : await call(s, 'GET', `/repos/${enc(repo)}/branches?limit=50`);
      return { output: lines(list.map((b) => b.name), 'No branches yet.') };
    }
    case 'open_pr': {
      const repo = r();
      const head = String(a.branch ?? a.head ?? '').trim();
      if (!head) throw new Error('Say which branch has the changes (branch).');
      const target = String(a.base ?? '').trim() || await defaultBranch(s, repo);
      const title = String(a.title ?? '').trim() || `Changes from ${head}`;
      const x = lab ? await call(s, 'POST', `/projects/${proj(repo)}/merge_requests`, { source_branch: head, target_branch: target, title, description: a.body ?? '' })
        : await call(s, 'POST', `/repos/${enc(repo)}/pulls`, { head, base: target, title, body: a.body ?? '' });
      return { output: `Opened ${lab ? 'merge request !' + x.iid : 'pull request #' + x.number} on ${s.host}: ${lab ? x.web_url : x.html_url}` };
    }
    case 'list_prs': {
      const repo = r();
      const state = a.state === 'closed' ? 'closed' : a.state === 'all' ? 'all' : 'open';
      const list: any[] = lab ? await call(s, 'GET', `/projects/${proj(repo)}/merge_requests?state=${state === 'open' ? 'opened' : state}&per_page=30`)
        : await call(s, 'GET', `/repos/${enc(repo)}/pulls?state=${state}&limit=30`);
      return { output: lines(list.map((p) => lab ? `!${p.iid} ${p.title} (${p.source_branch} → ${p.target_branch}, ${p.state})` : `#${p.number} ${p.title} (${p.head?.ref} → ${p.base?.ref}, ${p.state})`), 'None.') };
    }
    case 'merge_pr': {
      const repo = r();
      const n = Number(a.number);
      if (!n) throw new Error('Say which one (number).');
      if (lab) await call(s, 'PUT', `/projects/${proj(repo)}/merge_requests/${n}/merge`, {});
      else await call(s, 'POST', `/repos/${enc(repo)}/pulls/${n}/merge`, { Do: a.method === 'squash' ? 'squash' : a.method === 'rebase' ? 'rebase' : 'merge' });
      return { output: `Merged ${lab ? '!' : '#'}${n} in ${repo} on ${s.host}.` };
    }
    case 'set_visibility': {
      const repo = r();
      const pub = String(a.visibility ?? '').toLowerCase() === 'public' || a.private === false;
      if (lab) await call(s, 'PUT', `/projects/${proj(repo)}`, { visibility: pub ? 'public' : 'private' });
      else await call(s, 'PATCH', `/repos/${enc(repo)}`, { private: !pub });
      return { output: `${repo} on ${s.host} is now ${pub ? 'public' : 'private'}.` };
    }
    case 'delete_repo': {
      const repo = r();
      await call(s, 'DELETE', lab ? `/projects/${proj(repo)}` : `/repos/${enc(repo)}`);
      return { output: `Deleted ${repo} from ${s.host}.` };
    }
    default: return { output: `Unknown action "${a.action}". Use one of: ${GIT_SERVER_ACTIONS.join(', ')}.`, isError: true };
  }
}

// ---------- plain Git over HTTPS (a server with no API YakkBot knows) ----------

function git(args: string[], cwd: string, s: GitServer, signal?: AbortSignal): Promise<string> {
  const header = `Authorization: Basic ${Buffer.from(`${s.username ?? s.login}:${s.token || s.password || ''}`).toString('base64')}`;
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', `http.extraHeader=${header}`, '-c', 'credential.helper=', ...args], { cwd, signal, timeout: 600_000, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
      if (err) {
        if ((err as any).code === 'ENOENT') return reject(new Error('Plain Git needs the git program on this device. Ask the owner whether to install it (in the app\'s Linux: apk add git).'));
        return reject(new Error(redact(redact(redact(`git ${args[0]} failed: ${String(stderr || err.message).trim().slice(-600)}`, s.token), s.password ?? ''), header)));
      }
      resolve(String(stdout));
    });
  });
}

async function plainGit(s: GitServer, a: any, ctx: GitServerCtx): Promise<{ output: string; isError?: boolean }> {
  const repo = () => repoOf(s, a.repo ?? a.name);
  const remote = () => `${s.url}/${repo()}.git`;
  switch (a.action) {
    case 'whoami': return { output: `Connected to ${s.host} with plain Git as ${s.login}. Only download_repo, list_branches and push_folder work here; open pull requests, merge and the rest on the server's own site.` };
    case 'download_repo': {
      const dest = outDir(ctx.botId, a.folder, repo().split('/').pop()!);
      if (fs.readdirSync(dest).length) throw new Error(`${dest} is not empty. Pick another folder.`);
      await git(['clone', '--depth', '1', ...(a.branch ? ['--branch', String(a.branch)] : []), remote(), dest], os.tmpdir(), s, ctx.signal);
      fs.rmSync(path.join(dest, '.git'), { recursive: true, force: true });
      return { output: `Downloaded ${repo()} from ${s.host} into ${dest}. Edit it there, then push_folder to a working branch.` };
    }
    case 'list_branches': {
      const out = await git(['ls-remote', '--heads', remote()], os.tmpdir(), s, ctx.signal);
      return { output: lines(out.split('\n').map((l) => l.split('refs/heads/')[1]).filter(Boolean), 'No branches yet.') };
    }
    case 'push_folder': {
      const dir = srcDir(ctx.botId, a.folder);
      const { files, skipped } = readFolder(dir);
      const branch = String(a.branch ?? '').trim();
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-git-'));
      try {
        await git(['clone', '--depth', '1', remote(), work], os.tmpdir(), s, ctx.signal);
        const def = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], work, s)).trim() || 'main';
        const target = branch || def;
        if (branch && branch === def && !MAIN_BRANCHES.test(branch)) throw new Error(`"${branch}" is this repository's main branch. Leave branch out so the owner is asked first, or use a working branch.`);
        const remoteHas = (await git(['ls-remote', '--heads', 'origin', target], work, s)).trim().length > 0;
        if (target !== def) {
          if (remoteHas) { await git(['fetch', '--depth', '1', 'origin', target], work, s); await git(['checkout', '-B', target, 'FETCH_HEAD'], work, s); }
          else await git(['checkout', '-b', target], work, s);
        }
        if (a.delete_missing) for (const f of (await git(['ls-files'], work, s)).split('\n').filter(Boolean)) fs.rmSync(path.join(work, f), { force: true });
        for (const f of files) {
          const out = path.join(work, f.path);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, Buffer.from(f.base64 ?? '', 'base64'));
          if (f.exec) fs.chmodSync(out, 0o755);
        }
        await git(['add', '-A'], work, s);
        if (!(await git(['status', '--porcelain'], work, s)).trim()) return { output: `Nothing to push: ${repo()} on ${target} already has these files.` };
        await git(['-c', 'user.name=YakkBot', '-c', `user.email=${s.login}@users.noreply.${s.host}`, 'commit', '-m', String(a.message ?? '').trim() || 'Update from YakkBot'], work, s);
        await git(['push', 'origin', `HEAD:refs/heads/${target}`], work, s, ctx.signal);
        return { output: `Pushed to ${repo()} on ${target}${remoteHas ? '' : ' (new branch)'} at ${s.host}.${skipped.length ? `\nLeft out: ${skipped.slice(0, 20).join(', ')}` : ''} Open the pull request on the server's site.` };
      } finally { fs.rmSync(work, { recursive: true, force: true }); }
    }
    default: return { output: `${s.host} is connected with plain Git, so ${a.action} isn't available: only download_repo, list_branches and push_folder. Do the rest on the server's own site.`, isError: true };
  }
}

/** What waits for the owner's OK: as on GitHub, every time. */
export function gitServerGate(a: any): { key: string; title: string; noAlways?: boolean } | null {
  const repo = String(a?.repo ?? a?.name ?? 'a repository');
  let host = 'the Git server';
  try { host = pick(a).host; } catch { /* named in the error later */ }
  switch (a?.action) {
    case 'push_folder': return writesMain(a) ? { key: 'GITSERVER_PUSH_MAIN', title: `${host}: push to the main branch of ${repo}`, noAlways: true } : null;
    case 'merge_pr': return { key: 'GITSERVER_MERGE', title: `${host}: merge #${a.number ?? '?'} in ${repo}`, noAlways: true };
    case 'delete_repo': return { key: 'GITSERVER_DELETE_REPO', title: `${host}: delete the whole repository ${repo} (this can't be undone)`, noAlways: true };
    case 'set_visibility': return String(a.visibility ?? '').toLowerCase() === 'public' || a.private === false ? { key: 'GITSERVER_PUBLIC', title: `${host}: make ${repo} public (anyone can see the code)`, noAlways: true } : null;
    case 'create_repo': return a.private === false ? { key: 'GITSERVER_PUBLIC', title: `${host}: create ${repo} as a public repository`, noAlways: true } : null;
    default: return null;
  }
}
