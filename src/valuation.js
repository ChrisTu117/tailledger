// What was a trade worth, and how sure are we?
//
// A swap has two sides. Each side has a USD price, and amount x price should
// give the same value on both sides (less fees and slippage, normally well
// under 2%). With long-tail tokens it often does not: one side is a thinly
// traded token whose "price" is stale, from another pool, or simply wrong.
// A tax report that picks the wrong side inherits that error.
//
// TailLedger values every trade from its more reliable side (stablecoin, then
// SOL, then a token CoinGecko lists with real liquidity) and flags trades
// whose two sides disagree, so the user can see which numbers to trust.

import { WSOL_MINT } from './solana.js';

export const STABLES = new Map([
  ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC'],
  ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'USDT'],
  ['2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', 'PYUSD'],
]);

export const THRESHOLDS = {
  legGapOk: 2,      // % difference between the two sides that fees and slippage explain
  legGapWrong: 10,  // above this, at least one side's price is wrong
  candleOk: 2,      // % outside the minute candle's low-high range
  candleWrong: 10,
};

export function sideRank(mint, listed = new Set()) {
  if (STABLES.has(mint)) return 3;
  if (mint === WSOL_MINT) return 2;
  if (listed.has(mint)) return 1;
  return 0;
}

// raw: one item of CoinGecko's /onchain/networks/solana/wallets/{address}/trades
export function normalizeCgTrade(raw, symbols = new Map()) {
  const a = raw.attributes || raw;
  const num = (x) => (x == null || x === '' ? null : Number(x));
  return {
    id: raw.id,
    txHash: a.tx_hash,
    time: Date.parse(a.block_timestamp),
    block: a.block_number,
    pool: a.pool_address,
    dex: a.pool_dex,
    kind: a.kind,
    sold: { mint: a.from_token_address, symbol: symbols.get(a.from_token_address) || null, amount: num(a.from_token_amount), priceUsd: num(a.price_from_in_usd) },
    bought: { mint: a.to_token_address, symbol: symbols.get(a.to_token_address) || null, amount: num(a.to_token_amount), priceUsd: num(a.price_to_in_usd) },
    anomalous: a.is_anomalous === true || a.anomalous === true,
  };
}

// Value in USD from each side, and which one we trust.
export function valueTrade(t, { listed = new Set() } = {}) {
  const v = (s) => (s.amount != null && s.priceUsd != null ? s.amount * s.priceUsd : null);
  const soldUsd = v(t.sold);
  const boughtUsd = v(t.bought);
  const rs = sideRank(t.sold.mint, listed);
  const rb = sideRank(t.bought.mint, listed);
  let valueUsd, basis;
  if (soldUsd == null && boughtUsd == null) { valueUsd = null; basis = 'none'; }
  else if (soldUsd == null) { valueUsd = boughtUsd; basis = 'bought'; }
  else if (boughtUsd == null) { valueUsd = soldUsd; basis = 'sold'; }
  else if (rs > rb) { valueUsd = soldUsd; basis = 'sold'; }
  else if (rb > rs) { valueUsd = boughtUsd; basis = 'bought'; }
  else { valueUsd = (soldUsd + boughtUsd) / 2; basis = 'average'; }
  const legGapPct = soldUsd && boughtUsd ? (Math.abs(soldUsd - boughtUsd) / Math.max(soldUsd, boughtUsd)) * 100 : null;
  // The long-tail side is the one we did not value from; its implied price is
  // what the trade says it was really worth.
  const tail = basis === 'sold' ? 'bought' : basis === 'bought' ? 'sold' : null;
  const impliedTailPriceUsd = tail && valueUsd != null && t[tail].amount ? valueUsd / t[tail].amount : null;
  return { soldUsd, boughtUsd, valueUsd, basis, legGapPct, tail, impliedTailPriceUsd, bothTail: Math.max(rs, rb) === 0 };
}

// Compare a price with a candle. Returns % outside [low, high] (0 if inside).
export function candleDeviationPct(price, candle) {
  if (price == null || !candle) return null;
  const { low, high } = candle;
  if (price < low) return ((low - price) / low) * 100;
  if (price > high) return ((price - high) / high) * 100;
  return 0;
}

// One label per trade, worst problem wins.
export function confidence({ legGapPct, candleDevPct, chain, anomalous, bothTail, valueUsd }) {
  const reasons = [];
  let level = 3; // 3 verified, 2 ok, 1 check, 0 wrong
  const worse = (l, why) => { reasons.push(why); level = Math.min(level, l); };
  if (valueUsd == null) worse(0, 'no price for either side');
  if (anomalous) worse(0, 'CoinGecko flags this trade as anomalous');
  if (chain === 'mismatch') worse(0, 'amounts on chain differ from the trade record');
  if (legGapPct != null) {
    if (legGapPct > THRESHOLDS.legGapWrong) worse(0, `the two sides differ by ${legGapPct.toFixed(1)}%`);
    else if (legGapPct > THRESHOLDS.legGapOk) worse(1, `the two sides differ by ${legGapPct.toFixed(1)}%`);
  }
  if (candleDevPct != null) {
    if (candleDevPct > THRESHOLDS.candleWrong) worse(0, `price is ${candleDevPct.toFixed(1)}% outside that minute's market range`);
    else if (candleDevPct > THRESHOLDS.candleOk) worse(1, `price is ${candleDevPct.toFixed(1)}% outside that minute's market range`);
  }
  if (bothTail) worse(1, 'neither side is a stablecoin, SOL or a listed token');
  // Amounts reconcile on chain once fees (in SOL or the token) or a route hop
  // the records leave out are accounted for: a note, not a downgrade.
  if (chain === 'close') reasons.push('matches on chain after tips, platform fees or a hop through another token');
  const chainOk = chain === 'match' || chain === 'close';
  if (!chainOk && level === 3) level = 2; // fine, but not checked on chain
  const label = ['wrong price', 'check', 'ok', 'verified'][level];
  return { level, label, reasons };
}
