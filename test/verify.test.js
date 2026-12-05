import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { walletFlows, WSOL_MINT } from '../src/solana.js';
import { expectedFlows, compareFlows } from '../src/verify.js';
import { valueTrade, confidence, candleDeviationPct, normalizeCgTrade } from '../src/valuation.js';

const fx = (n) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url)));
const PUMP = 'CQvHJweZFyaUsezPLqm8x4fmMTN5tWQTVRQTkbgBek3S';

test('a correct trade record matches the PumpSwap buy on chain', () => {
  const { wallet, tx } = fx('tx_pumpswap.json');
  const flows = walletFlows(tx, wallet);
  // The wallet paid 0.000168121 SOL for 156.040478 tokens (6 decimals).
  const rec = { sold: { mint: WSOL_MINT, amount: 0.000168121 }, bought: { mint: PUMP, amount: 156.040478 } };
  assert.equal(compareFlows(expectedFlows([rec]), flows).status, 'match');
});

test('a record with the wrong token amount is a mismatch', () => {
  const { wallet, tx } = fx('tx_pumpswap.json');
  const rec = { sold: { mint: WSOL_MINT, amount: 0.000168121 }, bought: { mint: PUMP, amount: 160 } };
  assert.equal(compareFlows(expectedFlows([rec]), walletFlows(tx, wallet)).status, 'mismatch');
});

test('a small SOL difference (tips) is "close", a large one a mismatch', () => {
  const { wallet, tx } = fx('tx_pumpswap.json');
  const flows = walletFlows(tx, wallet);
  const rec = (sol) => ({ sold: { mint: WSOL_MINT, amount: sol }, bought: { mint: PUMP, amount: 156.040478 } });
  assert.equal(compareFlows(expectedFlows([rec(0.005)]), flows).status, 'close');
  assert.equal(compareFlows(expectedFlows([rec(0.5)]), flows).status, 'mismatch');
});

test('a two-hop route nets out the intermediate token', () => {
  const X = 'Inter11111111111111111111111111111111111111';
  const e = expectedFlows([
    { sold: { mint: WSOL_MINT, amount: 1 }, bought: { mint: X, amount: 50 } },
    { sold: { mint: X, amount: 50 }, bought: { mint: PUMP, amount: 7 } },
  ]);
  assert.deepEqual([...e.keys()].sort(), [PUMP, WSOL_MINT].sort());
});

test('valuation prefers the stablecoin side and flags a wrong long-tail price', () => {
  const t = normalizeCgTrade({ id: 'x', attributes: {
    tx_hash: 'h', block_timestamp: '2026-12-01T00:00:00Z',
    from_token_address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', from_token_amount: '100', price_from_in_usd: '1.0',
    to_token_address: PUMP, to_token_amount: '1000', price_to_in_usd: '0.2' } });
  const v = valueTrade(t);
  assert.equal(v.basis, 'sold');
  assert.equal(v.valueUsd, 100);
  assert.ok(Math.abs(v.legGapPct - 50) < 1e-9);      // 100 vs 200
  assert.ok(Math.abs(v.impliedTailPriceUsd - 0.1) < 1e-12);
  const c = confidence({ ...v, chain: 'match' });
  assert.equal(c.label, 'wrong price');
});

test('confidence levels', () => {
  assert.equal(confidence({ legGapPct: 0.5, candleDevPct: 0, chain: 'match', valueUsd: 1 }).label, 'verified');
  assert.equal(confidence({ legGapPct: 0.5, candleDevPct: 0, chain: null, valueUsd: 1 }).label, 'ok');
  assert.equal(confidence({ legGapPct: 4, candleDevPct: 0, chain: 'match', valueUsd: 1 }).label, 'check');
  assert.equal(confidence({ legGapPct: 1, candleDevPct: 0, chain: 'match', anomalous: true, valueUsd: 1 }).label, 'wrong price');
  assert.equal(candleDeviationPct(1.1, { low: 0.9, high: 1.0 }).toFixed(6), '10.000000');
  assert.equal(candleDeviationPct(0.95, { low: 0.9, high: 1.0 }), 0);
});
