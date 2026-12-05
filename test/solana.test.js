import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { walletFlows, isValidSolanaAddress, toUnits } from '../src/solana.js';

const fx = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
const reference = fx('reference_flows.json'); // from test/reference_flows.py (walks instructions, not balances)

for (const name of ['tx_orca.json', 'tx_pumpswap.json']) {
  test(`walletFlows matches the instruction-level reference: ${name}`, () => {
    const { wallet, tx } = fx(name);
    const got = walletFlows(tx, wallet);
    const want = reference[name];
    assert.equal(got.signature, want.signature);
    assert.equal(got.sol.toString(), want.sol_lamports);
    assert.deepEqual(
      Object.fromEntries([...got.tokens].map(([m, t]) => [m, t.raw.toString()])),
      want.tokens,
    );
  });
}

// pump.fun's bonding curve pays sellers by moving lamports directly, with no
// transfer instruction, so the instruction walk cannot see that leg. Check the
// pump.fun sell by conservation instead: SOL the wallet gained (fee excluded)
// must equal SOL every *other* account lost, minus the fee the network kept.
test('walletFlows on a pump.fun sell agrees with lamport conservation', () => {
  const { wallet, tx } = fx('tx_pumpfun.json');
  const got = walletFlows(tx, wallet);
  const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey);
  const own = new Set([wallet]);
  for (const b of [...tx.meta.preTokenBalances, ...tx.meta.postTokenBalances]) if (b.owner === wallet) own.add(keys[b.accountIndex]);
  let others = 0n;
  keys.forEach((k, i) => { if (!own.has(k)) others += BigInt(tx.meta.postBalances[i]) - BigInt(tx.meta.preBalances[i]); });
  // others + self + fee = 0  =>  self(ex-fee) = -others
  assert.equal(got.sol, -others);
  assert.equal(got.sol, 900060067n); // 0.900060067 SOL received
  assert.equal(got.tokens.get('BHLdTrGYJoG6iHJCApXiRws2xKFc6yRB6kUDqemzpump').raw, -8261642363987n);
  // Instruction walk saw only the fee transfers the wallet itself made.
  assert.equal(BigInt(reference['tx_pumpfun.json'].sol_lamports), -20189545n);
});

test('toUnits keeps precision and sign', () => {
  assert.equal(toUnits(-8261642363987n, 6), -8261642.363987);
  assert.equal(toUnits(5n, 9), 0.000000005);
  assert.equal(toUnits(0n, 0), 0);
});

test('isValidSolanaAddress', () => {
  assert.ok(isValidSolanaAddress('5FAmYvQcqNDFifSXgzNk3orAv2aVRLPiGncL79LeHHN1'));
  assert.ok(!isValidSolanaAddress('0x7942262a7a5637e6eb0eec9b91b55ec232141f87'));
});
