// CoinGecko API client. Uses the Pro API when COINGECKO_PRO_API_KEY is set
// (the hackathon's Analyst key), the Demo API when COINGECKO_DEMO_API_KEY is
// set, and the keyless public API otherwise (slow, heavily rate limited).
const BASES = {
  pro: 'https://pro-api.coingecko.com/api/v3',
  demo: 'https://api.coingecko.com/api/v3',
  public: 'https://api.coingecko.com/api/v3',
};

export function cgConfig(env = process.env) {
  // LONG_TAIL_API_KEY: the hackathon key, if it lives in the environment instead of .env.
  const pro = env.COINGECKO_PRO_API_KEY || env.LONG_TAIL_API_KEY;
  if (pro) return { plan: 'pro', base: BASES.pro, header: ['x-cg-pro-api-key', pro] };
  if (env.COINGECKO_DEMO_API_KEY) return { plan: 'demo', base: BASES.demo, header: ['x-cg-demo-api-key', env.COINGECKO_DEMO_API_KEY] };
  return { plan: 'public', base: BASES.public, header: null };
}

const cache = new Map(); // path -> { at, data }
const inflight = new Map();
let lastCallAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function cg(path, { ttlMs = 60_000, cfg = cgConfig(), retries = 4 } = {}) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttlMs) return hit.data;
  if (inflight.has(path)) return inflight.get(path);
  const p = (async () => {
    // Space out keyless calls; the paid plans allow far more.
    const gap = cfg.plan === 'pro' ? 0 : cfg.plan === 'demo' ? 2_100 : 6_000;
    for (let attempt = 0; ; attempt++) {
      const wait = lastCallAt + gap - Date.now();
      if (wait > 0) await sleep(wait);
      lastCallAt = Date.now();
      const headers = { accept: 'application/json' };
      if (cfg.header) headers[cfg.header[0]] = cfg.header[1];
      let res;
      try {
        res = await fetch(cfg.base + path, { headers, signal: AbortSignal.timeout(20_000) });
      } catch (e) {
        if (attempt < retries) { await sleep(2_000 * (attempt + 1)); continue; }
        throw new Error(`CoinGecko ${path}: ${e.message}`);
      }
      if (res.status === 429 && attempt < retries) {
        await sleep(Math.min(60_000, 10_000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) {
        // Serve stale data rather than nothing if we have it.
        if (hit) return hit.data;
        throw new Error(`CoinGecko ${path}: HTTP ${res.status}`);
      }
      const data = await res.json();
      cache.set(path, { at: Date.now(), data });
      return data;
    }
  })().finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

export function cacheAge(path) {
  const hit = cache.get(path);
  return hit ? Date.now() - hit.at : null;
}

export function seedCache(path, data, at = Date.now()) {
  cache.set(path, { at, data });
}
