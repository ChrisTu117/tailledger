// CSV exports. Every row carries the transaction signature so it can be looked
// up on any Solana explorer.
const esc = (v) => {
  if (v == null) return '';
  const s = typeof v === 'number' ? (Number.isFinite(v) ? String(+v.toPrecision(12)) : '') : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const line = (cells) => cells.map(esc).join(',');
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');

export function disposalsCsv(report) {
  const cur = report.currency.toUpperCase();
  const tx = new Map(report.trades.map((t) => [t.id, t]));
  const rows = [line(['date_utc', 'token', 'mint', 'amount_sold', `proceeds_${cur}`, `cost_${cur}`, `gain_${cur}`, 'amount_without_known_cost', `proceeds_without_known_cost_${cur}`, 'price_confidence', 'why', 'tx_signature'])];
  for (const d of report.disposals) {
    const t = tx.get(d.tradeId) || {};
    rows.push(line([iso(d.time), d.symbol || '', d.mint, d.amount, d.proceeds, d.cost, d.gain, d.unknownCostAmount, d.unknownCostProceeds, t.conf?.label, (t.conf?.reasons || []).join('; '), t.txHash]));
  }
  return rows.join('\n') + '\n';
}

export function tradesCsv(report) {
  const cur = report.currency.toUpperCase();
  const rows = [line(['date_utc', 'sold_token', 'sold_mint', 'sold_amount', 'sold_value_usd', 'bought_token', 'bought_mint', 'bought_amount', 'bought_value_usd', 'valued_from', 'value_usd', `usd_to_${cur}`, `value_${cur}`, 'sides_differ_pct', 'outside_minute_range_pct', 'day_close_vs_trade_pct', 'onchain_check', 'price_confidence', 'why', 'dex', 'pool', 'tx_signature'])];
  for (const t of report.trades) {
    rows.push(line([iso(t.time), t.sold.symbol, t.sold.mint, t.sold.amount, t.soldUsd, t.bought.symbol, t.bought.mint, t.bought.amount, t.boughtUsd, t.basis, t.valueUsd, t.fx, t.value, t.legGapPct, t.candleDevPct, t.dailyGapPct, t.chain?.status || 'not checked', t.conf?.label, (t.conf?.reasons || []).join('; '), t.dex, t.pool, t.txHash]));
  }
  return rows.join('\n') + '\n';
}
