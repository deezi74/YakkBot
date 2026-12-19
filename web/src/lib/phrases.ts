import type { ActivityKind, LiveState, Row } from '@shared/types';

/** textKind → phrase table from docs/research/03-ui-design.md §2.4. Arrays rotate. */
const PHRASES: Record<string, string[]> = {
  thinking: ['Thinking it through', 'Mulling it over', 'Putting it together'],
  working: ['Getting it done', 'Making progress', 'Working on it', 'Handling it', 'Chipping away'],
  searching_web: ['Digging around'],
  reading_web: ['Doing some reading'],
  browsing_web: ['Clicking through pages'],
  reading_file: ['Reading the file'],
  drafting_file: ['Jotting it down'],
  organizing_files: ['Moving files over'],
  on_your_computer: ['Working on your computer'],
  on_its_computer: ['Clicking around'],
  running_commands: ['Running a few commands'],
  waiting_on_command: ['Waiting on results'],
  coding: ['Writing some code'],
  generating_photo: ['Sketching something up'],
  generating_video: ['Filming a clip'],
  messaging_assistant: ['Checking with another Bot'],
  messaging: ['Sending a message'],
  connecting_app: ['Working in a connected app'],
  waiting_for_you: ['Needs your input'],
  checking_usage: ['Checking your usage'],
  remembering: ['Making a note of it'],
};

/**
 * The lively set (Settings › General › Thinking lines, on by default): the bot sounds like it has a mind
 * of its own while it works. {name} is the bot's name. Lines rotate every few seconds, starting at a
 * different one each turn, so the same pair rarely shows twice in a row.
 */
const LIVELY: Record<string, string[]> = {
  thinking: [
    'Thinking it through', 'Connecting a few dots', 'Turning it over in my head', 'Hmm. Hmm hmm hmm.',
    'Brain cells, assemble', 'Consulting my inner voice', 'Weighing it up', 'Running the numbers in my head',
    'Having a little think', 'Overthinking it, as one does', 'Picking the smartest way in', 'Untangling the knot',
    'Squinting at the problem', 'Stroking an imaginary beard', 'Tapping my chin thoughtfully', 'Getting my thoughts in a row',
    'Ooh, good question', 'Doing the mental gymnastics', 'Sorting signal from noise', 'Plotting my answer',
    'Brewing an idea', 'Letting it simmer', 'Thinking so hard I can hear it', 'Rehearsing my answer quietly',
    '{name} is on the case', '{name} has entered deep thought', '{name} is cooking something up',
    'Warming up the neurons', 'Asking myself the hard questions', 'Almost had it… nope, thinking more',
  ],
  working: [
    'Getting it done', 'Rolling up my sleeves', 'Chipping away at it', 'On it like a bonnet', 'Making it happen',
    'Elbow deep in it', 'Busy little bot over here', 'Putting the pieces together', 'Doing the thing',
    'Crafting with care', 'Tightening the bolts', '{name} is hard at work', 'Hustling quietly',
  ],
  searching_web: [
    'Digging around the internet', 'Asking the internet nicely', 'Rummaging through search results', 'Sniffing out the good stuff',
    'Detective mode: on', 'Following the trail', 'Skipping the ads, reading the good bits', 'Panning for gold online',
    'Going down a rabbit hole (responsibly)', '{name} is googling so you don\u2019t have to',
  ],
  reading_web: [
    'Speed-reading a page', 'Reading so you don\u2019t have to', 'Skimming for the juicy parts', 'Highlighting the important bits',
    'Absorbing knowledge', 'Reading between the lines', 'Taking notes in the margins',
  ],
  browsing_web: ['Clicking through pages', 'Window shopping the web', 'Tab-hopping like a pro'],
  reading_file: ['Reading the file', 'Flipping through the pages', 'Studying the fine print'],
  drafting_file: ['Jotting it down', 'Writing my masterpiece', 'Choosing my words carefully', 'Scribbling away'],
  organizing_files: ['Moving files over', 'Tidying up', 'Putting everything in its place'],
  on_your_computer: ['Working on your computer', 'Borrowing your keyboard for a sec'],
  on_its_computer: ['Clicking around', 'Pressing all the right buttons', 'Mouse in hand, mission in mind'],
  running_commands: ['Running a few commands', 'Talking to the terminal', 'Typing very fast', 'Hacking away (the good kind)'],
  waiting_on_command: ['Waiting on results', 'Watching the progress bar', 'Patiently tapping my foot', 'Any second now…'],
  coding: ['Writing some code', 'Bending the code to my will', 'Debugging in my head'],
  generating_photo: ['Sketching something up', 'Mixing the paints', 'Getting artsy'],
  generating_video: ['Filming a clip', 'Lights, camera, action'],
  messaging_assistant: ['Checking with another Bot', 'Phoning a friend'],
  messaging: ['Sending a message', 'Writing a note', 'Hitting send'],
  connecting_app: ['Working in a connected app', 'Knocking on the app\u2019s door'],
  waiting_for_you: ['Needs your input'],
  checking_usage: ['Checking your usage', 'Counting the beans'],
  remembering: ['Making a note of it', 'Filing that away for later', 'Writing it on my brain sticky note', 'Remembering that forever (well, mostly)'],
};

