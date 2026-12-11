// LinkCharts server: static files + market-data API with pluggable providers.
// Binds to 127.0.0.1 only, because it stores your API keys in data/config.json.
// Usage: node server.mjs [port] [--open]   (--open launches the browser once it's running)
import http from "node:http";
import crypto from "node:crypto";
import { exec } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDERS as BASE_PROVIDERS, MARKETS, INTERVALS, marketOf, yahoo, ProviderError } from "./providers.mjs";
import { binanceFutures, perpPair } from "./binance-live.mjs";
import { BROKERS, isIndia, parseIndia, INDEX, indexFuture } from "./brokers.mjs";
import { LiveHub } from "./live.mjs";
import { runScreen, performance, SCREENER_MARKETS, SECTORS } from "./screener.mjs";
import { firstPaint } from "./first-paint.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.LINKCHARTS_PORT || process.argv.slice(2).find((a) => /^\d+$/.test(a)) || 5174);
// The installed app keeps its data in the user's app-data folder (the install folder is replaced on updates).
const dataDir = process.env.LINKCHARTS_DATA || path.join(root, "data");
const openBrowser = process.argv.includes("--open");
function launchBrowser(url) {
  const cmd = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => { /* no browser to launch; the URL is printed above */ });
}
const configPath = path.join(dataDir, "config.json");
// Everything the app remembers (watchlists, alerts, drawings, paper trades, layouts, theme…)
// is mirrored here so it survives cleared browser data or a different browser.
const userDataPath = path.join(dataDir, "userdata.json");
function readUserData() {
  try { return JSON.parse(fs.readFileSync(userDataPath, "utf8")); } catch { return { savedAt: 0, items: {} }; }
}
function writeUserData(data) {
  fs.mkdirSync(path.dirname(userDataPath), { recursive: true });
  const tmp = userDataPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, userDataPath); // atomic: a crash mid-write never leaves a half-written file
}
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const SYMBOL_RE = /^[\^A-Z0-9&.\-=]{1,30}$/i;
// Every source, in the order Settings shows them: free first (Binance spot + perpetuals), then Indian brokers.
const PROVIDERS = {};
for (const [id, p] of Object.entries(BASE_PROVIDERS)) {
  PROVIDERS[id] = p;
  if (id === "binance") PROVIDERS.binancefut = binanceFutures;
  if (id === "coingecko") Object.assign(PROVIDERS, BROKERS);
}
// Broker logins come back to this fixed address (it is what you paste into the broker's app settings).
const CALLBACK_PORT = Number(process.env.LINKCHARTS_CALLBACK_PORT) || 5174;
const redirectFor = (id) => `http://127.0.0.1:${CALLBACK_PORT}/api/${id}/callback`;

// ---------------- config (API keys + routing) ----------------

// Secrets (API secrets, tokens, PINs, TOTP keys) are encrypted with the OS keychain in the desktop app
// (Electron safeStorage); "enc:" marks them. Run from source (node server.mjs) they are plain text in data/config.json.
const TOKEN_KEYS = new Set(["accessToken", "feedToken", "refreshToken", "apiSecret", "pin", "totpSecret", "token", "secret", "apiKey", "key"]);
const safe = () => globalThis.__lcSafeStorage || null;
const isSecretKey = (id, k) => TOKEN_KEYS.has(k) || !!BASE_PROVIDERS[id]?.fields?.some((f) => f.key === k && f.secret) || !!PROVIDERS[id]?.fields?.some((f) => f.key === k && f.secret);
function seal(cfg) {
  const s = safe();
  if (!s) return cfg;
  const out = { ...cfg, providers: {} };
  for (const [id, c] of Object.entries(cfg.providers || {})) {
    out.providers[id] = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v === "string" && v && isSecretKey(id, k) ? "enc:" + s.encryptString(v).toString("base64") : v]));
  }
  return out;
}
function unseal(cfg) {
  const s = safe();
  for (const c of Object.values(cfg.providers || {})) {
    for (const [k, v] of Object.entries(c)) {
      if (typeof v !== "string" || !v.startsWith("enc:")) continue;
      try { c[k] = s.decryptString(Buffer.from(v.slice(4), "base64")); } catch { delete c[k]; }  // no keychain: enter it again
    }
  }
  return cfg;
}
function loadConfig() {
  try { return unseal(JSON.parse(fs.readFileSync(configPath, "utf8"))); } catch { return { providers: {}, routing: {} }; }
}
function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = configPath + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(seal(cfg), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, configPath);
}
let config = loadConfig();
config.providers ??= {};
config.routing ??= {};

