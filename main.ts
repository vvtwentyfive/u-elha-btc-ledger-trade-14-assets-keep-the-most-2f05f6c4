// BTC Ledger bot: multi-candle trend-following with drawdown control.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line, exactly one
// JSON decision per line, answered before the next line is read. Prices are
// integer pBTC strings (10^-12 BTC per whole unit). All math is BigInt; there is
// no import, no network, no clock and no randomness, so two runs on the same
// input produce byte-identical action logs.
//
// Strategy in one paragraph: follow a confirmed multi-candle uptrend per asset
// (3-candle average above the 9-candle average, positive 6-candle and 3-candle
// returns), size the buy by trend strength (20/35/50% of total holdings), exit
// everything on trend reversal, and cap losses with a per-asset trailing stop
// (4% below the peak close since entry) plus a hard stop (8% below the fill).
// The score is final BTC times (1 - worst drawdown), so drawdown control is
// worth as much as the gains. See STRATEGY.md for the full reasoning.
//
// Fill model (mirrors the replay): an order decided on a candle fills at the
// open of that asset's next candle, i.e. when the next line for the asset has
// t exactly 15 minutes later. A later line means the order was rejected
// (no_candle) and nothing changed; an order on the last step never fills.
// Fee is 0.3% per trade, applied to the traded value at fill.

const STEP_MS = 15 * 60_000;
const FEE_NUM = 997n; // keep 99.7% of traded value after the 0.3% fee
const FEE_DEN = 1000n;
const SCALE = 1_000_000_000_000n; // units are tracked scaled by 1e12
const START_BTC = 1_000_000_000_000n; // 1 BTC in pBTC

// Signal thresholds (basis points of the asset's own close history).
const ENTRY_RET6_MIN_BPS = 150n; // 6-candle return must clear +1.5%
const STRONG_RET6_BPS = 300n; // > +3.0% -> 35% sizing
const VERY_STRONG_RET6_BPS = 600n; // > +6.0% -> 50% sizing
const EXIT_RET6_BPS = -100n; // 6-candle return below -1% -> trend gone
const EXIT_RET3_BPS = -200n; // 3-candle return below -2% -> fast exit
const TRAIL_STOP_NUM = 96n; // sell when close < 96% of peak close since entry
const HARD_STOP_NUM = 92n; // sell when close < 92% of fill price
const STOP_COOLDOWN = 4; // candles to wait before re-buying after a stop-out

const HOLD = { action: 'hold' } as const;

interface Pending {
  side: 'buy' | 'sell';
  pct: number;
  t: number;
  spend: bigint; // pBTC reserved for a buy (0 for a sell)
}

interface AssetState {
  closes: bigint[]; // last closes, oldest first, at most 12 kept
  lastClose: bigint;
  lastT: number;
  candleIdx: number;
  pending: Pending | null;
  units: bigint; // scaled units held (units * 1e12)
  entryPrice: bigint; // fill open of the current position (0 when flat)
  peakClose: bigint; // highest close since entry (0 when flat)
  cooldownUntil: number; // buy blocked while candleIdx < this
}

const assets = new Map<string, AssetState>();
let btc = START_BTC; // free BTC balance in pBTC
let peakE = START_BTC; // highest portfolio value seen (pBTC), for the brake below

function assetState(asset: string): AssetState {
  let a = assets.get(asset);
  if (a === undefined) {
    a = {
      closes: [],
      lastClose: 0n,
      lastT: 0,
      candleIdx: 0,
      pending: null,
      units: 0n,
      entryPrice: 0n,
      peakClose: 0n,
      cooldownUntil: 0,
    };
    assets.set(asset, a);
  }
  return a;
}

/** pBTC reserved by buy orders that are still pending a fill. */
function reservedSpend(): bigint {
  let r = 0n;
  for (const a of assets.values()) {
    if (a.pending !== null && a.pending.side === 'buy') r += a.pending.spend;
  }
  return r;
}

/** Current portfolio value in pBTC, valuing each position at its last close. */
function portfolioValue(): bigint {
  let v = btc;
  for (const a of assets.values()) {
    if (a.units > 0n && a.lastClose > 0n) v += (a.units * a.lastClose) / SCALE;
  }
  return v;
}

