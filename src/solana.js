// Minimal, dependency-free Solana helpers: base58, address validation,
// JSON-RPC with a request queue, and "what did this transaction do to this
// wallet" (net SOL and token flows), used to check trade records against the
// chain itself.

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out;
}

export function b58decode(str) {
  let n = 0n;
  for (const c of str) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error(`invalid base58 character: ${c}`);
    n = n * 58n + BigInt(i);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of str) { if (c === '1') bytes.unshift(0); else break; }
  return Uint8Array.from(bytes);
}

export function isValidSolanaAddress(str) {
  if (typeof str !== 'string' || str.length < 32 || str.length > 44) return false;
  try { return b58decode(str).length === 32; } catch { return false; }
}

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const SOL_DECIMALS = 9;

// One request at a time, at least `gapMs` apart: keyless RPCs allow only a few
// calls a minute, and a 429 costs more than waiting.
const queue = { last: 0, chain: Promise.resolve() };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function rpcGapMs(env = process.env) {
  if (env.SOLANA_RPC_GAP_MS) return Number(env.SOLANA_RPC_GAP_MS);
  return /tatum\.io/.test(env.SOLANA_RPC_URL || '') ? 12_500 : 120; // Tatum keyless: 5 a minute
}

export function rpc(url, method, params, { timeoutMs = 30_000, gapMs = rpcGapMs(), retries = 3 } = {}) {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      const wait = queue.last + gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      queue.last = Date.now();
      let res, body;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        body = await res.json().catch(() => null);
      } catch (e) {
        if (attempt < retries) continue;
        throw new Error(`Solana RPC ${method} failed: ${e.message}`);
      }
      const limited = res.status === 429 || body?.statusCode === 429 || /limit/i.test(body?.error?.message || '');
      if (limited && attempt < retries) { await sleep(Math.max(gapMs, 15_000)); continue; }
      if (!res.ok || !body || body.error || !('result' in body)) {
        const msg = body?.error?.message || body?.message || `HTTP ${res.status}`;
        throw new Error(`Solana RPC ${method} failed: ${msg}`);
      }
      return body.result;
    }
  };
  const p = queue.chain.then(run, run);
  queue.chain = p.catch(() => {});
  return p;
}

export function getTransaction(url, signature) {
  return rpc(url, 'getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'finalized' }]);
}

// Net effect of a transaction on one wallet.
//
// SOL is measured as the wallet's own lamports plus the lamports of every
// token account it owns. That way rent paid into the wallet's own new token
// accounts, and wrapped SOL (which lives in a token account), cancel out, and
// what is left is SOL that actually went to or came from someone else. The
// network fee is added back when the wallet paid it, and reported separately.
//
// Returns amounts as BigInt base units so nothing is lost to rounding.
export function walletFlows(tx, wallet) {
  if (!tx) throw new Error('transaction not found');
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  const meta = tx.meta;
  const wi = keys.indexOf(wallet);
  const feePayer = keys[0];
  const fee = BigInt(meta.fee);
  const pre = meta.preBalances.map(BigInt);
  const post = meta.postBalances.map(BigInt);

  let solLamports = wi >= 0 ? post[wi] - pre[wi] : 0n;
  if (feePayer === wallet) solLamports += fee;

  const tokens = new Map(); // mint -> { raw: BigInt, decimals }
  const ownAccounts = new Set();
  const add = (list, sign) => {
    for (const b of list || []) {
      if (b.owner !== wallet) continue;
      ownAccounts.add(b.accountIndex);
      const t = tokens.get(b.mint) || { raw: 0n, decimals: b.uiTokenAmount.decimals };
      t.raw += sign * BigInt(b.uiTokenAmount.amount);
      tokens.set(b.mint, t);
    }
  };
  add(meta.preTokenBalances, -1n);
  add(meta.postTokenBalances, 1n);
  for (const i of ownAccounts) solLamports += post[i] - pre[i];
  // Wrapped SOL is already counted inside its token account's lamports.
  tokens.delete(WSOL_MINT);
  for (const [m, t] of tokens) if (t.raw === 0n) tokens.delete(m);

  return {
    signature: tx.transaction.signatures[0],
    blockTime: tx.blockTime,
    slot: tx.slot,
    failed: meta.err != null,
    feePayer,
    fee,
    walletInTx: wi >= 0,
    sol: solLamports,
    tokens,
  };
}

export function toUnits(raw, decimals) {
  const neg = raw < 0n; const s = (neg ? -raw : raw).toString().padStart(decimals + 1, '0');
  const v = decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
  return Number((neg ? '-' : '') + v);
}
