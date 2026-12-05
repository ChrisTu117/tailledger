import test from 'node:test';
import assert from 'node:assert/strict';
import { runFifo, byToken } from '../src/ledger.js';

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);

// Worked by hand (values in the report currency):
//  T1 sell 1 SOL   -> buy 100 BONK, worth 50   BONK lot 100 @ 0.50
//  T2 sell 1 SOL   -> buy  50 BONK, worth 40   BONK lot  50 @ 0.80
//  T3 sell 120 BONK -> buy 2 SOL,   worth 96   uses 100 @ 0.50 + 20 @ 0.80 = 66, gain 30
//  T4 sell 40 BONK  -> buy 0.5 SOL, worth 10   only 30 BONK left (30 @ 0.80 = 24),
//                                              proceeds on those 30 = 7.5, gain -16.5,
//                                              10 BONK have no known cost (proceeds 2.5)
//  SOL sold in T1 and T2 was never bought in the period: unknown cost, proceeds 50 and 40.
const trades = [
  { id: 'T1', time: 1, value: 50, sold: { mint: 'SOL', symbol: 'SOL', amount: 1 }, bought: { mint: 'BONK', symbol: 'BONK', amount: 100 } },
  { id: 'T2', time: 2, value: 40, sold: { mint: 'SOL', symbol: 'SOL', amount: 1 }, bought: { mint: 'BONK', symbol: 'BONK', amount: 50 } },
  { id: 'T3', time: 3, value: 96, sold: { mint: 'BONK', symbol: 'BONK', amount: 120 }, bought: { mint: 'SOL', symbol: 'SOL', amount: 2 } },
  { id: 'T4', time: 4, value: 10, sold: { mint: 'BONK', symbol: 'BONK', amount: 40 }, bought: { mint: 'SOL', symbol: 'SOL', amount: 0.5 } },
];

test('FIFO matches the hand-worked example', () => {
  const r = runFifo(trades);
  const d = Object.fromEntries(r.disposals.map((x) => [x.tradeId, x]));
  close(d.T3.cost, 66, 'T3 cost'); close(d.T3.proceeds, 96, 'T3 proceeds'); close(d.T3.gain, 30, 'T3 gain');
  assert.deepEqual(d.T3.lots.map((l) => [l.fromTrade, l.amount]), [['T1', 100], ['T2', 20]]);
  close(d.T4.cost, 24, 'T4 cost'); close(d.T4.proceeds, 7.5, 'T4 proceeds'); close(d.T4.gain, -16.5, 'T4 gain');
  close(d.T4.unknownCostAmount, 10, 'T4 unknown amount'); close(d.T4.unknownCostProceeds, 2.5, 'T4 unknown proceeds');
  // SOL disposals with no history: no gain claimed, proceeds parked as unknown cost.
  close(d.T1.gain, 0, 'T1 gain'); close(d.T1.unknownCostProceeds, 50, 'T1 unknown');
  close(r.totals.gain, 30 - 16.5, 'total gain');
  close(r.totals.unknownCostProceeds, 50 + 40 + 2.5, 'total unknown');
  // Open position: 2.5 SOL bought for 96 + 10.
  assert.equal(r.open.length, 1);
  close(r.open[0].amount, 2.5, 'open SOL'); close(r.open[0].cost, 106, 'open SOL cost');
});

test('trade order is by time, not input order', () => {
  const r = runFifo([...trades].reverse());
  close(r.totals.gain, 13.5, 'gain');
});

test('excluded trades and trades without a value are skipped', () => {
  const r = runFifo([{ ...trades[0], excluded: true }, { ...trades[1], value: null }, trades[2]]);
  // T3 now has no BONK lots at all.
  close(r.totals.gain, 0, 'gain'); close(r.totals.unknownCostProceeds, 96, 'unknown');
});

test('byToken sorts by size of result', () => {
  const rows = byToken(runFifo(trades).disposals);
  assert.equal(rows[0].symbol, 'BONK');
  close(rows[0].gain, 13.5, 'BONK gain');
});
