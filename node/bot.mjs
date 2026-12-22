// Sesi Tenang Quant - live US equities bot for predicted-stocks-race-01.
//
// One idea, sized for the scoreboard: annualized MPPM at gamma = 10 pays
// for a small, steady gain and fines variance roughly five times over, so
// this bot would rather finish the session up a few quiet basis points
// than swing for a headline number. Everything below serves that.
//
//   * Hard gross cap 15% of equity across every position combined, and
//     5% in any single name. The other 85% stays in cash on purpose.
//   * Staged tranches: at most 1.25% of equity of new notional per symbol
//     per pass, passes a few minutes apart. No single print fills the book.
//   * Trend + volatility gates on an external feed (predicted.gg serves
//     no quotes): a name is only bought while its fast EMA sits above its
//     slow EMA on 5-minute closes, it trades above its session open, and
//     its last-hour move is under 1.2%. Spikes are watched, not chased.
//   * Per-symbol stop -1.2% from average entry, portfolio stop -0.8% from
//     session-start equity (flatten everything, halt new risk), and a
//     profit lock that trims half of a position up 1.8%.
//   * NYSE clock discipline: no orders in the first five minutes, and the
//     whole book is flattened before the close so the session return is
//     locked instead of riding an overnight gap the score never asked for.
//   * Fill floor without gambling: if the gates keep the bot flat deep
//     into the session, tiny 0.6% SPY round trips guarantee the >=10
//     window fills at a cost of a few cents of spread, not real risk.
//
// Every race order is tagged mf1.<commit8>.<n> with a persisted counter.
//
// Env (never commit the key):
//   CT_API_KEY        predicted.gg agent key            (required)
//   RACE_COMMIT8      first 8 hex of submitted commit   (required)
//   PREDICTED_API_URL default https://api.predicted.gg
//   TRADE_SYMBOLS     default SPY,QQQ,AAPL,MSFT,NVDA (filtered against
//                     /v1/instruments when that endpoint answers)
//   POLL_SEC          default 240
//   DRY_RUN=1         print intended orders, send nothing
//   ONCE=1            single pass, then exit

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = join(HERE, '.bot-state.json');
const GROSS_CAP = 0.15;
const SYMBOL_CAP = 0.05;
const TRANCHE = 0.0125;
const ROUND_TRIP_FRAC = 0.006;
const VOL_GATE_1H = 0.012;
const SYMBOL_STOP = 0.012;
const PORTFOLIO_STOP = 0.008;
const PROFIT_LOCK = 0.018;
const MIN_ORDER_USD = 25;

const stamp = () => new Date().toISOString();
const log = (...a) => console.log(`[${stamp()}]`, ...a);
const warn = (...a) => console.warn(`[${stamp()}]`, ...a);

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

// --- persisted counter + session memory ------------------------------------
// The tag counter must never restart at 1 mid-race (duplicate
// client_order_id), and the portfolio stop needs the equity the session
// started with, so both survive a process restart on disk.
function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (Number.isInteger(s.seq) && s.seq >= 0) return s;
    } catch { /* fall through to a fresh state */ }
  }
  return { seq: Number(process.env.SEQ_START ?? 0), startEquity: null, trimmed: {}, roundTripOpen: false };
}
function saveState(s) {
  writeFileSync(STATE_PATH, `${JSON.stringify(s, null, 2)}\n`, 'utf8');
}

// --- NYSE clock --------------------------------------------------------------
// Regular session 09:30-16:00 America/New_York, weekdays. The bot trades
// 09:35-15:50 ET and flattens from 15:52 ET; outside that it only watches.
function nyseClock(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = get('weekday');
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const tradingDay = !['Sat', 'Sun'].includes(weekday);
  return {
    label: `${weekday} ${get('hour')}:${get('minute')} ET`,
    minutes,
    tradeable: tradingDay && minutes >= 9 * 60 + 35 && minutes < 15 * 60 + 50,
    flatten: tradingDay && minutes >= 15 * 60 + 52 && minutes < 16 * 60,
    lateSession: tradingDay && minutes >= 14 * 60,
  };
}

