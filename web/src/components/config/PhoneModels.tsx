import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi } from '../../lib/configApi';
import { SetupJobButton } from './SetupJob';
import { SpeedSettings } from './SpeedSettings';
import { useStore } from '../../store';

interface CatalogModel { id: string; name: string; maker: string; file: string; bytes: number; minRamGb: number; tag: string; note: string; fits: boolean; vision?: string | null; visionBytes?: number }
interface Download { file: string; done: number; total: number; failed: boolean; state?: 'waiting' | 'paused' | 'running' | 'failed'; why?: string }
interface Status {
  engine: boolean; engineHint?: string | null; ramGb: number; recommended: string; state: string; running: string; error?: string;
  profile?: Profile; speeds?: Record<string, Speed>; best?: { file: string; why: string } | null; needsSpeedTest?: boolean;
  /** The app's engine parts: the faster processor one (i8mm) and the GPU one, and how each model ran on them. */
  i8mm?: boolean; gpu?: boolean; gpuMissing?: string; processor?: string;
  /** Uncensored models only (Settings › AI models), and which downloaded models count as uncensored. */
  uncensoredOnly?: boolean; uncensored?: string[];
  processors?: Record<string, { cpu?: ProcSpeed; gpu?: ProcSpeed }>;
  speedTest?: { running: boolean; current: string; done: string[]; failed: { file: string; error: string }[] };
  catalog: CatalogModel[]; dir?: string; installed: { file: string; bytes: number; vision?: boolean }[]; downloads: Download[];
}
interface Profile {
  kind: 'phone' | 'tablet' | 'computer'; os?: string; device?: string; chip?: string; cores: number; fastCores: number;
  ramGb: number; freeRamGb: number; storageFreeGb?: number; battery?: { percent: number; charging: boolean; tempC?: number } | null;
  heat?: number | null; gpu?: { kind: string; name?: string; used: boolean }; threads: number; threadsWhy: string; threadsNow?: number;
}
interface Speed { read: number | null; write: number | null; wait: number | null; testedAt: number | null }
interface ProcSpeed { read: number | null; write: number | null; failed: string | null }

/** How a model did on the processor and on the GPU in the speed test, when both were tried. */
const procLine = (p?: { cpu?: ProcSpeed; gpu?: ProcSpeed }) => {
  if (!p?.gpu) return null;
  const w = (x?: ProcSpeed) => (x?.write ? `${Math.round(x.write * 0.75)} words/s` : '?');
  if (p.gpu.failed) return 'GPU: could not run it, so it stays on the processor';
  return `Processor ${w(p.cpu)} · GPU ${w(p.gpu)}`;
};
interface HfFile { repo: string; path: string; file: string; bytes: number; url: string }

/** A model's measured speed, in words a person can picture (a token is about three quarters of a word). */
const pace = (sp: Speed) => {
  const words = Math.round((sp.write ?? 0) * 0.75);
  const reads = sp.read ? Math.round(sp.read * 0.75) : null;
  return `Writes about ${words} words a second${reads ? `, reads about ${reads >= 1000 ? `${(reads / 1000).toFixed(1)}K` : reads}` : ''} here`;
};
const heatName = (h?: number | null) => (h == null || h < 0 ? null : h <= 1 ? 'cool' : h === 2 ? 'warm' : 'hot');

const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`/api/phone-models${path}`, { method: body === undefined ? 'GET' : 'POST', credentials: 'include', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error ?? `HTTP ${r.status}`);
  return d as T;
}

