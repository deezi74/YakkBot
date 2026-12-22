// Files sent to a bot to take apart, fix and improve: uploads (a .zip unpacked, a folder file by file),
// the tools that read a big file a part at a time, change part of it, find things, show what changed
// against what came in, and hand it back as a .zip. Run after `npm run build`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-files-'));
process.env.YAKK_HOME = home;
process.env.NODE_NO_WARNINGS = '1';

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` ${extra}`}`); if (!ok) failed++; };

try {
  const wf = await import('../server/dist/native/workfiles.js');
  const { ALL_DEVICE_TOOLS } = await import('../server/dist/native/tools.js');
  const { env } = await import('../server/dist/env.js');
  const tool = (name) => ALL_DEVICE_TOOLS.find((t) => t.name === name);
  const ctx = { userId: 'u', botId: 'bot_files', signal: new AbortController().signal };
  const small = { ...ctx, small: true };
  const run = (name, a, c = ctx) => tool(name).impl(a, c);
  const lib = path.join(env.libraryRoot, 'bot_files');
  fs.mkdirSync(lib, { recursive: true });

  // A zip with one top folder (as most zips are): unpacked without that extra level, originals kept.
  const big = Array.from({ length: 600 }, (_, i) => (i % 50 === 0 ? `function part${i}() {` : `  console.log("line ${i + 1} of the big file");`)).join('\n');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'yakk-src-'));
  fs.mkdirSync(path.join(src, 'myapp/src'), { recursive: true });
  fs.writeFileSync(path.join(src, 'myapp/src/main.js'), big);
  fs.writeFileSync(path.join(src, 'myapp/README.md'), '# My app\n\nIt does things.\n');
  const zip = wf.zipPaths(src, ['myapp/src/main.js', 'myapp/README.md']);
  const back = wf.readZip(zip);
  check('a .zip YakkBot packs reads back the same', back.length === 2 && back[0].data.toString() === big, JSON.stringify(back.map((e) => e.name)));
  const saved = wf.saveUpload(lib, 'myapp.zip', zip);
  check('an uploaded .zip is unpacked into its own folder, without the extra top folder', saved.path === 'uploads/myapp' && saved.unpacked && fs.existsSync(path.join(lib, 'uploads/myapp/src/main.js')) && fs.existsSync(path.join(lib, 'uploads/myapp/README.md')), JSON.stringify(saved));
  check('a copy of how it came in is kept', fs.readFileSync(path.join(lib, 'uploads/.originals/myapp/src/main.js'), 'utf8') === big);
  const again = wf.saveUpload(lib, 'myapp.zip', zip);
  check('sending the same .zip again does not overwrite the first', again.path === 'uploads/myapp (2)', again.path);
  check('a file in a folder sent whole keeps its place', wf.saveUpload(lib, 'x.lua', Buffer.from('print(1)'), 'resource/client/x.lua').path === 'uploads/resource/client/x.lua');
  let threw = '';
  try { wf.saveUpload(lib, 'evil', Buffer.from('x'), '../../etc/passwd'); } catch (e) { threw = e.message; }
  check('a path that climbs out of the uploads folder is refused', /Refused/.test(threw), threw);
  // A zip whose entry says it is small but unpacks big is stopped.
  const bomb = Buffer.from(zip);
  const cd = bomb.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bomb.writeUInt32LE(5, cd + 24);
  threw = '';
  try { wf.readZip(bomb); } catch (e) { threw = e.message; }
  check('a zip that unpacks bigger than it says is refused', !!threw, threw);

  // Reading a big file a part at a time.
  const outline = await run('file_outline', { path: 'uploads/myapp/src/main.js' }, small);
  check('file_outline shows where things are, and the parts to read on a phone', /600 lines/.test(outline.output) && /1: function part0\(\)/.test(outline.output) && /Read it in \d+ parts/.test(outline.output), outline.output.slice(0, 300));
  const folder = await run('file_outline', { path: 'uploads/myapp' });
  check('file_outline on a folder lists its files with lines', /2 files/.test(folder.output) && /src\/main\.js .*600 lines/.test(folder.output), folder.output);
  const part1 = await run('read_file', { path: 'uploads/myapp/src/main.js' }, small);
  check('on a phone model read_file stops at a part that fits, and says where the next starts', part1.output.length < 5200 && /next part: offset \d+/.test(part1.output), part1.output.slice(-120));
  const next = Number(/offset (\d+)/.exec(part1.output)[1]);
  const part2 = await run('read_file', { path: 'uploads/myapp/src/main.js', offset: next }, small);
  check('the next part carries on from there', part2.output.startsWith(`  console.log("line ${next} of the big file");`) || part2.output.startsWith('function part'), part2.output.slice(0, 80));
  check('a cloud model gets much more at once', (await run('read_file', { path: 'uploads/myapp/src/main.js' })).output.length > 10_000);

  // Finding and changing.
  const found = await run('search_files', { path: 'uploads/myapp', query: 'line 42 of' });
  check('search_files finds the line, with file and line number', /src\/main\.js:42:/.test(found.output), found.output);
  check('search_files says when nothing matches', /is not in/.test((await run('search_files', { path: 'uploads/myapp', query: 'no such words' })).output));
  const twice = await run('edit_file', { path: 'uploads/myapp/README.md', old_text: 't', new_text: 'T' });
  check('edit_file refuses text found more than once, and says where', twice.isError && /times \(lines/.test(twice.output), twice.output);
  const missing = await run('edit_file', { path: 'uploads/myapp/src/main.js', old_text: 'console.log("line 42 of the BIG file");', new_text: 'x' });
  check('edit_file points to the closest line when the text is not there exactly', missing.isError && /not in/.test(missing.output), missing.output);
  const fixed = await run('edit_file', { path: 'uploads/myapp/src/main.js', old_text: '  console.log("line 42 of the big file");', new_text: '  console.info("line 42, fixed");' });
  check('edit_file changes just that part', !fixed.isError && fs.readFileSync(path.join(lib, 'uploads/myapp/src/main.js'), 'utf8').includes('line 42, fixed') && /"line":42/.test(fixed.output), fixed.output);
  fs.writeFileSync(path.join(lib, 'uploads/myapp/CHANGES.md'), 'Fixed line 42.\n');
  fs.rmSync(path.join(lib, 'uploads/myapp/README.md'));
  const changes = await run('show_changes', { path: 'uploads/myapp' });
  check('show_changes lists changed, new and removed files, with the change itself', /1 changed, 1 new, 1 removed/.test(changes.output) && /-  console\.log\("line 42 of the big file"\);/.test(changes.output) && /\+  console\.info\("line 42, fixed"\);/.test(changes.output) && /New: CHANGES\.md/.test(changes.output), changes.output.slice(0, 600));
  check('show_changes on files that were not uploaded says so', (await run('show_changes', { path: 'notes.txt' })).isError);

  // Handing it back.
  const packed = await run('pack_files', { path: 'uploads/myapp' });
  const pj = JSON.parse(packed.output);
  const inZip = wf.readZip(fs.readFileSync(pj.zip)).map((e) => e.name).sort();
  check('pack_files makes a .zip of the fixed folder in fixed/', pj.library_path === 'fixed/myapp-fixed.zip' && JSON.stringify(inZip) === JSON.stringify(['CHANGES.md', 'src/main.js']), `${packed.output} ${JSON.stringify(inZip)}`);
  let sysUnzip = 'no unzip here';
  try { sysUnzip = execFileSync('unzip', ['-t', pj.zip], { encoding: 'utf8' }); } catch (e) { sysUnzip = e.code === 'ENOENT' ? 'no unzip here' : String(e.stdout ?? e.message); }
  check('the .zip opens with a standard unzip too', sysUnzip === 'no unzip here' || /No errors detected/.test(sysUnzip), sysUnzip);

  // The diff on its own.
  const d = wf.diffText('a\nb\nc\nd\ne\nf\ng\nh', 'a\nb\nC\nd\ne\nf\ng\nh\ni', 'before', 'after');
  check('diffText marks the changed and added lines', d.includes('-c') && d.includes('+C') && d.includes('+i') && d.split('\n').filter((l) => l.startsWith('@@')).length === 2, d);
  check('diffText of the same text is empty', wf.diffText('x', 'x', 'a', 'b') === '');
  check('zip round-trips through zlib for a deflated entry', zlib.inflateRawSync(zlib.deflateRawSync(Buffer.from(big))).toString() === big);
} catch (e) {
  console.log('FAIL the file tests stopped:', e?.stack ?? e);
  failed++;
}
fs.rmSync(home, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall file checks passed');
process.exit(failed ? 1 : 0);
