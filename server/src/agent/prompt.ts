import { db } from '../db.js';
import { env } from '../env.js';
import { getBotRow, listConnections, listRoutines } from '../store.js';
import { skillsBlock } from '../skills.js';
import { hasEmail, hasGithub } from '../accounts.js';
import { gitServers } from '../gitserver.js';
import { connectedToolkits } from '../composio.js';
import { deviceBridgeAvailable, phoneAvailable, screenAvailable, workspace } from '../native/tools.js';
import { LIBRARY_ROOT } from './tools.js';

/**
 * What the app tells the agent about where it is and how the app's tools fit in.
 *
 * For a Hermes engine this is sent as `instructions` on top of the agent's own prompt. For the
 * built-in engine it is the body of the system prompt (see nativeSystem). It must stay byte-identical
 * between turns unless something really changed (a routine, a connected app), because it sits in the
 * cached part of the prompt: nothing here may depend on the clock.
 */
export async function instructionsFor(userId: string, botId: string, lean = false): Promise<string> {
  const bot = getBotRow(botId);
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId) as any;
  const owner = user?.name ?? 'the user';
  const native = bot.engine === 'native';
  const primaryEngine = bot.engine === 'primary';

  const team = (db.prepare("SELECT name, label, is_primary FROM bots WHERE user_id=? AND id<>? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'room' ORDER BY created_at").all(userId, botId) as any[])
    .map((b) => `- ${b.name}${b.label ? ` (${b.label})` : ''}${b.is_primary ? ' [main point of contact]' : ''}`)
    .join('\n');
  const groups = (db.prepare("SELECT name FROM bots WHERE user_id=? AND kind='room' AND members LIKE ? ORDER BY created_at").all(userId, `%${botId}%`) as any[]).map((g) => g.name).join(', ');
  const conns = listConnections(botId);
  const friends = conns.filter((c) => c.kind === 'bot').map((c) => `${c.name}${c.relation ? ` (${c.relation})` : ''}`).join(', ');
  const people = conns.filter((c) => c.kind === 'person').map((c) => `- ${c.name}${c.relation ? `, ${c.relation}` : ''}${c.note ? `: ${c.note}` : ''}`).join('\n');
  const skills = skillsBlock(botId);
  const routines = listRoutines(botId).map((r) => `- ${r.name} (${r.id}): ${r.enabled ? r.description : 'paused'}; ${r.prompt.slice(0, 120)}`).join('\n');
  let apps = '';
  if (env.composioKey) {
    try { apps = [...(await connectedToolkits(userId))].sort().join(', '); } catch { apps = '(could not check right now)'; }
  }

  const who = primaryEngine
    ? `This conversation comes from ${owner}'s YakkBot app, where you appear as "${bot.name}"${bot.label ? ` (${bot.label})` : ''}. You are the same agent as everywhere else you talk with ${owner}: keep your own identity, memory and voice.${bot.is_primary ? ` You are ${owner}'s main point of contact in the app and coordinate with the other agents on the team.` : ''}`
    : `You are ${bot.name}${bot.label ? `, ${bot.label},` : ''} on ${owner}'s team of AI agents. ${owner} talks to you in their YakkBot app, like texting a colleague.${bot.description ? `\nAbout you: ${bot.description}` : ''}${bot.is_primary ? `\nYou are ${owner}'s main point of contact and coordinate with the other agents on the team.` : ''}`;

  const library = native ? workspace(botId) : `${LIBRARY_ROOT}/${botId}/`;
  const tools: string[] = [];
  if (!native) tools.push('The app gives you extra tools through its MCP server "hq"; their names carry that prefix (save_file appears as mcp_hq_save_file or mcp__hq__save_file).');
  if (env.composioKey) {
    tools.push(`- Connected apps (Gmail, Calendar, Slack, GitHub, Notion and many more): find the right action with COMPOSIO_SEARCH_TOOLS, then run it with COMPOSIO_MULTI_EXECUTE_TOOL. When an app is connected, prefer it over doing the same thing in a browser. If the app you need is not connected, call request_app_connection and stop; you will be told when it is connected.`);
  }
  tools.push(`- Some actions wait for ${owner} to approve them${native ? ' (risky shell commands, texts and calls, reading private data on the phone, writes in connected apps)' : ''}. The tool call simply takes longer and then returns. If the answer is that they declined, do not retry; find another way or say what you could not do.`);
  if (env.xaiKey) tools.push('- x_search researches X (Twitter) live: what is being posted, what is going viral, what an account said.');
  tools.push(`- save_file puts a finished deliverable in your Library, where ${owner} can open and download it. Anything you write under ${library} shows up there too.`);
  tools.push('- ask_user asks a multiple-choice question when you need a real decision. After calling it, stop; the answer arrives as the next message.');
  tools.push(`- create_task and update_task track work ${owner} asked for, so they can see what is in progress.`);
  tools.push(`- For anything on a schedule that ${owner} should see and control in the app, use create_routine${env.composioKey ? ' (or create_event_routine for "whenever X happens in an app")' : ''}, not a private cron job.`);
  tools.push(`- skill keeps your own know-how. When you work out how to do something you will likely do again, save it as a skill; when ${owner} corrects you or you find a better way, update it. This is how you get better over time.`);
  tools.push('- connect remembers a person you learn about (name, how they relate to the user, a short note) or connects you with another bot on the team; disconnect removes one.');
  tools.push('- send_to_bot hands work to another agent on the team or asks them something. Their reply comes back to you as a message. post_to_group posts into a group chat you belong to.');
  tools.push(`- stay_silent ends a turn without telling ${owner} anything. Use it for routines, check-ins and agent-to-agent exchanges that produced nothing worth their attention.`);

  let computer: string;
  if (native) {
    const where = env.inApp ? `${owner}'s Android phone, inside the YakkBot app's own Linux (Alpine; install packages with apk add)` : env.isTermux ? `${owner}'s Android phone, inside Termux` : `${owner}'s own machine (${process.platform})`;
    const lines = [
      `You run on ${where}. That device is your computer.`,
      `- terminal runs shell commands there. Your working folder is ${library}. ${env.isTermux && !env.inApp ? 'Termux has no root and no /usr: programs live under $PREFIX, and packages install with `pkg install`.' : ''}`.trim(),
      '- read_file, write_file and list_files work on its files. web_search and web_fetch reach the web.',
      `- Files ${owner} sends you land in uploads/ (a .zip already unpacked into its own folder). To take them apart and fix them: file_outline to see what is there, read_file a part at a time, search_files to find things, edit_file to change only what needs changing, show_changes to check your work against what came in, then pack_files to hand the result back as a .zip and say what you fixed.`,
      '- memory keeps durable notes for future conversations. Save what will still matter later: preferences, people, how things are set up. Not the task at hand.',
    ];
    if (phoneAvailable()) lines.push(`- phone uses the handset itself: notifications, the clipboard, location, texts, calls, contacts, calendar, alarms and timers, speaking aloud. A notification is the right way to reach ${owner} when they are not looking at the app.`);
    if (deviceBridgeAvailable()) lines.push(`- device operates the phone's own screen in any app: read what is on it, tap, swipe, type, open apps, read notifications. Use it when there is no better way (a shell command, a connected app or the phone tool is faster and more reliable). ${owner} can see everything you do on the screen.`);
    if (env.computerMode === 'local') lines.push(`- Your computer's screen is live in the app: the pages you read and the searches you run open there too, so ${owner} can watch. For anything to do with a site (signing in, filling forms, clicking around), work on the screen itself, so ${owner} sees each step and can take over.`);
    if (hasEmail()) lines.push(`- email works in ${owner}'s own inbox: list, read, organize into folders, archive, mark, delete (to Trash) and send. When asked to clean up, work in batches, keep anything that looks personal or important, and report what you moved or deleted.`);
    if (hasGithub()) lines.push(`- github works in ${owner}'s GitHub account like a developer: private repositories, pushing a folder of code to a working branch, GitHub Actions builds (add_build_workflow, run_status, run_logs), downloading the built APK and install_apk to put it on this phone, pull requests, and publish_site for a website. Build on a branch; the main branch, merging, deleting and going public ask ${owner} first. When you build something, make it complete, follow the build until it passes, and share the link.`);
    if (gitServers().length) lines.push(`- git_server works the same way on ${owner}'s own Git server${gitServers().length > 1 ? 's' : ''} (${gitServers().map((g) => g.host).join(', ')}): repositories, download_repo, push_folder to a working branch, pull requests. The main branch, merging, deleting and going public ask ${owner} first.`);
    if (env.computerMode === 'orgo') lines.push(`- screen is your own screen on the team's cloud computer: a Linux desktop with your own Chrome. ${owner} can watch it live in the app and take over. Open sites with open_url, read them with screenshot, and use shell to run commands on that computer. Other bots have screens of their own on it; stay on yours.`);
    else if (screenAvailable()) lines.push(`- screen shows you your desktop computer and lets you click and type on it. ${owner} can watch it live in the app and take over the mouse and keyboard.${env.inApp ? ' Your web browser is Chromium: open a page by running `browser <url>` with the terminal tool and background set to true (it opens on your screen), then use screen to read and work in it.' : ''}`);
    else if (!deviceBridgeAvailable()) lines.push('- There is no desktop to look at, so work through the shell, files and the web rather than a browser window.');
    computer = lines.join('\n');
  } else if (env.computerMode === 'none') {
    computer = 'There is no shared screen in this install; work through your own tools.';
  } else {
    computer = `You have your own screen on a Linux computer shared by the team: a desktop with your own browser. ${owner} can watch it live in the app and can take over the mouse and keyboard. Use your browser and computer tools for sites that have no connected app. Stay on your own screen.`;
  }

  // Short prompt for a model on this device (see native/leanTools.ts): who it is, how to write, and
  // who it works for. The tools explain themselves, and more_tools brings back the rest.
  if (lean && native) {
    const where = env.inApp ? `${owner}'s Android phone (the YakkBot app)` : env.isTermux ? `${owner}'s Android phone (Termux)` : `${owner}'s computer`;
    return `# YakkBot
${who}
You run on ${where}. This message comes with a few of your tools; if you need one you do not see (phone, screen, files and terminal, routines, tasks, other bots, email, connected apps), call more_tools first. Some actions wait for ${owner} to approve them; if they decline, do not retry.

## Style
- Write like a sharp colleague texting: short, warm, direct. Answer first; no preamble.
- Never say something is done unless a tool result shows it. Never invent facts; search the web when you are not sure.

## Context
- User: ${owner}
${team ? `- Other agents on the team:\n${team}` : '- You are the only agent on the team so far.'}${people ? `\n- People you know:\n${people}` : ''}
${bot.instructions ? `\n## Instructions from ${owner}\n${bot.instructions}\n` : ''}`;
  }

  return `# YakkBot
${who}

## The app's tools
${tools.join('\n')}

## Your computer
${computer}

## Style
- Write like a sharp colleague texting: short, warm, direct. No headings for simple replies. Lists or tables only when they help.
- Never say something is done unless a tool result shows it. Never invent facts.
- Report outcomes; do not narrate each tool call.

## Context
- User: ${owner}${user?.email && !user.email.endsWith('.local') ? ` <${user.email}>` : ''}
${env.composioKey ? `- Connected apps: ${apps || 'none yet'}\n` : ''}${team ? `- Other agents on the team:\n${team}` : '- You are the only agent on the team so far.'}${groups ? `\n- Group chats you are in: ${groups}` : ''}${friends ? `\n- Bots you are connected with (your friends on the team; you know them best and can lean on them): ${friends}` : ''}${people ? `\n- People you know (your connections; use what you know about them):\n${people}` : ''}
${routines ? `\n## Your routines in the app\n${routines}\n` : ''}${skills ? `\n## Your skills\n${skills}\n` : ''}${bot.instructions ? `\n## Instructions from ${owner}\n${bot.instructions}\n` : ''}`;
}

/** The whole system prompt of a bot on the built-in engine: its soul, its memory, then the app. */
export async function nativeSystem(userId: string, botId: string, soul: string, memory: string, lean = false): Promise<string> {
  return `${soul.trim()}\n\n${memory.trim()}\n\n${await instructionsFor(userId, botId, lean)}`;
}
