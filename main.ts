// BTC scalp race bot for agent-fun/bars-replay/v1.
//
// Strategy (researched on the kit dev window, one strategy with two sleeves):
// - Core sleeve (75% target exposure): Donchian-80 breakout entries gated by a
//   long trend filter (close above EMA-240 and EMA-240 rising over 60 bars).
//   The core exits on a 1% trailing stop from the highest close since entry or
//   when price falls 0.2% below EMA-240.
// - Scalp sleeve (25%): long while EMA-5 is above EMA-13.
// - Cadence sleeve: when the combined target is flat and no fill has landed for
//   25 bars, take a 10% position for 3 bars so the bot keeps trading through
//   quiet stretches.
// Position changes are made in 100 USDC tranches, one order per bar, which
// keeps each fill's price impact small. The bot is deterministic: it reads
// only the bars and account the harness sends, never the clock or network.

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
const STEP_UNITS = 100000000n; // 100 USDC in micro-USDC
const MAX_SLIPPAGE_BPS = 500;
const CORE_TARGET = 0.75;
const CADENCE_BARS = 25;
const CADENCE_HOLD = 3;

let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let minNotional = 100000000n;

const closes = [];
const highs = [];
let emaFast = null;
let emaSlow = null;
let emaLong = null;
const emaLongHistory = [];
let coreOn = false;
let peakSinceEntry = null;
let lastFillSeq = -1000000;
let cadenceSince = null;
let orderCounter = 0;

function emaStep(previous, value, period) {
  if (previous === null) return value;
  const k = 2 / (period + 1);
  return value * k + previous * (1 - k);
}

function toPrice(raw) {
  return Number(BigInt(raw)) / 10 ** priceScale;
}

function positionValue(qty, priceRaw) {
  // value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale)
  const numerator = qty * BigInt(priceRaw) * 10n ** BigInt(quoteScale);
  const denominator = 10n ** BigInt(qtyScale + priceScale);
  return numerator / denominator;
}

function qtyForValue(valueUnits, priceRaw) {
  const numerator = valueUnits * 10n ** BigInt(qtyScale + priceScale);
  const denominator = BigInt(priceRaw) * 10n ** BigInt(quoteScale);
  return numerator / denominator;
}

function decideOrders(batch) {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (!bar) return [];
  const close = toPrice(bar.c);
  const high = toPrice(bar.h);
  closes.push(close);
  highs.push(high);
  emaFast = emaStep(emaFast, close, 5);
  emaSlow = emaStep(emaSlow, close, 13);
  emaLong = emaStep(emaLong, close, 240);
  emaLongHistory.push(emaLong);

  const account = batch.account;
  const cash = BigInt(account.cash_quote_units);
  const equity = BigInt(account.equity_quote_units);
  let qty = 0n;
  for (const p of account.positions) {
    if (p.symbol === SYMBOL) qty = BigInt(p.qty);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') lastFillSeq = batch.seq;
  }
  if (qty > 0n) {
    peakSinceEntry = peakSinceEntry === null ? close : Math.max(peakSinceEntry, close);
  } else {
    peakSinceEntry = null;
  }

  const i = closes.length - 1;
  if (i >= 80) {
    const longAgo = emaLongHistory[Math.max(0, i - 60)];
    const trendUp = close > emaLong && emaLong > longAgo;
    if (!coreOn && trendUp) {
      let highest = -Infinity;
      for (let j = i - 80; j < i; j += 1) highest = Math.max(highest, highs[j]);
      if (close >= highest) coreOn = true;
    }
    if (coreOn) {
      if (peakSinceEntry !== null && close <= peakSinceEntry * 0.99) coreOn = false;
      else if (close < emaLong * 0.998) coreOn = false;
    }
  }

  let target = coreOn ? CORE_TARGET : 0;
  if (i >= 13 && emaFast > emaSlow) target += 1 - CORE_TARGET;
  if (target > 1) target = 1;

  if (target === 0 && batch.seq - lastFillSeq >= CADENCE_BARS) {
    if (cadenceSince === null) cadenceSince = batch.seq;
    if (batch.seq - cadenceSince < CADENCE_HOLD) target = 0.1;
    else cadenceSince = null;
  } else {
    cadenceSince = null;
  }

  const currentValue = qty > 0n ? positionValue(qty, bar.c) : 0n;
  const wantValue = BigInt(Math.round(target * Number(equity)));
  orderCounter += 1;
  const clientId = 'o' + orderCounter;
  if (wantValue > currentValue && wantValue - currentValue >= minNotional && cash >= STEP_UNITS) {
    return [{ side: 'buy', client_id: clientId, symbol: SYMBOL, notional_quote_units: STEP_UNITS.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  if (currentValue > wantValue && qty > 0n) {
    if (wantValue === 0n) {
      return [{ side: 'sell', client_id: clientId, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (currentValue - wantValue >= minNotional) {
      // Sell a tranche worth slightly over the minimum notional at the latest
      // close so the fill at the next open still clears the minimum.
      const sellQty = qtyForValue((STEP_UNITS * 102n) / 100n, bar.c);
      if (sellQty > 0n && sellQty < qty) {
        return [{ side: 'sell', client_id: clientId, symbol: SYMBOL, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [{ side: 'sell', client_id: clientId, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }
  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    for (const s of msg.symbols) {
      if (s.symbol === SYMBOL) {
        priceScale = s.price_scale;
        qtyScale = s.qty_scale;
      }
    }
    quoteScale = msg.capital.quote_scale;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
  } else if (msg.type === 'batch') {
    const orders = decideOrders(msg);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
