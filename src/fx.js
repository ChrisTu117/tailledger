// USD -> report currency at the time of each trade.
//
// CoinGecko prices bitcoin in every currency it supports, at the same
// timestamps. bitcoin_in_X / bitcoin_in_USD is therefore CoinGecko's own
// USD->X rate for that hour, which keeps every number in a report on one
// consistent source. (npm run verify compares the result with ECB reference
// rates.)
import { cg } from './coingecko.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// market_chart/range returns hourly points for windows up to 90 days.
const WINDOW = 89 * DAY;

export const CURRENCIES = ['usd', 'eur', 'gbp', 'cny', 'jpy', 'krw', 'inr', 'aud', 'cad', 'chf', 'sgd', 'hkd', 'brl', 'try', 'idr', 'php', 'vnd', 'ngn'];

export async function fxSeries(currency, fromMs, toMs, { cgFn = cg } = {}) {
  currency = currency.toLowerCase();
  if (currency === 'usd') return { currency, rateAt: () => 1, points: 0 };
  const usd = [];
  const fiat = [];
  for (let a = fromMs - 2 * HOUR; a < toMs + 2 * HOUR; a += WINDOW) {
    const b = Math.min(a + WINDOW, toMs + 2 * HOUR);
    const q = (c) => `/coins/bitcoin/market_chart/range?vs_currency=${c}&from=${Math.floor(a / 1000)}&to=${Math.ceil(b / 1000)}`;
    const [u, f] = await Promise.all([cgFn(q('usd'), { ttlMs: DAY }), cgFn(q(currency), { ttlMs: DAY })]);
    usd.push(...u.prices); fiat.push(...f.prices);
  }
  const byTime = new Map(usd.map(([t, p]) => [t, p]));
  const pts = [];
  for (const [t, p] of fiat) { const u = byTime.get(t); if (u) pts.push([t, p / u]); }
  pts.sort((x, y) => x[0] - y[0]);
  if (!pts.length) throw new Error(`no ${currency.toUpperCase()} rates from CoinGecko for this period`);
  return { currency, points: pts.length, rateAt: (ms) => nearest(pts, ms) };
}

export function nearest(pts, ms) {
  let lo = 0, hi = pts.length - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid][0] < ms) lo = mid + 1; else hi = mid; }
  const a = pts[Math.max(0, lo - 1)], b = pts[lo];
  return Math.abs(a[0] - ms) <= Math.abs(b[0] - ms) ? a[1] : b[1];
}
