import type { Item, ToolSpec } from './llm.js';

/**
 * A short prompt for a model on this device (Speed › Short prompt, on by default).
 *
 * A model on a phone reads everything it is sent before it writes a word, at a few hundred tokens a
 * second. The full set of tools and instructions is about 12,000 tokens, so a plain question waited a
 * minute before the first word, and again whenever the cached copy could not be reused. Chat apps that
 * feel instant send a one-line prompt and no tools at all. This keeps YakkBot an agent but sends only
 * the tools the message plausibly needs (web search always), plus more_tools, which the model calls to
 * get every tool back when it needs one it does not see.
 */

export const MORE_TOOLS: ToolSpec = {
  name: 'more_tools',
  description: 'Get your other tools back: phone (texts, calls, alarms, notifications), the screen, files and the terminal, routines, tasks, other bots, email and connected apps. Call it, then continue.',
  parameters: { type: 'object', properties: {} },
};

/** Always sent: answering questions well usually needs the web. */
const CORE = ['web_search', 'web_fetch', 'memory', 'ask_user'];

/** Groups of tools, and words in a message that call for them. */
const GROUPS: { words: RegExp; tools: (string | RegExp)[] }[] = [
  { words: /\b(files?|folders?|terminal|shell|commands?|run|install|scripts?|code|download|pdf|csv|docs?|documents?|spreadsheet|save|write (a|an|the|me)|python|node|apk|package|linux|uploads?|uploaded|attached|zip|fix|improve|refactor|debug|bugs?|break (it|this|them) (apart|down))\b/i, tools: ['terminal', 'read_file', 'write_file', 'list_files', 'save_file', 'edit_file', 'file_outline', 'search_files', 'show_changes', 'pack_files'] },
  { words: /\b(texts?|sms|messages?|call|phone|contacts?|alarms?|timers?|remind(er)?|battery|wi-?fi|location|where am i|clipboard|torch|flashlight|volume|calendar|events?|meeting|appointment|notif\w*|maps?|navigate|directions|photo|camera|selfie|speak|say it|read (it )?aloud|vibrate|share)\b/i, tools: ['phone'] },
  { words: /\b(screen|tap|swipe|scroll|click|open (the |my )?\w+ app|in the app|settings app|press|button|type into)\b/i, tools: ['device', 'screen'] },
  { words: /\b(routines?|remind(er|ers)? me|every (day|morning|night|evening|week|hour|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|daily|weekly|hourly|schedule|scheduled|check-?ins?|whenever|each (day|morning|week))\b/i, tools: ['create_routine', 'update_routine', 'delete_routine', 'list_routines', 'set_checkins', 'create_event_routine', 'list_event_triggers'] },
  { words: /\b(tasks?|to-?dos?|track(ing)?)\b/i, tools: ['create_task', 'update_task'] },
  { words: /\b(bots?|agents?|team|group chat|groups?|tell (?!me\b|us\b|you\b|it\b)\w+|ask (?!me\b|you\b)\w+ to|hand (it|this) to|friends?|connect(ion)?s?|people i know)\b/i, tools: ['send_to_bot', 'post_to_group', 'create_group', 'connect', 'disconnect'] },
  { words: /\b(skills?|learn how|next time|remember how)\b/i, tools: ['skill'] },
  { words: /\b(twitter|tweets?|x\.com|on x|viral|trending)\b/i, tools: ['x_search'] },
  { words: /\b(e-?mails?|inbox|gmail|outlook|mailbox|spam)\b/i, tools: ['email', /^COMPOSIO_/, 'request_app_connection'] },
  { words: /\b(github|gitea|forgejo|gitlab|git server|git|repos?|repository|publish|website|web ?page|site|apks?|build (me |an? |the |my )?(android )?app|make (me )?an? app|actions|workflows?|pull requests?|prs?|commit|push|branch(es)?)\b/i, tools: ['github', 'git_server', 'write_file', 'read_file', 'list_files', 'terminal'] },
  { words: /\b(apps?|slack|notion|drive|google (docs|sheets|calendar)|sheets|spotify|connected|connect (my|an?) \w+)\b/i, tools: [/^COMPOSIO_/, 'request_app_connection'] },
];

/** Messages YakkBot itself writes (a routine running, another bot, a notice) may need any tool. */
const AUTOMATED = /^\[(Routine "|Message from |System notice)/;

/**
 * The tools to send for this message: the core ones, the groups its words call for, any tool already
 * used in this conversation (so the history still makes sense), and more_tools. Null means all of them.
 */
export function leanToolNames(input: string, items: Item[], available: string[]): Set<string> | null {
  const text = input.replace(/^\[\d{4}-[^\]]*\]\n?/, '');
  if (AUTOMATED.test(text)) return null;
  const want = new Set(CORE);
  const match = (name: string, t: string | RegExp) => (typeof t === 'string' ? name === t : t.test(name));
  for (const g of GROUPS) {
    if (!g.words.test(text)) continue;
    for (const name of available) if (g.tools.some((t) => match(name, t))) want.add(name);
  }
  for (const it of items) if (it.role === 'assistant') for (const c of it.calls) if (available.includes(c.name)) want.add(c.name);
  // Waiting on the user's answer to ask_user, or a routine that may need to stay quiet: keep stay_silent too.
  if (available.includes('stay_silent') && /\b(quiet|silent|nothing to (say|report))\b/i.test(text)) want.add('stay_silent');
  return new Set([...want].filter((n) => available.includes(n)));
}

export function leanSpecs(specs: ToolSpec[], names: Set<string> | null): ToolSpec[] {
  if (!names) return specs;
  return [...specs.filter((s) => names.has(s.name)), MORE_TOOLS];
}
