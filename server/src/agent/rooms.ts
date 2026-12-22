import path from 'node:path';
import { env } from '../env.js';
import { attachedNote } from '../native/workfiles.js';
import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { appendRow } from '../store.js';

/**
 * Group chats ("rooms"; Grok Bot: GrokBotAgent kind=ROOM, member_agent_ids, server turn-taking).
 * A room is a bot row with kind='room' and a members list. It never runs its own agent loop:
 * a user message is dispatched to the members who should answer (@mentioned ones, else all,
 * capped), each member runs its normal loop with the group context. Its answer is posted in the
 * room (by itself with post_to_group, or by the loop when the turn ends), and messages it sends to
 * other members with send_to_bot are shown in the room too, with the answers, so the whole
 * conversation between the Bots happens where the user is looking.
 */

const MAX_RESPONDERS = 3;

export function initRooms() {
  for (const col of ["kind TEXT NOT NULL DEFAULT 'agent'", 'members TEXT']) {
    try { db.exec(`ALTER TABLE bots ADD COLUMN ${col}`); } catch { /* exists */ }
  }
}

export const isRoom = (botId: string) => (db.prepare('SELECT kind FROM bots WHERE id=?').get(botId) as any)?.kind === 'room';

export function roomMembers(roomId: string): { id: string; name: string }[] {
  const r = db.prepare('SELECT members FROM bots WHERE id=?').get(roomId) as any;
  const ids: string[] = r?.members ? JSON.parse(r.members) : [];
  return ids.map((id) => db.prepare('SELECT id, name FROM bots WHERE id=?').get(id) as any).filter(Boolean);
}

export function createRoom(userId: string, name: string, memberIds: string[]) {
  const id = newId('room');
  db.prepare(
    `INSERT INTO bots(id,user_id,name,label,description,avatar_shape,avatar_color,kind,members,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'room',?,?,?)`,
  ).run(id, userId, name.slice(0, 60), 'Group', `Group chat with ${memberIds.length} Bots`, 'cloud', 'gray', JSON.stringify(memberIds), now(), now());
  hub.emit(userId, { type: 'roster' });
  return id;
}

/** When each bot last posted into a group (post_to_group, or a message to a teammate shown there). */
export const lastRoomPost = new Map<string, number>();

/** The group's recent messages, oldest first, as a few lines of text. */
export function roomTranscript(roomId: string, max = 16): string {
  const room = db.prepare('SELECT generation FROM bots WHERE id=?').get(roomId) as any;
  return (db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT ?").all(roomId, room?.generation ?? 0, max) as any[])
    .reverse()
    .map((r) => {
      const b = JSON.parse(r.body);
      const files = Array.isArray(b.files) && b.files.length ? `\n${attachedNote(path.join(env.libraryRoot, roomId), b.files.map((f: any) => String(f.path)), true)}` : '';
      return `${b.from?.name ?? (b.role === 'user' ? 'User' : 'Bot')}: ${String(b.text).slice(0, 600)}${files}`;
    })
    .join('\n');
}

/** What every bot hears with a group message: who is in it, the group's own instructions, how to answer. */
export function roomBrief(roomId: string): string {
  const room = db.prepare('SELECT name, instructions FROM bots WHERE id=?').get(roomId) as any;
  const members = roomMembers(roomId);
  const rules = String(room?.instructions ?? '').trim();
  return `[Group chat "${room?.name}"] Members: ${members.map((x) => x.name).join(', ')}.` +
    (rules ? `\nGroup instructions from the user:\n${rules}` : '') +
    `\nEverything you write as your answer is posted in the group, where the user and the other Bots see it. ` +
    `To hand work to or ask another member, use send_to_bot: the group sees that too, and their answer comes back to you. ` +
    `Keep it short and don't repeat what other Bots already said. If you have nothing to add, call stay_silent.`;
}

/** Called instead of the agent loop when the user posts in a room. */
export function dispatchRoomMessage(roomId: string, text: string, enqueue: (botId: string, t: any) => void) {
  const members = roomMembers(roomId);
  if (!members.length) {
    appendRow(roomId, 'notice', { type: 'notice', text: 'This group has no Bots yet.', tone: 'warn' });
    return;
  }
  const lower = text.toLowerCase();
  const mentioned = members.filter((m) => lower.includes(`@${m.name.toLowerCase()}`));
  const responders = (mentioned.length ? mentioned : members).slice(0, MAX_RESPONDERS);
  const recent = roomTranscript(roomId, 12);
  for (const m of responders) {
    enqueue(m.id, {
      type: 'system',
      room: roomId,
      text:
        `${roomBrief(roomId)}\n${mentioned.length ? 'You were @mentioned.' : 'The user addressed the whole group.'}\n` +
        `Recent group messages:\n${recent}`,
    });
  }
}

export function isRoomMember(roomId: string, botId: string): boolean {
  const r = db.prepare("SELECT members FROM bots WHERE id=? AND kind='room'").get(roomId) as any;
  return !!r?.members && (JSON.parse(r.members) as string[]).includes(botId);
}

/** Put a bot's message into a group it belongs to. */
export function postToRoomId(roomId: string, fromBotId: string, text: string): boolean {
  const from = db.prepare('SELECT id, name FROM bots WHERE id=?').get(fromBotId) as any;
  if (!from || !isRoomMember(roomId, fromBotId) || !text.trim()) return false;
  appendRow(roomId, 'message', { type: 'message', role: 'assistant', text: text.trim(), from: { kind: 'bot', id: from.id, name: from.name } });
  db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(roomId);
  lastRoomPost.set(fromBotId, Date.now());
  return true;
}

export function postToRoom(fromBotId: string, roomName: string, text: string) {
  const from = db.prepare('SELECT id, user_id, name FROM bots WHERE id=?').get(fromBotId) as any;
  const room = db.prepare("SELECT * FROM bots WHERE user_id=? AND kind='room' AND lower(name)=lower(?)").get(from.user_id, roomName.trim()) as any;
  if (!room) return `No group named "${roomName}".`;
  if (!isRoomMember(room.id, fromBotId)) return `You're not a member of "${room.name}".`;
  postToRoomId(room.id, fromBotId, text);
  return 'Posted to the group.';
}