/** When a turn runs long, a line that owns up to it (seconds working, lines). */
const LONG: [number, string[]][] = [
  [600, ['Okay, this one is a marathon', 'Still here, still thinking, still fabulous', 'Long one. Worth it, I promise']],
  [240, ['This one\u2019s a chewy one', 'Still going, don\u2019t give up on me', 'Deep in thought. Send snacks']],
  [90, ['Taking my time to get it right', 'Good answers take a minute', 'Almost there… probably']],
];

/** Settings › General › Thinking lines: lively (the default) or plain. Kept on this device. */
const LS_LINES = 'yakkbot.thinkingLines';
export const thinkingLines = (): 'lively' | 'plain' => { try { return localStorage.getItem(LS_LINES) === 'plain' ? 'plain' : 'lively'; } catch { return 'lively'; } };
export const setThinkingLines = (v: 'lively' | 'plain') => { try { localStorage.setItem(LS_LINES, v); } catch { /* ignore */ } };

/** A lively line for this kind of work: the bot's name filled in, varied by turn and time. */
export function livelyPhrase(kind: string, tick: number, seed: number, name: string, workingSecs: number): string {
  if (kind === 'thinking' || kind === 'working') {
    // Now and then, after a while, a line about the wait itself.
    const long = LONG.find(([after]) => workingSecs >= after);
    if (long && tick % 3 === 2) return long[1][(tick + seed) % long[1].length];
  }
  const list = LIVELY[kind] ?? LIVELY.working;
  return list[(tick + seed) % list.length].replace('{name}', name || 'Your Bot');
}

const nice = (s?: string) => !!s && !/[_]/.test(s) && !/^[a-z0-9-]+$/.test(s);

/** Name of the bot being messaged: the running call's `bot_name` argument, else a readable `detail`. */
function messagedName(live: LiveState, rows: Row[]): string | null {
  const running = [...rows].reverse().find((r) => r.body.type === 'tool-call' && r.body.status === 'running');
  const args = running?.body.type === 'tool-call' ? (running.body.args as Record<string, unknown> | undefined) : undefined;
  if (typeof args?.bot_name === 'string') return args.bot_name;
  return nice(live.activity?.detail) ? live.activity!.detail! : null;
}

/**
 * Phrase for the live caption when the server sent none. `tick` rotates multi-phrase kinds. With the
 * lively lines on (the default), they have personality and use the bot's name.
 */
export function activityPhrase(live: LiveState, rows: Row[], tick: number, botName = ''): string {
  const a = live.activity;
  if (!a) return live.awaiting ? 'Needs your input' : 'Working on it';
  const kind = a.kind as ActivityKind;
  if (thinkingLines() === 'lively' && kind !== 'messaging_named' && kind !== 'connecting_service' && kind !== 'waiting_for_you') {
    const seed = Math.floor((live.startedAt ?? a.since) / 1000) % 997;
    const secs = Math.max(0, (Date.now() - (live.startedAt ?? a.since)) / 1000);
    return livelyPhrase(kind, tick, seed, botName, secs);
  }
  if (kind === 'messaging_named') {
    const name = messagedName(live, rows);
    return name ? `Checking with ${name}` : 'Checking with another Bot';
  }
  if (kind === 'connecting_service') return nice(a.detail) ? `Working in ${a.detail}` : 'Working in a connected app';
  const list = PHRASES[kind] ?? PHRASES.working;
  return list[tick % list.length];
}

/** One or two words for the status pill under the bot's name. */
const STATUS: Record<ActivityKind, string> = {
  thinking: 'Thinking',
  working: 'Working',
  searching_web: 'Searching',
  reading_web: 'Reading',
  browsing_web: 'Browsing',
  on_its_computer: 'On its computer',
  running_commands: 'Running commands',
  waiting_on_command: 'Waiting on results',
  messaging_named: 'Checking in',
  connecting_service: 'Using an app',
  waiting_for_you: 'Needs you',
  drafting_file: 'Writing',
  remembering: 'Remembering',
};

/** True when the bot has stopped to wait for the person (approval, question, connect). */
export function isWaitingForYou(live: LiveState | undefined): boolean {
  return !!live && (!!live.awaiting || live.activity?.kind === 'waiting_for_you');
}

/** Short status word for the pill: "Thinking", "Browsing", "Working in Gmail", "Needs you". */
export function activityStatus(live: LiveState, rows: Row[]): string {
  if (isWaitingForYou(live)) return 'Needs you';
  const a = live.activity;
  if (!a) return 'Thinking';
  if (a.kind === 'messaging_named') {
    const name = messagedName(live, rows);
    return name ? `Checking with ${name}` : STATUS.messaging_named;
  }
  if (a.kind === 'connecting_service') return nice(a.detail) ? `Working in ${a.detail}` : STATUS.connecting_service;
  return STATUS[a.kind] ?? 'Working';
}
