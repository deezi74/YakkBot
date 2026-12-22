import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { displayName, useFeatures, useStore } from '../store';
import { Icon } from './Icon';
import { Menu } from './Menu';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { useDictation } from '../voice/dictation';
import { useBrowserDictation } from '../voice/browserDictation';
import { speechSettings, startTalk, stopTalk, useTalk } from '../voice/talk';

const MAX_H = 200;
const drafts = new Map<string, string>();

interface Photo { mime: string; data: string; preview: string }
/** A file (or a folder, or an unpacked .zip) on its way to the bot. path is set once it is uploaded. */
interface Attached { key: string; name: string; path?: string; files?: number; error?: string }

/** Android's file picker cannot pick a whole folder (send a .zip instead). */
const canPickFolder = typeof navigator !== 'undefined' && !/Android/i.test(navigator.userAgent);

/** A photo, shrunk to at most 1536 px on its long side as a JPEG: quicker to send and lighter for phone models. */
async function shrink(file: File): Promise<Photo> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error('That file is not a picture.')); i.src = url; });
    const scale = Math.min(1, 1536 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
    const preview = canvas.toDataURL('image/jpeg', 0.85);
    return { mime: 'image/jpeg', data: preview.slice(preview.indexOf(',') + 1), preview };
  } finally { URL.revokeObjectURL(url); }
}