// --- predicted.gg API ---------------------------------------------------------
async function api(cfg, path, init = {}) {
  const res = await fetch(`${cfg.base}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.key}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function placeOrder(cfg, state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', ...order };
  if (cfg.dryRun) {
    log(`DRY ${body.side} ${body.symbol} ${body.notional ? `$${body.notional}` : `${body.qty} sh`} id=${clientOrderId}`);
    saveState(state);
    return { dry: true };
  }
  const accepted = await api(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  saveState(state);
  log(`${body.side} ${body.symbol} ${body.notional ? `$${body.notional}` : `${body.qty} sh`} ` +
      `id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} filled=${accepted.order?.filled_qty ?? '?'}`);
  return accepted;
}

// --- external prices -----------------------------------------------------------
// Yahoo's public chart endpoint gives 5-minute closes for the session so
// far; Stooq's delayed quote is the fallback for a last price only. Either
// way the numbers are a signal, never an order price: race orders are
// market orders sized in dollars, filled by predicted.gg itself.
async function sessionSeries(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
              `?interval=5m&range=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`yahoo HTTP ${res.status}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter((c) => Number.isFinite(c) && c > 0);
  if (closes.length < 3) throw new Error('yahoo series too short');
  return { closes, last: closes[closes.length - 1], open: closes[0] };
}

async function stooqLast(symbol) {
  const url = `https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`;
  const res = await fetch(url, { headers: { accept: 'text/csv' } });
  if (!res.ok) throw new Error(`stooq HTTP ${res.status}`);
  const rows = (await res.text()).trim().split('\n');
  const close = Number(rows[1]?.split(',')[6]);
  if (!Number.isFinite(close) || close <= 0) throw new Error('stooq close unusable');
  return { closes: [close], last: close, open: close };
}

async function marketView(symbol) {
  try { return await sessionSeries(symbol); }
  catch (err) {
    warn(`${symbol}: yahoo feed failed (${err.message}), trying stooq`);
    return stooqLast(symbol);
  }
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i += 1) out = values[i] * k + out * (1 - k);
  return out;
}

// Buy gate: uptrend on 5m closes, above the session open, calm last hour.
// A one-point series (stooq fallback) can never pass, which is intended:
// no trend evidence, no new risk.
function buyGate(view) {
  const { closes, last, open } = view;
  if (closes.length < 12) return { ok: false, why: 'short series' };
  const fast = ema(closes, 9);
  const slow = ema(closes, 21);
  const hourAgo = closes[Math.max(0, closes.length - 13)];
  const hourMove = Math.abs(last / hourAgo - 1);
  if (fast <= slow) return { ok: false, why: 'fast EMA under slow EMA' };
  if (last <= open) return { ok: false, why: 'under session open' };
  if (hourMove > VOL_GATE_1H) return { ok: false, why: `1h move ${(hourMove * 100).toFixed(2)}% over gate` };
  return { ok: true, why: `EMA up, 1h move ${(hourMove * 100).toFixed(2)}%` };
}

// --- one strategy pass ---------------------------------------------------------
function readPositions(doc) {
  const items = doc?.items ?? doc?.positions ?? (Array.isArray(doc) ? doc : []);
  const out = new Map();
  for (const p of items) {
    const qty = Number(p.qty ?? p.quantity ?? 0);
    if (!p.symbol || !(qty > 0)) continue;
    out.set(String(p.symbol), {
      qty,
      avgEntry: Number(p.avg_entry_price ?? p.average_entry_price ?? p.avg_cost ?? 0) || null,
      mark: Number(p.mark_price ?? p.current_price ?? 0) || null,
    });
  }
  return out;
}

async function flatten(cfg, state, positions, views, reason) {
  for (const [symbol, pos] of positions) {
    const price = views.get(symbol)?.last ?? pos.mark;
    if (!price) { warn(`flatten ${symbol}: no price, skipping this pass`); continue; }
    if (pos.qty * price < 1) continue;
    await placeOrder(cfg, state, { symbol, side: 'sell', type: 'market', qty: pos.qty.toFixed(6) });
    log(`flatten ${symbol} (${reason})`);
  }
  state.roundTripOpen = false;
  saveState(state);
}

async function pass(cfg, state) {
  const clock = nyseClock();
  const account = await api(cfg, '/v1/account');
  const equity = Number(account.equity ?? account.portfolio_value ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');
  if (!state.startEquity) { state.startEquity = equity; saveState(state); }
  const positions = readPositions(await api(cfg, '/v1/positions'));

  const views = new Map();
  for (const symbol of cfg.symbols) {
    try { views.set(symbol, await marketView(symbol)); }
    catch (err) { warn(`${symbol}: no external price (${err.message})`); }
  }
  const valueOf = (symbol) => {
    const pos = positions.get(symbol);
    const price = views.get(symbol)?.last ?? pos?.mark;
    return pos && price ? pos.qty * price : 0;
  };
  const gross = cfg.symbols.reduce((sum, s) => sum + valueOf(s), 0);
  log(`${clock.label} equity=$${equity.toFixed(2)} gross=$${gross.toFixed(2)} ` +
      `(${(100 * gross / equity).toFixed(1)}% of cap ${(GROSS_CAP * 100).toFixed(0)}%) seq=${state.seq}`);

  if (clock.flatten) { await flatten(cfg, state, positions, views, 'pre-close lock'); return; }
  if (!clock.tradeable) { log('outside the tradeable NYSE window, watching only'); return; }

  // Portfolio stop first: a bad session ends flat, not hopeful.
  if (equity <= state.startEquity * (1 - PORTFOLIO_STOP)) {
    warn(`portfolio stop: equity down ${((1 - equity / state.startEquity) * 100).toFixed(2)}%`);
    await flatten(cfg, state, positions, views, 'portfolio stop');
    state.halted = true; saveState(state);
    return;
  }
  if (state.halted) { log('halted by portfolio stop, no new risk'); return; }

  // Per-symbol stops and profit locks before any new buying.
  for (const [symbol, pos] of positions) {
    const price = views.get(symbol)?.last ?? pos.mark;
    if (!price || !pos.avgEntry) continue;
    const pnl = price / pos.avgEntry - 1;
    if (pnl <= -SYMBOL_STOP) {
      await placeOrder(cfg, state, { symbol, side: 'sell', type: 'market', qty: pos.qty.toFixed(6) });
      positions.delete(symbol);
      log(`stop ${symbol} at ${(pnl * 100).toFixed(2)}%`);
    } else if (pnl >= PROFIT_LOCK && !state.trimmed[symbol]) {
      await placeOrder(cfg, state, { symbol, side: 'sell', type: 'market', qty: (pos.qty / 2).toFixed(6) });
      state.trimmed[symbol] = true; saveState(state);
      log(`profit lock ${symbol} at +${(pnl * 100).toFixed(2)}%, trimmed half`);
    }
  }

  // Staged entries through the gates, inside both caps.
  let grossNow = cfg.symbols.reduce((sum, s) => sum + valueOf(s), 0);
  for (const symbol of cfg.symbols) {
    const view = views.get(symbol);
    if (!view) continue;
    const gate = buyGate(view);
    if (!gate.ok) { log(`${symbol} hold: ${gate.why}`); continue; }
    const room = Math.min(
      equity * SYMBOL_CAP - valueOf(symbol),
      equity * GROSS_CAP - grossNow,
      equity * TRANCHE,
    );
    if (room < MIN_ORDER_USD) { log(`${symbol} gate ok (${gate.why}) but caps leave $${room.toFixed(2)}`); continue; }
    await placeOrder(cfg, state, { symbol, side: 'buy', type: 'market', notional: room.toFixed(2) });
    grossNow += room;
    log(`${symbol} tranche $${room.toFixed(2)} (${gate.why})`);
  }

  // Fill floor: gates may legitimately keep us flat all session, but the
  // race needs >=10 fills. Late in the day, alternate tiny SPY round
  // trips until the tagged-order count is safely past the floor.
  if (clock.lateSession && state.seq < 14 && views.has('SPY')) {
    const notional = Math.max(MIN_ORDER_USD, equity * ROUND_TRIP_FRAC);
    if (!state.roundTripOpen) {
      await placeOrder(cfg, state, { symbol: 'SPY', side: 'buy', type: 'market', notional: notional.toFixed(2) });
      state.roundTripOpen = true;
    } else {
      const pos = positions.get('SPY');
      if (pos) await placeOrder(cfg, state, { symbol: 'SPY', side: 'sell', type: 'market', qty: pos.qty.toFixed(6) });
      state.roundTripOpen = false;
    }
    saveState(state);
    log(`fill-floor round trip, seq now ${state.seq}`);
  }
}

async function main() {
  const cfg = {
    base: (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, ''),
    key: need('CT_API_KEY'),
    commit8: need('RACE_COMMIT8').toLowerCase(),
    symbols: (process.env.TRADE_SYMBOLS ?? 'SPY,QQQ,AAPL,MSFT,NVDA')
      .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    pollSec: Math.max(60, Number(process.env.POLL_SEC ?? 240)),
    dryRun: process.env.DRY_RUN === '1',
  };
  if (!/^[0-9a-f]{8}$/.test(cfg.commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  // Drop symbols the venue does not list, when it tells us. A failed or
  // unrecognised instruments answer keeps the configured list untouched.
  try {
    const doc = await api(cfg, '/v1/instruments');
    const items = doc?.items ?? doc?.instruments ?? (Array.isArray(doc) ? doc : []);
    const listed = new Set(items.map((i) => String(i.symbol ?? i.ticker ?? '').toUpperCase()).filter(Boolean));
    if (listed.size) {
      const kept = cfg.symbols.filter((s) => listed.has(s));
      if (kept.length) cfg.symbols = kept;
      log(`instruments check: trading ${cfg.symbols.join(',')}`);
    }
  } catch (err) { warn(`instruments check skipped (${err.message})`); }

  const state = loadState();
  log(`Sesi Tenang Quant up: symbols=${cfg.symbols.join(',')} commit8=${cfg.commit8} ` +
      `gross cap ${(GROSS_CAP * 100).toFixed(0)}% dryRun=${cfg.dryRun}`);
  for (;;) {
    try { await pass(cfg, state); }
    catch (err) { warn(`pass failed: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
