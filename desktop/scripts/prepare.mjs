// Puts together desktop/app/, which the installer ships as resources/yakk/:
//   node/    the official Node.js for Windows (the server needs a real Node: it uses node:sqlite)
//   server/  the YakkBot server packed into one file (the same one the Android app runs)
//   box/     files the server serves to the bots' desktop
//   web/     the chat app
//   engine/  llama.cpp's llama-server built for Vulkan, for models on this PC (AMD, NVIDIA, Intel Arc)
//
//   node desktop/scripts/prepare.mjs              everything (on Windows or in CI)
//   YAKK_SKIP_NODE=1 YAKK_SKIP_ENGINE=1 ...       only the app's own files (to try it with a local Node)
//
// The engine comes from llama.cpp's own GitHub release (LLAMA_TAG, the same version the phone app builds),
// fetched with the GitHub CLI so it works in GitHub Actions.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const desktop = path.resolve(import.meta.dirname, '..');
const repo = path.resolve(desktop, '..');
const out = path.join(desktop, 'app');
const LLAMA_TAG = process.env.LLAMA_TAG || 'b12017';
const NODE_MAJOR = process.env.YAKK_NODE_MAJOR || '22';
const win = process.platform === 'win32';

const say = (m) => console.log(`==> ${m}`);
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', shell: win && /^(npm|npx|gh)$/.test(cmd), ...opts });

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

// ---- the chat app and the server ----
if (process.env.YAKK_SKIP_BUILD !== '1') {
  say('Building the chat app and the server');
  run('npm', ['run', 'build', '-w', 'web'], { cwd: repo });
  run('node', ['server/bundle.mjs'], { cwd: repo });
}
const bundle = path.join(repo, 'server', 'dist-bundle', 'server.mjs');
if (!fs.existsSync(bundle)) throw new Error('server/dist-bundle/server.mjs is missing: run node server/bundle.mjs');
fs.mkdirSync(path.join(out, 'server'));
fs.copyFileSync(bundle, path.join(out, 'server', 'server.mjs'));
if (fs.existsSync(`${bundle}.LEGAL.txt`)) fs.copyFileSync(`${bundle}.LEGAL.txt`, path.join(out, 'server', 'server.mjs.LEGAL.txt'));
fs.cpSync(path.join(repo, 'server', 'box'), path.join(out, 'box'), { recursive: true });
fs.cpSync(path.join(repo, 'web', 'dist'), path.join(out, 'web'), { recursive: true });
for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) fs.copyFileSync(path.join(repo, f), path.join(out, f));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-desktop-'));

function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  // Windows 10+ has bsdtar, which opens .zip files; elsewhere unzip.
  if (win) run('tar', ['-xf', zip, '-C', dest]);
  else run('unzip', ['-q', '-o', zip, '-d', dest]);
}

async function download(url, file) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
}

// ---- Node.js for Windows ----
if (process.env.YAKK_SKIP_NODE !== '1') {
  const index = await (await fetch('https://nodejs.org/dist/index.json')).json();
  const rel = index.find((r) => r.version.startsWith(`v${NODE_MAJOR}.`) && r.files.includes('win-x64-zip'));
  if (!rel) throw new Error(`No Node ${NODE_MAJOR} for Windows found on nodejs.org`);
  const name = `node-${rel.version}-win-x64`;
  say(`Node.js ${rel.version} for Windows`);
  const zip = path.join(tmp, `${name}.zip`);
  await download(`https://nodejs.org/dist/${rel.version}/${name}.zip`, zip);
  // Checked against nodejs.org's own list of checksums.
  const sums = await (await fetch(`https://nodejs.org/dist/${rel.version}/SHASUMS256.txt`)).text();
  const want = sums.split('\n').find((l) => l.endsWith(`  ${name}.zip`))?.split(' ')[0];
  const got = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
  if (!want || want !== got) throw new Error(`Node download checksum mismatch (${got} vs ${want})`);
  unzip(zip, tmp);
  fs.mkdirSync(path.join(out, 'node'));
  fs.copyFileSync(path.join(tmp, name, 'node.exe'), path.join(out, 'node', 'node.exe'));
  fs.copyFileSync(path.join(tmp, name, 'LICENSE'), path.join(out, 'node', 'LICENSE'));
  fs.writeFileSync(path.join(out, 'node', 'VERSION'), rel.version + '\n');
}

// ---- llama.cpp (Vulkan) ----
if (process.env.YAKK_SKIP_ENGINE !== '1') {
  say(`llama.cpp ${LLAMA_TAG} for Windows (Vulkan)`);
  const assets = JSON.parse(execFileSync('gh', ['release', 'view', LLAMA_TAG, '-R', 'ggml-org/llama.cpp', '--json', 'assets'], { encoding: 'utf8', shell: win })).assets.map((a) => a.name);
  const pick = assets.find((n) => /bin-win-vulkan-x64\.zip$/.test(n));
  if (!pick) throw new Error(`llama.cpp ${LLAMA_TAG} has no Windows Vulkan build. Its files: ${assets.join(', ')}`);
  run('gh', ['release', 'download', LLAMA_TAG, '-R', 'ggml-org/llama.cpp', '-p', pick, '-D', tmp, '--clobber']);
  const dest = path.join(out, 'engine');
  unzip(path.join(tmp, pick), dest);
  // Some releases put the files in a folder: bring llama-server.exe and its DLLs up to engine/.
  if (!fs.existsSync(path.join(dest, 'llama-server.exe'))) {
    const found = fs.readdirSync(dest, { recursive: true }).map(String).find((f) => path.basename(f) === 'llama-server.exe');
    if (!found) throw new Error(`${pick} has no llama-server.exe`);
    const from = path.join(dest, path.dirname(found));
    for (const f of fs.readdirSync(from)) fs.renameSync(path.join(from, f), path.join(dest, f));
  }
  // Only the server and the libraries it loads: the other llama.cpp programs are not needed.
  for (const f of fs.readdirSync(dest)) {
    const p = path.join(dest, f);
    if (fs.statSync(p).isDirectory()) { fs.rmSync(p, { recursive: true }); continue; }
    if (f.endsWith('.exe') && f !== 'llama-server.exe') fs.rmSync(p);
  }
  // llama.cpp needs Microsoft's C++ runtime. Most PCs have it (games install it), not all: ship the
  // three files beside the engine (app-local, as Microsoft's redistribution terms allow).
  if (win) {
    for (const dll of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll']) {
      const from = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', dll);
      if (fs.existsSync(from) && !fs.existsSync(path.join(dest, dll))) fs.copyFileSync(from, path.join(dest, dll));
    }
  }
  console.log(`    engine files: ${fs.readdirSync(dest).join(', ')}`);
  fs.writeFileSync(path.join(dest, 'VERSION'), `${LLAMA_TAG} ${pick}\n`);
}

fs.rmSync(tmp, { recursive: true, force: true });
const size = (d) => fs.readdirSync(d, { recursive: true }).reduce((n, f) => { const s = fs.statSync(path.join(d, String(f))); return s.isFile() ? n + s.size : n; }, 0);
say(`desktop/app is ready (${(size(out) / 1e6).toFixed(1)} MB)`);
