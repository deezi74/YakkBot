// The github tool against a stand-in for GitHub's API: repositories, commits through the git data
// API, a pushed folder, the build workflow, following a build, its log, downloading the APK it made,
// downloading a repository, and which calls ask the owner. Run after `npm run build`.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-gh-'));
const PORT = 18891;
process.env.YAKK_HOME = home;
process.env.YAKK_GITHUB_API = `http://127.0.0.1:${PORT}`;
process.env.NODE_NO_WARNINGS = '1';

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${extra}`}`); if (!ok) failed++; };

// ---------- a small GitHub ----------
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');
const blobs = new Map(); // sha -> base64
const trees = new Map(); // sha -> Map(path -> blob sha)
const commits = new Map(); // sha -> { tree, parents, message }
const repos = new Map(); // full name -> { refs: Map, private, default_branch, name }
const runs = [];
const calls = [];
const treeSha = (m) => { const s = sha(JSON.stringify([...m.entries()].sort())); trees.set(s, m); return s; };
function newRepo(full, priv) {
  const m = new Map([['README.md', sha('readme')]]);
  blobs.set(sha('readme'), Buffer.from('# hi\n').toString('base64'));
  const t = treeSha(m);
  const c = sha(`init${full}`); commits.set(c, { tree: t, parents: [], message: 'init' });
  repos.set(full, { refs: new Map([['main', c]]), private: priv, default_branch: 'main', name: full.split('/')[1] });
}
function tarOf(files) {
  const parts = [];
  const header = (name, size, type) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 100); h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
    h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136); h.write('        ', 148); h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
    let sum = 0; for (const b of h) sum += b; h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return h;
  };
  const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
  const pax = Buffer.from('52 comment=6f2a1b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f90\n');
  parts.push(header('pax_global_header', pax.length, 'g'), pax, pad(pax.length));
  for (const [p, content] of files) {
    const full = `owner-repo-abc123/${p}`;
    if (full.length > 99) { const rec = `path=${full}\n`; let len = rec.length + 3; const r = Buffer.from(`${len} ${rec}`); parts.push(header('PaxHeader', r.length, 'x'), r, pad(r.length)); }
    parts.push(header(full.slice(0, 99), content.length, '0'), content, pad(content.length));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}
