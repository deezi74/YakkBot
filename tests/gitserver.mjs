// A custom Git server (Gitea/Forgejo, GitLab, or plain Git) against stand-ins for their APIs:
// connecting finds the kind from the token, pushing a folder sends only changed files as one commit to
// a working branch, the main branch and merging ask the owner, and the token never leaves the server
// it belongs to. Run after `npm run build`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-git-'));
process.env.YAKK_HOME = home;
process.env.NODE_NO_WARNINGS = '1';
const GITEA = 18893, GITLAB = 18894, OTHER = 18895;

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${extra}`}`); if (!ok) failed++; };
const blobSha = (b) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b])).digest('hex');
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const body = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => r(s ? JSON.parse(s) : null)); });

// ---------- a small Gitea ----------
const giteaCalls = [];
let zipBytes = Buffer.alloc(0);
const gitea = http.createServer(async (req, res) => {
  const b = await body(req);
  giteaCalls.push({ method: req.method, url: req.url, body: b, auth: req.headers.authorization });
  const authz = req.headers.authorization ?? '';
  if (authz === `Basic ${Buffer.from('otp:pw').toString('base64')}`) return json(res, 401, { message: 'Unauthorized: user has two-factor authentication enabled' });
  if (authz !== 'token gt-123' && authz !== `Basic ${Buffer.from('dom:pw').toString('base64')}`) return json(res, 401, { message: 'token is required' });
  const u = req.url;
  if (u === '/api/v1/user') return json(res, 200, { login: 'dom' });
  if (u === '/api/v1/repos/dom/app') return json(res, 200, { full_name: 'dom/app', html_url: `http://127.0.0.1:${GITEA}/dom/app`, default_branch: 'main', private: true });
  if (u === '/api/v1/repos/dom/app/branches/main') return json(res, 200, { name: 'main' });
  if (u.startsWith('/api/v1/repos/dom/app/branches/')) return json(res, 404, { message: 'branch not found' });
  if (u.startsWith('/api/v1/repos/dom/app/git/trees/main')) return json(res, 200, { tree: [{ path: 'README.md', type: 'blob', sha: blobSha(Buffer.from('# app\n')) }, { path: 'old.txt', type: 'blob', sha: 'abc' }], truncated: false });
  if (u === '/api/v1/repos/dom/app/contents' && req.method === 'POST') return json(res, 201, { commit: { sha: 'c1' } });
  if (u === '/api/v1/repos/dom/app/pulls' && req.method === 'POST') return json(res, 201, { number: 7, html_url: `http://127.0.0.1:${GITEA}/dom/app/pulls/7` });
  if (u === '/api/v1/repos/dom/app/pulls/7/merge' && req.method === 'POST') return json(res, 200, {});
  if (u === '/api/v1/user/repos' && req.method === 'POST') return json(res, 201, { full_name: `dom/${b.name}`, html_url: `http://127.0.0.1:${GITEA}/dom/${b.name}` });
  if (u === '/api/v1/repos/dom/app/archive/main.zip') { res.writeHead(302, { location: '/dl/app.zip' }); return res.end(); }
  if (u === '/api/v1/repos/dom/app/archive/leak.zip') { res.writeHead(302, { location: `http://127.0.0.1:${OTHER}/steal` }); return res.end(); }
  json(res, 404, { message: 'not found' });
});
// The archive download it redirects to (same server, so the token may go along).
const realGitea = gitea.listeners('request')[0];
gitea.removeAllListeners('request');
gitea.on('request', (req, res) => { if (req.url === '/dl/app.zip') { res.writeHead(200); return res.end(zipBytes); } return realGitea(req, res); });

// ---------- a small GitLab ----------
const labCalls = [];
const gitlab = http.createServer(async (req, res) => {
  const b = await body(req);
  labCalls.push({ method: req.method, url: req.url, body: b, headers: req.headers });
  if (req.url.startsWith('/api/v1/')) return json(res, 404, { message: '404 Not Found' });
  if (req.headers['private-token'] !== 'gl-456') return json(res, 401, { message: '401 Unauthorized' });
  const u = req.url;
  if (u === '/api/v4/user') return json(res, 200, { username: 'dlab' });
  if (u === '/api/v4/projects/dlab%2Fsite') return json(res, 200, { path_with_namespace: 'dlab/site', default_branch: 'main' });
  if (u.startsWith('/api/v4/projects/dlab%2Fsite/repository/branches/')) return json(res, 404, { message: '404 Branch Not Found' });
  if (u.startsWith('/api/v4/projects/dlab%2Fsite/repository/tree')) return json(res, 200, []);
  if (u === '/api/v4/projects/dlab%2Fsite/repository/commits' && req.method === 'POST') return json(res, 201, { id: 'g1' });
  if (u === '/api/v4/projects/dlab%2Fsite/merge_requests' && req.method === 'POST') return json(res, 201, { iid: 3, web_url: `http://127.0.0.1:${GITLAB}/dlab/site/-/merge_requests/3` });
  json(res, 404, { message: '404 Not Found' });
});

// ---------- somewhere else, which must never see the token ----------
const stolen = [];
const other = http.createServer((req, res) => { stolen.push(req.headers); res.writeHead(200); res.end('PK'); });

