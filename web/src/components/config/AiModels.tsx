import { useCallback, useEffect, useState } from 'react';
import type { EngineProvider } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { useConfigUI } from '../../configStore';
import { SetupJobButton } from './SetupJob';
import { PhoneCtxSetting } from './PhoneCtx';
import { FreellmapiControl } from './FreellmapiControl';

/**
 * Every way a bot can think, in one place: models on this device (GGUF, free and offline) and API
 * keys for cloud providers, plus the model all bots use unless one picks its own.
 */
export function AiModels() {
  const [providers, setProviders] = useState<EngineProvider[] | null>(null);
  const [def, setDef] = useState<{ provider: string | null; model: string | null } | null>(null);
  const [backup, setBackup] = useState<{ provider: string | null; model: string | null } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [learn, setLearn] = useState<boolean | null>(null);
  const [uncOnly, setUncOnly] = useState<boolean | null>(null);
  useEffect(() => { configApi.uncensored().then((r) => setUncOnly(r.only)).catch(() => {}); }, []);
  useEffect(() => { configApi.learning().then((r) => setLearn(r.autoLearn)).catch(() => {}); }, []);
  const [key, setKey] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    configApi.providers().then(setProviders).catch((e) => setError((e as Error).message));
    configApi.modelDefaults().then((d) => setDef({ provider: d.provider, model: d.model })).catch(() => {});
    configApi.backupModel().then(setBackup).catch(() => {});
  }, []);
  useEffect(() => { load(); }, [load]);

  const ready = (providers ?? []).filter((p) => p.connected);
  // Offer what is set up, plus models on this device and whatever is already chosen, even while it is
  // not answering, so the list never shows (or saves) a different provider than the one picked.
  const choices = (providers ?? []).filter((p) => p.connected || p.id === 'phone' || p.id.startsWith('auto-') || p.id === def?.provider || p.id === backup?.provider);
  const isAuto = (id: string | null | undefined) => !!id && id.startsWith('auto-');
  const optionLabel = (p: EngineProvider) => (p.connected ? p.name : `${p.name} (${p.id === 'phone' ? 'no model downloaded yet' : p.id.startsWith('auto-') ? 'nothing to pick from yet' : 'not set up'})`);
  const current = providers?.find((p) => p.id === def?.provider);
  const backupCur = providers?.find((p) => p.id === backup?.provider);
  const saveBackup = (provider: string | null, model: string | null) =>
    run(async () => setBackup(await configApi.setBackupModel({ provider, model })), provider ? 'Saved. Bots use it only when their own model fails, for that reply.' : 'Backup turned off. Bots only ever use their own model.');
  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true); setError(null); setNote(null);
    try { await fn(); if (done) setNote(done); load(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const saveDefault = (provider: string | null, model: string | null, applyToAll = false) =>
    run(() => configApi.setModelDefaults({ provider, model, applyToAll }), applyToAll ? 'Every Bot now uses this model.' : 'Saved. New Bots and Bots without their own pick use it.');
  const openModels = () => useConfigUI.getState().openAppSettings('models');
  const status = (p: EngineProvider) => p.id === 'phone' ? (p.connected ? `${p.models.length} downloaded` : 'No model downloaded yet') : p.connected ? (p.fromEnv ? 'Key from the server settings' : 'Connected') : p.keyless ? 'Not set up' : 'Needs a key';

  return (
    <>
      <div className="app-settings__head">
        <h1>AI models</h1>
        <p>Choose what your Bots think with: a free model that runs on this device (GGUF, works offline), or a cloud AI with an API key. Keys stay on this device and are shared by all Bots. Each Bot can still pick its own in its menu.</p>
      </div>

      <section className="cfg-section">
        <div className="cfg-section__label">Default for all Bots</div>
        <div className="cfg-card">
          {!providers ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : ready.length === 0 && !def?.provider ? (
            <div className="cfg-empty cfg-empty--flat">Nothing is set up yet. Download a model below, or add an API key.</div>
          ) : (
            <div className="cfg-row cfg-row--stack">
              <label className="ai-field">
                <span>Provider</span>
                <select className="text-input" value={def?.provider ?? ''} disabled={busy} onChange={(e) => saveDefault(e.target.value || null, null)}>
                  {!def?.provider && <option value="">Pick one</option>}
                  {choices.map((p) => <option key={p.id} value={p.id}>{optionLabel(p)}</option>)}
                </select>
              </label>
              {current && isAuto(current.id) && (
                <div className="cfg-field__hint">{current.id === 'auto-local' ? 'Picks a model downloaded to this device (or an Ollama on it), and another local one if that fails. Never a cloud model or FreeLLMAPI.' : 'Picks from everything set up, starting with the model on this device, then the rest, and tries the next if one fails.'}</div>
              )}
              {current && !isAuto(current.id) && (
                <label className="ai-field">
                  <span>Model</span>
                  {current.models.length ? (
                    <select className="text-input" value={def?.model ?? ''} disabled={busy} onChange={(e) => saveDefault(current.id, e.target.value)}>
                      {!current.models.includes(def?.model ?? '') && def?.model && <option value={def.model}>{def.model}</option>}
                      {current.models.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  ) : (
                    <input className="text-input" defaultValue={def?.model ?? ''} placeholder="Model name" onBlur={(e) => e.target.value.trim() && saveDefault(current.id, e.target.value.trim())} />
                  )}
                </label>
              )}
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy || !current} onClick={() => current && saveDefault(current.id, def?.model ?? null, true)}>Use this for every Bot</button>
            </div>
          )}
        </div>
        {note && <div className="cfg-field__hint" role="status">{note}</div>}
        {error && <div className="cfg-error">{error}</div>}
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Uncensored models</div>
        <div className="cfg-card">
          <label className="cfg-row cfg-row--choice">
            <input type="checkbox" checked={!!uncOnly} disabled={busy || uncOnly === null}
              onChange={(e) => { const on = e.target.checked; void run(async () => setUncOnly((await configApi.setUncensored({ only: on })).only), on ? 'Only uncensored models are used now.' : 'All models can be used again.'); }} />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Uncensored models only</div>
              <div className="cfg-row__sub">Bots use only uncensored (abliterated) models: Auto picks from them alone, the backup and the picture helper must be one, and the model lists show only them. A Bot set to another model says so instead of answering; its setting is not changed. A model counts as uncensored when it is one of the Uncensored downloads, its name says abliterated, uncensored, heretic, unfiltered or unrestricted, or you marked it on the On-device models page.</div>
            </div>
          </label>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Backup model</div>
        <div className="cfg-card">
          <div className="cfg-row cfg-row--stack">
            <div className="cfg-row__text">
              <div className="cfg-row__sub">Off unless you pick one. When a Bot’s own model fails (offline, out of free requests, an error), it answers that one reply with this instead and tells you so. Bots never switch their model on their own.</div>
            </div>
            <label className="ai-field">
              <span>Backup</span>
              <select className="text-input" value={backup?.provider ?? ''} disabled={busy || !providers} onChange={(e) => saveBackup(e.target.value || null, null)}>
                <option value="">Off</option>
                {choices.filter((p) => !isAuto(p.id)).map((p) => <option key={p.id} value={p.id}>{optionLabel(p)}</option>)}
              </select>
            </label>
            {backupCur && (
              <label className="ai-field">
                <span>Model</span>
                {backupCur.models.length ? (
                  <select className="text-input" value={backup?.model ?? ''} disabled={busy} onChange={(e) => saveBackup(backupCur.id, e.target.value)}>
                    {!backupCur.models.includes(backup?.model ?? '') && backup?.model && <option value={backup.model}>{backup.model}</option>}
                    {backupCur.models.map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                ) : (
                  <input className="text-input" defaultValue={backup?.model ?? ''} placeholder="Model name" onBlur={(e) => e.target.value.trim() && saveBackup(backupCur.id, e.target.value.trim())} />
                )}
              </label>
            )}
          </div>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Getting smarter</div>
        <div className="cfg-card">
          <label className="cfg-row cfg-row--choice">
            <input type="checkbox" checked={!!learn} disabled={learn === null} onChange={(e) => configApi.setLearning(e.target.checked).then((r) => setLearn(r.autoLearn)).catch(() => {})} />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Learn automatically</div>
              <div className="cfg-row__sub">After real work, or when you teach them something, Bots look back and save what helps next time: facts about you, notes, and skills for tasks they repeat. It happens after the reply, so it never slows a reply down. You can see and edit everything in each Bot’s Memories and Skills.</div>
            </div>
          </label>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">On this device (free, offline)</div>
        <div className="cfg-card">
          {(providers ?? []).filter((p) => p.id === 'phone').map((p) => (
            <div key={p.id} className="cfg-row">
              <div className="cfg-row__text">
                <div className="cfg-row__title">GGUF models · llama.cpp</div>
                <div className="cfg-row__sub">{status(p)}. Pick from suggested models sized for this device, or search Hugging Face for any GGUF.</div>
              </div>
              <button type="button" className="cfg-btn cfg-btn--primary" onClick={openModels}>{p.connected ? 'Manage' : 'Download'}</button>
            </div>
          ))}
          <PhoneCtxSetting />
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">FreeLLMAPI (free, many models)</div>
        <div className="cfg-card">
          <div className="cfg-row cfg-row--stack">
            <div className="cfg-row__text">
              <div className="cfg-row__title">One free endpoint over many free AI tiers</div>
              <div className="cfg-row__sub">
                Installs FreeLLMAPI on this device (the same one D-Agent starts in Termux; its API is on port 3001). Then open its dashboard at{' '}
                <a href="http://127.0.0.1:3001" target="_blank" rel="noreferrer">127.0.0.1:3001</a>, add the free provider keys you have, copy its <code>freellmapi-…</code> key and paste it under FreeLLMAPI below. Use model <code>auto</code> to let it pick.
              </div>
            </div>
            <SetupJobButton job="freellmapi" label="Set up FreeLLMAPI here" onDone={load} />
          </div>
          <FreellmapiControl />
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Cloud AI (API keys)</div>
        <div className="cfg-card">
          {(providers ?? []).filter((p) => p.id !== 'phone' && !isAuto(p.id)).map((p) => (
            <div key={p.id} className="cfg-row cfg-row--stack">
              <div className="ai-provider">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{p.name}</div>
                  <div className="cfg-row__sub">{status(p)}{p.connected && p.defaultModel ? ` · ${p.defaultModel}` : ''}</div>
                </div>
                {p.connected && !p.fromEnv ? (
                  <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => run(() => configApi.removeProvider(p.id), `${p.name} removed.`)}>Remove</button>
                ) : !p.connected ? (
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { setOpen(open === p.id ? null : p.id); setKey(''); setUrl(p.baseUrl ?? ''); }}>{open === p.id ? 'Cancel' : p.keyless ? 'Set up' : 'Add key'}</button>
                ) : null}
              </div>
              {open === p.id && (
                <form className="cfg-inline-form ai-form" onSubmit={(e) => {
                  e.preventDefault();
                  run(async () => { await configApi.setProvider(p.id, { apiKey: key.trim() || undefined, baseUrl: p.needsBaseUrl ? url.trim() || undefined : undefined }); setOpen(null); }, `${p.name} connected.`);
                }}>
                  {p.needsBaseUrl && <input className="text-input" placeholder={p.id === 'ollama' ? 'http://127.0.0.1:11434' : 'https://…/v1'} value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Address" />}
                  {!p.keyless || p.id === 'custom' ? <input className="text-input" type="password" autoComplete="off" placeholder={p.keyHint ?? 'API key'} value={key} onChange={(e) => setKey(e.target.value)} aria-label={`${p.name} API key`} /> : null}
                  <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || (!p.keyless && p.id !== 'custom' && !key.trim()) || (!!p.needsBaseUrl && !url.trim())}>Save</button>
                </form>
              )}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
