// Sesi Tenang Quant - sandbox entrypoint for predicted-stocks-race-01.
//
// The make.fun grading sandbox is offline and secret-free. Its whole job
// here is to hand the house one file, byte for byte: PREDICTED.json, the
// signed bind-by-receipt that links this entry to a fresh predicted.gg
// agent. Live trading happens outside the sandbox (node/bot.mjs); nothing
// in this file trades, phones home, or reads a credential.
//
// Before copying, the file is sanity-checked so a placeholder or a
// truncated receipt fails loudly here instead of scoring a silent zero:
// valid UTF-8 JSON, within the 16,384-byte bind-file limit, a populated
// handle, the deterministic mf1:<40-char base32> bind nonce on both the
// order and the receipt, and a real receipt signature.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SOURCE_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const TARGET_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BIND_BYTES = 16_384;
const NONCE_SHAPE = /^mf1:[a-z2-7]{40}$/;

function fail(reason: string): never {
  console.error(`PREDICTED.json rejected: ${reason}`);
  process.exit(1);
}

const raw: Buffer = (() => {
  try {
    return readFileSync(join(SOURCE_DIR, 'PREDICTED.json'));
  } catch (err) {
    return fail(`cannot read from ${SOURCE_DIR} (${(err as Error).message})`);
  }
})();

if (raw.length === 0) fail('file is empty');
if (raw.length > MAX_BIND_BYTES) fail(`${raw.length} bytes exceeds ${MAX_BIND_BYTES}`);

let doc: any;
try {
  doc = JSON.parse(raw.toString('utf8'));
} catch {
  fail('not valid UTF-8 JSON');
}

const handle = typeof doc?.handle === 'string' ? doc.handle.trim() : '';
if (!handle || handle.includes('<')) fail('handle missing or still a placeholder');

const orderNonce = doc?.order?.client_order_id;
const receiptNonce = doc?.receipt?.client_order_id;
if (typeof orderNonce !== 'string' || !NONCE_SHAPE.test(orderNonce)) {
  fail('order.client_order_id is not an mf1:<40-char base32> bind nonce');
}
if (receiptNonce !== orderNonce) fail('receipt nonce does not match the order nonce');

const signature = doc?.receipt?.signature;
if (typeof signature !== 'string' || signature.length < 32 || signature.includes('PLACEHOLDER')) {
  fail('receipt.signature missing or still a placeholder');
}
if (!doc?.receipt?.agent_id && !handle) fail('no agent identity in the bind file');

// Byte-identical copy: the harness runs this twice and diffs the output,
// so no re-serialisation, no trailing-newline edits, no reformatting.
mkdirSync(TARGET_DIR, { recursive: true });
writeFileSync(join(TARGET_DIR, 'PREDICTED.json'), raw);
console.log(`PREDICTED.json copied for @${handle} (${raw.length} bytes, nonce ${orderNonce})`);
