import test from 'node:test';
import assert from 'node:assert/strict';
import { chainSample } from '../src/report.js';
import { parsePeriod } from '../src/server.js';

const mk = (n, doubt = []) => Array.from({ length: n }, (_, i) => ({ txHash: `tx${String(i).padStart(3, '0')}`, conf: { level: doubt.includes(i) ? 1 : 2 } }));

test('chainSample takes doubtful trades first and never exceeds the size', () => {
  const { pick } = chainSample(mk(100, [5, 50, 99]), 10);
  assert.equal(pick.length, 10);
  assert.deepEqual(pick.slice(0, 3), ['tx005', 'tx050', 'tx099']);
  assert.equal(new Set(pick).size, 10);
});

test('chainSample with more doubtful trades than the size keeps the size', () => {
  assert.equal(chainSample(mk(50, [...Array(30).keys()]), 5).pick.length, 5);
});

test('chainSample "all" and small sets', () => {
  assert.equal(chainSample(mk(7), Infinity).pick.length, 7);
  assert.equal(chainSample(mk(3), 10).pick.length, 3);
  assert.equal(chainSample(mk(3), 0).pick.length, 0);
});

test('two trades in one transaction are checked together', () => {
  const t = [{ txHash: 'a', conf: { level: 2 } }, { txHash: 'a', conf: { level: 2 } }, { txHash: 'b', conf: { level: 2 } }];
  const { byTx, pick } = chainSample(t, 5);
  assert.equal(byTx.get('a').length, 2);
  assert.equal(pick.length, 2);
});

test('parsePeriod', () => {
  const now = Date.UTC(2026, 11, 5);
  assert.deepEqual(parsePeriod({ period: 'year', year: 2026 }, now), { fromMs: Date.UTC(2026, 0, 1), toMs: now });
  assert.equal(parsePeriod({ period: '30d' }, now).fromMs, now - 30 * 86_400_000);
  assert.throws(() => parsePeriod({ period: 'custom', from: '2026-02-01', to: '2026-01-01' }, now));
});
