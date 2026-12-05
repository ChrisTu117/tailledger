// TailLedger HTTP server: zero dependencies (Node 20+).
//   node src/server.js            live (needs COINGECKO_PRO_API_KEY)
//   node src/server.js --sample   serves the recorded report in data/sample-report.json
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadEnv } from './env.js';
import { cgConfig } from './coingecko.js';
import { isValidSolanaAddress } from './solana.js';
import { buildReport } from './report.js';
import { CURRENCIES } from './fx.js';
import { disposalsCsv, tradesCsv } from './csv.js';

loadEnv();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const SAMPLE = path.join(ROOT, 'data', 'sample-report.json');
const PORT = Number(process.env.PORT || 8791);
const sampleMode = process.argv.includes('--sample') || process.env.TAILLEDGER_SAMPLE === '1';
const RPC = process.env.SOLANA_RPC_URL || '';

const jobs = new Map(); // id -> { state, progress, report, error, at }
if (sampleMode) {
  const report = JSON.parse(fs.readFileSync(SAMPLE, 'utf8'));
  report.sample = true;
  jobs.set('sample', { state: 'done', progress: 'Recorded sample', report, at: Date.now() });
}

function startJob(params) {
  const id = crypto.randomBytes(6).toString('hex');
  const job = { state: 'running', progress: 'Starting', at: Date.now(), params };
  jobs.set(id, job);
  buildReport({ ...params, rpcUrl: RPC, progress: (p) => { job.progress = p; } })
    .then((r) => { job.report = r; job.state = 'done'; job.progress = 'Done'; })
    .catch((e) => { job.state = 'error'; job.error = e.message; console.error(e); });
  // Keep memory bounded.
  for (const [k, j] of jobs) if (k !== 'sample' && Date.now() - j.at > 6 * 3_600_000) jobs.delete(k);
  return id;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
function send(res, code, body, type = 'application/json', extra = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function readJson(req) {
  let s = ''; for await (const c of req) { s += c; if (s.length > 10_000) throw new Error('body too large'); }
  return JSON.parse(s || '{}');
}

export function parsePeriod({ period, year, from, to }, now = Date.now()) {
  if (period === 'year') {
    const y = Number(year) || new Date(now).getUTCFullYear();
    return { fromMs: Date.UTC(y, 0, 1), toMs: Math.min(now, Date.UTC(y + 1, 0, 1)) };
  }
  if (period === 'custom') {
    const a = Date.parse(from), b = Date.parse(to);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) throw new Error('invalid custom period');
    return { fromMs: a, toMs: Math.min(now, b) };
  }
  const days = { '30d': 30, '90d': 90, '365d': 365 }[period] || 90;
  return { fromMs: now - days * 86_400_000, toMs: now };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/status') {
      return send(res, 200, { plan: cgConfig().plan, sampleMode, rpc: RPC ? new URL(RPC).host : null, currencies: CURRENCIES });
    }
    if (p === '/api/report' && req.method === 'POST') {
      if (sampleMode) return send(res, 200, { id: 'sample' });
      const b = await readJson(req);
      if (!isValidSolanaAddress(b.wallet)) return send(res, 400, { error: 'That is not a Solana address.' });
      const currency = String(b.currency || 'usd').toLowerCase();
      if (!CURRENCIES.includes(currency)) return send(res, 400, { error: 'Unsupported currency.' });
      const { fromMs, toMs } = parsePeriod(b);
      const chainCheck = b.chainCheck === 'all' ? 'all' : Math.max(0, Math.min(200, Number(b.chainCheck ?? 10)));
      return send(res, 200, { id: startJob({ wallet: b.wallet, currency, fromMs, toMs, chainCheck }) });
    }
    let m;
    if ((m = p.match(/^\/api\/job\/([a-z0-9]+)$/))) {
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: 'not_found' });
      return send(res, 200, { state: j.state, progress: j.progress, error: j.error, report: j.state === 'done' ? j.report : undefined });
    }
    if ((m = p.match(/^\/api\/job\/([a-z0-9]+)\/(disposals|trades)\.csv$/))) {
      const j = jobs.get(m[1]);
      if (!j?.report) return send(res, 404, { error: 'not_found' });
      const csv = m[2] === 'disposals' ? disposalsCsv(j.report) : tradesCsv(j.report);
      const name = `tailledger-${j.report.wallet.slice(0, 6)}-${m[2]}-${j.report.currency}.csv`;
      return send(res, 200, csv, 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="${name}"` });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'not_found' });
    const file = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'not found', 'text/plain');
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: e.message });
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`TailLedger on http://localhost:${PORT} (CoinGecko plan: ${cgConfig().plan}${sampleMode ? ', recorded sample' : ''})`));
}
