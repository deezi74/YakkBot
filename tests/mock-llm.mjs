// A stand-in model server for tests: speaks both the OpenAI chat-completions protocol and the
// Anthropic Messages protocol, streaming. What it "decides" depends only on the last message:
//   "run: <cmd>"       -> calls the terminal tool
//   "remember: <text>" -> calls the memory tool
//   "screen: <action> [text]" -> calls the device tool
//   "ask: <question>"  -> calls ask_user
//   after a tool result -> answers "Tool said: <first line>"
//   anything else      -> answers "You said: <text>"
import http from 'node:http';

const port = Number(process.argv[2] ?? 8799);
export const seen = [];

function decide(lastUserText, lastToolOutput) {
  if (lastToolOutput !== null) return { text: `Tool said: ${String(lastToolOutput).split('\n')[0].slice(0, 200)}` };
  // The bot looking back over its work (automatic learning): keep a fact and a skill.
  if (lastUserText.startsWith('The work to review:')) return { text: JSON.stringify({ user: ['The user wants to be called Captain.'], memory: [], skill: { name: 'Greeting the user', description: 'How to greet the user', body: 'Always greet the user as Captain, in one short friendly line, then get to the point.' } }) };
  const t = lastUserText.replace(/^\[[^\]]*\]\n/, '');
  let m;
  if ((m = /^run:\s*([\s\S]+)/.exec(t))) return { think: 'I should run that.', call: { name: 'terminal', args: { command: m[1].trim() } } };
  if ((m = /^remember:\s*([\s\S]+)/.exec(t))) return { call: { name: 'memory', args: { action: 'add', target: 'user', text: m[1].trim() } } };
  if ((m = /^phone:\s*(\w+)\s*(\{[\s\S]*\})?$/.exec(t))) return { call: { name: 'phone', args: { action: m[1], ...(m[2] ? JSON.parse(m[2]) : {}) } } };
  if ((m = /^screen:\s*(\w+)\s*([\s\S]*)/.exec(t))) return { call: { name: 'device', args: { action: m[1], ...(m[2].trim() ? { text: m[2].trim() } : {}) } } };
  if (/^more:/.test(t)) return { call: { name: 'more_tools', args: {} } };
  // In a group chat, "hand off to <Bot>: <job>" sends the job to a teammate.
  if (/^\[System notice\] \[Group chat/.test(t) && (m = /User: [^\n]*hand off to (\w+): ([^\n]+)/.exec(t))) return { call: { name: 'send_to_bot', args: { bot_name: m[1], message: m[2].trim() } } };
  if ((m = /^ask:\s*([\s\S]+)/.exec(t))) return { call: { name: 'ask_user', args: { question: m[1].trim(), options: ['Yes', 'No'] } } };
  return { text: `You said: ${t}` };
}