const isConfigured = (id) => {
  const p = PROVIDERS[id];
  if (p.builtIn) return true;
  const c = config.providers[id];
  return p.fields.every((f) => f.optional || c?.[f.key]) && (!p.ready || p.ready(c));
};
const mask = (v) => (v ? `••••${String(v).slice(-4)}` : "");

/** Default source order per market when routing is "auto". */
// Free sources other than Yahoo/Binance (Upstox, Coinbase, Kraken, CoinGecko) are opt-in via
// the per-market table, so the automatic order only reaches for them as a fallback.
const AUTO_ORDER = {
  india: ["kite", "upstoxlive", "dhan", "angel", "fyers", "eodhd", "twelvedata", "yahoo", "upstox"],
  us: ["alpaca", "polygon", "tiingo", "twelvedata", "fmp", "eodhd", "tradier", "marketstack", "alphavantage", "yahoo"],
  global: ["eodhd", "twelvedata", "fmp", "marketstack", "alphavantage", "yahoo"],
  crypto: ["binance", "binancefut", "coinbase", "alpaca", "tiingo", "twelvedata", "polygon", "kraken", "yahoo", "coingecko"],
  forex: ["twelvedata", "polygon", "tiingo", "fmp", "eodhd", "alphavantage", "yahoo"],
  futures: ["yahoo"],
};
// A key-less provider (like CoinGecko without its optional key) only joins "auto" when the user saved settings for it.
const keyOptional = (id) => PROVIDERS[id].fields?.length && PROVIDERS[id].fields.every((f) => f.optional);

function candidateSources(symbol, interval) {
  const market = marketOf(symbol);
  const chosen = config.routing[market];
  const explicit = chosen && chosen !== "auto";
  const order = explicit ? [chosen, "yahoo"] : AUTO_ORDER[market];
  return [...new Set(order)].filter((id) => {
    const p = PROVIDERS[id];
    if (!p || !isConfigured(id) || !p.markets.includes(market) || (p.supports && !p.supports(symbol, interval))) return false;
    if (id === "yahoo" && /-FUT\.(NFO|BFO|MCX)$/.test(symbol)) return false;  // Yahoo has no Indian futures
    return explicit || !keyOptional(id) || !!config.providers[id];
  });
}

// ---------------- caching ----------------

const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 800) cache.delete(cache.keys().next().value);
  return value;
}

