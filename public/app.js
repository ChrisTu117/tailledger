const $ = (s) => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v; else e.setAttribute(k, v);
  }
  for (const k of kids) e.append(k);
  return e;
};
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');
const solscan = (sig) => `https://solscan.io/tx/${sig}`;
let cur = 'usd';
const money = (v, c = cur) => (v == null || !Number.isFinite(v) ? '–' : new Intl.NumberFormat(undefined, { style: 'currency', currency: c.toUpperCase(), maximumFractionDigits: Math.abs(v) < 1 && v !== 0 ? 4 : 2 }).format(v));
const amt = (v) => (v == null ? '–' : new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 }).format(v));
const tok = (s) => s.symbol || short(s.mint);
const LABELS = { verified: 'verified', ok: 'ok', check: 'check', 'wrong price': 'wrong price' };

let status;
async function init() {
  status = await fetch('/api/status').then((r) => r.json());
  for (const c of status.currencies) $('#currency').append(el('option', { value: c, text: c.toUpperCase() }));
  const guess = { 'zh': 'cny', 'ja': 'jpy', 'ko': 'krw', 'en-GB': 'gbp', 'de': 'eur', 'fr': 'eur', 'es': 'eur', 'it': 'eur' };
  const lang = navigator.language || 'en';
  $('#currency').value = guess[lang] || guess[lang.slice(0, 2)] || 'usd';
  const q = new URLSearchParams(location.search);
  if (q.get('wallet')) $('#wallet').value = q.get('wallet');
  if (q.get('currency')) $('#currency').value = q.get('currency');
  if (status.sampleMode) {
    $('#progress').hidden = false;
    $('#progress').textContent = 'Showing a recorded sample report (offline mode).';
    run();
  }
}

$('#connect').addEventListener('click', async () => {
  const p = window.phantom?.solana || window.solflare || window.solana;
  if (!p) { showError('No Solana wallet found in this browser. Paste an address instead.'); return; }
  try {
    const r = await p.connect(); // read-only: we only read the public key
    $('#wallet').value = (r?.publicKey || p.publicKey).toString();
  } catch (e) { showError(`Wallet did not connect: ${e.message}`); }
});

$('#form').addEventListener('submit', (e) => { e.preventDefault(); run(); });
$('#filter').addEventListener('change', () => last && renderTrades(last));

function showError(m) { $('#error').hidden = !m; $('#error').textContent = m || ''; }

