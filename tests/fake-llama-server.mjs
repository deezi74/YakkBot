#!/usr/bin/env node
// Stands in for llama.cpp's llama-server in tests: serves the mock model on the --port it is given.
if (process.argv.includes('--help')) { console.log('usage: llama-server [options]\n  --load-mode MODE\n  --flash-attn [on|off|auto]'); process.exit(0); }
// Remember how it was started, so tests can check the Speed settings reach the engine.
if (process.env.FAKE_LLAMA_ARGS_FILE) (await import('node:fs')).writeFileSync(process.env.FAKE_LLAMA_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
const i = process.argv.indexOf('--port');
process.argv[2] = i > 0 ? process.argv[i + 1] : '8081';
process.argv.length = 3;
process.env.FAKE_LLAMA = '1';
await import('./mock-llm.mjs');
