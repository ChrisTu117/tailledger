// Live checks of a full wallet report against numbers computed here by a
// separate, deliberately plain method. Run through verify-live.js:
//   VERIFY_WALLET=<address> npm run verify
//
// 1. Realized gains of three tokens, worked out trade by trade here from
//    CoinGecko's raw trade records (no code from src/ledger.js or
//    src/valuation.js), must equal the report's.
// 2. For three sales, the token amount the wallet gave up is read straight
//    from the Solana transaction's token balances and must equal the trade
//    record.
// 3. Most long-tail prices must sit inside their pool's one-minute candle.
// 4. For tokens bought and fully sold inside the period, our realized gain
//    is compared with CoinGecko's own wallet PnL.
import { cg } from '../src/coingecko.js';
import { buildReport } from '../src/report.js';

const DAY = 86_400_000;
const SOL = 'So11111111111111111111111111111111111111112';
const STABLE = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo']);
const short = (a) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const usd = (x) => `$${x.toFixed(2)}`;
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

async function rawTrades(wallet, fromMs, toMs) {
  const out = [];
  let cursor = null;
  do {
    const q = new URLSearchParams({ from: new Date(fromMs).toISOString().slice(0, 16), to: new Date(toMs).toISOString().slice(0, 16), per_page: '300', include_anomalous: 'true' });
    if (cursor) q.set('cursor', cursor);
    const r = await cg(`/onchain/networks/solana/wallets/${wallet}/trades?${q}`, { ttlMs: 10 * 60_000 });
    out.push(...r.data.map((t) => t.attributes));
    cursor = r.meta?.next_cursor || null;
  } while (cursor);
  return out.sort((a, b) => Date.parse(a.block_timestamp) - Date.parse(b.block_timestamp));
}

// FIFO for one token, by hand. A trade's USD value is the SOL or stablecoin
// side's amount times CoinGecko's USD price for it.
function handFifo(rows, mint) {
  const lots = [];
  let gain = 0, sells = 0, unknown = false;
  for (const a of rows) {
    const from = a.from_token_address, to = a.to_token_address;
    if (from !== mint && to !== mint) continue;
    const other = from === mint ? 'to' : 'from';
    const value = Number(a[`${other}_token_amount`]) * Number(a[`price_${other}_in_usd`]);
    if (to === mint) lots.push({ amt: Number(a.to_token_amount), unit: value / Number(a.to_token_amount) });
    else {
      sells++;
      let left = Number(a.from_token_amount);
      const unitProceeds = value / left;
      while (left > 1e-9 && lots.length) {
        const l = lots[0];
        const take = Math.min(l.amt, left);
        gain += take * (unitProceeds - l.unit);
        l.amt -= take; left -= take;
        if (l.amt <= 1e-9) lots.shift();
      }
      if (left > 1e-6 * Number(a.from_token_amount)) unknown = true;
    }
  }
  const openAmt = lots.reduce((x, l) => x + l.amt, 0);
  return { gain, sells, unknown, openAmt };
}

async function rawTx(url, sig) {
  for (let k = 0; k < 4; k++) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'finalized' }] }) });
    if (r.status === 429) { await sleep(15_000); continue; }
    const j = await r.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  }
  throw new Error('rate limited');
}

// Wallet's change in one token, from the transaction's own balance lists.
function ownerDelta(tx, wallet, mint) {
  const sum = (list) => (list || []).filter((b) => b.owner === wallet && b.mint === mint).reduce((x, b) => x + BigInt(b.uiTokenAmount.amount), 0n);
  const dec = [...(tx.meta.preTokenBalances || []), ...(tx.meta.postTokenBalances || [])].find((b) => b.mint === mint)?.uiTokenAmount.decimals ?? 0;
  return Number(sum(tx.meta.postTokenBalances) - sum(tx.meta.preTokenBalances)) / 10 ** dec;
}