// Yahoo's chartPreviousClose is the close before the *requested range*; derive the real previous session close.
const dayKey = (unix, off) => new Date((unix + off) * 1000).toISOString().slice(0, 10);
/** quote / header for symbols Yahoo doesn't know: Binance perpetuals, broker futures */
function istOpen(symbol) {
  const t = (Date.now() / 1000 + 19800) % 86400, wd = new Date(Date.now() + 19800e3).getUTCDay();
  if (wd === 0 || wd === 6) return false;
  return /\.MCX$/.test(symbol) ? t >= 9 * 3600 && t < 23.5 * 3600 : t >= 9.25 * 3600 && t < 15.5 * 3600;
}
async function snapshotOther(symbol) {
  if (perpPair(symbol)) return binanceFutures.meta(symbol);
  if (isIndia(symbol)) {
    const r = await chartRaw(symbol, "1d");
    const c = r.candles, last = c[c.length - 1], prev = c[c.length - 2];
    const live = hub.subs.get(symbol)?.last?.ltp;
    const p = parseIndia(symbol);
    return {
      symbol, name: p.kind === "fut" ? `${p.base} nearest future (${p.ex})` : INDEX[symbol]?.name || p.base, exchange: p.ex || "NSE", currency: "INR", type: p.kind === "fut" ? "FUTURE" : "EQUITY",
      gmtoffset: 19800, timezone: "Asia/Kolkata", price: live ?? last?.close, prevClose: prev?.close, dayHigh: last?.high, dayLow: last?.low, volume: last?.volume,
      marketTime: Math.floor(Date.now() / 1000), market: "india", marketOpen: istOpen(symbol), spark: c.slice(-5).map((x) => x.close),
    };
  }
  throw new ProviderError("No quote for this symbol", 404);
}
async function snapshot(symbol) {
  if (perpPair(symbol) || /-FUT\.(NFO|BFO|MCX)$/.test(symbol)) return cached(`snap:${symbol}`, 15_000, () => snapshotOther(symbol));
  return cached(`snap:${symbol}`, 15_000, async () => {
    const daily = await yahoo.raw(symbol, "1d", "5d");
    const c = daily.candles, m = daily.meta;
    const lastIsToday = c.length && m.marketTime && dayKey(c[c.length - 1].time, m.gmtoffset) === dayKey(m.marketTime, m.gmtoffset);
    m.prevClose = (lastIsToday ? c[c.length - 2] : c[c.length - 1])?.close ?? m.prevClose;
    m.market = marketOf(symbol);
    const now = Date.now() / 1000;
    m.marketOpen = m.market === "crypto" ? true : !!(m.session && now >= m.session.start && now < m.session.end);
    m.spark = c.slice(-5).map((x) => x.close);
    return m;
  });
}

// ---------------- API ----------------

async function chartRaw(symbol, interval) {
  const sources = candidateSources(symbol, interval);
  const errors = [];
  let candles = null, used = null;
  for (const id of sources) {
    try {
      const ttl = interval.endsWith("m") ? 8_000 : 60_000;
      candles = await cached(`c:${id}:${symbol}:${interval}`, ttl, () => PROVIDERS[id].candles(symbol, interval, config.providers[id] || {}));
      if (!candles.length) throw new ProviderError("returned no candles", 404);
      used = PROVIDERS[id];
      break;
    } catch (err) {
      errors.push(`${PROVIDERS[id].name}: ${err.message}`);
    }
  }
  if (!used && /-FUT\.(NFO|BFO|MCX)$/.test(symbol) && !Object.keys(BROKERS).some((id) => isConfigured(id))) {
    throw new ProviderError("Futures need a connected broker (Zerodha, Upstox, Dhan or Angel One): press 🔌 Connect a broker", 404);
  }
  if (!used) throw new ProviderError(errors.join(" · ") || "No data source supports this symbol", 404);
  return { candles, used, errors };
}
async function chart(symbol, interval) {
  const { candles, used, errors } = await chartRaw(symbol, interval);
  let meta;
  try { meta = await snapshot(symbol); } catch {
    const last = candles[candles.length - 1];
    const india = marketOf(symbol) === "india";
    meta = { symbol, name: symbol, exchange: "", currency: india ? "INR" : "", gmtoffset: india ? 19800 : 0, price: last.close, prevClose: candles[candles.length - 2]?.close, market: marketOf(symbol), marketOpen: india ? istOpen(symbol) : false };
  }
  // a broker's live price on the header while its feed runs
  const tick = used.broker ? hub.subs.get(symbol)?.last : null;
  if (tick?.ltp) meta = { ...meta, price: tick.ltp };
  return {
    meta, candles,
    source: {
      id: used.id, name: used.broker ? `${used.short} (live)` : used.name, live: !!used.live, beta: !!used.beta,
      // brokers: live candles built on this computer from the tick feed (intraday timeframes; daily bars refresh)
      stream: used.broker ? (/m$/.test(interval) ? `/api/stream?symbol=${encodeURIComponent(symbol)}&interval=${interval}` : null) : used.stream?.(symbol, interval) || null,
    },
    fallback: errors.length ? errors : null,
  };
}

