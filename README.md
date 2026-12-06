# TailLedger

**Your Solana trading gains in your own currency, with every trade valued at the minute it happened and checked against the market and the chain.**

Built for the [Long Tail hackathon](https://superteam.fun/earn/hackathon/long-tail) (CoinGecko API × Superteam), Consumer track. All code was written from 5 December 2026.

**Demo video (2:28):** https://youtu.be/FEYPw-tXpMA

![Summary and price checks](docs/screenshot-summary.png)

## The problem

Long-tail Solana tokens move fast: a memecoin can open a day at $0.0000075 and close it at $0.00005. Most portfolio and tax tools value a token with **one price per day**. For a long-tail trader that means the gains they report can be off by a large amount, in either direction, and the user has no way to tell which numbers to trust.

TailLedger:

1. Pulls the wallet's DEX trades from the **CoinGecko API** (wallet trades endpoint).
2. Values every trade from its more reliable side (a stablecoin, then SOL, then a token CoinGecko lists), at the minute of the trade, and converts to the user's currency (USD, EUR, CNY, JPY and 14 more) at that hour's rate.
3. Checks each trade:
   - against **that pool's one-minute candle** on CoinGecko: is the price inside what the market traded in that minute?
   - against **CoinGecko's anomaly flag** for the trade;
   - against **the Solana transaction itself**: the wallet's real token and SOL movements must match the trade record.
4. Computes realized gains with **FIFO**, keeping tokens sold without a known purchase (airdrops, transfers, earlier buys) out of the gain instead of silently giving them a cost of zero.
5. Shows what a **daily-price tool** would have reported for the same trades, and the difference.
6. Compares the result with **CoinGecko's own wallet PnL**, and lists holdings whose pools have thinned out.
7. Exports two CSVs: gains (one row per sale) and every trade with its checks and transaction signature.

![Trades with checks](docs/screenshot-trades.png)

## Run it

Requires Node.js 20 or newer. There are no dependencies to install.

```bash
git clone https://github.com/ChrisTu117/tailledger.git && cd tailledger
cp .env.example .env        # add your CoinGecko Analyst key
npm start                   # http://localhost:8791
```

- Wallet trades, wallet PnL and wallet balances are **Analyst plan** endpoints: set `COINGECKO_PRO_API_KEY` in `.env` (the hackathon key works).
- `SOLANA_RPC_URL` is any Solana mainnet RPC. The keyless one in `.env.example` allows about 5 calls a minute, so by default TailLedger checks a sample of transactions (doubtful ones first); with your own RPC key you can check every trade.
- **Offline demo:** `npm run sample` serves a recorded report (`data/sample-report.json`), with no key and no network.

Tests and live verification:

```bash
npm test         # unit tests, offline
npm run verify   # live: checks against sources independent of TailLedger, writes docs/verification.md
```

## How it was checked

`npm run verify` runs live checks against sources outside TailLedger's own code and writes [docs/verification.md](docs/verification.md). The last run (5 December 2026, a public trading-bot wallet, 37 trades in 30 days) passed 30 of 30:

- exchange rates for CNY, EUR and JPY on six dates within 0.4% of the ECB reference rates;
- the realized gains of three tokens, worked out trade by trade from CoinGecko's raw records by a separate, plain FIFO in the script, equal the report's to the cent;
- for three sales, the token amount read straight from the Solana transaction's token balances equals the trade records;
- all 35 long-tail prices sit inside their pool's one-minute candle;
- for tokens bought and fully sold in the period, our realized gain is within $0.03 of CoinGecko's wallet PnL.

The same run shows why the checks matter. One transaction is recorded by CoinGecko as a sale of cbBTC, but on Solana the wallet paid 1.5 SOL and no cbBTC moved. TailLedger marks both records "differs", and CoinGecko's PnL shows a $103.64 cbBTC gain that the chain does not support. A tool using daily closing prices would have put this wallet's 30-day result at -$181.02 instead of -$104.92.

## How CoinGecko API is used

| Endpoint | Used for |
|---|---|
| `/onchain/networks/solana/wallets/{address}/trades` | Every DEX trade of the wallet: both tokens, amounts, USD prices, pool, transaction, anomaly flag (30-day windows, cursor paging) |
| `/onchain/networks/solana/pools/{pool}/ohlcv/minute` | The trade's own minute: is the price inside the market's low-high range? |
| `/onchain/networks/solana/pools/{pool}/ohlcv/day` | The day's close: what a daily-price tool would use |
| `/onchain/networks/solana/tokens/multi/{addresses}` | Token symbols, and whether CoinGecko lists the token |
| `/onchain/wallets/{address}/pnl` | CoinGecko's realized PnL per token, shown next to ours |
| `/onchain/wallets/{address}/balances` | Current holdings with pool liquidity, to flag tokens that may not be sellable |
| `/coins/bitcoin/market_chart/range` | Hourly USD→currency rates (bitcoin in X ÷ bitcoin in USD) |

Every page carries "Data by CoinGecko API".

## How Solana is used

- **Wallet connect:** Phantom or Solflare, read-only: TailLedger only reads the public address and never asks to sign.
- **On-chain check:** for each checked trade TailLedger fetches the transaction with `getTransaction` and computes what it did to the wallet: the change in every token the wallet owns, and the change in SOL counted as the wallet's lamports plus the lamports of its own token accounts. That last part makes rent for new token accounts and wrapped SOL cancel out, so what is left is SOL that really went to or came from someone else. A route through two pools nets out its intermediate token. The result must match the trade record. Exact is "matches". Three known gaps are allowed and the trade is marked "matches after fees":
  - SOL: the wallet paid up to 5% more than the swap itself (priority tips and trading-bot platform fees, which the trade record leaves out);
  - the bought token: the wallet received up to 1% less (a bot fee taken in the token);
  - a route hop the records leave out (for example the wallet's USDC swapped on to SOL in the same transaction): the tokens differ, but the USD value of the differences nets out within the same fee band.

  Anything else is "differs", and the trade is labelled "wrong price". See `src/solana.js` and `src/verify.js`.

## What the labels mean

| Label | Meaning |
|---|---|
| verified | Price inside its minute's market range and amounts confirmed on Solana |
| ok | Price inside its minute's market range; transaction not fetched |
| check | Small disagreement: price up to 10% outside the minute's range, or neither side is a stablecoin, SOL or a listed token |
| wrong price | Price more than 10% outside the minute's range, CoinGecko flags the trade as anomalous, or the amounts on chain differ |

FIFO details: each swap is a sale of the token given up (proceeds = the trade's value) and a purchase of the token received (cost = the same value). Network fees are not added to cost. This is not tax advice; rules differ by country.

## Related work

Solana wallet PnL and tax reports exist. The closest projects we found:

- [meadowclarence38/solana-tax-analyzer](https://github.com/meadowclarence38/solana-tax-analyzer): parses swaps and transfers, FIFO/LIFO/HIFO, CSV and PDF; PnL in SOL, USD from Binance SOL price.
- [blixtrade/solana-pnl-tracker](https://github.com/blixtrade/solana-pnl-tracker): realized PnL, open positions and win rate for memecoin wallets.
- [SlimaniAmine/solana-tax-tracker](https://github.com/SlimaniAmine/solana-tax-tracker): staking and exchange data with country rules (Germany).

TailLedger's focus is different: whether each number can be trusted. Its additions are the per-trade checks (minute candle, anomaly flag, the Solana transaction), valuation at the minute instead of the day with the size of the difference shown, unknown-cost sales kept apart, and a side-by-side with CoinGecko's wallet PnL.

## Project layout

```
src/coingecko.js  CoinGecko client (Pro, Demo or keyless; caching, 429 back-off)
src/solana.js     base58, JSON-RPC queue, wallet flows from a transaction
src/verify.js     trade records vs. on-chain flows
src/valuation.js  which side to value from, candle and confidence checks
src/ledger.js     FIFO
src/fx.js         USD -> report currency
src/report.js     builds a report
src/csv.js        CSV exports
src/server.js     HTTP server and API
public/           the web app (plain HTML, CSS and JS)
test/             unit tests; test/reference_flows.py is an independent reference
scripts/          live verification and sample recording
```

## License

MIT