/** Sum of the last n closes of an asset (n <= closes.length). */
function sumLast(a: AssetState, n: number): bigint {
  let s = 0n;
  for (let i = a.closes.length - n; i < a.closes.length; i++) s += a.closes[i];
  return s;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const ts = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  const a = assetState(asset as string);

  // --- Settle the order decided on this asset's previous line. It fills at
  // this candle's open only when this is the very next 15-minute step.
  if (a.pending !== null) {
    const p = a.pending;
    a.pending = null;
    if (ts === p.t + STEP_MS && o > 0n) {
      if (p.side === 'buy') {
        // Spend was reserved; the fee comes off the units received.
        const net = (p.spend * FEE_NUM) / FEE_DEN;
        const bought = (net * SCALE) / o;
        if (bought > 0n && btc >= p.spend) {
          btc -= p.spend;
          a.units += bought;
          a.entryPrice = o;
          a.peakClose = o;
        }
      } else {
        const sold = (a.units * BigInt(p.pct)) / 100n;
        if (sold > 0n) {
          const proceeds = ((sold * o) / SCALE) * FEE_NUM / FEE_DEN;
          btc += proceeds;
          a.units -= sold;
          if (a.units === 0n) {
            a.entryPrice = 0n;
            a.peakClose = 0n;
          }
        }
      }
    }
    // Otherwise the order was rejected (no_candle): nothing changes.
  }

  // --- Record this candle.
  a.closes.push(k);
  if (a.closes.length > 12) a.closes.shift();
  a.lastClose = k;
  a.lastT = ts;
  a.candleIdx += 1;
  const held = a.units > 0n;

  // --- Exits (only when holding this asset).
  if (held) {
    // Portfolio brake: the score multiplies final BTC by (1 - worst
    // drawdown), so a deep portfolio drawdown is scored twice — once in F
    // and once in the multiplier. If the whole book is 5% under its peak,
    // exit this position now instead of waiting for its own signal.
    const totalNow = portfolioValue();
    if (totalNow > peakE) peakE = totalNow;
    if (totalNow < (peakE * 95n) / 100n) {
      a.pending = { side: 'sell', pct: 100, t: ts, spend: 0n };
      a.cooldownUntil = a.candleIdx + STOP_COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    // Trailing stop: close fell 4% below the best close since entry.
    if (a.peakClose > 0n && k < (a.peakClose * TRAIL_STOP_NUM) / 100n) {
      a.pending = { side: 'sell', pct: 100, t: ts, spend: 0n };
      a.cooldownUntil = a.candleIdx + STOP_COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    // Hard stop: close fell 8% below the fill price.
    if (a.entryPrice > 0n && k < (a.entryPrice * HARD_STOP_NUM) / 100n) {
      a.pending = { side: 'sell', pct: 100, t: ts, spend: 0n };
      a.cooldownUntil = a.candleIdx + STOP_COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    // Trend reversal: needs enough history for both averages.
    if (a.closes.length >= 9) {
      const sum3 = sumLast(a, 3);
      const sum9 = sumLast(a, 9);
      // SMA3 < SMA9  <=>  sum3/3 < sum9/9  <=>  sum3*3 < sum9.
      const c6 = a.closes[a.closes.length - 7];
      const c3 = a.closes[a.closes.length - 4];
      const ret6 = ((k - c6) * 10000n) / c6;
      const ret3 = ((k - c3) * 10000n) / c3;
      if (sum3 * 3n < sum9 || ret6 < EXIT_RET6_BPS || ret3 < EXIT_RET3_BPS) {
        a.pending = { side: 'sell', pct: 100, t: ts, spend: 0n };
        return { action: 'sell', pct: 100 };
      }
    }
    if (k > a.peakClose) a.peakClose = k;
    return HOLD;
  }

  // --- Entries (only when flat in this asset).
  if (a.candleIdx < a.cooldownUntil) return HOLD;
  if (a.closes.length < 9) return HOLD;
  const sum3 = sumLast(a, 3);
  const sum9 = sumLast(a, 9);
  const c6 = a.closes[a.closes.length - 7];
  const c3 = a.closes[a.closes.length - 4];
  const ret6 = ((k - c6) * 10000n) / c6;
  const ret3 = ((k - c3) * 10000n) / c3;
  // Confirmed uptrend on several candles: short average above long average,
  // positive multi-candle returns, and this candle itself closed up.
  if (!(sum3 * 3n > sum9 && ret6 > ENTRY_RET6_MIN_BPS && ret3 > 0n && k > o)) {
    return HOLD;
  }
  // Tiered sizing by trend strength.
  let pct = 20;
  if (ret6 > VERY_STRONG_RET6_BPS) pct = 50;
  else if (ret6 > STRONG_RET6_BPS) pct = 35;
  // Never send an order the replay must reject: spend may not exceed the free
  // balance minus what pending buys already reserved. Shrink the order first;
  // below the 20% minimum, skip it entirely.
  const total = portfolioValue();
  let spend = (total * BigInt(pct)) / 100n;
  const available = btc - reservedSpend();
  if (spend > available) {
    if (available <= 0n || total <= 0n) return HOLD;
    pct = Number((available * 100n) / total);
    if (pct < 20) return HOLD;
    spend = (total * BigInt(pct)) / 100n;
  }
  if (spend <= 0n) return HOLD;
  a.pending = { side: 'buy', pct, t: ts, spend };
  return { action: 'buy', pct };
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