function providersView() {
  return {
    markets: MARKETS,
    routing: Object.fromEntries(Object.keys(MARKETS).map((m) => [m, config.routing[m] || "auto"])),
    providers: Object.values(PROVIDERS).map((p) => ({
      id: p.id, name: p.name, builtIn: !!p.builtIn, markets: p.markets, note: p.note, live: !!p.live,
      configured: isConfigured(p.id), broker: !!p.broker, beta: !!p.beta, short: p.short || p.name, price: p.price || "",
      guide: p.guide || null, expiresAt: p.expiresAt && isConfigured(p.id) ? p.expiresAt(config.providers[p.id]) : 0,
      // Brokers you log in to (Zerodha): keys saved but today's login still needed.
      ...(p.login ? {
        login: {
          label: p.login.label, needed: !isConfigured(p.id), user: config.providers[p.id]?.user || "", direct: !!p.login.direct,
          keysSaved: p.fields.every((f) => f.optional || config.providers[p.id]?.[f.key]) && (!p.login.needsKeys || p.login.needsKeys(config.providers[p.id]) || !!config.providers[p.id]?.accessToken),
          redirect: p.login.direct ? null : redirectFor(p.id),
        },
      } : {}),
      fields: (p.fields || []).map((f) => ({ ...f, value: f.secret ? mask(config.providers[p.id]?.[f.key]) : config.providers[p.id]?.[f.key] || "" })),
    })),
  };
}

async function readBody(req, maxChars = 20_000) {
  let s = "";
  for await (const chunk of req) { s += chunk; if (s.length > maxChars) throw new ProviderError("Body too large", 413); }
  return s ? JSON.parse(s) : {};
}