function zipOf(files) {
  const locals = []; const central = []; let off = 0;
  for (const [name, content, deflate] of files) {
    const data = deflate ? zlib.deflateRawSync(content) : content;
    const n = Buffer.from(name);
    const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(deflate ? 8 : 0, 8); l.writeUInt32LE(data.length, 18); l.writeUInt32LE(content.length, 22); l.writeUInt16LE(n.length, 26);
    locals.push(l, n, data);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(deflate ? 8 : 0, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(content.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}
const APK = Buffer.from('PK-fake-apk-bytes-'.repeat(50));

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ method: req.method, path: p, body });
    const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
    const bytes = (b, type = 'application/octet-stream') => { res.writeHead(200, { 'content-type': type }); res.end(b); };
    if (req.headers.authorization !== 'Bearer ghp_test') return send(401, { message: 'Bad credentials' });
    if (p === '/user') return send(200, { login: 'tester' });
    if (p === '/user/repos' && req.method === 'POST') { newRepo(`tester/${body.name}`, body.private); return send(201, { full_name: `tester/${body.name}`, html_url: `https://github.com/tester/${body.name}`, default_branch: 'main', private: body.private }); }
    let m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(p);
    if (!m) return send(404, { message: 'Not Found' });
    const full = m[1]; const rest = m[2] ?? ''; const r = repos.get(full);
    if (!r) return send(404, { message: 'Not Found' });
    if (!rest && req.method === 'GET') return send(200, { full_name: full, name: r.name, private: r.private, default_branch: r.default_branch, html_url: `https://github.com/${full}` });
    if (!rest && req.method === 'PATCH') { r.private = body.private; return send(200, { full_name: full, private: r.private }); }
    if ((m = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) { const s = r.refs.get(decodeURIComponent(m[1])); return s ? send(200, { object: { sha: s } }) : send(404, { message: 'Not Found' }); }
    if (rest === '/git/refs' && req.method === 'POST') { r.refs.set(body.ref.replace('refs/heads/', ''), body.sha); return send(201, {}); }
    if ((m = /^\/git\/refs\/heads\/(.+)$/.exec(rest)) && req.method === 'PATCH') {
      const b = decodeURIComponent(m[1]); r.refs.set(b, body.sha);
      // A push starts the build when the branch has the workflow.
      if (trees.get(commits.get(body.sha).tree).has('.github/workflows/yakkbot-build.yml')) runs.unshift({ id: 1000 + runs.length, name: 'Build APK', head_branch: b, status: 'in_progress', conclusion: null, created_at: new Date().toISOString(), polls: 0 });
      return send(200, {});
    }
    if ((m = /^\/git\/commits\/(\w+)$/.exec(rest))) { const c = commits.get(m[1]); return c ? send(200, { sha: m[1], tree: { sha: c.tree } }) : send(404, {}); }
    if (rest === '/git/blobs') { const b64 = body.encoding === 'base64' ? body.content : Buffer.from(body.content).toString('base64'); const s = sha(b64); blobs.set(s, b64); return send(201, { sha: s }); }
    if (rest === '/git/trees' && req.method === 'POST') {
      const t = new Map(trees.get(body.base_tree));
      for (const e of body.tree) { if (e.sha === null) t.delete(e.path); else t.set(e.path, e.sha); }
      return send(201, { sha: treeSha(t) });
    }
    if ((m = /^\/git\/trees\/(\w+)$/.exec(rest))) { const t = trees.get(m[1]); return t ? send(200, { tree: [...t.keys()].map((k) => ({ path: k, type: 'blob' })) }) : send(404, {}); }
    if (rest === '/git/commits' && req.method === 'POST') { const s = sha(JSON.stringify(body)); commits.set(s, { tree: body.tree, parents: body.parents, message: body.message }); return send(201, { sha: s }); }
    if ((m = /^\/tarball(?:\/(.+))?$/.exec(rest))) {
      const t = trees.get(commits.get(r.refs.get(m[1] ? decodeURIComponent(m[1]) : r.default_branch)).tree);
      return bytes(tarOf([...t.entries()].map(([k, v]) => [k, Buffer.from(blobs.get(v), 'base64')])), 'application/x-gzip');
    }
    if (rest.startsWith('/actions/runs') && !/\/\d+/.test(rest)) {
      const br = url.searchParams.get('branch');
      return send(200, { workflow_runs: runs.filter((x) => !br || x.head_branch === br).map((x) => ({ ...x, html_url: `https://github.com/${full}/actions/runs/${x.id}` })) });
    }
    if ((m = /^\/actions\/runs\/(\d+)$/.exec(rest))) {
      const x = runs.find((y) => y.id === Number(m[1]));
      if (++x.polls >= 2) { x.status = 'completed'; x.conclusion = x.head_branch === 'broken' ? 'failure' : 'success'; }
      return send(200, x);
    }
    if ((m = /^\/actions\/runs\/(\d+)\/jobs$/.exec(rest))) {
      const x = runs.find((y) => y.id === Number(m[1]));
      return send(200, { jobs: [{ id: 77, name: 'build', status: x.status, conclusion: x.conclusion, steps: [{ name: 'Build', conclusion: x.conclusion }] }] });
    }
    if (rest === '/actions/jobs/77/logs') { res.writeHead(302, { location: `http://127.0.0.1:${PORT}/blob/log` }); return res.end(); }
    if ((m = /^\/actions\/runs\/(\d+)\/artifacts$/.exec(rest))) return send(200, { artifacts: [{ id: 555, name: 'app-debug', size_in_bytes: 9000, expired: false }] });
    if (rest === '/actions/artifacts/555/zip') { res.writeHead(302, { location: `http://127.0.0.1:${PORT}/blob/zip` }); return res.end(); }
    if (rest === '/pulls' && req.method === 'POST') return send(201, { number: 7, html_url: `https://github.com/${full}/pull/7` });
    if (rest === '/pulls/7/merge') return send(200, { merged: true });
    return send(404, { message: 'Not Found' });
  });
});
// The places GitHub redirects downloads to need no token.
const blobServer = (req, res) => {
  if (req.url === '/blob/log') { res.writeHead(200); return res.end('2026-01-01T00:00:00.0000000Z Starting\n2026-01-01T00:00:01.0000000Z e: MainActivity.kt:3: Unresolved reference: Butt0n\n2026-01-01T00:00:02.0000000Z FAILURE: Build failed with an exception.\n'); }
  if (req.url === '/blob/zip') { res.writeHead(200); return res.end(zipOf([['app/build/outputs/apk/debug/app-debug.apk', APK, true], ['output-metadata.json', Buffer.from('{}'), false]])); }
};
const realHandler = server.listeners('request')[0];
server.removeAllListeners('request');
server.on('request', (req, res) => (req.url.startsWith('/blob/') ? blobServer(req, res) : realHandler(req, res)));
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

