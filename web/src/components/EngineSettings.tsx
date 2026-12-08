import { useCallback, useEffect, useRef, useState } from 'react';
import type { Bot, EngineInfo, EngineProvider } from '@shared/types';
import { configApi } from '../lib/configApi';
import { useStore } from '../store';
import { useConfigUI } from '../configStore';
import { Icon } from './Icon';

const KIND: Record<EngineProvider['kind'], string> = { subscription: 'Subscription', api_key: 'API key' };
const isAutoId = (id: string | null | undefined) => !!id && id.startsWith('auto-');
const connLabel = (p: EngineProvider) => (isAutoId(p.id) ? (p.connected ? 'Picks a model for you' : 'Nothing to pick from yet') : p.id === 'phone' ? (p.connected ? 'Free, offline' : 'Download a model, free') : p.connected ? (p.keyless ? 'Local server' : p.fromEnv ? 'Key from the server’s settings' : 'Connected') : p.keyless ? 'Not set up' : 'Needs a key');
const STATUS: Record<EngineInfo['status'], string> = { ready: 'ready', starting: 'starting', stopped: 'stopped', error: 'error' };

/** Connected providers first; otherwise the server's order. */
function sortProviders(list: EngineProvider[]): EngineProvider[] {
  return [...list].sort((a, b) => Number(b.connected) - Number(a.connected));
}

/**
 * "Engine" section of the details panel: which provider and model run this bot's agent, signing in to
 * a subscription, and the agent's status. Every call fails soft: if the engine endpoints are missing or
 * down, the section says so and the rest of the panel is unaffected.
 */