/** Settings > On-device models: GGUF models that run offline on this phone or PC (llama.cpp). */
export function PhoneModels() {
  const bot = useStore((s) => s.bots.find((b) => b.id === s.selectedBotId));
  const [s, setS] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [repos, setRepos] = useState<{ repo: string; downloads: number }[] | null>(null);
  const [files, setFiles] = useState<HfFile[] | null>(null);
  const [busy, setBusy] = useState(false);

  // One request at a time: a slow answer must not pile up new ones every two seconds.
  const inFlight = useRef(false);
  const load = useCallback(() => {
    if (inFlight.current) return Promise.resolve();
    inFlight.current = true;
    return call<Status>('').then((d) => { setS(d); setError(null); }).catch((e) => setError(e.message)).finally(() => { inFlight.current = false; });
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 2500);
    return () => clearInterval(t);
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setNote(null);
    try { await fn(); if (done) setNote(done); load(); } catch (e) { setNote((e as Error).message); }
  };
  const use = (file: string) => act(async () => {
    if (!bot) throw new Error('Open a bot first.');
    await configApi.setEngine(bot.id, { provider: 'phone', model: file });
  }, bot ? `${bot.name} now uses ${file.replace(/\.gguf$/, '')} on this device. The first reply loads it, which can take a minute.` : undefined);

  const search = async () => {
    if (!q.trim()) return;
    setBusy(true); setFiles(null); setRepos(null); setNote(null);
    try {
      if (q.includes('/')) setFiles((await call<{ files: HfFile[] }>('/files', { repo: q })).files);
      else setRepos((await call<{ results: { repo: string; downloads: number }[] }>('/search', { q })).results);
    } catch (e) { setNote((e as Error).message); }
    setBusy(false);
  };

  if (error && !s) return <div className="cfg-empty">{error}</div>;
  // Never a silent spinner: say what is wrong and offer to try again.
  if (!s) return error ? (
    <div className="cfg-empty">
      <div className="card__error">The on-device models could not load: {error}</div>
      <button type="button" className="cfg-btn cfg-btn--primary" style={{ marginTop: 12 }} onClick={() => { setError(null); load(); }}>Try again</button>
    </div>
  ) : <div className="cfg-empty">Loading…</div>;

  const installed = new Set(s.installed.map((m) => m.file));
  const downloading = new Map(s.downloads.map((d) => [d.file, d]));
  const sees = new Set(s.installed.filter((m) => m.vision).map((m) => m.file));
  const uncensored = new Set(s.uncensored ?? []);
  const row = (file: string, title: string, sub: string, bytes: number, fits = true, download?: () => void, vision?: { bytes: number; add: () => void }) => {
    const have = installed.has(file);
    // A model downloads first, then its picture part (saved as mmproj-<file>): show whichever is under way.
    const d = downloading.get(file) ?? downloading.get(`mmproj-${file}`);
    return (
      <div className="cfg-row" key={file}>
        <div className="cfg-row__text">
          <div className="cfg-row__title">{title}{s.running === file && <span className="cfg-chip" style={{ marginLeft: 8 }}>Loaded</span>}{sees.has(file) && <span className="cfg-chip" style={{ marginLeft: 8 }}>Sees pictures</span>}{have && uncensored.has(file) && <span className="cfg-chip" style={{ marginLeft: 8 }}>Uncensored</span>}</div>
          {have && s.speeds?.[file]?.write && <div className="cfg-row__sub">{pace(s.speeds[file])}{s.best?.file === file ? ' · best for this device' : ''}{s.running === file && s.processor === 'gpu' ? ' · on the GPU' : ''}</div>}
          {have && procLine(s.processors?.[file]) && <div className="cfg-row__sub">{procLine(s.processors?.[file])}</div>}
          <div className="cfg-row__sub">{sub} · {gb(bytes)}{vision && !sees.has(file) ? ` (+${gb(vision.bytes)} to see pictures)` : ''}{!fits && ' · needs more memory than this phone has'}</div>
          {have && (
            <button type="button" className="link-btn link-btn--small" style={{ marginTop: 4, marginRight: 12 }}
              onClick={() => act(() => configApi.setUncensored({ mark: { provider: 'phone', model: file, uncensored: !uncensored.has(file) } }), uncensored.has(file) ? `${title} no longer counts as uncensored.` : `${title} now counts as uncensored.`)}>
              {uncensored.has(file) ? 'Not uncensored' : 'Mark as uncensored'}
            </button>
          )}
          {have && vision && !sees.has(file) && !d && <button type="button" className="link-btn link-btn--small" style={{ marginTop: 4 }} onClick={vision.add}>Add picture support ({gb(vision.bytes)})</button>}
          {d && !d.failed && <div className="cfg-meter__track" style={{ marginTop: 6 }}><span style={{ width: `${d.total > 0 ? Math.max(2, (100 * d.done) / d.total) : 2}%` }} /></div>}
          {d && !d.failed && <div className="cfg-row__sub" style={{ marginTop: 4 }}>{d.state === 'waiting' ? 'Waiting to start.' : d.state === 'paused' ? (d.why || 'Paused.') : `${gb(d.done)} of ${d.total > 0 ? gb(d.total) : gb(bytes)}`}</div>}
          {d?.failed && <div className="card__error">The download failed.{d.why ? ` ${d.why}` : ''}</div>}
        </div>
        {have ? (
          <span style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => use(file)} disabled={!s.engine} title={s.engine ? `Use for ${bot?.name ?? 'this bot'}` : 'Install the model engine first'}>Use</button>
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(() => call('/delete', { file }))}>Delete</button>
          </span>
        ) : d ? (
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(() => call('/cancel', { file }))}>{d.failed ? 'Clear' : `${d.total > 0 ? Math.round((100 * d.done) / d.total) : 0}% · Cancel`}</button>
        ) : (
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={download}>Download</button>
        )}
      </div>
    );
  };

  const catalogRow = (m: CatalogModel) => row(m.file, `${m.name}${m.id === s.recommended ? ' (best for this phone)' : ''}`, `${m.maker} · ${m.tag}. ${m.note}`, m.bytes, m.fits, () => act(() => call('/download', { id: m.id }), `Downloading ${m.name}${m.vision ? ' and its picture part' : ''}. You can leave this page; it keeps going.`),
    m.vision && m.visionBytes ? { bytes: m.visionBytes, add: () => act(() => call('/download', { id: m.id, part: 'vision' }), `Downloading the picture part for ${m.name}. Once it's here, ${m.name} can look at photos.`) } : undefined);
  const importer = (window as unknown as { YakkAndroid?: { importModel?: () => void } }).YakkAndroid;
  const canImport = !!importer?.importModel;
  const others = s.installed.filter((m) => !s.catalog.some((c) => c.file === m.file));
  return (
    <>
      <div className="app-settings__head">
        <h1>On-device models</h1>
        <p>AI models that run right here, offline and free, instead of through an API key. Download one, then tap <b>Use</b>. Smaller ones reply faster; larger ones are smarter. This device has {s.ramGb} GB of memory.</p>
      </div>
      {s.profile && (
        <section className="cfg-section">
          <div className="cfg-section__label">This device</div>
          <div className="cfg-card">
            <div className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">{s.profile.device ?? (s.profile.kind === 'computer' ? 'This computer' : s.profile.kind === 'tablet' ? 'This tablet' : 'This phone')}{s.profile.chip ? ` · ${s.profile.chip}` : ''}</div>
                <div className="cfg-row__sub">
                  {s.profile.cores} cores ({s.profile.fastCores} fast) · {s.profile.ramGb.toFixed(1)} GB memory, {s.profile.freeRamGb.toFixed(1)} GB free
                  {s.profile.storageFreeGb != null ? ` · ${s.profile.storageFreeGb.toFixed(0)} GB storage free` : ''}
                  {s.profile.battery && s.profile.battery.percent >= 0 ? ` · battery ${s.profile.battery.percent}%${s.profile.battery.charging ? ' charging' : ''}` : ''}
                  {heatName(s.profile.heat) ? ` · ${heatName(s.profile.heat)}` : ''}
                  {s.profile.gpu?.used ? ` · graphics: ${s.profile.gpu.name ?? s.profile.gpu.kind}` : ''}
                </div>
                <div className="cfg-row__sub">Models use {s.profile.threads} threads right now: {s.profile.threadsWhy}. This is checked again each time a model loads.</div>
                {s.best && <div className="cfg-row__sub">Best model for this device: <b>{s.best.file.replace(/\.gguf$/, '')}</b>, {s.best.why}. Auto starts with it.</div>}
                {s.speedTest?.running && <div className="cfg-row__sub">Testing {s.speedTest.current.replace(/\.gguf$/, '') || '…'} ({s.speedTest.done.length} done). Each model loads, reads a page and writes a few lines.</div>}
                {!s.speedTest?.running && s.needsSpeedTest && <div className="cfg-row__sub">Some models have not been timed here yet, or the app was updated. Run the speed test so Auto knows which is quickest.</div>}
                {s.speedTest?.failed?.map((f) => <div key={f.file} className="card__error">{f.file}: {f.error}</div>)}
              </div>
              {s.installed.length > 0 && s.engine && (s.speedTest?.running
                ? <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(() => call('/speed-test', { stop: true }), 'Stopping after this model.')}>Stop test</button>
                : <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => act(() => call('/speed-test', {}), 'Speed test started. It takes about a minute per model; you can leave this page.')}>Test speed</button>)}
            </div>
          </div>
        </section>
      )}
      {!s.engine && (
        <div className="card__error">
          The model engine (llama.cpp) is not installed yet, so downloaded models can't run.{' '}
          {s.engineHint ? <>Tap below to install it, or run <code>{s.engineHint}</code> yourself.</> : 'Update the YakkBot app.'}
          {s.engineHint && <SetupJobButton job="engine" label="Install the model engine" onDone={load} />}
        </div>
      )}
      {note && <div className="cfg-field__hint" role="status">{note}</div>}
      {s.state === 'failed' && s.error && <div className="card__error">{s.error.slice(-300)}</div>}
      <SpeedSettings cores={s.profile?.cores} gpu={s.gpu} gpuMissing={s.gpuMissing} />
      <section className="cfg-section">
        <div className="cfg-section__label">Suggested</div>
        {s.uncensoredOnly && <div className="cfg-field__hint">Uncensored models only is on (Settings › AI models), so Bots use only the Uncensored models below and the ones you marked. These are listed in case you turn it off.</div>}
        <div className="cfg-card">
          {s.catalog.filter((m) => m.tag !== 'Uncensored').map(catalogRow)}
        </div>
      </section>
      {s.catalog.some((m) => m.tag === 'Uncensored') && (
        <section className="cfg-section">
          <div className="cfg-section__label">Uncensored</div>
          <div className="cfg-field__hint">Versions with the refusals removed ("abliterated"). They answer things the normal versions turn down, and they are a little less careful. Same speed and size as the originals.</div>
          <div className="cfg-card">{s.catalog.filter((m) => m.tag === 'Uncensored').map(catalogRow)}</div>
        </section>
      )}
      <section className="cfg-section">
        <div className="cfg-section__label">From this phone</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Add a model file from this phone</div>
              <div className="cfg-row__sub">{canImport ? 'Pick a .gguf you already have, for example one another app downloaded. YakkBot copies it in, then it shows under Your other models with a Use button.' : <>Copy the .gguf into <code>{s.dir ?? 'the YakkBot models folder'}</code>, then reopen this page.</>}</div>
            </div>
            {canImport && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { importer?.importModel?.(); setNote('Pick the .gguf file. A big one takes a minute or two to copy.'); setTimeout(load, 4000); }}>Choose file</button>}
          </div>
        </div>
      </section>
      {others.length > 0 && (
        <section className="cfg-section">
          <div className="cfg-section__label">Your other models</div>
          <div className="cfg-card">{others.map((m) => row(m.file, m.file.replace(/\.gguf$/, ''), 'Downloaded', m.bytes))}</div>
        </section>
      )}
      <section className="cfg-section">
        <div className="cfg-section__label">Any GGUF from Hugging Face</div>
        <form className="cfg-row" onSubmit={(e) => { e.preventDefault(); void search(); }} style={{ gap: 8 }}>
          <input className="text-input" style={{ flex: 1 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search, or owner/name like bartowski/Qwen_Qwen3.5-2B-GGUF" aria-label="Search Hugging Face" />
          <button type="submit" className="cfg-btn cfg-btn--secondary" disabled={busy}>{busy ? 'Searching…' : 'Search'}</button>
        </form>
        {repos && (
          <div className="cfg-card">
            {repos.length === 0 && <div className="cfg-empty">Nothing found.</div>}
            {repos.map((r) => (
              <div className="cfg-row" key={r.repo}>
                <div className="cfg-row__text"><div className="cfg-row__title">{r.repo}</div><div className="cfg-row__sub">{r.downloads.toLocaleString()} downloads</div></div>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setQ(r.repo); setRepos(null); setBusy(true); call<{ files: HfFile[] }>('/files', { repo: r.repo }).then((d) => setFiles(d.files)).catch((e) => setNote(e.message)).finally(() => setBusy(false)); }}>Files</button>
              </div>
            ))}
          </div>
        )}
        {files && (
          <div className="cfg-card">
            {files.length === 0 && <div className="cfg-empty">No .gguf files in that repository.</div>}
            {files.map((h) => row(h.file, h.file.replace(/\.gguf$/, ''), h.repo, h.bytes, h.bytes / 1e9 < s.ramGb * 0.6, () => act(() => call('/download', { url: h.url, file: h.file }), `Downloading ${h.file}.`)))}
          </div>
        )}
        <div className="cfg-field__hint">Pick a Q4_K_M file when there is a choice: it is the usual balance of size and quality. A model needs roughly its file size in free memory.</div>
      </section>
    </>
  );
}
