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
  const q = new URLSearchParams({ aggregate: '1', before_timestamp: String(t + 60), limit: '3', currency: 'usd', token: tokenMint });
  const r = await cgFn(`/onchain/networks/${NET}/pools/${poolAddr}/ohlcv/minute?${q}`, { ttlMs: 24 * 60 * 60_000 }).catch(() => null);
  // Only the trade's own minute counts; a neighbouring candle is not evidence.
  const row = r?.data?.attributes?.ohlcv_list?.find((c) => c[0] === t);
  if (!row) return null;
  const [ts, open, high, low, close, volume] = row;
  return { ts: ts * 1000, open, high, low, close, volumeUsd: volume };
}

// The UTC day's closing price for the token in that pool: the number a tool
// that uses daily prices would put on this trade. For today, the latest price.
async function dayClose(poolAddr, tokenMint, timeMs, cgFn) {
  const d = Math.floor(timeMs / 86_400_000) * 86_400;
  const q = new URLSearchParams({ aggregate: '1', before_timestamp: String(d + 86_400), limit: '2', currency: 'usd', token: tokenMint });
  const r = await cgFn(`/onchain/networks/${NET}/pools/${poolAddr}/ohlcv/day?${q}`, { ttlMs: 6 * 60 * 60_000 }).catch(() => null);
  const row = r?.data?.attributes?.ohlcv_list?.find((c) => c[0] === d);
  if (!row) return null;
  return { day: d * 1000, close: row[4], high: row[2], low: row[3], complete: Date.now() >= (d + 86_400) * 1000 };
}

// Pick which transactions to check on chain: trades we already doubt first,
// then an even spread of the rest, `size` in total.
export function chainSample(trades, size) {
  const byTx = new Map();
  for (const t of trades) { const a = byTx.get(t.txHash) || []; a.push(t); byTx.set(t.txHash, a); }
  const txs = [...byTx.keys()];
  if (size === Infinity) return { byTx, pick: txs };
  const doubtful = txs.filter((h) => byTx.get(h).some((t) => t.conf && t.conf.level <= 1));
  const rest = txs.filter((h) => !doubtful.includes(h));
  const pick = doubtful.slice(0, size);
  const need = size - pick.length;
  for (let i = 0; i < need && i < rest.length; i++) pick.push(rest[Math.floor((i * rest.length) / Math.min(need, rest.length))]);
  return { byTx, pick: [...new Set(pick)] };
}

export async function buildReport({
  wallet, fromMs, toMs, currency = 'usd', chainCheck = 10, rpcUrl, cgFn = cg, progress = () => {},
}) {
  const plan = cgConfig().plan;
  if (plan !== 'pro') throw new Error('Wallet trades need a CoinGecko Analyst (Pro) key: set COINGECKO_PRO_API_KEY in .env');

  progress('Fetching trades from CoinGecko');
  const rawAll = await fetchWalletTrades(wallet, fromMs, toMs, { includeAnomalous: true, cgFn, onPage: (n) => progress(`Fetching trades from CoinGecko (${n})`) });

  const mints = rawAll.flatMap((t) => [t.attributes.from_token_address, t.attributes.to_token_address]);
  progress('Looking up tokens');
  const info = await tokenInfo(mints, { cgFn });
  const symbols = new Map([...info].map(([m, x]) => [m, x.symbol]));
  symbols.set(WSOL_MINT, 'SOL');
  for (const [m, s] of STABLES) if (!symbols.has(m)) symbols.set(m, s);
  const listed = new Set([...info].filter(([, x]) => x.coingeckoId).map(([m]) => m));

  const trades = rawAll.map((r) => {
    const t = normalizeCgTrade(r, symbols);
    t.v = valueTrade(t, { listed });
    return t;
  }).sort((a, b) => a.time - b.time);

  progress(`Checking ${trades.length} prices against CoinGecko pool candles`);
  let done = 0;
  await pool(trades, 6, async (t) => {
    if (t.v.tail) {
      const mint = t[t.v.tail].mint;
      [t.candle, t.daily] = await Promise.all([minuteCandle(t.pool, mint, t.time, cgFn), dayClose(t.pool, mint, t.time, cgFn)]);
      t.candleDevPct = candleDeviationPct(t.v.impliedTailPriceUsd, t.candle);
      if (t.daily && t.v.impliedTailPriceUsd) t.dailyGapPct = ((t.daily.close - t.v.impliedTailPriceUsd) / t.v.impliedTailPriceUsd) * 100;
    }
    t.conf = confidence({ ...t.v, candleDevPct: t.candleDevPct, chain: null, anomalous: t.anomalous });
    if (++done % 10 === 0) progress(`Checking prices (${done}/${trades.length})`);
  });

  // On-chain check.
  const size = chainCheck === 'all' ? Infinity : Number(chainCheck) || 0;
  const chain = { checked: 0, match: 0, close: 0, mismatch: 0, errors: 0, size };
  if (rpcUrl && size > 0) {
    const { byTx, pick } = chainSample(trades, size);
    // Latest USD price per token, from the trades, to reconcile routes.
    const prices = new Map();
    for (const t of trades) for (const x of [t.sold, t.bought]) if (x.priceUsd > 0) prices.set(x.mint, x.priceUsd);
    for (const [i, h] of pick.entries()) {
      progress(`Checking transactions on Solana (${i + 1}/${pick.length})`);
      try {
        const flows = walletFlows(await getTransaction(rpcUrl, h), wallet);
        const res = compareFlows(expectedFlows(byTx.get(h)), flows, prices);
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
    // What a tool using daily prices would put on this trade: the long-tail
    // token's amount at that day's closing price.
    const dailyUsd = t.daily && t.v.tail ? t[t.v.tail].amount * t.daily.close : null;
    t.dailyValue = dailyUsd != null ? dailyUsd * t.fx : t.value;
  }

  const ledger = runFifo(trades);
  const daily = runFifo(trades.map((t) => ({ ...t, value: t.dailyValue })));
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
    dailyTotals: daily.totals,
    dailyTrades: trades.filter((t) => t.daily).length,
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
    chain: t.chain ? { status: t.chain.status, rows: t.chain.rows, route: t.chain.route, error: t.chain.error } : null,
    daily: t.daily || null, dailyGapPct: t.dailyGapPct ?? null,
    conf: t.conf, fx: t.fx, value: t.value, dailyValue: t.dailyValue,
  };
}
