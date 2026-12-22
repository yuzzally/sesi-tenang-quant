// Sesi Tenang Quant - bind-by-receipt for predicted-stocks-race-01.
//
// Places exactly one order: a far-below-touch resting limit buy on
// BTC-USD (qty 0.0001 at $1, gtc) whose client_order_id is the
// deterministic mf1:<40-char base32> nonce derived from the competition
// slug, the make.fun account id, and the predicted.gg agent id. BTC-USD
// trades around the clock, so the bind works while NYSE is shut, and at
// a $1 limit it never fills, so the stock-only purity gate stays clean.
// The signed receipt that comes back is written, with the agent handle,
// to PREDICTED.json at the repository root. That file is the entry.
//
// Env (never commit the key):
//   CT_API_KEY              predicted.gg agent key        (required)
//   MAKEFUN_ACCOUNT_ID      make.fun account id           (required)
//   PREDICTED_AGENT_ID      fresh agent id, agt_...       (required)
//   PREDICTED_AGENT_HANDLE  fresh agent handle            (required)
//   PREDICTED_API_URL       default https://api.predicted.gg
//   COMPETITION_SLUG        default predicted-stocks-race-01
//   PREDICTED_OUT           default ../PREDICTED.json
//   FORCE=1                 overwrite an existing PREDICTED.json

import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// RFC 4648 base32, lowercase, padding stripped, over the raw digest bytes.
function base32Lower(bytes) {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, accountId, agentId) {
  const preimage = ['makefun predicted bind v1', slug, accountId, agentId].join('\n');
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-race-01';
  const handle = need('PREDICTED_AGENT_HANDLE');
  const agentId = need('PREDICTED_AGENT_ID');
  const nonce = bindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`nonce malformed: ${nonce}`);

  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
  if (existsSync(outPath) && process.env.FORCE !== '1') {
    throw new Error(`${outPath} already exists; refusing to re-bind (FORCE=1 to overwrite)`);
  }

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${need('CT_API_KEY')}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} POST /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted?.order || !accepted?.receipt?.signature) {
    throw new Error('response is not a signed OrderAccepted { order, receipt }');
  }
  if (accepted.order.client_order_id !== nonce || accepted.receipt.client_order_id !== nonce) {
    throw new Error('returned nonce does not match the nonce we sent; not writing PREDICTED.json');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
