// Theta Harbor Options — live bot for predicted-options-all-week-01.
//
// Strategy in one paragraph: the score is annualized MPPM(gamma=10) over five
// NYSE daily splits, which is roughly 252 * (mean daily return - 5 * daily
// variance). That punishes variance five times harder than it rewards mean,
// so the right book is small, defined-risk, delta-flat premium harvesting —
// not directional lottery tickets. We sell iron condors (short put spread +
// short call spread, every leg single-leg asset_class="option") on Deribit
// BTC/ETH USDC options (tight 2-4% spreads, public quotes, 24/7) and on
// SPY/QQQ US listed options (at least one US fill puts the window on the
// NYSE 252-day grid the scorer annualizes with). Total worst-case loss if
// every condor maxes out is capped near 2.5% of the $100k paper equity;
// realistic daily mark volatility is a few tenths of a percent.
//
// Friction is the enemy: positions mark at the closing touch (bid for longs,
// ask for shorts), so crossing the spread costs the whole spread plus fees.
// Deribit legs therefore start as limit orders at the mid and only concede
// toward the touch in steps if they have not filled; US legs (no public
// OPRA quotes) go market during the regular session, where SPY spreads are
// pennies and the venue refuses any contract quoted wider than 10% of mid.
//
// Risk rules: never hedge with stock/crypto (that fails the options-only
// gate); close a condor whose short strike is breached by >1.5%, take profit
// when a Deribit condor can be bought back under 35% of its entry credit,
// and flatten everything if equity draws down 1.2% from the start. After the
// race deadline the bot closes whatever is left so the account ends flat.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// Env: CT_API_KEY, RACE_COMMIT8 (required); BOT_STATE (state file path,
// outside the repo), POLL_SEC, ONCE=1 for a single cycle, DRY_RUN=1 to plan
// without sending orders. Keys are never logged or committed.

import { existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const DERIBIT = 'https://www.deribit.com/api/v2/public';
const RACE_END = Date.parse('2027-01-04T21:30:00Z');
const CLEANUP_AFTER = Date.parse('2027-01-05T04:00:00Z');
const START_EQUITY = 100_000;
const MAX_DRAWDOWN_FRAC = 0.012;

function need(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- state ----
const statePath = resolve(process.env.BOT_STATE || resolve(dirname(fileURLToPath(import.meta.url)), '..', '.bot-state.json'));
function loadState() {
  if (existsSync(statePath)) {
    // Fail stop on a corrupt state file: silently resetting would re-open
    // every tranche and reuse order tags. A human must inspect it first.
    return JSON.parse(readFileSync(statePath, 'utf8'));
  }
  return { seq: Math.floor(Date.now() / 1000), tranches: {}, halted: false, cleaned: false };
}
function saveState(state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, statePath); // atomic on the same filesystem
}
function acquireLock() {
  const lockPath = `${statePath}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    const fd = openSync(lockPath, 'wx');
    writeFileSync(fd, String(process.pid));
    return lockPath;
  } catch {
    const holder = existsSync(lockPath) ? readFileSync(lockPath, 'utf8').trim() : '?';
    try { process.kill(Number(holder), 0); throw new Error(`another bot instance holds the lock (pid ${holder})`); }
    catch (err) {
      if (err.message.includes('another bot')) throw err;
      // Stale lock from a dead process: take it over.
      writeFileSync(lockPath, String(process.pid));
      return lockPath;
    }
  }
}

// ------------------------------------------------------------------ api ----
async function api(key, method, path, body) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${API}${path}`, {
        method,
        signal: AbortSignal.timeout(30_000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* keep null */ }
      if (res.status === 429 || res.status === 503) { await sleep(3000 * (attempt + 1)); continue; }
      return { status: res.status, json, text };
    } catch (err) {
      if (attempt === 4) throw err;
      await sleep(2000 * (attempt + 1));
    }
  }
  throw new Error('api retry exhausted');
}

async function publicJson(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'user-agent': 'theta-harbor-options/1.0' },
  });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

