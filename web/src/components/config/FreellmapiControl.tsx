import { useCallback, useEffect, useState } from 'react';

interface State { installed: boolean; running: boolean; starting: boolean; port: number; error: string | null; autostart: boolean }

async function call<T>(path: string, method = 'GET'): Promise<T> {
  const r = await fetch(`/api/speech${path}`, { method, credentials: 'include', headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok && !d?.message) throw new Error(d?.error ?? `HTTP ${r.status}`);
  return d as T;
}

/** FreeLLMAPI on this device: is it running, start or stop it, and why it would not start. */
export function FreellmapiControl({ refresh }: { refresh?: number }) {
  const [s, setS] = useState<State | null>(null);
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => call<{ services?: { freellmapi?: State } }>('/options').then((d) => setS(d.services?.freellmapi ?? null)).catch(() => {}), []);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load, refresh]);
  if (!s || !s.installed) return null;

  const start = async () => {
    setBusy('start'); setNote('Starting FreeLLMAPI. The first start on a phone can take a few minutes.');
    try { const r = await call<{ ok: boolean; message: string }>('/services/freellmapi/start', 'POST'); setNote(r.ok ? null : r.message); }
    catch (e) { setNote((e as Error).message); }
    setBusy(null); load();
  };
  const stop = async () => {
    setBusy('stop');
    try { await call('/services/freellmapi/stop', 'POST'); setNote('Stopped. It stays off until you start it again.'); } catch (e) { setNote((e as Error).message); }
    setBusy(null); load();
  };

  const state = s.running ? 'Running' : s.starting || busy === 'start' ? 'Starting…' : 'Not running';
  return (
    <div className="cfg-row">
      <div className="cfg-row__text">
        <div className="cfg-row__title">
          FreeLLMAPI on this device
          <span className="cfg-chip" style={{ marginLeft: 8 }}>{state}</span>
        </div>
        <div className="cfg-row__sub">
          {s.running
            ? `Answering on port ${s.port}. ${s.autostart ? 'It starts with the app and is started again if it stops.' : ''}`
            : s.autostart ? 'It starts with the app, and when a bot needs it.' : 'Switched off. Bots set to FreeLLMAPI will not start it until you tap Start.'}
        </div>
        {!s.running && s.error && <div className="card__error" style={{ marginTop: 6 }}>{s.error}</div>}
        {note && <div className="cfg-field__hint" role="status">{note}</div>}
      </div>
      {s.running
        ? <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!!busy} onClick={stop}>{busy === 'stop' ? 'Stopping…' : 'Stop'}</button>
        : <button type="button" className="cfg-btn cfg-btn--primary" disabled={!!busy || s.starting} onClick={start}>{busy === 'start' || s.starting ? 'Starting…' : 'Start'}</button>}
    </div>
  );
}