try {
  const { addGithub, githubAccount } = await import('../server/dist/accounts.js');
  const { githubTool, githubGate, untar } = await import('../server/dist/github.js');
  const { db } = await import('../server/dist/db.js');
  const { env } = await import('../server/dist/env.js');

  check('a wrong token is refused', await addGithub('nope').then(() => false, (e) => /did not accept/.test(e.message)));
  check('GitHub connects', (await addGithub('ghp_test')) === 'tester');
  const stored = db.prepare("SELECT data FROM accounts WHERE kind='github'").get().data;
  check('the token is kept scrambled in the database', stored.startsWith('sealed:') && !stored.includes('ghp_test'), stored.slice(0, 40));
  check('and reads back for the tool', githubAccount()?.token === 'ghp_test');

  const ctx = { botId: 'bot_gh' };
  const run = (a) => githubTool(a, ctx);

  const made = await run({ action: 'create_repo', name: 'myapp' });
  check('create_repo makes a private repository by default', /private/.test(made.output) && repos.get('tester/myapp')?.private === true, made.output);

  // A whole app folder, with a secret and build output that must stay behind.
  const ws = path.join(env.libraryRoot, 'bot_gh');
  const app = path.join(ws, 'myapp');
  fs.mkdirSync(path.join(app, 'app/src/main/java/com/x'), { recursive: true });
  fs.mkdirSync(path.join(app, 'app/build/outputs'), { recursive: true });
  fs.writeFileSync(path.join(app, 'settings.gradle'), "include ':app'\n");
  fs.writeFileSync(path.join(app, 'gradlew'), '#!/bin/sh\necho gradle\n');
  fs.writeFileSync(path.join(app, 'app/src/main/java/com/x/MainActivity.kt'), 'class MainActivity\n');
  fs.writeFileSync(path.join(app, 'app/build/outputs/old.apk'), 'old');
  fs.writeFileSync(path.join(app, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(app, 'release.jks'), 'key');
  const pushed = await run({ action: 'push_folder', repo: 'myapp', folder: 'myapp', branch: 'yakkbot' });
  const head = repos.get('tester/myapp').refs.get('yakkbot');
  const files = head ? [...trees.get(commits.get(head).tree).keys()] : [];
  check('push_folder makes a working branch with one commit', /Pushed 3 file\(s\)/.test(pushed.output) && /new branch/.test(pushed.output) && commits.get(head)?.parents.length === 1, pushed.output);
  check('pushed the code and kept README', files.includes('settings.gradle') && files.includes('app/src/main/java/com/x/MainActivity.kt') && files.includes('README.md'), files.join(','));
  check('left out .env, keystores and build output', !files.some((f) => /\.env|\.jks|build\//.test(f)) && /\.env/.test(pushed.output) && /release\.jks/.test(pushed.output), pushed.output);
  check('gradlew stays executable', calls.some((c) => c.path.endsWith('/git/trees') && c.body.tree.some((e) => e.path === 'gradlew' && e.mode === '100755')));
  check('main was not touched', repos.get('tester/myapp').refs.get('main') === commits.get(head).parents[0]);

  const again = await run({ action: 'push_folder', repo: 'myapp', folder: 'myapp', branch: 'yakkbot' });
  check('pushing the same folder again changes nothing', /Nothing changed/.test(again.output), again.output);

  check('a folder outside the Library that holds YakkBot data is refused', await run({ action: 'push_folder', repo: 'myapp', folder: home, branch: 'yakkbot' }).then(() => false, (e) => /own data/.test(e.message)));
  const sneaky = await run({ action: 'write_files', repo: 'myapp', branch: 'yakkbot', files: [{ path: '../../etc/x', content: 'x' }] }).then((r) => r.output, (e) => e.message);
  check('a path that climbs out of the repository is refused', /not a file path/.test(sneaky), sneaky);

  const wf = await run({ action: 'add_build_workflow', repo: 'myapp', branch: 'yakkbot', kind: 'android' });
  const wfText = Buffer.from(blobs.get(trees.get(commits.get(repos.get('tester/myapp').refs.get('yakkbot')).tree).get('.github/workflows/yakkbot-build.yml')), 'base64').toString();
  check('add_build_workflow adds the Android build and it starts', /Added/.test(wf.output) && /assembleDebug/.test(wfText) && /upload-artifact/.test(wfText) && runs.length === 1, wf.output);

  const st = await run({ action: 'run_status', repo: 'myapp', branch: 'yakkbot', wait: 60 });
  check('run_status waits for the build to finish', /success/.test(st.output) && /download_artifact/.test(st.output), st.output);

  const dl = await run({ action: 'download_artifact', repo: 'myapp', branch: 'yakkbot' });
  const apk = path.join(ws, 'builds/myapp/app-debug/app/build/outputs/apk/debug/app-debug.apk');
  check('download_artifact unzips the APK into the Library', fs.existsSync(apk) && fs.readFileSync(apk).equals(APK) && /install_apk/.test(dl.output), dl.output);

  const inst = await run({ action: 'install_apk', path: 'builds/myapp/app-debug/app/build/outputs/apk/debug/app-debug.apk' });
  check('install_apk without the Android app says where the APK is', inst.isError && /Library/.test(inst.output), inst.output);
  const noFile = await run({ action: 'install_apk', path: '../../../etc/passwd' });
  check('install_apk only takes an APK in the Library', noFile.isError, noFile.output);

  // A broken build: the log points at the error.
  await run({ action: 'push_folder', repo: 'myapp', folder: 'myapp', branch: 'broken' });
  await run({ action: 'add_build_workflow', repo: 'myapp', branch: 'broken', kind: 'android' });
  const bad = await run({ action: 'run_status', repo: 'myapp', branch: 'broken', wait: 60 });
  const logs = await run({ action: 'run_logs', repo: 'myapp', branch: 'broken' });
  check('a failed build says to read the log', /failure/.test(bad.output) && /run_logs/.test(bad.output), bad.output);
  check('run_logs shows the error lines', /Unresolved reference: Butt0n/.test(logs.output) && !/2026-01-01T/.test(logs.output), logs.output);

  const pr = await run({ action: 'open_pr', repo: 'myapp', branch: 'yakkbot', title: 'First version' });
  check('open_pr opens a pull request into main', /#7/.test(pr.output) && calls.some((c) => c.path.endsWith('/pulls') && c.body.base === 'main' && c.body.head === 'yakkbot'), pr.output);

  const down = await run({ action: 'download_repo', repo: 'myapp', branch: 'yakkbot', folder: 'copy' });
  check('download_repo unpacks the repository into the Library', fs.existsSync(path.join(ws, 'copy/app/src/main/java/com/x/MainActivity.kt')) && fs.existsSync(path.join(ws, 'copy/.github/workflows/yakkbot-build.yml')), down.output);
  check('download_repo stays inside the Library', await run({ action: 'download_repo', repo: 'myapp', folder: '../../outside' }).then(() => false, (e) => /Library/.test(e.message)));

  // A tar entry that tries to climb out is refused.
  const evil = Buffer.alloc(1536); evil.write('top/../../evil.txt', 0); evil.write('00000000001\0', 124); evil.write('0', 156); evil.write('x', 512);
  check('untar refuses paths that climb out', (() => { try { untar(evil, path.join(home, 'u')); return false; } catch (e) { return /outside/.test(e.message); } })());

  const guard = await run({ action: 'write_files', repo: 'myapp', branch: 'main', files: [{ path: 'a', content: 'b' }] }).then((r) => r.output, (e) => e.message);
  check('writing to main through the tool works only after the ask (gate), and goes to main', /Committed/.test(guard), guard);

  // Which calls ask the owner, and which of those never offer "Always allow".
  const g = (a) => githubGate(a);
  check('a push to main asks every time', g({ action: 'push_folder', repo: 'x' })?.key === 'GITHUB_PUSH_MAIN' && g({ action: 'write_files', repo: 'x', branch: 'master' })?.noAlways === true);
  check('a push to a working branch does not ask', g({ action: 'push_folder', repo: 'x', branch: 'yakkbot' }) === null && g({ action: 'add_build_workflow', repo: 'x', branch: 'dev' }) === null);
  check('merging, deleting and going public ask every time', ['merge_pr', 'delete_repo', 'delete_file', 'publish_site'].every((action) => g({ action, repo: 'x', branch: 'y' })?.noAlways) && g({ action: 'set_visibility', repo: 'x', visibility: 'public' })?.noAlways && g({ action: 'create_repo', name: 'x', private: false })?.noAlways);
  check('private repos, making private and reading do not ask', g({ action: 'create_repo', name: 'x' }) === null && g({ action: 'set_visibility', repo: 'x', visibility: 'private' }) === null && g({ action: 'run_logs', repo: 'x' }) === null);
  check('installing an app asks (Always allow is fine there)', g({ action: 'install_apk', path: 'a.apk' })?.key === 'APK_INSTALL' && !g({ action: 'install_apk', path: 'a.apk' })?.noAlways);

  const merged = await run({ action: 'merge_pr', repo: 'myapp', number: 7 });
  check('merge_pr merges (after the ask)', /Merged pull request #7/.test(merged.output), merged.output);
  const vis = await run({ action: 'set_visibility', repo: 'myapp', visibility: 'public' });
  check('set_visibility makes it public (after the ask)', repos.get('tester/myapp').private === false, vis.output);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} GitHub check(s) failed` : '\nAll GitHub checks passed');
process.exit(failed ? 1 : 0);
