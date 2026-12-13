/**
 * Some models write their thinking into the reply itself, between <think> and </think>, instead of
 * the separate reasoning field (llama.cpp splits it out only for chat formats it recognises). Others
 * start already thinking: their chat template opens <think> for them, so the reply holds only the
 * closing tag. This splits a streamed reply into thinking and answer, so the chat shows the thinking
 * as thinking and keeps only the answer as the bot's message.
 */
export interface ThinkSplitter {
  push(chunk: string): void;
  /** End of the reply. Returns true when thinking never closed (the model ran out mid-thought). */
  end(): boolean;
}

const OPEN = '<think>';
const CLOSE = '</think>';

/** How many characters at the end of s could be the start of tag (kept back until we know). */
function partial(s: string, tag: string): number {
  for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) if (tag.startsWith(s.slice(-n))) return n;
  return 0;
}

export function thinkSplitter(o: { forcedOpen: boolean; onText: (t: string) => void; onThink: (t: string) => void }): ThinkSplitter {
  let mode: 'start' | 'text' | 'think' = o.forcedOpen ? 'think' : 'start';
  let buf = '';
  let afterThink = false;
  const text = (t: string) => {
    if (afterThink) { t = t.replace(/^\s+/, ''); if (t) afterThink = false; }
    if (t) o.onText(t);
  };
  const run = () => {
    for (;;) {
      if (mode === 'start') {
        const lead = buf.replace(/^\s+/, '');
        if (lead.length < OPEN.length && OPEN.startsWith(lead)) return; // could still be "<think>"
        if (lead.startsWith(OPEN)) { buf = lead.slice(OPEN.length); mode = 'think'; continue; }
        mode = 'text';
        continue;
      }
      if (mode === 'think') {
        // A forced-open reply may still repeat the opening tag: drop it.
        if (buf.replace(/^\s+/, '').startsWith(OPEN)) buf = buf.replace(/^\s+/, '').slice(OPEN.length);
        const i = buf.indexOf(CLOSE);
        if (i >= 0) { if (i) o.onThink(buf.slice(0, i)); buf = buf.slice(i + CLOSE.length); mode = 'text'; afterThink = true; continue; }
        const keep = Math.max(partial(buf, CLOSE), buf.length < OPEN.length && OPEN.startsWith(buf.replace(/^\s+/, '')) ? buf.length : 0);
        if (buf.length > keep) { o.onThink(buf.slice(0, buf.length - keep)); buf = buf.slice(buf.length - keep); }
        return;
      }
      const j = buf.indexOf(OPEN);
      if (j >= 0) { text(buf.slice(0, j)); buf = buf.slice(j + OPEN.length); mode = 'think'; continue; }
      const keep = partial(buf, OPEN);
      text(buf.slice(0, buf.length - keep));
      buf = buf.slice(buf.length - keep);
      return;
    }
  };
  return {
    push(chunk) { buf += chunk; run(); },
    end() {
      const open = mode === 'think';
      if (buf) { if (open) o.onThink(buf); else text(buf); }
      buf = '';
      return open;
    },
  };
}

/** Models whose chat template starts the reply already inside <think> (only the close tag shows). */
export const startsThinking = (model: string) => /twil|granite-?4\.[2-9]/i.test(model);