async function handleApi(req, url) {
  const p = url.pathname;
  if (p === "/api/chart") {
    const symbol = url.searchParams.get("symbol") || "";
    const interval = url.searchParams.get("interval") || "1d";
    if (!SYMBOL_RE.test(symbol) || !INTERVALS.includes(interval)) throw new ProviderError("Bad symbol or interval", 400);
    return chart(symbol, interval);
  }
  if (p === "/api/quotes") {
    const symbols = (url.searchParams.get("symbols") || "").split(",").filter((s) => SYMBOL_RE.test(s)).slice(0, 80);
    const results = await Promise.allSettled(symbols.map((s) => snapshot(s)));
    return results.map((r, i) => (r.status === "fulfilled" ? r.value : { symbol: symbols[i], error: true }));
  }
  if (p === "/api/search") {
    const q = (url.searchParams.get("q") || "").slice(0, 60);
    if (!q.trim()) return [];
    const json = await cached(`s:${q}`, 300_000, async () => {
      const res = await fetch(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=20&newsCount=0&listsCount=0`, { headers: { "User-Agent": "Mozilla/5.0" } });
      return res.json();
    });
    // gold / silver perpetuals first (Yahoo's "gold" is a delayed future), then Yahoo, then Indian futures and other perpetuals
    const perps = await binanceFutures.search(q).catch(() => []);
    const metals = perps.filter((x) => /^XA[UG]USD$/.test(x.symbol)), others = perps.filter((x) => !/^XA[UG]USD$/.test(x.symbol));
    const Q = q.trim().toUpperCase();
    const fut = [];
    for (const [sym, v] of Object.entries(INDEX)) {
      const f = indexFuture(sym);
      if (f && (v.fut.split("@")[0].startsWith(Q) || v.name.toUpperCase().startsWith(Q))) fut.push({ symbol: f, name: `${v.name} nearest future`, exchange: f.endsWith("BFO") ? "BFO" : "NFO", type: "Future", market: "india" });
    }
    const yq = (json.quotes || [])
      .filter((x) => x.symbol && ["EQUITY", "ETF", "INDEX", "CRYPTOCURRENCY", "CURRENCY", "FUTURE", "MUTUALFUND"].includes(x.quoteType))
      .map((x) => ({ symbol: x.symbol, name: x.longname || x.shortname || x.symbol, exchange: x.exchDisp, type: x.typeDisp || x.quoteType, market: marketOf(x.symbol) }));
    if (/^[A-Z0-9&]+-FUT\.(NFO|BFO|MCX)$/.test(Q) && !fut.some((x) => x.symbol === Q)) fut.unshift({ symbol: Q, name: `${Q.split("-")[0]} nearest future`, exchange: Q.split(".")[1], type: "Future", market: "india" });
    const all = [...metals, ...yq, ...fut, ...others];
    const exact = all.findIndex((x) => x.symbol.toUpperCase() === Q);  // the exact symbol typed comes first
    if (exact > 0) all.unshift(...all.splice(exact, 1));
    return all;
  }
  if (p === "/api/screener/meta") return { markets: Object.fromEntries(Object.entries(SCREENER_MARKETS).map(([k, m]) => [k, { label: m.label, exchanges: m.exchanges, universes: m.universes || null, currency: m.currency, source: m.source || "Yahoo screener" }])), sectors: SECTORS };
  if (p === "/api/screener" && req.method === "POST") return runScreen(await readBody(req));
  if (p === "/api/perf") {
    const symbols = (url.searchParams.get("symbols") || "").split(",").filter((s) => SYMBOL_RE.test(s));
    return performance(symbols);
  }
  if (p === "/api/userdata" && req.method === "GET") return readUserData();
  if (p === "/api/userdata" && req.method === "POST") {
    const body = await readBody(req, 20_000_000);
    if (!body || typeof body.items !== "object" || !Number.isFinite(body.savedAt)) throw new ProviderError("Bad user data", 400);
    const items = Object.fromEntries(Object.entries(body.items).filter(([k, v]) => k.startsWith("bz:") && typeof v === "string"));
    writeUserData({ savedAt: body.savedAt, items });
    return { ok: true, keys: Object.keys(items).length, path: "data/userdata.json" };
  }
  if (p === "/api/providers" && req.method === "GET") return providersView();
  if (p === "/api/routing" && req.method === "POST") {
    const body = await readBody(req);
    for (const [m, id] of Object.entries(body)) {
      if (MARKETS[m] && (id === "auto" || PROVIDERS[id])) config.routing[m] = id;
    }
    saveConfig(config);
    cache.clear();
    return providersView();
  }
  // Broker login (Zerodha): the page opens the broker's login page; the broker sends the browser back here.
  const lm = /^\/api\/providers\/([a-z]+)\/(login|logout)$/.exec(p);
  if (lm && PROVIDERS[lm[1]]?.login && req.method === "POST") {
    const prov = PROVIDERS[lm[1]], c = config.providers[prov.id] || {};
    if (lm[2] === "logout") {
      const { accessToken, tokenAt, user, feedToken, refreshToken, expiresAt, ...keep } = c;
      config.providers[prov.id] = keep; saveConfig(config); cache.clear();
      return providersView();
    }
    if (!prov.fields.every((f) => f.optional || c?.[f.key])) throw new ProviderError("Fill in and save the boxes above first", 400);
    if (prov.login.direct) {  // Angel One: PIN + TOTP, no browser page
      config.providers[prov.id] = { ...c, ...(await prov.direct(c)) };
      saveConfig(config); cache.clear();
      return { done: true, ...providersView() };
    }
    if (prov.login.needsKeys && !prov.login.needsKeys(c)) throw new ProviderError("Save the API key and secret for the Log in button (or paste an access token)", 400);
    await ensureCallbackListener();
    const state = crypto.randomBytes(12).toString("hex");
    loginStates.set(state, Date.now());
    return { url: await prov.login.url(c, redirectFor(prov.id), state), redirect: redirectFor(prov.id) };
  }
  if (p === "/api/brokers/status") return { ...hub.status(), callbackPort: CALLBACK_PORT, callbackListening: callbackOk() };
  // order flow (live): Binance trades, or a connected broker's ticks
  const om = /^\/api\/orderflow\/(bars|levels|bigtrades)$/.exec(p);
  if (om) {
    const symbol = url.searchParams.get("symbol") || "";
    const after = Math.floor(Number(url.searchParams.get("after")) || 0);
    if (!SYMBOL_RE.test(symbol)) return { ok: false, error: "bad symbol" };
    return hub[om[1]](symbol, after);
  }
  if (p === "/api/orderflow/watchlist" && req.method === "POST") {
    const body = await readBody(req, 100_000);
    return { ok: true, n: hub.setWatch(Array.isArray(body.symbols) ? body.symbols : []) };
  }
  if (p === "/api/orderflow/status") return hub.status();
  // optional phone push for level alerts: only to the URL you saved yourself (an ntfy topic or any webhook)
  if (p === "/api/notify" && req.method === "GET") return { url: config.notify?.url || "" };
  if (p === "/api/notify/config" && req.method === "POST") {
    const body = await readBody(req);
    const u = String(body.url || "").trim();
    if (u && !/^https:\/\/[^\s]+$/i.test(u)) throw new ProviderError("Use an https:// address", 400);
    config.notify = u ? { url: u } : null;
    saveConfig(config);
    if (u) await pushNote("LinkCharts", "Phone alerts are on.").catch(() => {});
    return { ok: true, url: u };
  }
  if (p === "/api/notify" && req.method === "POST") {
    if (!config.notify?.url) return { ok: false, off: true };
    const body = await readBody(req);
    const clean = (v, n) => String(v || "").replace(/[\x00-\x1f]+/g, " ").slice(0, n).trim();
    const t = Date.now(), day = new Date().toDateString();
    if (notifyLimit.day !== day) Object.assign(notifyLimit, { day, n: 0 });
    if (t - notifyLimit.last < 10_000) return { ok: false, error: "too soon after the last one" };
    if (notifyLimit.n >= 60) return { ok: false, error: "daily limit reached" };
    notifyLimit.last = t; notifyLimit.n++;
    await pushNote(clean(body.title, 80) || "Level alert", clean(body.message, 300));
    return { ok: true };
  }
  const pm = /^\/api\/providers\/([a-z]+)(\/test)?$/.exec(p);
  if (pm && PROVIDERS[pm[1]] && !PROVIDERS[pm[1]].builtIn) {
    const prov = PROVIDERS[pm[1]];
    if (pm[2] && req.method === "POST") {
      if (!isConfigured(prov.id)) throw new ProviderError("Save the key first", 400);
      const started = Date.now();
      const candles = await prov.candles(prov.testSymbol, "1d", config.providers[prov.id]);
      return { ok: true, symbol: prov.testSymbol, candles: candles.length, ms: Date.now() - started };
    }
    if (req.method === "POST") {
      const body = await readBody(req);
      const next = { ...(config.providers[prov.id] || {}) };
      for (const f of prov.fields) {
        const v = typeof body[f.key] === "string" ? body[f.key].trim() : "";
        if (v && !v.startsWith("••••")) next[f.key] = v; // masked value = unchanged
      }
      // New keys mean a new login.
      const before = config.providers[prov.id] || {};
      if (prov.login && ["apiKey", "apiSecret", "clientId", "clientCode"].some((k) => next[k] !== before[k]) && !(typeof body.accessToken === "string" && body.accessToken && !body.accessToken.startsWith("••••"))) {
        delete next.accessToken; delete next.tokenAt; delete next.user; delete next.feedToken; delete next.expiresAt;
      }
      // a pasted access token (Dhan) starts its 24 hours now
      if (prov.id === "dhan" && typeof body.accessToken === "string" && body.accessToken && !body.accessToken.startsWith("••••")) { next.tokenAt = Date.now(); delete next.expiresAt; }
      config.providers[prov.id] = next;
      saveConfig(config);
      cache.clear();
      return providersView();
    }
    if (req.method === "DELETE") {
      delete config.providers[prov.id];
      for (const [m, id] of Object.entries(config.routing)) if (id === prov.id) config.routing[m] = "auto";
      saveConfig(config);
      cache.clear();
      return providersView();
    }
  }
  throw new ProviderError("Not found", 404);
}

/** Where the broker sends you after logging in: saves today's token and says so in the browser tab. */
async function brokerCallback(prov, url, res) {
  const page = (title, msg) => res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html><meta charset="utf-8"><title>LinkCharts</title>
<body style="font:16px system-ui;background:#0f1115;color:#e6e8eb;display:grid;place-items:center;height:90vh;margin:0"><div style="text-align:center">
<h2>${title}</h2><p style="color:#8a919c">${msg}</p></div></body>`);
  const esc = (s) => String(s).replace(/[<>&"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const state = url.searchParams.get("state");
  if (state && !loginStates.has(state)) return page("Login expired", "Go back to LinkCharts and press Log in again.");
  if (state) loginStates.delete(state);
  try {
    const c = config.providers[prov.id] || {};
    config.providers[prov.id] = { ...c, ...(await prov.exchange(c, url.searchParams, redirectFor(prov.id))) };
    saveConfig(config);
    cache.clear();
    page(`✓ Connected to ${esc(prov.short || prov.name)}`, `${config.providers[prov.id].user ? `Logged in as ${esc(config.providers[prov.id].user)}. ` : ""}You can close this tab and go back to LinkCharts.`);
  } catch (e) {
    page("Couldn't log in", `${esc(e.message)}<br>Check the keys in LinkCharts (Connect a broker), then log in again.`);
  }
}

// ---------------- live: order flow + broker candles ----------------

const hub = new LiveHub({ dataDir, getCfg: (id) => config.providers[id], routing: () => config.routing.india });
const loginStates = new Map();  // state -> time (Upstox sends it back; others ignore it)
setInterval(() => { for (const [k, t] of loginStates) if (Date.now() - t > 15 * 60_000) loginStates.delete(k); }, 60_000).unref();
const notifyLimit = { day: "", n: 0, last: 0 };
async function pushNote(title, message) {
  const u = config.notify?.url;
  if (!u) return;
  // ntfy understands a plain-text body with a Title header; other webhooks get the same text
  await fetch(u, { method: "POST", headers: { Title: title.replace(/[^\x20-\x7e]/g, ""), Priority: "high", Tags: "zap", "Content-Type": "text/plain; charset=utf-8" }, body: message || title, signal: AbortSignal.timeout(10_000) });
}

// Angel One logs in again by itself (PIN + TOTP) when its day has ended.
async function autoRelogin() {
  for (const [id, prov] of Object.entries(BROKERS)) {
    const c = config.providers[id];
    if (!prov.login?.direct || !c || prov.ready(c) || !prov.fields.every((f) => f.optional || c[f.key])) continue;
    try { config.providers[id] = { ...c, ...(await prov.direct(c)) }; saveConfig(config); cache.clear(); console.log(`${prov.short}: logged in again for today`); }
    catch (e) { console.warn(`${prov.short}: automatic login failed: ${e.message}`); }
  }
}
setTimeout(autoRelogin, 2000).unref?.();
setInterval(autoRelogin, 10 * 60_000).unref();

/** /api/stream: live candles for a broker symbol as Server-Sent Events, in Binance's kline message shape */
async function liveStream(req, res, url) {
  const symbol = url.searchParams.get("symbol") || "", interval = url.searchParams.get("interval") || "1m";
  const sec = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "60m": 3600 }[interval];
  if (!SYMBOL_RE.test(symbol) || !sec) return res.writeHead(400).end();
  let seed = null;
  try { const r = await chartRaw(symbol, interval); seed = r.candles[r.candles.length - 1] || null; } catch { /* no history: bars start from the first tick */ }
  const l = await hub.listen(symbol, onTick);
  if (l.error) { res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }); res.end(`event: error\ndata: ${JSON.stringify(l.error)}\n\n`); return; }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
  res.write(": live\n\n");
  const open = /\.MCX$/.test(symbol) ? 9 * 3600 : 9 * 3600 + 15 * 60;
  const bucketOf = (t) => (seed && t >= seed.time ? seed.time + Math.floor((t - seed.time) / sec) * sec : t - ((t + 19800 - open) % sec + sec) % sec);
  let bar = seed ? { ...seed } : null, vol0 = null, volBase = seed?.volume || 0, sent = 0;
  function onTick(t) {
    const now = Math.floor(t.at), b = bucketOf(now);
    if (!bar || b > bar.time) { bar = { time: b, open: t.ltp, high: t.ltp, low: t.ltp, close: t.ltp, volume: 0 }; volBase = 0; vol0 = t.vol ?? null; }
    else { bar.high = Math.max(bar.high, t.ltp); bar.low = Math.min(bar.low, t.ltp); bar.close = t.ltp; }
    if (t.vol != null) { if (vol0 == null) vol0 = t.vol; bar.volume = volBase + Math.max(0, t.vol - vol0); }
    const n = Date.now();
    if (n - sent < 250) return;  // at most 4 updates a second
    sent = n;
    res.write(`data: ${JSON.stringify({ k: { t: bar.time * 1000, o: bar.open, h: bar.high, l: bar.low, c: bar.close, v: bar.volume } })}\n\n`);
  }
  const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
  req.on("close", () => { clearInterval(ping); l.stop(); });
}

// The redirect address is fixed at port 5174. When LinkCharts runs on another port (5174 was busy), a small listener
// on 5174 only takes the broker's redirect, while a login is under way.
let cbServer = null;
const callbackOk = () => port === CALLBACK_PORT || !!cbServer?.listening;
async function ensureCallbackListener() {
  if (callbackOk()) return;
  cbServer = http.createServer((req, res) => {
    const u = new URL(req.url, "http://localhost");
    const m = /^\/api\/([a-z]+)\/callback$/.exec(u.pathname);
    if (m && PROVIDERS[m[1]]?.login) return brokerCallback(PROVIDERS[m[1]], u, res);
    res.writeHead(404).end("not found");
  });
  await new Promise((resolve) => cbServer.once("error", () => { cbServer = null; resolve(); }).listen(CALLBACK_PORT, "127.0.0.1", resolve));
  if (!cbServer) throw new ProviderError(`Port ${CALLBACK_PORT} is busy (another LinkCharts?). Close it and try again.`, 409);
}

export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const cb = /^\/api\/([a-z]+)\/callback$/.exec(url.pathname);
  if (cb && PROVIDERS[cb[1]]?.login) return brokerCallback(PROVIDERS[cb[1]], url, res);
  if (url.pathname === "/api/stream") return liveStream(req, res, url).catch(() => { try { res.end(); } catch { /* closed */ } });
  if (url.pathname.startsWith("/api/")) {
    try {
      const data = await handleApi(req, url);
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(err.status && err.status >= 400 && err.status < 600 ? err.status : 502, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: err.message }));
    }
    return;
  }
  if (url.pathname.startsWith("/data/")) { res.writeHead(404).end("not found"); return; } // never serve stored keys
  const file = path.join(root, url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404).end("not found");
    return;
  }
  if (file === path.join(root, "index.html")) {
    // the page opens in the saved theme from the first frame; if that fails, it is served as it is
    let html = fs.readFileSync(file, "utf8");
    try { html = firstPaint(html, fs.readFileSync(path.join(root, "src", "themes.js"), "utf8"), readUserData()); }
    catch (e) { console.warn("first-paint theme not applied:", e.message); html = html.replace("<!--LC_FIRST_PAINT-->", ""); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(html);
    return;
  }
  res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(file).pipe(res);
}).on("error", (e) => {
  if (e.code !== "EADDRINUSE") throw e;
  // Probably LinkCharts is already running (e.g. started twice): just open it.
  console.log(`Port ${port} is already in use. If LinkCharts is already running, open http://localhost:${port}`);
  if (openBrowser) launchBrowser(`http://localhost:${port}`);
}).listen(port, "127.0.0.1", () => {
  console.log(`LinkCharts running at http://localhost:${port}`);
  if (typeof WebSocket !== "function") console.warn("This Node.js has no built-in WebSocket: live order flow and broker feeds need Node.js 22 or newer.");
  console.log("Keep this window open while you use LinkCharts. Close it (or press Ctrl+C) to stop.");
  if (openBrowser) launchBrowser(`http://localhost:${port}`);
});
