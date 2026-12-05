// Live checks against sources independent of TailLedger's own code.
//   npm run verify                      checks that need no key, plus the rest if a key is set
//   VERIFY_WALLET=<address> npm run verify
// Writes docs/verification.md.
import fs from 'node:fs';
import { loadEnv } from '../src/env.js';
import { cgConfig } from '../src/coingecko.js';
import { fxSeries } from '../src/fx.js';

loadEnv();
const results = [];
const check = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail}`); };
const skip = (name, why) => { results.push({ name, pass: null, detail: why }); console.log(`SKIP  ${name}  ${why}`); };

// 1. Exchange rates: CoinGecko-derived USD->X versus ECB reference rates
//    (via frankfurter.dev), on several past dates. CoinGecko's rate is for
//    the hour; ECB fixes once a day at 14:15 CET, so allow 1.5%.
async function fx() {
  const DAY = 86_400_000;
  const dates = [];
  for (let k = 1; dates.length < 6; k++) {
    const d = new Date(Date.now() - k * 23 * DAY);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue; // ECB publishes on weekdays
    dates.push(d.toISOString().slice(0, 10));
  }
  for (const c of ['cny', 'eur', 'jpy']) {
    const s = await fxSeries(c, Date.parse(dates.at(-1)) - DAY, Date.parse(dates[0]) + DAY);
    for (const d of dates) {
      const ecb = await fetch(`https://api.frankfurter.dev/v1/${d}?base=USD&symbols=${c.toUpperCase()}`).then((r) => r.json());
      const ref = ecb.rates?.[c.toUpperCase()];
      const ours = s.rateAt(Date.parse(`${d}T13:15:00Z`)); // ECB fix time
      const diff = (Math.abs(ours - ref) / ref) * 100;
      check(`USD→${c.toUpperCase()} on ${d} vs ECB`, diff <= 1.5, `ours ${ours.toFixed(4)}, ECB ${ref} (${ecb.date}), diff ${diff.toFixed(2)}%`);
    }
  }
}

async function main() {
  await fx();
  if (cgConfig().plan !== 'pro') skip('wallet checks', 'no COINGECKO_PRO_API_KEY');
  else {
    const { walletChecks } = await import('./verify-wallet.js');
    await walletChecks({ check, skip });
  }
  const pass = results.filter((r) => r.pass === true).length;
  const fail = results.filter((r) => r.pass === false).length;
  const md = [
    '# Live verification',
    '',
    `Run ${new Date().toISOString()} with \`npm run verify\`. ${pass} passed, ${fail} failed, ${results.length - pass - fail} skipped.`,
    '',
    '| Result | Check | Detail |',
    '|---|---|---|',
    ...results.map((r) => `| ${r.pass === true ? 'PASS' : r.pass === false ? 'FAIL' : 'SKIP'} | ${r.name} | ${String(r.detail).replace(/\|/g, '\\|')} |`),
    '',
  ].join('\n');
  fs.mkdirSync(new URL('../docs/', import.meta.url), { recursive: true });
  fs.writeFileSync(new URL('../docs/verification.md', import.meta.url), md);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
