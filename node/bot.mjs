// Northstar Quality Momentum — live bot for make.fun predicted-stocks-week-01.
// Runs on the entrant's own machine against https://api.predicted.gg (Node 22+, stdlib only).
//
// Strategy (built for MPPM gamma=10, which penalizes daily variance ~5x):
//   A diversified, low-volatility long basket at ~50% gross exposure (no leverage),
//   entered in two tranches on the first session we trade, rebalanced once on the
//   middle session, flattened into the final close. Intraday circuit breaker cuts
//   exposure if the day's PnL breaches -0.8% of equity, flattens at -1.5%.
//   Two of the five scoring days are already flat for a late joiner, so the goal is
//   a small, steady positive drift with minimal variance — not maximum return.
//
// Prices: predicted.gg serves no quotes. Primary source is Yahoo Finance's public
// chart API (query1.finance.yahoo.com/v8/finance/chart/<SYM>), fallback Stooq CSV,
// last resort the position mark_price from GET /v1/positions. Prices are only used
// for sizing/rebalance decisions; orders themselves are market orders.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" with a persistent
// counter in the state file (outside the repo).
//
// Required env (never commit keys):
//   CT_API_KEY     predicted.gg agent API key
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL  API base (default https://api.predicted.gg)
//   DRY_RUN=1        print intended orders, place none (still reads account/prices)
//   BOT_STATE_FILE   state path (default ~/.predicted-bot-state.json)
//   POLL_INTERVAL_SEC  loop tick seconds (default 120)
//   GROSS_TARGET     override gross exposure fraction (default 0.50)
// Usage: node bot.mjs [--once]   (default: loop until after the final session)

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Target weights as fractions of equity; sum = GROSS (scaled if GROSS_TARGET set).
const BASKET = [
  { symbol: 'SPY', weight: 0.12 },  // broad market core
  { symbol: 'USMV', weight: 0.10 }, // minimum-volatility tilt
  { symbol: 'SCHD', weight: 0.08 }, // dividend quality
  { symbol: 'QQQ', weight: 0.06 },  // growth, capped
  { symbol: 'AAPL', weight: 0.04 },
  { symbol: 'MSFT', weight: 0.04 },
  { symbol: 'NVDA', weight: 0.02 }, // highest beta, smallest weight
  { symbol: 'SHY', weight: 0.04 },  // 1-3y Treasury ballast
];
const SESSIONS = ['2026-12-28', '2026-12-29', '2026-12-30']; // remaining NYSE days (ET)
const FINAL_DAY = '2026-12-30';
const STOP_CUT = -0.008;    // day PnL <= -0.8% of equity -> halve exposure
const STOP_FLAT = -0.015;   // day PnL <= -1.5% -> flatten everything
const LOCK_GAIN = 0.010;    // day PnL >= +1.0% -> trim to 60% of target (concave utility)
const MIN_ORDER_USD = 250;  // skip dust rebalances
const REBALANCE_BAND = 0.012; // per-symbol drift vs target, fraction of equity

const dryRun = process.env.DRY_RUN === '1';
const stateFile = process.env.BOT_STATE_FILE?.trim() || join(homedir(), '.predicted-bot-state.json');

function log(...args) {
  console.log(`[${new Date().toISOString()}]${dryRun ? ' [dry-run]' : ''}`, ...args);
}

function loadState() {
  if (existsSync(stateFile)) {
    try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* fall through */ }
  }
  return { counter: 0, dayStartEquity: {}, tranches: {}, stopped: {}, locked: {} };
}
function saveState(state) {
  if (!dryRun) writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

/** Current date/time parts in America/New_York. */
function etNow() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function yahooPrice(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`yahoo HTTP ${res.status}`);
  const doc = await res.json();
  const price = Number(doc?.chart?.result?.[0]?.meta?.regularMarketPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error('yahoo: no price');
  return price;
}

async function stooqPrice(symbol) {
  const url = `https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`;
  const res = await fetch(url, { headers: { accept: 'text/csv' } });
  if (!res.ok) throw new Error(`stooq HTTP ${res.status}`);
  const lines = (await res.text()).trim().split('\n');
  const close = Number(lines[1]?.split(',')[6]);
  if (!Number.isFinite(close) || close <= 0) throw new Error('stooq: no price');
  return close;
}

async function resolvePrice(symbol, position) {
  for (const source of [yahooPrice, stooqPrice]) {
    try { return await source(symbol); } catch { /* try next */ }
  }
  if (position && Number.isFinite(position.markPrice) && position.markPrice > 0) return position.markPrice;
  return null;
}

async function placeOrder(ctx, order) {
  ctx.state.counter += 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.counter}`;
  const request = { client_order_id: clientOrderId, asset_class: 'stock', type: 'market', time_in_force: 'day', ...order };
  const size = request.notional ? `$${request.notional}` : `${request.qty} sh`;
  if (dryRun) {
    log(`WOULD ${request.side.toUpperCase()} ${size} ${request.symbol} id=${clientOrderId}`);
    return;
  }
  saveState(ctx.state); // persist counter before sending so ids never repeat
  const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
    method: 'POST', body: JSON.stringify(request),
  });
  log(`${request.side.toUpperCase()} ${size} ${request.symbol} id=${clientOrderId} ` +
      `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'}`);
}