export function Composer({ bot, running }: { bot: Bot; running: boolean }) {
  const [text, setText] = useState(() => drafts.get(bot.id) ?? '');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const anyRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [attached, setAttached] = useState<Attached[]>([]);
  const uploading = attached.some((a) => !a.path && !a.error);
  /** Upload what was picked at once, so it is ready when Send is pressed. A folder goes file by file. */
  const addFiles = async (list: FileList | null, folder: boolean) => {
    const picked = [...(list ?? [])];
    if (!picked.length) return;
    setError(null);
    const groups = folder
      ? [{ name: (picked[0] as any).webkitRelativePath?.split('/')[0] || 'folder', files: picked }]
      : picked.map((f) => ({ name: f.name, files: [f] }));
    for (const g of groups) {
      const key = `${Date.now()}-${Math.random()}`;
      setAttached((cur) => [...cur, { key, name: g.name }]);
      try {
        let path = ''; let count = 0;
        for (const f of g.files) {
          const rel = folder ? ((f as any).webkitRelativePath as string) : undefined;
          const r = await api.upload(bot.id, f, rel);
          count += r.files;
          path = folder ? `uploads/${g.name}` : r.path;
        }
        setAttached((cur) => cur.map((a) => (a.key === key ? { ...a, path, files: count } : a)));
      } catch (e) {
        setAttached((cur) => cur.map((a) => (a.key === key ? { ...a, error: (e as Error).message } : a)));
      }
    }
  };
  const addPhotos = async (files: FileList | null) => {
    if (!files?.length) return;
    try {
      const picked = await Promise.all([...files].filter((f) => f.type.startsWith('image/')).slice(0, 3).map(shrink));
      setPhotos((cur) => [...cur, ...picked].slice(0, 3));
    } catch (e) { setError((e as Error).message); }
  };
  const setModal = useStore((s) => s.setModal);

  // Per-bot drafts.
  useEffect(() => { setText(drafts.get(bot.id) ?? ''); setError(null); setPhotos([]); setAttached([]); ref.current?.focus(); }, [bot.id]);
  useEffect(() => { drafts.set(bot.id, text); }, [bot.id, text]);

  // Auto-grow.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, MAX_H)}px`;
    el.style.overflowY = el.scrollHeight > MAX_H ? 'auto' : 'hidden';
  }, [text]);

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  const send = async () => {
    const t = text.trim();
    const ready = attached.filter((a) => a.path).map((a) => a.path!);
    if ((!t && !photos.length && !ready.length) || sending || uploading) return;
    setSending(true); setError(null);
    try {
      await api.send(bot.id, t, photos.map(({ mime, data }) => ({ mime, data })), ready);
      setText('');
      setPhotos([]);
      setAttached([]);
      drafts.delete(bot.id);
    } catch (e) {
      setError((e as Error).message || 'Message failed to send');
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };

  const stop = () => api.interrupt(bot.id).catch((e) => setError(e.message));
  const fresh = () => api.fresh(bot.id).catch((e) => setError(e.message));

  // Dictation: insert the transcript at the cursor.
  const insertText = (t: string) => {
    const el = ref.current;
    setText((cur) => {
      const start = el && document.activeElement === el ? el.selectionStart : cur.length;
      const end = el && document.activeElement === el ? el.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const pre = before && !/\s$/.test(before) ? ' ' : '';
      const post = after && !/^\s/.test(after) ? ' ' : '';
      requestAnimationFrame(() => { if (el) { const pos = before.length + pre.length + t.length; el.focus(); el.setSelectionRange(pos, pos); } });
      return before + pre + t + post + after;
    });
  };
  const f = useFeatures();
  // With an xAI key the server transcribes; without one the browser's own speech recognition is used.
  const serverDictation = useDictation(insertText, setError, bot.voiceLanguage);
  const browserDictation = useBrowserDictation(insertText, setError, bot.voiceLanguage);
  const dictation = f.voice ? serverDictation : browserDictation;
  const canDictate = f.voice || browserDictation.supported;
  const inCall = useVoice((s) => isCallActive(s) && s.botId === bot.id);
  const talking = useTalk((s) => s.status !== 'idle' && s.botId === bot.id);
  // Voice: Grok's realtime call when chosen in Settings › Voice, otherwise talk mode with this bot's own model.
  const talk = async () => {
    const s = await speechSettings().catch(() => null);
    if (s?.voiceMode === 'realtime' && f.voice) startCall(bot.id);
    else startTalk(bot.id);
  };

  const hasText = text.trim().length > 0 || photos.length > 0 || attached.some((a) => a.path);
  const multiline = text.includes('\n') || (ref.current?.scrollHeight ?? 0) > 30;

  return (
    <div className="composer-area">
      {photos.length > 0 && (
        <div className="composer__photos">
          {photos.map((p, i) => (
            <span key={i} className="composer__photo">
              <img src={p.preview} alt={`Photo ${i + 1} to send`} />
              <button type="button" aria-label="Remove photo" onClick={() => setPhotos((cur) => cur.filter((_, j) => j !== i))}>×</button>
            </span>
          ))}
        </div>
      )}
      {attached.length > 0 && (
        <div className="composer__files">
          {attached.map((a) => (
            <span key={a.key} className={`composer__file${a.error ? ' is-error' : ''}`} title={a.error ?? a.path ?? 'Uploading…'}>
              <Icon name="file" size={14} opacity={0.6} />
              <span className="composer__file-name">{a.name}{a.error ? ` · ${a.error}` : a.path ? (a.files && a.files > 1 ? ` · ${a.files} files` : '') : ' · uploading…'}</span>
              <button type="button" aria-label={`Remove ${a.name}`} onClick={() => setAttached((cur) => cur.filter((x) => x.key !== a.key))}>×</button>
            </span>
          ))}
        </div>
      )}
      {error && <div className="composer__error">{error} <button type="button" className="link-btn" onClick={() => setError(null)}>Dismiss</button></div>}
      <div className={`composer${multiline ? ' is-multiline' : ''}`}>
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  ...(bot.kind !== 'room' ? [{ label: 'Add a photo', onSelect: () => fileRef.current?.click() }] : []),
                  ...(f.files ? [{ label: 'Send files or a .zip', onSelect: () => anyRef.current?.click() }] : []),
                  ...(f.files && canPickFolder ? [{ label: 'Send a folder', onSelect: () => folderRef.current?.click() }] : []),
                  { label: 'New conversation', onSelect: fresh },
                  ...(f.apps ? [{ label: 'Connect apps', onSelect: () => setModal('apps') }] : []),
                ]}
              />
            )}
          </span>
          <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={(e) => { void addPhotos(e.target.files); e.target.value = ''; }} />
          <input ref={anyRef} type="file" multiple hidden onChange={(e) => { void addFiles(e.target.files, false); e.target.value = ''; }} />
          {canPickFolder && <input ref={folderRef} type="file" hidden {...({ webkitdirectory: '', directory: '' } as any)} onChange={(e) => { void addFiles(e.target.files, true); e.target.value = ''; }} />}
          <textarea
            ref={ref}
            className="composer__input"
            rows={1}
            value={text}
            placeholder={`Message ${displayName(bot)}`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); }
            }}
            aria-label={`Message ${bot.name}`}
          />
        </div>
        <div className="composer__right">
          {canDictate && <button
            type="button"
            className={`composer__btn${dictation.state === 'recording' ? ' is-recording' : dictation.state === 'transcribing' ? ' is-transcribing' : ''}`}
            aria-label={dictation.state === 'recording' ? 'Stop dictation' : 'Dictate'}
            aria-pressed={dictation.state === 'recording'}
            title={dictation.state === 'recording' ? 'Release or click to stop · Esc cancels' : dictation.state === 'transcribing' ? 'Transcribing…' : 'Hold to dictate, or click to start'}
            disabled={dictation.state === 'transcribing'}
            onPointerDown={dictation.onPointerDown}
            onPointerUp={dictation.onPointerUp}
            onKeyDown={dictation.onKeyDown}
            onContextMenu={(e) => e.preventDefault()}
          >
            <Icon name="mic" opacity={0.56} />
          </button>}
          {inCall && !hasText ? (
            <button type="button" className="composer__cta is-in-call" onClick={endCall} aria-label="End voice call" title="End voice call">
              <Icon name="voice_a" size={16} />
            </button>
          ) : running && !hasText ? (
            <button type="button" className="composer__cta" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="composer__cta"
              onClick={hasText ? send : talking ? stopTalk : talk}
              disabled={hasText ? sending || uploading : false}
              aria-label={hasText ? 'Send' : talking ? 'End talk mode' : `Talk with ${bot.name}`}
              title={hasText ? 'Send (Enter)' : talking ? 'End talk mode' : 'Talk (voice)'}
            >
              <Icon name={hasText ? 'arrow_up' : talking ? 'stop' : 'voice_a'} size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
