// Records a report for the offline demo (npm run sample).
//   node scripts/record-sample.js <wallet> [days=30] [currency=usd] [chainCheck=all]
import fs from 'node:fs';
import { loadEnv } from '../src/env.js';
loadEnv();
const { buildReport } = await import('../src/report.js');
const [wallet, days = '30', currency = 'usd', chain = 'all'] = process.argv.slice(2);
if (!wallet) { console.error('usage: node scripts/record-sample.js <wallet> [days] [currency] [chainCheck]'); process.exit(1); }
const toMs = Date.now();
const rep = await buildReport({
  wallet, fromMs: toMs - Number(days) * 86_400_000, toMs, currency,
  chainCheck: chain === 'all' ? 'all' : Number(chain), rpcUrl: process.env.SOLANA_RPC_URL,
  progress: (p) => console.log(p),
});
rep.sample = true;
fs.mkdirSync(new URL('../data/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../data/sample-report.json', import.meta.url), JSON.stringify(rep));
console.log('counts', rep.counts, 'chain', rep.chain, 'gain', rep.totals.gain, 'daily', rep.dailyTotals.gain);
