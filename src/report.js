// Builds a wallet report: trades from CoinGecko, every trade valued and
// checked, FIFO gains in the user's currency, and a comparison with
// CoinGecko's own wallet PnL.
import { cg, cgConfig } from './coingecko.js';
import { getTransaction, walletFlows, WSOL_MINT } from './solana.js';
import { fxSeries } from './fx.js';
import { normalizeCgTrade, valueTrade, candleDeviationPct, confidence, STABLES } from './valuation.js';
import { expectedFlows, compareFlows } from './verify.js';
import { runFifo, byToken } from './ledger.js';

const DAY = 86_400_000;
const NET = 'solana';

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

// CoinGecko allows at most 30 days per wallet-trades request.
export async function fetchWalletTrades(wallet, fromMs, toMs, { includeAnomalous = true, cgFn = cg, onPage } = {}) {
  const out = [];
  for (let a = fromMs; a < toMs; a += 30 * DAY) {
    const b = Math.min(a + 30 * DAY, toMs);
    let cursor = null;
    do {
      const q = new URLSearchParams({ from: new Date(a).toISOString().slice(0, 16), to: new Date(b).toISOString().slice(0, 16), per_page: '300', include_anomalous: String(includeAnomalous) });
      if (cursor) q.set('cursor', cursor);
      const r = await cgFn(`/onchain/networks/${NET}/wallets/${wallet}/trades?${q}`, { ttlMs: 10 * 60_000 });
      out.push(...(r.data || []));
      cursor = r.meta?.next_cursor || null;
      onPage?.(out.length);
    } while (cursor);
  }
  const seen = new Set();
  return out.filter((t) => (seen.has(t.id) ? false : seen.add(t.id)));
}

export async function tokenInfo(mints, { cgFn = cg } = {}) {
  const info = new Map();
  const list = [...new Set(mints)];
  for (let i = 0; i < list.length; i += 30) {
    const chunk = list.slice(i, i + 30);
    const r = await cgFn(`/onchain/networks/${NET}/tokens/multi/${chunk.join(',')}`, { ttlMs: 60 * 60_000 }).catch(() => ({ data: [] }));
    for (const t of r.data || []) {
      const a = t.attributes || {};
      info.set(a.address, { symbol: a.symbol, name: a.name, coingeckoId: a.coingecko_coin_id || null, priceUsd: a.price_usd != null ? Number(a.price_usd) : null });
    }
  }
  return info;
}

async function minuteCandle(poolAddr, tokenMint, timeMs, cgFn) {
  const t = Math.floor(timeMs / 60_000) * 60; // start of the trade's minute
  const q = new URLSearchParams({ aggregate: '1', before_timestamp: String(t + 60), limit: '1', currency: 'usd', token: tokenMint });
  const r = await cgFn(`/onchain/networks/${NET}/pools/${poolAddr}/ohlcv/minute?${q}`, { ttlMs: 24 * 60 * 60_000 }).catch(() => null);
  const row = r?.data?.attributes?.ohlcv_list?.find((c) => c[0] === t) || r?.data?.attributes?.ohlcv_list?.[0];
  if (!row) return null;
  const [ts, open, high, low, close, volume] = row;
  return { ts: ts * 1000, open, high, low, close, volumeUsd: volume };
}

// Pick which transactions to check on chain: every trade we already doubt,
// then a deterministic sample of the rest.
export function chainSample(trades, size) {
  const byTx = new Map();
  for (const t of trades) { const a = byTx.get(t.txHash) || []; a.push(t); byTx.set(t.txHash, a); }
  const txs = [...byTx.keys()];
  const doubtful = txs.filter((h) => byTx.get(h).some((t) => t.conf && t.conf.level <= 1));
  const rest = txs.filter((h) => !doubtful.includes(h)).sort();
  const pick = [...doubtful];
  const step = rest.length / Math.max(1, size);
  for (let i = 0; pick.length < size + doubtful.length && i < rest.length; i++) {
    const k = Math.floor(i * step);
    if (k >= rest.length) break;
    if (!pick.includes(rest[k])) pick.push(rest[k]);
  }
  return { byTx, pick: size === Infinity ? txs : pick };
}