/** Trade each basket symbol toward weight*equity*scale. Returns orders placed. */
async function tradeToTarget(ctx, scale, { onlyBuys = false, band = 0 } = {}) {
  let placed = 0;
  for (const { symbol, weight } of BASKET) {
    const pos = ctx.positions.get(symbol) ?? { qty: 0, markPrice: null };
    const price = await resolvePrice(symbol, pos);
    if (price === null) { log(`no price for ${symbol}; skipping`); continue; }
    const target = ctx.equity * weight * ctx.grossScale * scale;
    const current = pos.qty * price;
    const delta = target - current;
    if (Math.abs(delta) < Math.max(MIN_ORDER_USD, band * ctx.equity)) continue;
    if (delta > 0) {
      await placeOrder(ctx, { symbol, side: 'buy', notional: delta.toFixed(2) });
      placed += 1;
    } else if (!onlyBuys && pos.qty > 0) {
      const sellQty = Math.min(pos.qty, Math.abs(delta) / price);
      if (sellQty * price < MIN_ORDER_USD && sellQty < pos.qty) continue;
      await placeOrder(ctx, { symbol, side: 'sell', qty: sellQty.toFixed(6) });
      placed += 1;
    }
  }
  return placed;
}

async function flatten(ctx, reason) {
  let placed = 0;
  for (const [symbol, pos] of ctx.positions) {
    if (pos.qty > 0) {
      log(`flatten (${reason}): sell ${pos.qty} ${symbol}`);
      await placeOrder(ctx, { symbol, side: 'sell', qty: Number(pos.qty).toFixed(6) });
      placed += 1;
    }
  }
  if (placed === 0) log(`flatten (${reason}): already flat`);
  return placed;
}

