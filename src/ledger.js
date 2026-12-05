// FIFO cost basis in the user's currency.
//
// Every trade is a swap: the wallet gives up `sold` and receives `bought`.
// For tax purposes that is a disposal of `sold` (proceeds = what the trade was
// worth) and an acquisition of `bought` (cost = the same value). The value of a
// trade comes from whichever side has the more reliable price (see
// valuation.js); both legs use that one number so value is never created or
// lost inside the ledger.
//
// Tokens the wallet sells without having bought them in the period we know
// about (received by transfer, airdropped, or bought before the window) have
// no known cost. They are never silently given a cost of zero: the sold
// amount and its proceeds are reported as "unknown cost" and kept out of the
// realized gain.

const EPS = 1e-12;

export function runFifo(trades, { method = 'fifo' } = {}) {
  if (method !== 'fifo') throw new Error(`unsupported method ${method}`);
  const lots = new Map(); // mint -> [{ amount, unitCost, time, tradeId }]
  const disposals = [];
  const sorted = [...trades].sort((a, b) => a.time - b.time || String(a.id).localeCompare(String(b.id)));

  for (const t of sorted) {
    if (t.excluded) continue;
    const value = t.value; // in the report currency
    if (value == null || !Number.isFinite(value)) continue;

    // 1. Dispose of the sold token.
    const s = t.sold;
    let remaining = s.amount;
    const queue = lots.get(s.mint) || [];
    const matched = [];
    while (remaining > EPS * Math.max(1, s.amount) && queue.length) {
      const lot = queue[0];
      const take = Math.min(lot.amount, remaining);
      matched.push({ fromTrade: lot.tradeId, acquiredAt: lot.time, amount: take, cost: take * lot.unitCost });
      lot.amount -= take;
      remaining -= take;
      if (lot.amount <= EPS * Math.max(1, take)) queue.shift();
    }
    const matchedAmount = s.amount - Math.max(0, remaining);
    const unitProceeds = value / s.amount;
    const cost = matched.reduce((x, m) => x + m.cost, 0);
    const proceeds = matchedAmount * unitProceeds;
    const unknownAmount = remaining > EPS * Math.max(1, s.amount) ? remaining : 0;
    disposals.push({
      tradeId: t.id,
      time: t.time,
      mint: s.mint,
      symbol: s.symbol,
      amount: s.amount,
      proceeds,
      cost,
      gain: proceeds - cost,
      lots: matched,
      unknownCostAmount: unknownAmount,
      unknownCostProceeds: unknownAmount * unitProceeds,
    });

    // 2. Acquire the bought token.
    const b = t.bought;
    if (b.amount > 0) {
      const q = lots.get(b.mint) || [];
      q.push({ amount: b.amount, unitCost: value / b.amount, time: t.time, tradeId: t.id });
      lots.set(b.mint, q);
    }
  }

  const open = [];
  for (const [mint, q] of lots) {
    const amount = q.reduce((x, l) => x + l.amount, 0);
    if (amount <= EPS) continue;
    open.push({ mint, amount, cost: q.reduce((x, l) => x + l.amount * l.unitCost, 0), lots: q.map((l) => ({ ...l })) });
  }
  return { disposals, open, totals: totals(disposals) };
}

export function totals(disposals) {
  const out = { proceeds: 0, cost: 0, gain: 0, gains: 0, losses: 0, unknownCostProceeds: 0, disposals: disposals.length };
  for (const d of disposals) {
    out.proceeds += d.proceeds; out.cost += d.cost; out.gain += d.gain;
    if (d.gain >= 0) out.gains += d.gain; else out.losses += d.gain;
    out.unknownCostProceeds += d.unknownCostProceeds;
  }
  return out;
}

// Realized gain per token, largest absolute first: "where did the result come
// from".
export function byToken(disposals) {
  const m = new Map();
  for (const d of disposals) {
    const x = m.get(d.mint) || { mint: d.mint, symbol: d.symbol, proceeds: 0, cost: 0, gain: 0, sells: 0, unknownCostProceeds: 0 };
    x.proceeds += d.proceeds; x.cost += d.cost; x.gain += d.gain; x.sells++;
    x.unknownCostProceeds += d.unknownCostProceeds;
    m.set(d.mint, x);
  }
  return [...m.values()].sort((a, b) => Math.abs(b.gain) - Math.abs(a.gain));
}
