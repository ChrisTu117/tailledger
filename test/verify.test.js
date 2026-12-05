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

test('bot fees on the SOL side are "close"; a gap in the wallet\'s favour is not', () => {
  const Q = '8TiMkgvsrat9tM2esko8zVTt99LZLpefUM4SnZaziXaQ';
  const flows = (sol, tok) => ({ failed: false, sol: BigInt(Math.round(sol * 1e9)), tokens: new Map([[Q, { raw: BigInt(Math.round(tok * 1e5)), decimals: 5 }]]) });
  // Real cases from a live wallet: the record's SOL and what the wallet actually paid or got.
  const buy = { sold: { mint: WSOL_MINT, amount: 1.503019978 }, bought: { mint: Q, amount: 77525.67173 } };
  assert.equal(compareFlows(expectedFlows([buy]), flows(-1.5213462, 77525.67173)).status, 'close');
  const sell = { sold: { mint: Q, amount: 77525.67173 }, bought: { mint: WSOL_MINT, amount: 2.336721581 } };
  assert.equal(compareFlows(expectedFlows([sell]), flows(2.311546284, -77525.67173)).status, 'close');
  // 8% less than the record: more than fees explain.
  assert.equal(compareFlows(expectedFlows([sell]), flows(2.15, -77525.67173)).status, 'mismatch');
  // 5% more than the record: fees cannot explain a gain.
  assert.equal(compareFlows(expectedFlows([sell]), flows(2.45, -77525.67173)).status, 'mismatch');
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

test('tokens matching on chain with SOL fees on top still counts as verified', () => {
  const c = confidence({ legGapPct: 0, candleDevPct: 0, chain: 'close', anomalous: false, bothTail: false, valueUsd: 10 });
  assert.equal(c.label, 'verified');
  assert.match(c.reasons.join(), /fees/);
  assert.equal(confidence({ legGapPct: 0, candleDevPct: 0, chain: 'mismatch', anomalous: false, bothTail: false, valueUsd: 10 }).label, 'wrong price');
});

// Cases taken from a live wallet's transactions (amounts as CoinGecko recorded
// them and as the transaction moved them).
const PQC = '7K52aYQW9rWGjwZmQ7o2d1P6E7bji6hSMsqaLy5EcxLh';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const fl = (sol, toks) => ({ failed: false, sol: BigInt(Math.round(sol * 1e9)), tokens: new Map(Object.entries(toks).map(([m, x]) => [m, { raw: BigInt(Math.round(x * 1e6)), decimals: 6 }])) });

test('a bot fee taken in the bought token (0.1%) is "close"; 3% is not', () => {
  const rec = [{ sold: { mint: WSOL_MINT, amount: 1.476065048 }, bought: { mint: PQC, amount: 188326.701715 } }];
  assert.equal(compareFlows(expectedFlows(rec), fl(-1.5, { [PQC]: 188138.375014 })).status, 'close');
  assert.equal(compareFlows(expectedFlows(rec), fl(-1.5, { [PQC]: 182676 })).status, 'mismatch');
});

test('a route hop missing from the records reconciles by value, only with prices', () => {
  // Records: PQC -> SOL, PQC -> USDC, PQC -> SOL. On chain the USDC was swapped on to SOL.
  const rec = [
    { sold: { mint: PQC, amount: 3592.77903 }, bought: { mint: WSOL_MINT, amount: 0.029884265 } },
    { sold: { mint: PQC, amount: 8822.859903 }, bought: { mint: USDC, amount: 4.990114 } },
    { sold: { mint: PQC, amount: 175722.736081 }, bought: { mint: WSOL_MINT, amount: 1.462955014 } },
  ];
  const flows = fl(1.554366543, { [PQC]: -188138.375014 });
  const prices = new Map([[WSOL_MINT, 81.1], [USDC, 1], [PQC, 0.00066]]);
  assert.equal(compareFlows(expectedFlows(rec), flows).status, 'mismatch');
  const r = compareFlows(expectedFlows(rec), flows, prices);
  assert.equal(r.status, 'close');
  assert.equal(r.route, true);
  // If the wallet had ended up with far less SOL, value does not net out.
  assert.equal(compareFlows(expectedFlows(rec), fl(1.2, { [PQC]: -188138.375014 }), prices).status, 'mismatch');
});