let last;
async function run() {
  showError('');
  const period = $('#period').value;
  const body = {
    wallet: $('#wallet').value.trim(), currency: $('#currency').value, chainCheck: $('#chainCheck').value,
    period: period === 'lastyear' ? 'year' : period,
    year: period === 'lastyear' ? new Date().getUTCFullYear() - 1 : new Date().getUTCFullYear(),
  };
  $('#go').disabled = true;
  try {
    const r = await fetch('/api/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
    if (r.error) throw new Error(r.error);
    $('#progress').hidden = false;
    for (;;) {
      const j = await fetch(`/api/job/${r.id}`).then((x) => x.json());
      if (j.state === 'error') throw new Error(j.error);
      if (j.state === 'done') { render(j.report, r.id); break; }
      $('#progress').textContent = `${j.progress}…`;
      await new Promise((ok) => setTimeout(ok, 1200));
    }
    $('#progress').hidden = !status.sampleMode;
  } catch (e) {
    $('#progress').hidden = true;
    showError(e.message);
  } finally { $('#go').disabled = false; }
}

function render(r, id) {
  last = r; cur = r.currency;
  $('#out').hidden = false;
  if (r.sample) { $('#wallet').value = r.wallet; $('#currency').value = r.currency; $('#period').value = '30d'; }
  renderSummary(r);
  renderConfidence(r);
  renderTokens(r);
  renderTrades(r);
  renderHoldings(r);
  renderCg(r);
  $('#dlDisposals').href = `/api/job/${id}/disposals.csv`;
  $('#dlTrades').href = `/api/job/${id}/trades.csv`;
}

function renderSummary(r) {
  const t = r.totals, n = r.dailyTotals;
  const from = new Date(r.fromMs).toISOString().slice(0, 10), to = new Date(r.toMs).toISOString().slice(0, 10);
  const s = $('#summary'); s.replaceChildren();
  s.append(el('p', { class: 'muted small', text: `Wallet ${r.wallet} · ${from} to ${to} · ${r.trades.length} trades · ${r.currency.toUpperCase()}` }));
  const verb = t.gain >= 0 ? 'gained' : 'lost';
  s.append(el('h2', { class: 'big', text: `This wallet ${verb} ${money(Math.abs(t.gain))} on ${t.disposals} sales.` }));
  const lines = el('ul', { class: 'facts' });
  lines.append(el('li', { text: `Gains ${money(t.gains)}, losses ${money(Math.abs(t.losses))} (first in, first out).` }));
  if (t.unknownCostProceeds > 0.005) lines.append(el('li', { text: `${money(t.unknownCostProceeds)} of sales were of tokens with no purchase in this period (received, airdropped or bought earlier). They are not counted as gain; you need their original cost.` }));
  if (r.dailyTrades) {
    const diff = n.gain - t.gain;
    lines.append(el('li', { text: `Every trade is valued at the minute it happened. A tool that uses one price per day (the day's close) for these tokens would report ${money(n.gain)}: ${Math.abs(diff) < 0.005 ? 'the same' : `${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'}`}.` }));
  }
  const bad = r.counts['wrong price'], chk = r.counts.check;
  if (bad || chk) lines.append(el('li', { text: `${bad} trades disagree with the market or the chain (we would not trust them as recorded) and ${chk} need a look; see the list below.` }));
  else lines.append(el('li', { text: 'No price problems found: every trade fits its market at that minute.' }));
  if (r.chain.checked) lines.append(el('li', { text: `${r.chain.checked} transactions fetched from Solana: ${r.chain.match} match the record exactly, ${r.chain.close} match once tips, platform fees or a route hop are counted, ${r.chain.mismatch} ${r.chain.mismatch === 1 ? 'differs' : 'differ'}.` }));
  s.append(lines);
}

function renderConfidence(r) {
  const order = ['verified', 'ok', 'check', 'wrong price'];
  const total = r.trades.length || 1;
  const bar = $('#confBar'); bar.replaceChildren();
  const leg = $('#confLegend'); leg.replaceChildren();
  const what = { verified: 'prices agree and amounts confirmed on Solana', ok: 'prices agree', check: 'small disagreement', 'wrong price': 'the minute\'s market, CoinGecko\'s anomaly flag or the Solana transaction disagrees with the record' };
  for (const k of order) {
    const c = r.counts[k] || 0;
    if (c) bar.append(el('span', { class: `seg c-${k.replace(' ', '-')}`, style: `flex:${c}`, title: `${k}: ${c}` }));
    leg.append(el('span', {}, el('i', { class: `dot c-${k.replace(' ', '-')}` }), `${k} ${c} (${Math.round((c / total) * 100)}%): ${what[k]}`));
  }
}

function renderTokens(r) {
  const tb = $('#tokens tbody'); tb.replaceChildren();
  for (const x of r.byToken.slice(0, 15)) {
    tb.append(el('tr', {},
      el('td', { text: x.symbol || short(x.mint), title: x.mint }),
      el('td', { class: 'num', text: x.sells }),
      el('td', { class: 'num', text: money(x.proceeds) }),
      el('td', { class: 'num', text: money(x.cost) }),
      el('td', { class: `num ${x.gain >= 0 ? 'pos' : 'neg'}`, text: money(x.gain) }),
      el('td', { class: 'num muted', text: x.unknownCostProceeds > 0.005 ? money(x.unknownCostProceeds) : '' })));
  }
}

function renderTrades(r) {
  const tb = $('#trades tbody'); tb.replaceChildren();
  const only = $('#filter').value === 'doubt';
  const rows = r.trades.filter((t) => !only || t.conf.level <= 1);
  if (!rows.length) tb.append(el('tr', {}, el('td', { colspan: 9, class: 'muted', text: only ? 'Nothing to check: every price agrees.' : 'No trades.' })));
  for (const t of rows.slice(-300).reverse()) {
    const label = t.conf.label;
    const chain = t.chain ? { match: 'matches', close: 'matches after fees', mismatch: 'differs', error: 'not reachable' }[t.chain.status] : 'not checked';
    const tr = el('tr', {},
      el('td', { text: new Date(t.time).toISOString().slice(0, 16).replace('T', ' ') }),
      el('td', { text: `${amt(t.sold.amount)} ${tok(t.sold)}`, title: t.sold.mint }),
      el('td', { text: `${amt(t.bought.amount)} ${tok(t.bought)}`, title: t.bought.mint }),
      el('td', { class: 'num', text: money(t.value) }),
      el('td', { class: 'num small', text: t.dailyGapPct == null ? '' : `${t.dailyGapPct > 0 ? '+' : ''}${t.dailyGapPct.toFixed(0)}%`, title: 'How far that day\'s closing price was from the price this trade actually got' }),
      el('td', { text: t.basis === 'average' ? 'both sides' : `${t.basis === 'sold' ? tok(t.sold) : tok(t.bought)} side` }),
      el('td', {}, el('span', { class: `badge c-${label.replace(' ', '-')}`, text: LABELS[label] }), t.conf.reasons.length ? el('div', { class: 'small muted', text: t.conf.reasons.join('; ') }) : ''),
      el('td', { class: 'small', text: chain }),
      el('td', {}, el('a', { href: solscan(t.txHash), target: '_blank', rel: 'noopener', text: 'tx' })));
    tb.append(tr);
  }
}

function renderHoldings(r) {
  const tb = $('#holdings tbody'); tb.replaceChildren();
  const list = r.balances?.data?.attributes?.balances || [];
  const rows = [];
  for (const b of list) {
    const liq = num(b.total_reserve_in_usd);
    const val = num(b.value_usd);
    const amount = num(b.balance);
    if (liq != null && val != null && val > 0.01 && (liq < 1000 || val > liq * 0.1)) {
      rows.push([b.symbol || short(b.address), amount, val, liq, liq < 1000 ? 'pool under $1,000' : 'holding is over 10% of pool liquidity']);
    }
  }
  $('#holdCard').hidden = !rows.length;
  for (const [s, a, v, l, note] of rows) tb.append(el('tr', {}, el('td', { text: s }), el('td', { class: 'num', text: amt(a) }), el('td', { class: 'num', text: money(v, 'usd') }), el('td', { class: 'num', text: money(l, 'usd') }), el('td', { text: note })));
}
const num = (x) => (x == null || x === '' ? null : Number(x));

function renderCg(r) {
  const tb = $('#cgcmp tbody'); tb.replaceChildren();
  const stats = r.cgPnl?.data?.attributes?.token_stats || [];
  const ours = new Map(r.usdByToken.map((x) => [x.mint, x]));
  if (!stats.length) { tb.append(el('tr', {}, el('td', { colspan: 5, class: 'muted', text: r.cgPnl?.error ? `CoinGecko PnL unavailable: ${r.cgPnl.error}` : 'CoinGecko has no PnL for this wallet.' }))); return; }
  for (const s of stats.slice(0, 20)) {
    const o = ours.get(s.address);
    tb.append(el('tr', {},
      el('td', { text: s.symbol || short(s.address), title: s.address }),
      el('td', { class: 'num', text: o ? money(o.gain, 'usd') : 'no sales in period' }),
      el('td', { class: 'num', text: money(num(s.realized_pnl_usd), 'usd') }),
      el('td', { class: 'num', text: money(num(s.average_buy_price_usd), 'usd') }),
      el('td', { class: 'num', text: money(num(s.average_sell_price_usd), 'usd') })));
  }
}

init();
