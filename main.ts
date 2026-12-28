// Theta Harbor Options — sandbox entrypoint (program/v1, Node 22, stdlib only).
//
// The make.fun sandbox is network-isolated and takes no secrets; its only job
// for this live race is to hand the grader the bind-by-receipt file. The real
// trading bot lives in node/bot.mjs and runs on the entrant's own machine
// against predicted.gg. This file therefore does exactly one thing, loudly:
// copy PREDICTED.json from the repository root (/bot) to /output, and fail
// the run if it is missing or is not valid JSON with a handle and a receipt.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const source = join(botDir, 'PREDICTED.json');
const raw = readFileSync(source, 'utf8');
const parsed = JSON.parse(raw) as {
  handle?: unknown;
  order?: { client_order_id?: unknown };
  receipt?: { signature?: unknown };
};
if (typeof parsed.handle !== 'string' || parsed.handle.length === 0) {
  throw new Error('PREDICTED.json: missing agent handle');
}
if (typeof parsed.receipt?.signature !== 'string') {
  throw new Error('PREDICTED.json: missing signed receipt');
}
const nonce = parsed.order?.client_order_id;
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  throw new Error('PREDICTED.json: bind nonce is not mf1:<40-char base32>');
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`Theta Harbor: PREDICTED.json for @${parsed.handle} copied to ${outputDir}`);