export function EngineSettings({ bot }: { bot: Bot }) {
  const viewerOpen = useStore((s) => s.viewerOpen);
  const set = useStore((s) => s.set);
  const [engine, setEngine] = useState<EngineInfo | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ok' | 'unavailable'>('loading');
  const [provider, setProvider] = useState('');
  const [model, setModel] = useState('');
  /** Typing a model name instead of picking one from the list. */
  const [typing, setTyping] = useState(false);
  const [busy, setBusy] = useState<'save' | 'signin' | 'restart' | 'screen' | 'key' | null>(null);
  const [keyDraft, setKeyDraft] = useState('');
  const [urlDraft, setUrlDraft] = useState('');
  const [editKey, setEditKey] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const dirty = useRef(false);
  const botId = bot.id;

  const apply = useCallback((e: EngineInfo, keepDraft = false) => {
    setEngine(e); setPhase('ok');
    if (!keepDraft || !dirty.current) { dirty.current = false; setProvider(e.provider ?? ''); setModel(e.model ?? ''); }
    // Keep the bot's model label in step without waiting for the server's `bot` event.
    useStore.setState((s) => ({ bots: s.bots.map((b) => (b.id === e.botId && (b.model !== e.model || b.provider !== e.provider) ? { ...b, model: e.model, provider: e.provider } : b)) }));
  }, []);

  /** Quiet refreshes keep what is on screen if the call fails. */
  const load = useCallback((quiet = false) => {
    let alive = true;
    if (!quiet) setPhase('loading');
    configApi.engine(botId)
      .then((r) => { if (alive && r?.engine) apply(r.engine, quiet); else if (alive && !quiet) setPhase('unavailable'); })
      .catch(() => { if (alive && !quiet) setPhase('unavailable'); });
    return () => { alive = false; };
  }, [botId, apply]);

  useEffect(() => { dirty.current = false; setEngine(null); setNote(null); setSigningIn(false); return load(); }, [load]);

  // The agent takes a moment to come up after a change or a restart.
  const starting = engine?.status === 'starting';
  useEffect(() => {
    if (!starting) return;
    const t = setInterval(() => load(true), 3000);
    return () => clearInterval(t);
  }, [starting, load]);

  // Signing in happens on the bot's computer. Check while that view is open, and once more when it closes.
  useEffect(() => {
    if (!signingIn) return;
    if (!viewerOpen) { setSigningIn(false); load(true); return; }
    const t = setInterval(() => load(true), 5000);
    return () => clearInterval(t);
  }, [signingIn, viewerOpen, load]);

  if (phase !== 'ok' || !engine) {
    return (
      <div className="panel-card">
        <div className="panel-empty engine__empty">
          {phase === 'loading' ? 'Checking…' : (
            <>
              <span>Engine unavailable</span>
              <button type="button" className="link-btn link-btn--small" onClick={() => load()}>Try again</button>
            </>
          )}
        </div>
      </div>
    );
  }

  const providers = sortProviders(engine.providers ?? []);
  const selected = providers.find((p) => p.id === provider) ?? null;
  const suggestions = selected?.models ?? [];
  const wantProvider = provider && provider !== (engine.provider ?? '') ? provider : undefined;
  const wantModel = model.trim() && model.trim() !== (engine.model ?? '') ? model.trim() : undefined;
  // Auto can be chosen before there is anything for it to pick from; it starts working once there is.
  const changed = (!!wantProvider && (selected?.connected ?? true)) || (!!wantProvider && isAutoId(provider)) || !!wantModel;
  const openSubscriptions = providers.filter((p) => p.kind === 'subscription' && !p.connected);
  const signInTo = selected && selected.kind === 'subscription' && !selected.connected ? selected : null;
  const listId = `engine-models-${botId}`;

  const native = engine.kind === 'native';
  // On-phone models are downloaded, not keyed.
  const phoneModels = native && selected?.id === 'phone';
  // Auto picks among models that are already set up: nothing to key in, and no model to name.
  const auto = native && isAutoId(selected?.id);
  const needsSetup = native && !!selected && !phoneModels && !auto && (!selected.connected || editKey);

  const pickProvider = (id: string) => {
    dirty.current = true; setNote(null); setProvider(id); setKeyDraft(''); setEditKey(false); setTyping(false);
    setUrlDraft(providers.find((p) => p.id === id)?.baseUrl ?? '');
    const next = providers.find((p) => p.id === id);
    // A model from another provider will not work here, so start from this provider's first suggestion.
    if (next?.models.length && !next.models.includes(model.trim())) setModel(next.models[0]);
    else if (next && !next.models.length) setModel('');
  };

  const save = async () => {
    if (!changed || busy) return;
    setBusy('save'); setNote(null);
    try { const r = await configApi.setEngine(botId, { ...(wantProvider ? { provider: wantProvider } : {}), ...(wantModel ? { model: wantModel } : {}) }); dirty.current = false; apply(r.engine); }
    catch (e) { setNote(`Couldn’t save: ${(e as Error).message || 'the engine did not answer'}`); }
    finally { setBusy(null); }
  };

  /** Built-in engine: save this provider's key (kept on the device, shared by all bots), then use it for this bot. */
  const saveKey = async () => {
    if (!selected || busy) return;
    if (!selected.keyless && !keyDraft.trim() && !selected.connected) { setNote('Paste the API key first.'); return; }
    if (selected.needsBaseUrl && !urlDraft.trim() && !selected.baseUrl) { setNote('Enter the server address first.'); return; }
    setBusy('key'); setNote(null);
    try {
      await configApi.setProvider(selected.id, { ...(keyDraft.trim() ? { apiKey: keyDraft.trim() } : {}), ...(selected.needsBaseUrl ? { baseUrl: urlDraft.trim() || selected.baseUrl || '' } : {}) });
      const r = await configApi.setEngine(botId, { provider: selected.id, model: model.trim() || null });
      dirty.current = false; setKeyDraft(''); setEditKey(false); apply(r.engine);
    } catch (e) { setNote(`Couldn’t save: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };
  const forgetKey = async () => {
    if (!selected || busy) return;
    setBusy('key'); setNote(null);
    try { await configApi.removeProvider(selected.id); setEditKey(false); load(true); }
    catch (e) { setNote(`Couldn’t remove: ${(e as Error).message}`); }
    finally { setBusy(null); }
  };

  const signIn = async () => {
    if (busy) return;
    setBusy('signin'); setNote(null);
    try {
      await configApi.engineLogin(botId, signInTo?.id);
      // The sign-in runs in a terminal on the bot's screen, so take the person there with the mouse and keyboard.
      set({ viewerOpen: true, viewerMode: 'control', viewerHint: `Finish signing in on ${bot.name}’s computer, then hand back.` });
      setSigningIn(true);
    } catch (e) { setNote(`Couldn’t start sign-in: ${(e as Error).message || 'the engine did not answer'}`); }
    finally { setBusy(null); }
  };

  const restart = async () => {
    if (busy) return;
    setBusy('restart'); setNote(null);
    try { const r = await configApi.restartEngine(botId); apply(r.engine, true); }
    catch (e) { setNote(`Couldn’t restart: ${(e as Error).message || 'the engine did not answer'}`); }
    finally { setBusy(null); }
  };

  const useThisScreen = async () => {
    if (busy) return;
    setBusy('screen'); setNote(null);
    try { const r = await configApi.stopOwnScreen(botId); apply(r.engine, true); }
    catch (e) { setNote(`Couldn’t switch screens: ${(e as Error).message || 'the engine did not answer'}`); }
    finally { setBusy(null); }
  };

  return (
    <div className="panel-card engine">
      <div className="panel-row panel-row--setting">
        <span>Provider</span>
        <span className="mini-select mini-select--native engine__select">
          <span>{selected?.name ?? (provider || 'Default')}</span>
          <Icon name="chev_down" size={10} opacity={0.66} />
          <select aria-label="Provider" value={provider} onChange={(e) => pickProvider(e.target.value)}>
            {!selected && <option value={provider}>{provider || 'Default'}</option>}
            {providers.map((p) => <option key={p.id} value={p.id}>{native ? `${p.name} · ${connLabel(p)}` : `${p.name} · ${KIND[p.kind]} · ${p.connected ? 'Connected' : 'Not connected'}`}</option>)}
          </select>
        </span>
      </div>
      {selected && (
        <div className={`engine__conn${selected.connected ? ' is-on' : ''}`}>
          <i aria-hidden />
          <span>{native ? connLabel(selected) : `${selected.connected ? 'Connected' : 'Not connected'} · ${KIND[selected.kind]}`}</span>
          {native && !auto && selected.connected && !selected.fromEnv && !editKey && (
            <button type="button" className="link-btn link-btn--small engine__keylink" onClick={() => { setEditKey(true); setUrlDraft(selected.baseUrl ?? ''); }}>Change</button>
          )}
        </div>
      )}
      {phoneModels && (
        <div className="engine__key">
          <div className="engine__hint">{selected?.connected ? 'Runs on this device, offline. The first reply loads the model, which can take a minute.' : 'No model is downloaded yet.'}</div>
          <div className="engine__actions">
            <button type="button" className="btn btn--sm btn--bot" onClick={() => useConfigUI.getState().openAppSettings('models')}>{selected?.connected ? 'Manage models' : 'Download a model'}</button>
          </div>
        </div>
      )}
      {auto && (
        <div className="engine__key">
          <div className="engine__hint">{selected?.id === 'auto-local'
            ? 'Uses a model downloaded to this device (or an Ollama on it), and another local one if that fails. Never a cloud model or FreeLLMAPI.'
            : 'Uses anything you have set up, starting with your default, and tries the next one if a model fails.'} This bot stays on Auto.</div>
          {!selected?.connected && (
            <div className="engine__actions">
              <button type="button" className="btn btn--sm btn--bot" onClick={() => useConfigUI.getState().openAppSettings('models')}>Download a model</button>
            </div>
          )}
        </div>
      )}
      {needsSetup && selected && (
        <div className="engine__key">
          {selected.needsBaseUrl && (
            <input className="engine__model engine__keyinput" value={urlDraft} spellCheck={false} autoComplete="off" inputMode="url"
              placeholder={selected.id === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'https://your-server/v1'} aria-label="Server address"
              onChange={(e) => { setNote(null); setUrlDraft(e.target.value); }} />
          )}
          <input className="engine__model engine__keyinput" type="password" value={keyDraft} spellCheck={false} autoComplete="off"
            placeholder={selected.keyless ? 'API key (optional)' : `API key${selected.keyHint ? `  ${selected.keyHint}` : ''}`} aria-label="API key"
            onChange={(e) => { setNote(null); setKeyDraft(e.target.value); }} onKeyDown={(e) => { if (e.key === 'Enter') saveKey(); }} />
          <div className="engine__actions">
            <button type="button" className="btn btn--sm btn--bot" onClick={saveKey} disabled={busy === 'key'}>{busy === 'key' ? 'Saving…' : selected.connected ? 'Save' : 'Connect'}</button>
            {editKey && <button type="button" className="link-btn link-btn--small" onClick={forgetKey} disabled={busy === 'key'}>Remove key</button>}
            {editKey && <button type="button" className="link-btn link-btn--small" onClick={() => setEditKey(false)}>Cancel</button>}
          </div>
          <div className="engine__hint">Kept on this device and used by all your bots.</div>
        </div>
      )}
      {!auto && <div className="panel-row panel-row--setting">
        <label htmlFor={`${listId}-input`}>Model</label>
        {native && (phoneModels || (suggestions.length > 0 && !typing)) ? (
          // Pick from the list: the models downloaded to this device, or the ones the provider offers.
          <span className="mini-select mini-select--native engine__select">
            <span>{model ? model.replace(/\.gguf$/, '') : phoneModels ? 'No model downloaded yet' : 'Pick a model'}</span>
            <Icon name="chev_down" size={10} opacity={0.66} />
            <select id={`${listId}-input`} aria-label="Model" value={model} onChange={(e) => {
              const v = e.target.value;
              dirty.current = true; setNote(null);
              if (v === '__auto-local') { setProvider('auto-local'); setModel('auto'); return; }
              if (v === '__type') { setTyping(true); return; }
              setModel(v);
            }}>
              {!model && <option value="">{phoneModels ? 'No model downloaded yet' : 'Pick a model'}</option>}
              {model && !suggestions.includes(model) && <option value={model}>{model.replace(/\.gguf$/, '')}</option>}
              {suggestions.map((m) => <option key={m} value={m}>{m.replace(/\.gguf$/, '')}</option>)}
              {phoneModels && <option value="__auto-local">Auto: pick any model on this device</option>}
              {!phoneModels && <option value="__type">Type another model…</option>}
            </select>
          </span>
        ) : (
        <input
          id={`${listId}-input`} className="engine__model" list={listId} value={model} spellCheck={false} autoComplete="off"
          placeholder={suggestions[0] ?? 'Model id'}
          onChange={(e) => { dirty.current = true; setNote(null); setModel(e.target.value); }}
          onKeyDown={(e) => { if (e.key === 'Enter') save(); }}
        />
        )}
        <datalist id={listId}>{suggestions.map((m) => <option key={m} value={m} />)}</datalist>
      </div>}
      <div className="engine__actions">
        <button type="button" className="btn btn--sm btn--bot" onClick={save} disabled={!changed || busy === 'save'}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        {changed && <button type="button" className="link-btn link-btn--small" onClick={() => { dirty.current = false; setNote(null); setProvider(engine.provider ?? ''); setModel(engine.model ?? ''); }}>Undo</button>}
      </div>
      {!native && (signInTo || openSubscriptions.length > 0) && (
        <button type="button" className="panel-row panel-row--action engine__signin" onClick={signIn} disabled={busy === 'signin'}>
          <Icon name="monitor" size={14} opacity={0.56} />
          {busy === 'signin' ? 'Opening sign-in…' : signInTo ? `Sign in to ${signInTo.name}…` : 'Sign in to a subscription…'}
        </button>
      )}
      {engine.ownScreen && (
        <div className="engine__notice">
          <span>{bot.name} also has a private screen of its own switched on. Desktop work it does there (clicking around apps) will not show on the screen here.</span>
          <button type="button" className="link-btn link-btn--small" onClick={useThisScreen} disabled={busy === 'screen'}>{busy === 'screen' ? 'Switching…' : 'Use this screen'}</button>
        </div>
      )}
      {note && <div className="voice-error" role="alert">{note}</div>}
      <div className="engine__meta">
        <span className={`engine__state is-${engine.status}`} title={engine.version ? `Hermes ${engine.version}` : undefined}>
          <i aria-hidden />
          {native ? `Built-in engine · ${engine.status === 'ready' ? 'ready' : 'needs a model'}` : `Hermes · profile ${engine.profile} · ${STATUS[engine.status] ?? engine.status}`}
        </span>
        {native && (
          <button type="button" className="link-btn link-btn--small" onClick={() => useConfigUI.getState().openAppSettings('models')}>Models on this device</button>
        )}
        {!native && (engine.status === 'error' || engine.status === 'stopped') && (
          <button type="button" className="link-btn link-btn--small" onClick={restart} disabled={busy === 'restart'}>{busy === 'restart' ? 'Restarting…' : 'Restart agent'}</button>
        )}
      </div>
      {engine.status === 'error' && engine.error && !needsSetup && <div className="engine__error">{engine.error}</div>}
    </div>
  );
}
