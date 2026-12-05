// Check trade records against the Solana transaction they came from.
//
// A route through two pools shows up as two trades in one transaction, with
// an intermediate token that comes in and goes straight out. So the check is
// per transaction: add up what the records say the wallet gave and got, per
// token, and compare with the wallet's actual net flows (walletFlows).

import { WSOL_MINT, SOL_DECIMALS, toUnits } from './solana.js';

// SOL may differ from the trade record by what the wallet paid around the
// swap: priority tips and trading-bot platform fees (often 1%, sometimes
// more). Those always leave the wallet worse off than the record says, so
// that direction gets a wider allowance than the other.
export const SOL_TOLERANCE = { feePct: 5, otherPct: 1, absSol: 0.01 };
// Some bots take their fee in the token bought: the wallet receives a little
// less than the pool sent. Up to this much, against the wallet, is a fee.
export const TOKEN_FEE_PCT = 1;

export function expectedFlows(trades) {
  const m = new Map();
  const add = (mint, x) => m.set(mint, (m.get(mint) || 0) + x);
  for (const t of trades) { add(t.sold.mint, -t.sold.amount); add(t.bought.mint, t.bought.amount); }
  for (const [k, v] of m) if (Math.abs(v) < 1e-12) m.delete(k);
  return m;
}

// `prices` (mint -> USD) is optional. With it, a transaction whose rows
// differ can still reconcile: when CoinGecko's records leave out one hop of a
// route (say USDC -> SOL), the wallet holds a different token than the records
// say, but the USD value of the differences nets out. Such a transaction is
// "close" with `route: true`, as long as the net is within the fee band.
export function compareFlows(expected, flows, prices = null) {
  const rows = [];
  let status = 'match';
  const worse = (s) => { if (s === 'mismatch' || (s === 'close' && status === 'match')) status = s; };
  const actual = new Map([...flows.tokens].map(([mint, t]) => [mint, toUnits(t.raw, t.decimals)]));
  const sol = toUnits(flows.sol, SOL_DECIMALS);
  const mints = new Set([...expected.keys(), ...actual.keys()]);
  for (const mint of mints) {
    const want = expected.get(mint) || 0;
    if (mint === WSOL_MINT) {
      const d = sol - want; // < 0: the wallet ended up with less SOL than the record says
      const pct = d < 0 ? SOL_TOLERANCE.feePct : SOL_TOLERANCE.otherPct;
      const s = Math.abs(d) <= 1e-9 * Math.max(1, Math.abs(want)) ? 'match'
        : Math.abs(d) <= Math.max(SOL_TOLERANCE.absSol, (Math.abs(want) * pct) / 100) ? 'close' : 'mismatch';
      rows.push({ mint, expected: want, actual: sol, status: s });
      worse(s);
      continue;
    }
    const got = actual.get(mint) || 0;
    const d = got - want;
    const s = Math.abs(d) <= 1e-9 * Math.max(1, Math.abs(want)) ? 'match'
      : d < 0 && want > 0 && -d <= (want * TOKEN_FEE_PCT) / 100 ? 'close' : 'mismatch';
    rows.push({ mint, expected: want, actual: got, status: s });
    worse(s);
  }
  // SOL moved but no trade mentions SOL: only the fee-like remainder, fine if small.
  if (!expected.has(WSOL_MINT) && !actual.has(WSOL_MINT) && Math.abs(sol) > SOL_TOLERANCE.absSol && !rows.some((r) => r.mint === WSOL_MINT)) {
    rows.push({ mint: WSOL_MINT, expected: 0, actual: sol, status: 'close' });
    worse('close');
  }
  let route = false;
  if (status === 'mismatch' && prices && !flows.failed) {
    const priced = rows.every((r) => r.status === 'match' || prices.get(r.mint) > 0);
    if (priced) {
      const net = rows.reduce((x, r) => x + (r.actual - r.expected) * (prices.get(r.mint) || 0), 0);
      const size = rows.reduce((x, r) => x + Math.abs(r.expected) * (prices.get(r.mint) || 0), 0) / 2;
      if (size > 0 && net >= -(size * SOL_TOLERANCE.feePct) / 100 && net <= (size * SOL_TOLERANCE.otherPct) / 100) { status = 'close'; route = true; }
    }
  }
  if (flows.failed) status = 'mismatch';
  return { status, rows, route, netUsd: route ? rows.reduce((x, r) => x + (r.actual - r.expected) * (prices.get(r.mint) || 0), 0) : undefined };
}