async function tick(ctx) {
  const et = etNow();
  const [account, posList] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  ctx.equity = Number(account.equity ?? 0);
  if (!Number.isFinite(ctx.equity) || ctx.equity <= 0) throw new Error('account equity unavailable');
  ctx.positions = new Map((posList.items ?? [])
    .filter((p) => Number(p.qty ?? 0) !== 0)
    .map((p) => [String(p.symbol), {
      qty: Number(p.qty ?? 0),
      markPrice: p.mark_price != null ? Number(p.mark_price) : null,
    }]));

  const inSession = SESSIONS.includes(et.date) && et.minutes >= 570 && et.minutes < 960; // 9:30-16:00 ET
  log(`ET ${et.date} ${String(Math.floor(et.minutes / 60)).padStart(2, '0')}:${String(et.minutes % 60).padStart(2, '0')} ` +
      `equity=$${ctx.equity.toFixed(2)} positions=${ctx.positions.size} inSession=${inSession}`);

  if (!inSession) {
    if (dryRun) {
      log('market closed; simulating first entry tranche (60% of target) for inspection:');
      await tradeToTarget(ctx, 0.6, { onlyBuys: true });
    } else {
      log('outside race sessions; no orders');
    }
    return;
  }

  if (ctx.state.dayStartEquity[et.date] == null) {
    ctx.state.dayStartEquity[et.date] = ctx.equity;
    saveState(ctx.state);
  }
  const dayPnlFrac = (ctx.equity - ctx.state.dayStartEquity[et.date]) / ctx.state.dayStartEquity[et.date];
  log(`day PnL ${(dayPnlFrac * 100).toFixed(3)}%`);

  if (et.date === FINAL_DAY && et.minutes >= 940) { // 15:40 ET
    if (!ctx.state.tranches.finalFlatten) {
      await flatten(ctx, 'final close');
      ctx.state.tranches.finalFlatten = et.date; saveState(ctx.state);
    } else {
      log('final flatten already sent; holding cash into the close');
    }
    return;
  }
  if (dayPnlFrac <= STOP_FLAT) {
    await flatten(ctx, `stop-flat day PnL ${(dayPnlFrac * 100).toFixed(2)}%`);
    ctx.state.stopped[et.date] = 'flat'; saveState(ctx.state);
    return;
  }
  if (ctx.state.stopped[et.date] === 'flat') { log('stopped out today; staying flat'); return; }
  if (dayPnlFrac <= STOP_CUT && ctx.state.stopped[et.date] !== 'cut') {
    log('stop-cut: halving exposure');
    await tradeToTarget(ctx, 0.5);
    ctx.state.stopped[et.date] = 'cut'; saveState(ctx.state);
    return;
  }
  if (ctx.state.stopped[et.date] === 'cut') { log('exposure cut today; holding reduced book'); return; }
  if (dayPnlFrac >= LOCK_GAIN && !ctx.state.locked[et.date]) {
    log('gain lock: trimming to 60% of target');
    await tradeToTarget(ctx, 0.6);
    ctx.state.locked[et.date] = true; saveState(ctx.state);
    return;
  }
  if (ctx.state.locked[et.date]) { log('gain locked today; holding trimmed book'); return; }

  const dayIndex = SESSIONS.indexOf(et.date);
  if (dayIndex === 0) {
    if (et.minutes >= 575 && !ctx.state.tranches.t1) {
      log('entry tranche 1 (60% of target)');
      await tradeToTarget(ctx, 0.6, { onlyBuys: true });
      ctx.state.tranches.t1 = et.date; saveState(ctx.state);
    } else if (et.minutes >= 780 && !ctx.state.tranches.t2) {
      log('entry tranche 2 (to 100% of target)');
      await tradeToTarget(ctx, 1.0, { onlyBuys: true });
      ctx.state.tranches.t2 = et.date; saveState(ctx.state);
    } else {
      log('entry day: waiting for next tranche window');
    }
  } else {
    const key = `rebal-${et.date}`;
    if (et.minutes >= 600 && !ctx.state.tranches[key]) {
      log('daily rebalance to target weights');
      const placed = await tradeToTarget(ctx, 1.0, { band: REBALANCE_BAND });
      log(`rebalance orders: ${placed}`);
      ctx.state.tranches[key] = et.date; saveState(ctx.state);
    } else {
      log('holding; rebalance already done or before 10:00 ET');
    }
  }
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('Missing CT_API_KEY');
  if (!commit8 || !/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const grossTarget = Number(process.env.GROSS_TARGET ?? '0.50');
  const basketSum = BASKET.reduce((a, b) => a + b.weight, 0);
  const ctx = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey, commit8,
    grossScale: grossTarget / basketSum,
    state: loadState(),
    equity: 0, positions: new Map(),
  };
  log(`Northstar Quality Momentum: gross target ${(grossTarget * 100).toFixed(0)}% across ${BASKET.length} symbols, ` +
      `counter at ${ctx.state.counter}, state ${stateFile}`);
  const once = process.argv.includes('--once') || process.env.ONCE === '1';
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '120'));
  for (;;) {
    try { await tick(ctx); } catch (err) { console.error(`[${new Date().toISOString()}] tick error: ${err.message}`); }
    if (once) break;
    const et = etNow();
    if (et.date > FINAL_DAY) { log('race window over; exiting'); break; }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