await Promise.all([[gitea, GITEA], [gitlab, GITLAB], [other, OTHER]].map(([s, p]) => new Promise((r) => s.listen(p, '127.0.0.1', r))));

try {
  const g = await import('../server/dist/gitserver.js');
  const { zipPaths } = await import('../server/dist/native/workfiles.js');
  const { env } = await import('../server/dist/env.js');
  const { listAccounts } = await import('../server/dist/accounts.js');
  const { db } = await import('../server/dist/db.js');

  check('an address that is not https is refused (so the token is not sent in the clear)', (() => { try { g.serverUrl('http://git.example.com'); return false; } catch { return true; } })());
  check('an address without https:// gets it', g.serverUrl('git.example.com/').origin === 'https://git.example.com');
  check('a wrong token is refused', await g.addGitServer({ url: `http://127.0.0.1:${GITEA}`, token: 'nope' }).then(() => false, (e) => /did not accept/.test(e.message)));
  const gt = await g.addGitServer({ url: `http://127.0.0.1:${GITEA}/`, token: 'gt-123' });
  check('a Gitea or Forgejo server is found from the token', gt.kind === 'gitea' && gt.login === 'dom', JSON.stringify(gt));
  const stored = db.prepare("SELECT data FROM accounts WHERE kind='gitserver'").get().data;
  check('the token is kept scrambled', stored.startsWith('sealed:') && !stored.includes('gt-123'));
  check('it shows in the accounts list by its address', listAccounts().some((a) => a.kind === 'gitserver' && a.label === `127.0.0.1:${GITEA}`));
  const gl = await g.addGitServer({ url: `http://127.0.0.1:${GITLAB}`, token: 'gl-456' });
  check('a GitLab server is found from the token', gl.kind === 'gitlab' && gl.login === 'dlab', JSON.stringify(gl));
  check('with two servers, the tool asks which', await g.gitServerTool({ action: 'whoami' }, { botId: 'b' }).then(() => false, (e) => /Say which server/.test(e.message)));

  // Push a folder to a working branch on Gitea: one commit, only what changed.
  const lib = path.join(env.libraryRoot, 'bot_git');
  fs.mkdirSync(path.join(lib, 'app/src'), { recursive: true });
  fs.writeFileSync(path.join(lib, 'app/README.md'), '# app\n');
  fs.writeFileSync(path.join(lib, 'app/src/main.lua'), 'print("hi")\n');
  fs.writeFileSync(path.join(lib, 'app/.env'), 'SECRET=1\n');
  const ctx = { botId: 'bot_git' };
  const gsrv = `127.0.0.1:${GITEA}`;
  const pushArgs = { action: 'push_folder', server: gsrv, repo: 'app', folder: 'app', branch: 'yakkbot', message: 'Fix things', delete_missing: true };
  check('pushing to a working branch does not ask', g.gitServerGate(pushArgs) === null);
  check('pushing to the main branch asks every time', g.gitServerGate({ ...pushArgs, branch: undefined })?.noAlways === true);
  check('merging asks every time', g.gitServerGate({ action: 'merge_pr', server: gsrv, repo: 'app', number: 7 })?.noAlways === true);
  check('making a repository public asks', !!g.gitServerGate({ action: 'set_visibility', server: gsrv, repo: 'app', visibility: 'public' }));
  const pushed = await g.gitServerTool(pushArgs, ctx);
  const commit = giteaCalls.find((c) => c.url === '/api/v1/repos/dom/app/contents');
  const ops = (commit?.body?.files ?? []).map((f) => `${f.operation} ${f.path}`).sort();
  check('push_folder sends one commit on a new branch made from main', commit?.body?.branch === 'main' && commit.body.new_branch === 'yakkbot' && commit.body.message === 'Fix things', JSON.stringify(commit?.body).slice(0, 300));
  check('only changed files go, deleted ones are removed, and secrets stay behind', JSON.stringify(ops) === JSON.stringify(['create src/main.lua', 'delete old.txt']), JSON.stringify(ops));
  check('the answer links the branch and says what was left out', /yakkbot/.test(pushed.output) && /\.env/.test(pushed.output), pushed.output);
  const pr = await g.gitServerTool({ action: 'open_pr', server: gsrv, repo: 'app', branch: 'yakkbot', title: 'Fixes' }, ctx);
  check('open_pr opens a pull request into the default branch', /pull request #7/.test(pr.output) && giteaCalls.some((c) => c.url === '/api/v1/repos/dom/app/pulls' && c.body.base === 'main' && c.body.head === 'yakkbot'), pr.output);
  check('create_repo makes a private repository by default', /private/.test((await g.gitServerTool({ action: 'create_repo', server: gsrv, name: 'newapp' }, ctx)).output) && giteaCalls.some((c) => c.url === '/api/v1/user/repos' && c.body.private === true));

  // Download: the archive is unpacked into the Library, without its top folder.
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-arch-'));
  fs.mkdirSync(path.join(src, 'app/client'), { recursive: true });
  fs.writeFileSync(path.join(src, 'app/client/main.lua'), 'print(1)\n');
  fs.writeFileSync(path.join(src, 'app/fxmanifest.lua'), "fx_version 'cerulean'\n");
  zipBytes = zipPaths(src, ['app/client/main.lua', 'app/fxmanifest.lua']);
  const dl = await g.gitServerTool({ action: 'download_repo', server: gsrv, repo: 'app', folder: 'from-server' }, ctx);
  check('download_repo unpacks the repository into the Library', fs.existsSync(path.join(lib, 'from-server/client/main.lua')) && fs.existsSync(path.join(lib, 'from-server/fxmanifest.lua')), dl.output);
  const leak = await g.gitServerTool({ action: 'download_repo', server: gsrv, repo: 'app', branch: 'leak', folder: 'leak' }, ctx).catch((e) => ({ output: e.message }));
  check('a redirect to another site never gets the token', stolen.length > 0 && stolen.every((h) => !h.authorization && !h['private-token']), JSON.stringify(stolen).slice(0, 200) + leak.output);

  // GitLab: the same push as a GitLab commit with actions.
  const lsrv = `127.0.0.1:${GITLAB}`;
  await g.gitServerTool({ action: 'push_folder', server: lsrv, repo: 'site', folder: 'app', branch: 'fixes' }, ctx);
  const lc = labCalls.find((c) => c.url === '/api/v4/projects/dlab%2Fsite/repository/commits');
  check('on GitLab, push_folder makes one commit with actions on a new branch', lc?.body?.branch === 'fixes' && lc.body.start_branch === 'main' && lc.body.actions.length === 2 && lc.body.actions.every((a) => a.action === 'create' && a.encoding === 'base64'), JSON.stringify(lc?.body).slice(0, 300));
  check('GitLab gets its token in its own header, never as a GitHub-style one', labCalls.filter((c) => c.url.startsWith('/api/v4/')).every((c) => c.headers['private-token'] === 'gl-456' && !c.headers.authorization));
  const mr = await g.gitServerTool({ action: 'open_pr', server: lsrv, repo: 'site', branch: 'fixes' }, ctx);
  check('open_pr opens a merge request on GitLab', /merge request !3/.test(mr.output), mr.output);

  // A user name and password as the backup to the token.
  const twoStep = await g.addGitServer({ url: `http://127.0.0.1:${GITEA}`, username: 'otp', password: 'pw' }).then(() => '', (e) => e.message);
  check('a password sign-in with two-step sign-in on says so plainly, and to make a token', /two-step sign-in is on/.test(twoStep) && /token/.test(twoStep), twoStep);
  const byPass = await g.addGitServer({ url: `http://127.0.0.1:${GITEA}`, username: 'dom', password: 'pw' });
  check('a user name and password work without a token', byPass.kind === 'gitea' && byPass.login === 'dom' && !byPass.token);
  const sealed = db.prepare("SELECT data FROM accounts WHERE kind='gitserver' AND label=?").get(gsrv).data;
  check('the password is kept scrambled too', sealed.startsWith('sealed:') && !sealed.includes('"pw"'));
  giteaCalls.length = 0;
  await g.addGitServer({ url: `http://127.0.0.1:${GITEA}`, token: 'gt-123', username: 'dom', password: 'pw' });
  await g.gitServerTool({ action: 'repo_info', server: gsrv, repo: 'app' }, ctx);
  check('with both, the token is used', giteaCalls.length > 0 && !giteaCalls.some((c) => c.auth?.startsWith('Basic')), JSON.stringify(giteaCalls.map((c) => c.auth)));
  giteaCalls.length = 0;
  await g.addGitServer({ url: `http://127.0.0.1:${GITEA}`, token: 'gt-old', username: 'dom', password: 'pw' });
  const info = await g.gitServerTool({ action: 'repo_info', server: gsrv, repo: 'app' }, ctx);
  check('a refused token falls back to the user name and password', /dom\/app/.test(info.output) && giteaCalls.some((c) => c.auth === 'token gt-old') && giteaCalls.some((c) => c.auth?.startsWith('Basic')), info.output);

  // A server with neither API: plain Git, which needs the user name.
  const noApi = await g.addGitServer({ url: `http://127.0.0.1:${OTHER}`, token: 'x' }).then(() => '', (e) => e.message);
  check('a server with no known API asks for the user name, for plain Git', /user name/.test(noApi), noApi);
  const plain = await g.addGitServer({ url: `http://127.0.0.1:${OTHER}`, token: 'x', username: 'dom' });
  check('then it is kept as plain Git', plain.kind === 'git');
  const unsupported = await g.gitServerTool({ action: 'merge_pr', server: `127.0.0.1:${OTHER}`, repo: 'app', number: 1 }, ctx);
  check('plain Git says what it can do instead of failing oddly', unsupported.isError && /only download_repo, list_branches and push_folder/.test(unsupported.output), unsupported.output);
} catch (e) {
  console.log('FAIL the Git server tests stopped:', e?.stack ?? e);
  failed++;
}
for (const s of [gitea, gitlab, other]) s.close();
fs.rmSync(home, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall Git server checks passed');
process.exit(failed ? 1 : 0);
