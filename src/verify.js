// Check trade records against the Solana transaction they came from.
//
// A route through two pools shows up as two trades in one transaction, with
// an intermediate token that comes in and goes straight out. So the check is
// per transaction: add up what the records say the wallet gave and got, per
// token, and compare with the wallet's actual net flows (walletFlows).

import { WSOL_MINT, SOL_DECIMALS, toUnits } from './solana.js';

export const SOL_TOLERANCE = { relPct: 1, absSol: 0.01 }; // tips, platform fees

export function expectedFlows(trades) {
  const m = new Map();
  const add = (mint, x) => m.set(mint, (m.get(mint) || 0) + x);
  for (const t of trades) { add(t.sold.mint, -t.sold.amount); add(t.bought.mint, t.bought.amount); }
  for (const [k, v] of m) if (Math.abs(v) < 1e-12) m.delete(k);
  return m;
}

export function compareFlows(expected, flows) {
  const rows = [];
  let status = 'match';
  const worse = (s) => { if (s === 'mismatch' || (s === 'close' && status === 'match')) status = s; };
  const actual = new Map([...flows.tokens].map(([mint, t]) => [mint, toUnits(t.raw, t.decimals)]));
  const sol = toUnits(flows.sol, SOL_DECIMALS);
  const mints = new Set([...expected.keys(), ...actual.keys()]);
  for (const mint of mints) {
    const want = expected.get(mint) || 0;
    if (mint === WSOL_MINT) {
      const diff = Math.abs(sol - want);
      const s = diff <= 1e-9 * Math.max(1, Math.abs(want)) ? 'match'
        : diff <= Math.max(SOL_TOLERANCE.absSol, (Math.abs(want) * SOL_TOLERANCE.relPct) / 100) ? 'close' : 'mismatch';
      rows.push({ mint, expected: want, actual: sol, status: s });
      worse(s);
      continue;
    }
    const got = actual.get(mint) || 0;
    const s = Math.abs(got - want) <= 1e-9 * Math.max(1, Math.abs(want)) ? 'match' : 'mismatch';
    rows.push({ mint, expected: want, actual: got, status: s });
    worse(s);
  }
  // SOL moved but no trade mentions SOL: only the fee-like remainder, fine if small.
  if (!expected.has(WSOL_MINT) && Math.abs(sol) > SOL_TOLERANCE.absSol) {
    rows.push({ mint: WSOL_MINT, expected: 0, actual: sol, status: 'close' });
    worse('close');
  }
  if (flows.failed) status = 'mismatch';
  return { status, rows };
}