// ------------------------------------------------------------- deribit -----
// One book-summary call prices every USDC option on Deribit.
async function deribitBook() {
  const doc = await publicJson(`${DERIBIT}/get_book_summary_by_currency?currency=USDC&kind=option`);
  const rows = new Map();
  for (const r of doc.result ?? []) {
    if (!/^(BTC|ETH)_USDC-/.test(r.instrument_name)) continue;
    const [, expiry, strike, type] = r.instrument_name.split('-');
    rows.set(r.instrument_name, {
      symbol: r.instrument_name,
      underlying: r.instrument_name.split('_')[0],
      expiry,
      strike: Number(strike),
      type,
      bid: Number(r.bid_price) || null,
      ask: Number(r.ask_price) || null,
      mid: Number(r.mid_price) || null,
      iv: Number(r.mark_iv) || null,
      spot: Number(r.underlying_price) || null,
    });
  }
  return rows;
}

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
function deribitExpiryMs(code) {
  const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(code);
  if (!m) return null;
  return Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), 8, 0, 0);
}
function pickExpiry(rows, underlying, minDays, maxDays) {
  const now = Date.now();
  const codes = [...new Set([...rows.values()]
    .filter((r) => r.underlying === underlying)
    .map((r) => r.expiry))]
    .map((code) => ({ code, ms: deribitExpiryMs(code) }))
    .filter((x) => x.ms && x.ms - now >= minDays * 86400e3 && x.ms - now <= maxDays * 86400e3)
    .sort((a, b) => a.ms - b.ms);
  return codes[0]?.code ?? null;
}
function nearestStrike(rows, underlying, expiry, type, target) {
  const cands = [...rows.values()]
    .filter((r) => r.underlying === underlying && r.expiry === expiry && r.type === type && r.bid && r.ask)
    .sort((a, b) => Math.abs(a.strike - target) - Math.abs(b.strike - target));
  return cands[0] ?? null;
}
function spreadFrac(q) {
  return q?.mid ? (q.ask - q.bid) / q.mid : Infinity;
}