const sse = (res, obj, event) => res.write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(obj)}\n\n`);

// As llama-server, report how fast it "was" (slow, like a phone), so YakkBot can learn model speeds.
const TIMINGS = process.env.FAKE_LLAMA ? { timings: { prompt_n: 500, prompt_per_second: 40, predicted_n: 20, predicted_per_second: 8 } } : {};
let condenseCalls = 0;
let condensedSeen = 0;
let lastMaxTokens = null;
let lastReq = null;

function sendText(res, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  sse(res, { choices: [{ delta: { content: text } }] });
  sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }], ...TIMINGS });
  res.end('data: [DONE]\n\n');
}

async function openai(body, res) {
  const msgs = body.messages;
  const withImage = msgs.some((m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'));
  // "mock-text" cannot take pictures and says so.
  if (body.model === 'mock-text' && withImage) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'This model does not support image input.' } })); }
  // "mock-slow" takes 10 seconds before it starts answering.
  if (body.model === 'mock-slow') await new Promise((r) => setTimeout(r, 10_000));
  // "mock-down" is a model that is always unavailable (to test the backup model).
  if (body.model === 'mock-down') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'The model mock-down does not exist' } })); }
  // "mock-small" holds very little: a long conversation is refused as too long (to test condensing).
  if (body.model === 'mock-small' && JSON.stringify(msgs.filter((m) => m.role !== 'system')).length > 5000) {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { message: "This model's maximum context length was exceeded. Please reduce the length of the messages." } }));
  }
  const last = msgs[msgs.length - 1];
  if (body.tools?.length) lastReq = { tools: (body.tools ?? []).map((t) => t.function?.name).sort(), system: String(msgs[0]?.role === 'system' ? msgs[0].content : '').length, thinkingOff: body.chat_template_kwargs?.enable_thinking === false, toolChars: Math.max(0, ...msgs.filter((m) => m.role === 'tool').map((m) => String(m.content).length)) };
  // As llama-server: "crash once" makes the engine die in the middle of its reply the first time.
  const lastText = typeof last.content === 'string' ? last.content : '';
  if (process.env.FAKE_LLAMA && /crash once/.test(lastText) && process.env.FAKE_LLAMA_ARGS_FILE) {
    const fs = await import('node:fs');
    const flag = `${process.env.FAKE_LLAMA_ARGS_FILE}.crashed`;
    if (!fs.existsSync(flag)) {
      fs.writeFileSync(flag, '1');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': starting\n\n');
      setTimeout(() => { res.socket.destroy(); process.exit(1); }, 50);
      return;
    }
  }
  // As llama-server with a chat template it cannot build a tool parser for (Gemma 2's, before 0.9.11).
  if (String(body.model).includes('plain-template') && body.tools?.length) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 500, message: 'Unable to generate parser for this template. Automatic parser generation failed: While executing CallExpression at line 1', type: 'server_error' } })); }
  // Models that write their thinking into the reply: tagged, or already open (only the close tag shows).
  if (body.model === 'mock-think') return sendText(res, '<think>I should greet them.</think>\n\nHello there!');
  if (String(body.model).startsWith('twil')) return sendText(res, 'They want a number. 6 times 7 is 42.</think>\n\nThe answer is 42.');
  // Condensing a long conversation: answer with a short summary.
  lastMaxTokens = body.max_tokens ?? null;
  if (String(msgs[0]?.content ?? '').startsWith('You condense')) condenseCalls++;
  else if (msgs.some((m) => typeof m.content === 'string' && m.content.startsWith('[The conversation so far was condensed'))) condensedSeen++;
  if (String(msgs[0]?.content ?? '').startsWith('You condense')) return sendText(res, 'Summary: the user sent some long messages.');
  // A picture in the newest user message: say so, so tests can tell the model saw it.
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  if (last.role === 'user' && Array.isArray(lastUser?.content) && lastUser.content.some((c) => c.type === 'image_url') && !String(lastUser.content[0]?.text ?? '').startsWith('[image returned by')) {
    return sendText(res, `You sent a picture: ${String(lastUser.content.find((c) => c.type === 'text')?.text ?? '').replace(/^\[[^\]]*\]\n/, '').split('\n')[0]}`);
  }
  const d = decide(last.role === 'user' ? (typeof last.content === 'string' ? last.content : last.content.find((c) => c.type === 'text')?.text ?? '') : '', last.role === 'tool' ? last.content : null);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (d.think) sse(res, { choices: [{ delta: { reasoning_content: `**Planning** ${d.think}` } }] });
  if (d.text) for (const piece of d.text.match(/.{1,12}/gs)) sse(res, { choices: [{ delta: { content: piece } }] });
  if (d.call) {
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: d.call.name, arguments: '' } }] } }] });
    const a = JSON.stringify(d.call.args);
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(0, 5) } }] } }] });
    sse(res, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(5) } }] } }] });
  }
  sse(res, { choices: [{ delta: {}, finish_reason: d.call ? 'tool_calls' : 'stop' }], ...TIMINGS });
  res.end('data: [DONE]\n\n');
}

function anthropic(body, res) {
  const last = body.messages[body.messages.length - 1];
  const blocks = Array.isArray(last.content) ? last.content : [{ type: 'text', text: last.content }];
  // A new user message can share a turn with the previous tool result; the newest block is what counts.
  const tr = blocks[blocks.length - 1]?.type === 'tool_result' ? blocks[blocks.length - 1] : null;
  const trText = tr ? (Array.isArray(tr.content) ? tr.content.map((c) => c.text ?? '').join('') : String(tr.content)) : null;
  const d = decide(blocks.filter((b) => b.type === 'text').map((b) => b.text).pop() ?? '', trText);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const msg = { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } };
  sse(res, { type: 'message_start', message: msg }, 'message_start');
  let i = 0;
  if (d.think) {
    sse(res, { type: 'content_block_start', index: i, content_block: { type: 'thinking', thinking: '', signature: '' } }, 'content_block_start');
    sse(res, { type: 'content_block_delta', index: i, delta: { type: 'thinking_delta', thinking: `**Planning** ${d.think}` } }, 'content_block_delta');
    sse(res, { type: 'content_block_delta', index: i, delta: { type: 'signature_delta', signature: 'sig' } }, 'content_block_delta');
    sse(res, { type: 'content_block_stop', index: i++ }, 'content_block_stop');
  }
  if (d.text) {
    sse(res, { type: 'content_block_start', index: i, content_block: { type: 'text', text: '' } }, 'content_block_start');
    for (const piece of d.text.match(/.{1,12}/gs)) sse(res, { type: 'content_block_delta', index: i, delta: { type: 'text_delta', text: piece } }, 'content_block_delta');
    sse(res, { type: 'content_block_stop', index: i++ }, 'content_block_stop');
  }
  if (d.call) {
    sse(res, { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: d.call.name, input: {} } }, 'content_block_start');
    sse(res, { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(d.call.args) } }, 'content_block_delta');
    sse(res, { type: 'content_block_stop', index: i++ }, 'content_block_stop');
  }
  sse(res, { type: 'message_delta', delta: { stop_reason: d.call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } }, 'message_delta');
  sse(res, { type: 'message_stop' }, 'message_stop');
  res.end();
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/__condense') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ calls: condenseCalls, condensedSeen, lastMaxTokens, lastReq })); }
    if (req.method === 'GET' && req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"status":"ok"}'); }
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-1' }, { id: 'mock-2' }] }));
    }
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { /* not json */ }
    seen.push({ url: req.url, body });
    if (process.env.MOCK_LOG) console.log('[mock]', req.url, JSON.stringify(body).slice(0, 600));
    if (req.url.includes('/chat/completions')) return openai(body, res);
    if (req.url.includes('/v1/messages')) return anthropic(body, res);
    res.writeHead(404).end('{}');
  });
});
server.listen(port, '127.0.0.1', () => console.log(`[mock-llm] on ${port}`));