export async function walletChecks({ check, skip }) {
  const wallet = process.env.VERIFY_WALLET;
  if (!wallet) { skip('wallet checks', 'set VERIFY_WALLET to a Solana address with trades in the last 30 days'); return; }
  const toMs = Date.now(), fromMs = toMs - 30 * DAY;
  const rpcUrl = process.env.SOLANA_RPC_URL;
  console.log(`Wallet ${short(wallet)}: building report (30 days, USD, 3 transactions checked on chain)…`);
  const rep = await buildReport({ wallet, fromMs, toMs, currency: 'usd', chainCheck: 3, rpcUrl });
  const rows = await rawTrades(wallet, fromMs, toMs);
  check(`wallet ${short(wallet)}: trade count`, rep.trades.length === rows.length, `report ${rep.trades.length}, CoinGecko raw ${rows.length}`);

  // 1. Hand FIFO for three tokens whose every trade is against SOL or a
  //    stablecoin and that never sell more than they bought.
  const anomalousMints = new Set(rows.filter((a) => a.is_anomalous).flatMap((a) => [a.from_token_address, a.to_token_address]));
  const tails = new Map();
  for (const a of rows) {
    for (const [m, o] of [[a.from_token_address, a.to_token_address], [a.to_token_address, a.from_token_address]]) {
      if (m === SOL || STABLE.has(m)) continue;
      const x = tails.get(m) || { ok: true, n: 0 };
      if (!(o === SOL || STABLE.has(o))) x.ok = false;
      x.n++;
      tails.set(m, x);
    }
  }
  const ours = new Map(rep.usdByToken.map((x) => [x.mint, x]));
  const handResults = [];
  for (const [m, x] of tails) {
    if (!x.ok || anomalousMints.has(m)) continue;
    const h = handFifo(rows, m);
    if (!h.sells || h.unknown) continue;
    handResults.push({ mint: m, ...h });
  }
  handResults.sort((a, b) => b.sells - a.sells);
  const picked = handResults.slice(0, 3);
  if (!picked.length) skip('hand-worked gains', 'no token with buys and sells against SOL or a stablecoin in the period');
  for (const h of picked) {
    const o = ours.get(h.mint);
    const diff = o ? Math.abs(o.gain - h.gain) : Infinity;
    check(`gain of ${o?.symbol || short(h.mint)} worked by hand`, diff <= Math.max(0.01, Math.abs(h.gain) * 0.001), `by hand ${usd(h.gain)} over ${h.sells} sales, report ${o ? usd(o.gain) : 'missing'}`);
  }

  // 2. Token amounts straight from Solana for three sales of those tokens.
  if (!rpcUrl) skip('on-chain amounts', 'no SOLANA_RPC_URL');
  else {
    const sells = rows.filter((a) => picked.some((h) => h.mint === a.from_token_address));
    const sample = [0, Math.floor(sells.length / 2), sells.length - 1].map((i) => sells[i]).filter((a, i, arr) => a && arr.indexOf(a) === i);
    for (const a of sample) {
      try {
        const tx = await rawTx(rpcUrl, a.tx_hash);
        const d = ownerDelta(tx, wallet, a.from_token_address);
        // One transaction can hold several records (a sale split across pools).
        const want = rows.filter((x) => x.tx_hash === a.tx_hash).reduce((x, b) =>
          x + (b.to_token_address === a.from_token_address ? Number(b.to_token_amount) : 0) - (b.from_token_address === a.from_token_address ? Number(b.from_token_amount) : 0), 0);
        check(`sale ${a.tx_hash.slice(0, 8)}… amount on Solana`, Math.abs(d - want) <= Math.abs(want) * 1e-6, `token balances in the transaction ${d}, trade record ${want}`);
      } catch (e) { check(`sale ${a.tx_hash.slice(0, 8)}… amount on Solana`, false, e.message); }
    }
    const c = rep.chain;
    check('report on-chain sample', c.checked > 0 && c.mismatch === 0, `${c.checked} checked: ${c.match} match, ${c.close} match after fees or a route hop, ${c.mismatch} differ, ${c.errors} errors`);
  }

  // 3. Prices inside their minute's candle, recomputed from the candle.
  const withCandle = rep.trades.filter((t) => t.candle && t.impliedTailPriceUsd);
  const inside = withCandle.filter((t) => t.impliedTailPriceUsd >= t.candle.low * 0.98 && t.impliedTailPriceUsd <= t.candle.high * 1.02);
  const share = withCandle.length ? inside.length / withCandle.length : 0;
  check('long-tail prices inside their minute candle (±2%)', withCandle.length > 0 && share >= 0.8, `${inside.length} of ${withCandle.length} (${(share * 100).toFixed(0)}%); ${rep.trades.length - withCandle.length} trades had no candle for that minute or no long-tail side`);

  // 4. CoinGecko's realized PnL for tokens opened and fully closed in the period.
  const stats = new Map((rep.cgPnl?.data?.attributes?.token_stats || []).map((s) => [s.address, s]));
  const closed = handResults.filter((h) => h.openAmt <= 1e-6 && stats.has(h.mint) && ours.has(h.mint));
  if (!closed.length) skip('CoinGecko wallet PnL', 'no token bought and fully sold in the period that CoinGecko reports');
  for (const h of closed.slice(0, 5)) {
    const cgGain = Number(stats.get(h.mint).realized_pnl_usd);
    const o = ours.get(h.mint).gain;
    const diff = Math.abs(o - cgGain);
    check(`${ours.get(h.mint).symbol || short(h.mint)} vs CoinGecko realized PnL`, diff <= Math.max(0.5, Math.abs(cgGain) * 0.1), `ours ${usd(o)}, CoinGecko ${usd(cgGain)}`);
  }
}