// ------------------------------------------------------------ us quotes ----
async function usSpot(symbol) {
  const doc = await publicJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=1d`,
  );
  const meta = doc?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`no spot for ${symbol}`);
  return price;
}
function usSessionOpen(now = new Date()) {
  // Regular session 09:30-16:00 America/New_York, Mon-Fri. Intl gives the
  // exchange-local clock without a tz database dependency.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  if (['Sat', 'Sun'].includes(get('weekday'))) return false;
  const dateKey = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
  if (['2026-12-25', '2027-01-01', '2027-01-18'].includes(dateKey)) return false; // NYSE holidays
  const mins = Number(get('hour')) * 60 + Number(get('minute'));
  return mins >= 9 * 60 + 35 && mins <= 15 * 60 + 55;
}
function usExpiryCode() {
  // A Friday 9-16 days out: enough theta runway past the Jan 4 deadline,
  // no expiry/assignment risk inside the race window.
  const now = new Date();
  for (let d = 9; d <= 16; d++) {
    const t = new Date(now.getTime() + d * 86400e3);
    if (t.getUTCDay() === 5) {
      const yy = String(t.getUTCFullYear()).slice(2);
      const mm = String(t.getUTCMonth() + 1).padStart(2, '0');
      const dd = String(t.getUTCDate()).padStart(2, '0');
      return `${yy}${mm}${dd}`;
    }
  }
  return null;
}
function occ(symbol, expiryCode, type, strike) {
  return `${symbol}${expiryCode}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

// -------------------------------------------------------------- tranches ---
// qty is coins for Deribit, contracts for US. Offsets are short-strike
// distances from spot; width is the wing distance beyond the short strike.
const TRANCHES = [
  { id: 'btc-near', venue: 'deribit', underlying: 'BTC', qty: '0.20', minDays: 3, maxDays: 5.5, putOff: 0.060, callOff: 0.045, widthFrac: 0.021 },
  { id: 'eth-near', venue: 'deribit', underlying: 'ETH', qty: '6', minDays: 3, maxDays: 5.5, putOff: 0.055, callOff: 0.045, widthFrac: 0.033 },
  { id: 'btc-main', venue: 'deribit', underlying: 'BTC', qty: '0.50', minDays: 8, maxDays: 14, putOff: 0.040, callOff: 0.044, widthFrac: 0.042 },
  { id: 'eth-main', venue: 'deribit', underlying: 'ETH', qty: '10', minDays: 8, maxDays: 14, putOff: 0.053, callOff: 0.045, widthFrac: 0.033 },
  { id: 'spy-main', venue: 'us', underlying: 'SPY', qty: '3', putOff: 0.030, callOff: 0.030, width: 6 },
  { id: 'qqq-main', venue: 'us', underlying: 'QQQ', qty: '1', putOff: 0.030, callOff: 0.030, width: 6 },
  // Second wave after the near Deribit expiry settles (Jan 1): redeploy a
  // smaller condor into the following Friday so theta keeps accruing.
  { id: 'btc-addon', venue: 'deribit', underlying: 'BTC', qty: '0.25', minDays: 4, maxDays: 9, putOff: 0.045, callOff: 0.045, widthFrac: 0.042, notBefore: '2027-01-02T00:00:00Z' },
  { id: 'eth-addon', venue: 'deribit', underlying: 'ETH', qty: '5', minDays: 4, maxDays: 9, putOff: 0.050, callOff: 0.045, widthFrac: 0.033, notBefore: '2027-01-02T00:00:00Z' },
];

// ------------------------------------------------------------ order flow ---
function nextTag(ctx) {
  ctx.state.seq += 1;
  saveState(ctx.state); // persist before sending: a crash must never reuse a tag
  return `mf1.${ctx.commit8}.${ctx.state.seq}`;
}

async function sendOrder(ctx, order) {
  if (ctx.dryRun) {
    log('DRY_RUN order', JSON.stringify(order));
    return { status: 202, json: { order: { id: 'dry', status: 'accepted', filled_qty: '0' } } };
  }
  const res = await api(ctx.key, 'POST', '/v1/orders', order);
  const o = res.json?.order;
  log(`order ${order.side} ${order.qty} ${order.symbol} ${order.type}` +
    `${order.limit_price ? '@' + order.limit_price : ''} -> HTTP ${res.status}` +
    `${o ? ` status=${o.status} filled=${o.filled_qty} avg=${o.avg_fill_price ?? '-'} fees=${o.fees}` : ' ' + res.text.slice(0, 200)}`);
  return res;
}

function roundToIncrement(price, increment, dir) {
  const steps = price / increment;
  const rounded = (dir === 'up' ? Math.ceil(steps - 1e-9) : Math.floor(steps + 1e-9)) * increment;
  return Number(rounded.toFixed(4)).toString();
}

// Plan one Deribit condor from the live book. Returns legs with quotes, or a
// reason to wait (wide spreads, thin credit) — patience is free, crossing a
// bad spread is not.
function planDeribit(tranche, rows) {
  const expiry = pickExpiry(rows, tranche.underlying, tranche.minDays, tranche.maxDays);
  if (!expiry) return { wait: 'no expiry in window' };
  const any = [...rows.values()].find((r) => r.underlying === tranche.underlying && r.expiry === expiry);
  const spot = any?.spot;
  if (!spot) return { wait: 'no spot' };
  const width = spot * tranche.widthFrac;
  const shortPut = nearestStrike(rows, tranche.underlying, expiry, 'P', spot * (1 - tranche.putOff));
  const shortCall = nearestStrike(rows, tranche.underlying, expiry, 'C', spot * (1 + tranche.callOff));
  if (!shortPut || !shortCall) return { wait: 'missing short strikes' };
  const longPut = nearestStrike(rows, tranche.underlying, expiry, 'P', shortPut.strike - width);
  const longCall = nearestStrike(rows, tranche.underlying, expiry, 'C', shortCall.strike + width);
  if (!longPut || !longCall) return { wait: 'missing wings' };
  const legs = [
    { side: 'buy', quote: longPut, role: 'longPut' },
    { side: 'sell', quote: shortPut, role: 'shortPut' },
    { side: 'sell', quote: shortCall, role: 'shortCall' },
    { side: 'buy', quote: longCall, role: 'longCall' },
  ];
  for (const leg of legs) {
    const cap = leg.side === 'sell' ? 0.06 : 0.09;
    if (spreadFrac(leg.quote) > cap) return { wait: `${leg.quote.symbol} spread ${(spreadFrac(leg.quote) * 100).toFixed(1)}% > ${cap * 100}%` };
  }
  // Credit at the touch, per coin, and the defined worst case.
  if (!(longPut.strike < shortPut.strike && longCall.strike > shortCall.strike)) {
    return { wait: 'wing strike not strictly outside short strike' };
  }
  if (Math.abs(shortPut.strike / spot - (1 - tranche.putOff)) > 0.02
      || Math.abs(shortCall.strike / spot - (1 + tranche.callOff)) > 0.02) {
    return { wait: 'listed strikes too far from target offsets' };
  }
  const credit = (shortPut.bid - longPut.ask) + (shortCall.bid - longCall.ask);
  const putWidth = shortPut.strike - longPut.strike;
  const callWidth = longCall.strike - shortCall.strike;
  const maxLoss = Math.max(putWidth, callWidth) - credit;
  if (maxLoss * Number(tranche.qty) > 750) {
    return { wait: `tranche max loss ${(maxLoss * Number(tranche.qty)).toFixed(0)} over $750 cap` };
  }
  if (credit < 0.16 * Math.max(putWidth, callWidth)) {
    return { wait: `credit ${credit.toFixed(1)} too thin vs width ${Math.max(putWidth, callWidth)}` };
  }
  return { expiry, spot, legs, credit, maxLoss };
}

async function openDeribit(ctx, tranche, rows) {
  const plan = planDeribit(tranche, rows);
  if (plan.wait) { log(`${tranche.id}: wait (${plan.wait})`); return; }
  const qty = Number(tranche.qty);
  log(`${tranche.id}: condor ${plan.expiry} spot=${plan.spot} credit/coin=${plan.credit.toFixed(1)} ` +
    `maxLoss/coin=${plan.maxLoss.toFixed(1)} qty=${tranche.qty} legs=${plan.legs.map((l) => `${l.side} ${l.quote.symbol}`).join(', ')}`);
  const increment = tranche.underlying === 'BTC' ? 5 : 0.2;
  const placed = [];
  for (const leg of plan.legs) {
    // Start at the mid: a resting limit inside the spread fills when the
    // touch comes to us, saving most of the spread versus a market order.
    const limit = roundToIncrement(leg.quote.mid, increment, leg.side === 'buy' ? 'up' : 'down');
    const res = await sendOrder(ctx, {
      client_order_id: nextTag(ctx),
      symbol: leg.quote.symbol,
      asset_class: 'option',
      side: leg.side,
      type: 'limit',
      qty: tranche.qty,
      limit_price: limit,
      time_in_force: 'gtc',
    });
    placed.push({ role: leg.role, symbol: leg.quote.symbol, side: leg.side, orderId: res.json?.order?.id ?? null, limit });
    await sleep(400);
  }
  ctx.state.tranches[tranche.id] = {
    status: 'working', venue: 'deribit', underlying: tranche.underlying, expiry: plan.expiry,
    qty: tranche.qty, spotAtOpen: plan.spot, creditPerCoin: plan.credit,
    shortPutStrike: plan.legs[1].quote.strike, shortCallStrike: plan.legs[2].quote.strike,
    legs: placed, openedAt: new Date().toISOString(), concedeStep: 0,
  };
  saveState(ctx.state);
}

async function openUs(ctx, tranche) {
  if (!usSessionOpen()) { log(`${tranche.id}: US session closed, wait`); return; }
  const spot = await usSpot(tranche.underlying);
  const expiry = usExpiryCode();
  if (!expiry) { log(`${tranche.id}: no Friday expiry in window`); return; }
  const shortPutK = Math.round(spot * (1 - tranche.putOff));
  const shortCallK = Math.round(spot * (1 + tranche.callOff));
  const legs = [
    { role: 'longPut', side: 'buy', symbol: occ(tranche.underlying, expiry, 'P', shortPutK - tranche.width) },
    { role: 'shortPut', side: 'sell', symbol: occ(tranche.underlying, expiry, 'P', shortPutK) },
    { role: 'shortCall', side: 'sell', symbol: occ(tranche.underlying, expiry, 'C', shortCallK) },
    { role: 'longCall', side: 'buy', symbol: occ(tranche.underlying, expiry, 'C', shortCallK + tranche.width) },
  ];
  log(`${tranche.id}: condor exp=${expiry} spot=${spot} legs=${legs.map((l) => `${l.side} ${l.symbol}`).join(', ')} x${tranche.qty}`);
  const placed = [];
  let creditPerContract = 0;
  for (const leg of legs) {
    const res = await sendOrder(ctx, {
      client_order_id: nextTag(ctx),
      symbol: leg.symbol,
      asset_class: 'option',
      side: leg.side,
      type: 'market',
      qty: tranche.qty,
      time_in_force: 'day',
    });
    const o = res.json?.order;
    const filled = Number(o?.filled_qty ?? 0) >= Number(tranche.qty);
    if (o?.avg_fill_price && filled) {
      creditPerContract += (leg.side === 'sell' ? 1 : -1) * Number(o.avg_fill_price);
    }
    if (!filled) log(`${tranche.id}: leg ${leg.symbol} not filled (HTTP ${res.status} status=${o?.status ?? 'refused'})`);
    placed.push({ role: leg.role, symbol: leg.symbol, side: leg.side, orderId: o?.id ?? null, filled, fillPrice: filled ? Number(o.avg_fill_price) : null });
    await sleep(400);
  }
  ctx.state.tranches[tranche.id] = {
    status: placed.every((l) => l.filled) ? 'open' : 'working', venue: 'us', underlying: tranche.underlying, expiry,
    qty: tranche.qty, spotAtOpen: spot, creditPerContract,
    shortPutStrike: shortPutK, shortCallStrike: shortCallK,
    legs: placed, openedAt: new Date().toISOString(), concedeStep: 0,
  };
  saveState(ctx.state);
}

// ------------------------------------------------------- position mgmt -----
async function getPositions(ctx) {
  const res = await api(ctx.key, 'GET', '/v1/positions');
  if (res.status !== 200 || !Array.isArray(res.json?.items)) {
    throw new Error(`positions HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  return res.json.items;
}
async function getAccount(ctx) {
  const res = await api(ctx.key, 'GET', '/v1/account');
  if (res.status !== 200 || res.json?.equity == null) {
    throw new Error(`account HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  }
  return res.json;
}
async function getOrder(ctx, id) {
  const res = await api(ctx.key, 'GET', `/v1/orders/${id}`);
  if (res.status !== 200) throw new Error(`order ${id} HTTP ${res.status}`);
  return res.json?.order ?? res.json ?? null;
}

// Working Deribit condors: concede toward the touch in two steps, then go
// market, so every tranche is fully on within ~2 hours of its first quote
// while most legs still fill inside the spread.
async function concedeWorking(ctx, tranche, rec, rows) {
  if (rec.venue === 'us') {
    // Retry unfilled US legs at market while the session is open; a refused
    // wing must never leave a filled short naked and forgotten.
    if (!usSessionOpen()) return;
    for (const leg of rec.legs) {
      if (leg.filled) continue;
      const order = leg.orderId ? await getOrder(ctx, leg.orderId) : null;
      const totalFilled = (leg.baseFilledQty ?? 0) + Number(order?.filled_qty ?? 0);
      if (totalFilled >= Number(rec.qty)) {
        leg.filled = true; leg.fillPrice = Number(order.avg_fill_price); continue;
      }
      leg.baseFilledQty = totalFilled;
      const remaining = Number(rec.qty) - totalFilled;
      const res = await sendOrder(ctx, {
        client_order_id: nextTag(ctx), symbol: leg.symbol, asset_class: 'option',
        side: leg.side, type: 'market', qty: String(Math.round(remaining)), time_in_force: 'day',
      });
      leg.orderId = res.json?.order?.id ?? null;
      if ((leg.baseFilledQty ?? 0) + Number(res.json?.order?.filled_qty ?? 0) >= Number(rec.qty)) {
        leg.filled = true; leg.fillPrice = Number(res.json.order.avg_fill_price);
      }
      await sleep(400);
    }
    if (rec.legs.every((l) => l.filled)) { rec.status = 'open'; log(`${tranche.id}: US condor fully filled`); }
    saveState(ctx.state);
    return;
  }
  const ageMin = (Date.now() - Date.parse(rec.openedAt)) / 60000;
  const step = ageMin > 100 ? 2 : ageMin > 40 ? 1 : 0;
  let sentReplacement = false;
  for (const leg of rec.legs) {
    if (leg.filled) continue;
    const order = leg.orderId ? await getOrder(ctx, leg.orderId) : null;
    let filledQty = (leg.baseFilledQty ?? 0) + Number(order?.filled_qty ?? 0);
    if (filledQty >= Number(rec.qty)) { leg.filled = true; leg.fillPrice = Number(order.avg_fill_price); continue; }
    // Step 2 (market) retries every cycle until filled; step 1 once.
    if (step === 0 || (step === 1 && rec.concedeStep >= 1)) continue;
    const quote = rows.get(leg.symbol);
    if (!quote) continue; // no quote: do not consume the step
    if (leg.orderId && !ctx.dryRun) {
      const del = await api(ctx.key, 'DELETE', `/v1/orders/${leg.orderId}`);
      const after = await getOrder(ctx, leg.orderId);
      filledQty = (leg.baseFilledQty ?? 0) + Number(after?.filled_qty ?? 0);
      if (filledQty >= Number(rec.qty)) { leg.filled = true; leg.fillPrice = Number(after.avg_fill_price); continue; }
      if (del.status >= 400 && after && !['cancelled', 'filled', 'expired', 'rejected'].includes(after.status)) {
        log(`${tranche.id}: cancel of ${leg.symbol} unconfirmed (HTTP ${del.status}, status=${after.status}); waiting`);
        continue;
      }
    }
    leg.baseFilledQty = filledQty;
    const remaining = Number(rec.qty) - filledQty;
    if (remaining <= 0) { leg.filled = true; continue; }
    const increment = rec.underlying === 'BTC' ? 5 : 0.2;
    let orderReq;
    if (step >= 2) {
      orderReq = { type: 'market' };
    } else {
      const halfway = leg.side === 'buy' ? (quote.mid + quote.ask) / 2 : (quote.mid + quote.bid) / 2;
      orderReq = {
        type: 'limit',
        limit_price: roundToIncrement(halfway, increment, leg.side === 'buy' ? 'up' : 'down'),
        time_in_force: 'gtc',
      };
    }
    const qtyText = remaining.toFixed(rec.underlying === 'BTC' ? 2 : 1);
    const res = await sendOrder(ctx, {
      client_order_id: nextTag(ctx),
      symbol: leg.symbol, asset_class: 'option', side: leg.side, qty: qtyText,
      time_in_force: 'day', ...orderReq,
    });
    sentReplacement = true;
    leg.orderId = res.json?.order?.id ?? null;
    if (filledQty + Number(res.json?.order?.filled_qty ?? 0) >= Number(rec.qty)) {
      leg.filled = true;
      leg.fillPrice = Number(res.json.order.avg_fill_price);
    }
    await sleep(400);
  }
  if (sentReplacement) rec.concedeStep = Math.max(rec.concedeStep, step);
  if (rec.legs.every((l) => l.filled)) {
    rec.status = 'open';
    const credit = rec.legs.reduce((sum, l) => sum + (l.side === 'sell' ? 1 : -1) * (l.fillPrice ?? 0), 0);
    if (credit > 0) rec.creditPerCoin = credit;
    log(`${tranche.id}: condor fully filled, realized credit/coin=${rec.creditPerCoin?.toFixed?.(1)}`);
  }
  saveState(ctx.state);
}

async function closeTranche(ctx, tranche, rec, positions, reason) {
  log(`${tranche.id}: closing (${reason})`);
  for (const leg of rec.legs) {
    if (leg.orderId && !leg.filled && !ctx.dryRun) {
      await api(ctx.key, 'DELETE', `/v1/orders/${leg.orderId}`).catch(() => {});
      const after = await getOrder(ctx, leg.orderId).catch(() => null);
      if (after && !['cancelled', 'filled', 'expired', 'rejected'].includes(after.status)) {
        log(`${tranche.id}: entry order for ${leg.symbol} still ${after.status}; postponing close`);
        rec.closeReason = `${reason} (waiting on cancel)`;
        saveState(ctx.state);
        return false;
      }
      if (Number(after?.filled_qty ?? 0) > 0) leg.filled = true;
    }
  }
  // Short legs first: never sell the protective wing while a short is open.
  const ordered = [...rec.legs].sort((a, b) => (a.side === 'sell' ? 0 : 1) - (b.side === 'sell' ? 0 : 1));
  let allClosed = true;
  for (const leg of ordered) {
    const fresh = ctx.dryRun ? positions : await getPositions(ctx);
    const pos = fresh.find((x) => x.symbol === leg.symbol);
    if (!pos || Number(pos.qty) === 0) continue;
    // Only close this tranche's share, in the direction that reduces the
    // net position; a shared symbol keeps the other tranche's share.
    const closeQty = Math.min(Math.abs(Number(pos.qty)), Number(rec.qty));
    const res = await sendOrder(ctx, {
      client_order_id: nextTag(ctx),
      symbol: leg.symbol, asset_class: 'option',
      side: Number(pos.qty) > 0 ? 'sell' : 'buy',
      type: 'market',
      qty: rec.venue === 'us' ? String(Math.round(closeQty)) : closeQty.toFixed(rec.underlying === 'BTC' ? 2 : 1),
      time_in_force: 'day',
    });
    if (Number(res.json?.order?.filled_qty ?? 0) < closeQty - 1e-9) {
      log(`${tranche.id}: close of ${leg.symbol} not fully filled; will retry next cycle`);
      allClosed = false;
      if (leg.side === 'sell') break; // never sell the wing while its short is still open
    }
    await sleep(400);
  }
  if (allClosed) {
    rec.status = 'closed';
    rec.closedAt = new Date().toISOString();
    rec.closeReason = reason;
  } else {
    rec.status = 'open'; // stays managed; risk/cleanup paths retry the close
    rec.closeReason = `${reason} (retrying)`;
  }
  saveState(ctx.state);
  return allClosed;
}

// Current cost to buy a Deribit condor back, per coin, at the touch.
function condorBuyback(rec, rows) {
  let total = 0;
  for (const leg of rec.legs) {
    const q = rows.get(leg.symbol);
    if (!q?.bid || !q?.ask) return null;
    total += leg.side === 'sell' ? q.ask : -q.bid;
  }
  return total;
}

async function riskManage(ctx, rows, positions) {
  for (const tranche of TRANCHES) {
    const rec = ctx.state.tranches[tranche.id];
    if (!rec || rec.status !== 'open') continue;
    if (rec.venue === 'deribit') {
      const any = [...rows.values()].find((r) => r.underlying === rec.underlying && r.expiry === rec.expiry);
      const spot = any?.spot;
      if (spot && (spot < rec.shortPutStrike * 0.985 || spot > rec.shortCallStrike * 1.015)) {
        await closeTranche(ctx, tranche, rec, await getPositions(ctx), `short strike breached, spot=${spot}`);
        continue;
      }
      const buyback = condorBuyback(rec, rows);
      if (buyback !== null && rec.creditPerCoin > 0 && buyback < 0.35 * rec.creditPerCoin
          && Date.now() < RACE_END - 6 * 3600e3) {
        await closeTranche(ctx, tranche, rec, await getPositions(ctx), `take profit buyback=${buyback.toFixed(1)} credit=${rec.creditPerCoin.toFixed(1)}`);
      }
    } else if (usSessionOpen()) {
      try {
        const spot = await usSpot(rec.underlying);
        if (spot < rec.shortPutStrike * 0.985 || spot > rec.shortCallStrike * 1.015) {
          await closeTranche(ctx, tranche, rec, await getPositions(ctx), `short strike breached, spot=${spot}`);
        }
      } catch (err) { log(`${tranche.id}: spot check failed ${err.message}`); }
    }
  }
}

// ----------------------------------------------------------------- cycle ---
async function cycle(ctx) {
  const account = await getAccount(ctx);
  const equity = Number(account.equity);
  const positions = await getPositions(ctx);
  log(`equity=${equity.toFixed(2)} cash=${account.cash} positions=${positions.length} ` +
    positions.map((p) => `${p.symbol}:${p.qty}@${p.mark_price ?? '-'}`).join(' '));

  if (!ctx.state.halted && equity < START_EQUITY * (1 - MAX_DRAWDOWN_FRAC)) {
    log(`drawdown halt: equity ${equity} below ${(START_EQUITY * (1 - MAX_DRAWDOWN_FRAC)).toFixed(0)}`);
    ctx.state.halted = true;
    saveState(ctx.state);
  }
  if (ctx.state.halted || Date.now() > CLEANUP_AFTER) {
    for (const tranche of TRANCHES) {
      const rec = ctx.state.tranches[tranche.id];
      if (rec && (rec.status === 'open' || rec.status === 'working')) {
        if (rec.venue === 'us' && !usSessionOpen() && Date.now() <= CLEANUP_AFTER) continue;
        await closeTranche(ctx, tranche, rec, await getPositions(ctx), ctx.state.halted ? 'drawdown halt' : 'post-race cleanup');
      }
    }
    if (Date.now() > CLEANUP_AFTER && !ctx.state.cleaned) {
      // Close any orphan option positions (e.g. legs from an earlier bot
      // version) so the account truly ends flat; US legs wait for a session.
      for (const pos of await getPositions(ctx)) {
        const isUs = /^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(pos.symbol);
        if (isUs && !usSessionOpen()) continue;
        await sendOrder(ctx, {
          client_order_id: nextTag(ctx), symbol: pos.symbol, asset_class: 'option',
          side: Number(pos.qty) > 0 ? 'sell' : 'buy', type: 'market',
          qty: String(Math.abs(Number(pos.qty))), time_in_force: 'day',
        });
        await sleep(400);
      }
      const left = await getPositions(ctx);
      if (left.length === 0) { ctx.state.cleaned = true; saveState(ctx.state); log('account flat, bot done'); }
    }
    return;
  }

  if (Date.now() > RACE_END) return; // hold through the deadline mark; cleanup closes later
  const rows = await deribitBook().catch((err) => { log(`deribit book failed: ${err.message}`); return new Map(); });

  for (const tranche of TRANCHES) {
    const rec = ctx.state.tranches[tranche.id];
    if (rec?.status === 'working') await concedeWorking(ctx, tranche, rec, rows);
  }
  await riskManage(ctx, rows, await getPositions(ctx));

  for (const tranche of TRANCHES) {
    if (ctx.state.tranches[tranche.id]) continue;
    if (tranche.notBefore && Date.now() < Date.parse(tranche.notBefore)) continue;
    try {
      if (tranche.venue === 'deribit') await openDeribit(ctx, tranche, rows);
      else await openUs(ctx, tranche);
    } catch (err) {
      log(`${tranche.id}: open failed ${err.message}`);
    }
  }
}

async function main() {
  const commit8 = need('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const ctx = {
    key: need('CT_API_KEY'),
    commit8,
    state: loadState(),
    dryRun: process.env.DRY_RUN === '1',
  };
  if (!ctx.dryRun) acquireLock();
  const pollSec = Math.max(30, Number(process.env.POLL_SEC ?? '300'));
  log(`Theta Harbor bot starting commit8=${commit8} dryRun=${ctx.dryRun} state=${statePath}`);
  while (true) {
    try { await cycle(ctx); } catch (err) { log(`cycle error: ${err.message}`); }
    if (process.env.ONCE === '1' || ctx.state.cleaned) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