export async function buildReport({
  wallet, fromMs, toMs, currency = 'usd', chainCheck = 10, rpcUrl, cgFn = cg, progress = () => {},
}) {
  const plan = cgConfig().plan;
  if (plan !== 'pro') throw new Error('Wallet trades need a CoinGecko Analyst (Pro) key: set COINGECKO_PRO_API_KEY in .env');

  progress('Fetching trades from CoinGecko');
  const rawAll = await fetchWalletTrades(wallet, fromMs, toMs, { includeAnomalous: true, cgFn, onPage: (n) => progress(`Fetching trades from CoinGecko (${n})`) });
  const rawClean = await fetchWalletTrades(wallet, fromMs, toMs, { includeAnomalous: false, cgFn });
  const clean = new Set(rawClean.map((t) => t.id));

  const mints = rawAll.flatMap((t) => [t.attributes.from_token_address, t.attributes.to_token_address]);
  progress('Looking up tokens');
  const info = await tokenInfo(mints, { cgFn });
  const symbols = new Map([...info].map(([m, x]) => [m, x.symbol]));
  symbols.set(WSOL_MINT, 'SOL');
  for (const [m, s] of STABLES) if (!symbols.has(m)) symbols.set(m, s);
  const listed = new Set([...info].filter(([, x]) => x.coingeckoId).map(([m]) => m));

  const trades = rawAll.map((r) => {
    const t = normalizeCgTrade(r, symbols);
    t.anomalous = t.anomalous || !clean.has(r.id);
    t.v = valueTrade(t, { listed });
    return t;
  }).sort((a, b) => a.time - b.time);

  progress(`Checking ${trades.length} prices against CoinGecko pool candles`);
  let done = 0;
  await pool(trades, 6, async (t) => {
    if (t.v.tail) {
      t.candle = await minuteCandle(t.pool, t[t.v.tail].mint, t.time, cgFn);
      t.candleDevPct = candleDeviationPct(t.v.impliedTailPriceUsd, t.candle);
    }
    t.conf = confidence({ ...t.v, candleDevPct: t.candleDevPct, chain: null, anomalous: t.anomalous });
    if (++done % 10 === 0) progress(`Checking prices (${done}/${trades.length})`);
  });

  // On-chain check.
  const size = chainCheck === 'all' ? Infinity : Number(chainCheck) || 0;
  const chain = { checked: 0, match: 0, close: 0, mismatch: 0, errors: 0, size };
  if (rpcUrl && size > 0) {
    const { byTx, pick } = chainSample(trades, size);
    for (const [i, h] of pick.entries()) {
      progress(`Checking transactions on Solana (${i + 1}/${pick.length})`);
      try {
        const flows = walletFlows(await getTransaction(rpcUrl, h), wallet);
        const res = compareFlows(expectedFlows(byTx.get(h)), flows);
        for (const t of byTx.get(h)) t.chain = res;
        chain.checked++; chain[res.status]++;
      } catch (e) {
        chain.errors++;
        for (const t of byTx.get(h)) t.chain = { status: 'error', error: e.message };
      }
    }
    for (const t of trades) t.conf = confidence({ ...t.v, candleDevPct: t.candleDevPct, chain: t.chain?.status, anomalous: t.anomalous });
  }

  progress(`Converting to ${currency.toUpperCase()}`);
  const fx = trades.length ? await fxSeries(currency, trades[0].time, trades.at(-1).time, { cgFn }) : { rateAt: () => 1 };
  for (const t of trades) {
    t.fx = fx.rateAt(t.time);
    t.value = t.v.valueUsd != null ? t.v.valueUsd * t.fx : null;
    // What a tool would get if it trusted the other (long-tail) side's price.
    const otherUsd = t.v.basis === 'sold' ? t.v.boughtUsd : t.v.basis === 'bought' ? t.v.soldUsd : t.v.valueUsd;
    t.naiveValue = otherUsd != null ? otherUsd * t.fx : t.value;
  }

  const ledger = runFifo(trades);
  const naive = runFifo(trades.map((t) => ({ ...t, value: t.naiveValue })));
  const usdLedger = runFifo(trades.map((t) => ({ ...t, value: t.v.valueUsd })));

  progress('Comparing with CoinGecko wallet PnL');
  const cgPnl = await cgFn(`/onchain/wallets/${wallet}/pnl?networks=${NET}&per_page=300`, { ttlMs: 10 * 60_000 }).catch((e) => ({ error: e.message }));
  const balances = await cgFn(`/onchain/wallets/${wallet}/balances?networks=${NET}`, { ttlMs: 10 * 60_000 }).catch((e) => ({ error: e.message }));

  const counts = { verified: 0, ok: 0, check: 0, 'wrong price': 0 };
  for (const t of trades) counts[t.conf.label]++;

  return {
    wallet, currency, fromMs, toMs, generatedAt: new Date().toISOString(),
    counts, chain,
    totals: ledger.totals,
    naiveTotals: naive.totals,
    byToken: byToken(ledger.disposals),
    usdByToken: byToken(usdLedger.disposals),
    disposals: ledger.disposals,
    open: ledger.open,
    trades: trades.map(slimTrade),
    cgPnl, balances,
    tokens: Object.fromEntries(info),
  };
}

function slimTrade(t) {
  return {
    id: t.id, txHash: t.txHash, time: t.time, pool: t.pool, dex: t.dex,
    sold: t.sold, bought: t.bought, anomalous: t.anomalous,
    valueUsd: t.v.valueUsd, soldUsd: t.v.soldUsd, boughtUsd: t.v.boughtUsd, basis: t.v.basis, legGapPct: t.v.legGapPct,
    tail: t.v.tail, impliedTailPriceUsd: t.v.impliedTailPriceUsd,
    candle: t.candle || null, candleDevPct: t.candleDevPct ?? null,
    chain: t.chain ? { status: t.chain.status, rows: t.chain.rows, error: t.chain.error } : null,
    conf: t.conf, fx: t.fx, value: t.value, naiveValue: t.naiveValue,
  };
}
