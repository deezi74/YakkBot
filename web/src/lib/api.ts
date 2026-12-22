import type { Bot, ComputerState, LiveState, Routine, Row, Toolkit, User } from '@shared/types';
import type { Features } from '@shared/env';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'include',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new ApiError(res.status, msg);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export interface AppsResponse { apps: Toolkit[]; connected: string[]; categories: string[]; total: number; disabled?: boolean }
export type { Features };

export interface RoomMember { id: string; name: string; label: string; avatarShape: string; avatarColor: string }

export interface Conversation { generation: number; title: string; preview: string; messages: number; startedAt: number; updatedAt: number; current: boolean }

export const api = {
  conversations: (id: string) => req<{ conversations: Conversation[] }>('GET', `/bots/${id}/conversations`).then((r) => r.conversations),
  openConversation: (id: string, gen: number) => req<{ ok: true }>('POST', `/bots/${id}/conversations/${gen}/open`),
  deleteConversation: (id: string, gen: number) => req<{ ok: true }>('DELETE', `/bots/${id}/conversations/${gen}`),
  me: () => req<{ user: User | null; devLogin: boolean; features?: Features }>('GET', '/auth/me'),
  passwordLogin: (password: string) => req<{ ok: true }>('POST', '/auth/password', { password }),
  devLogin: (email: string, name?: string) => req<{ ok: true }>('POST', '/auth/dev', { email, name }),
  logout: () => req<{ ok: true }>('POST', '/auth/logout'),

  bots: () => req<{ bots: Bot[]; live: LiveState[] }>('GET', '/bots'),
  importBot: (card: unknown) => req<{ bot: Bot }>('POST', '/bots/import', { card }),
  createBot: (b: Pick<Bot, 'name' | 'avatarShape' | 'avatarColor' | 'mode'> & Partial<Pick<Bot, 'label' | 'description' | 'instructions'>>) => req<{ bot: Bot }>('POST', '/bots', b),
  markRead: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/read`),
  rows: (id: string) => req<{ generation: number; rows: Row[] }>('GET', `/bots/${id}/rows`),
  send: (id: string, text: string, images?: { mime: string; data: string }[], files?: string[]) => req<{ row: Row }>('POST', `/bots/${id}/messages`, { text, ...(images?.length ? { images } : {}), ...(files?.length ? { files } : {}) }),
  /** One file for the bot to work on (rel: its place in a folder sent whole). A .zip is unpacked. */
  upload: async (id: string, file: File, rel?: string): Promise<{ path: string; files: number; bytes: number; unpacked: boolean }> => {
    const q = new URLSearchParams({ name: file.name, ...(rel ? { rel } : {}) });
    const res = await fetch(`/api/bots/${id}/uploads?${q}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
    if (!res.ok) {
      let msg = res.statusText;
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new ApiError(res.status, msg);
    }
    return res.json();
  },
  interrupt: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/interrupt`),
  fresh: (id: string) => req<{ ok: true }>('POST', `/bots/${id}/fresh`),

  approve: (approvalId: string, decision: 'allow' | 'always' | 'deny') => req<{ ok: true }>('POST', `/approvals/${approvalId}`, { decision }),
  answer: (id: string, seq: number, answer: string) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/answer`, { answer }),
  dismiss: (id: string, seq: number) => req<{ ok: true }>('POST', `/bots/${id}/cards/${seq}/dismiss`),

  routines: (id: string) => req<{ routines: Routine[] }>('GET', `/bots/${id}/routines`),
  setRoutine: (rid: string, enabled: boolean) => req<{ routine: Routine }>('PATCH', `/routines/${rid}`, { enabled }),

  computer: () => req<{ computer: ComputerState }>('GET', '/computer'),
  ensureComputer: () => req<{ computer: ComputerState }>('POST', '/computer/ensure'),

  apps: (search = '', category = '') => req<AppsResponse>('GET', `/apps?search=${encodeURIComponent(search)}&category=${encodeURIComponent(category)}`),
  connect: (slug: string, botId?: string, seq?: number) => req<{ redirectUrl: string }>('POST', `/apps/${slug}/connect`, { botId, seq }),
  disconnect: (slug: string) => req<{ ok: true }>('DELETE', `/apps/${slug}`),

  roomMembers: (id: string) => req<{ members: RoomMember[] }>('GET', `/rooms/${id}/members`),
  setRoomMembers: (id: string, botIds: string[]) => req<{ ok: true; members: string[] }>('PUT', `/rooms/${id}/members`, { botIds }),
  createRoom: (name: string, botIds: string[]) => req<{ id: string }>('POST', '/rooms', { name, botIds }),
};

/** Open a Composio redirect in a centered popup. */
export function openPopup(url: string) {
  const w = 520, h = 680;
  const left = window.screenX + (window.outerWidth - w) / 2;
  const top = window.screenY + (window.outerHeight - h) / 2;
  return window.open(url, 'yakkbot-connect', `width=${w},height=${h},left=${left},top=${top}`);
}
