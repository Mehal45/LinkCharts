// Indian brokers: your own broker account gives LinkCharts real-time NSE / BSE / F&O / MCX data.
//   Zerodha Kite Connect, Upstox, Dhan, Angel One SmartAPI.
// Each broker: what to save (fields), how to log in (OAuth in the browser with a redirect back to this computer, or
// Angel's PIN + TOTP), when the day's login runs out, which instrument a symbol is, historical candles and a live
// tick feed (normalised to { ltp, vol (day volume), bid, ask, tb, ts (total buy / sell qty), d5b, d5a (5-level
// depth) }).
// Your keys and tokens are only kept in LinkCharts' data folder on this computer (encrypted where the OS allows,
// see server.mjs) and only ever sent to the broker itself. Market data only: nothing here places orders.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { getJson, getText, ProviderError } from "./providers.mjs";

const gunzip = promisify(zlib.gunzip);
const DAY = 86400;
const IST = 19800;
const now = () => Math.floor(Date.now() / 1000);
const SECONDS = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "60m": 3600, "1d": DAY, "1wk": 7 * DAY, "1mo": 30 * DAY };
const istDate = (u) => new Date((u + IST) * 1000).toISOString().slice(0, 10);
const istStamp = (u) => new Date((u + IST) * 1000).toISOString().slice(0, 19).replace("T", " ");
/** "2026-10-14T09:15:00+05:30" / "2026-10-14 09:15:00" (India time) -> unix seconds */
function istUnix(s) {
  if (typeof s === "number") return s > 1e12 ? Math.floor(s / 1000) : s;
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) return Math.floor(Date.parse(s) / 1000);
  return Math.floor(Date.parse(s.replace(" ", "T") + "+05:30") / 1000);
}
const dateNoon = (s) => Date.parse(s.slice(0, 10) + "T12:00:00Z") / 1000;  // day candles: keep the calendar date
/** the last time (unix ms) a login made before it stops working: hh:mm India time */
function lastReset(h, m = 0) {
  const ist = Date.now() + IST * 1000;
  let r = Math.floor(ist / 864e5) * 864e5 + (h * 60 + m) * 60e3;
  if (r > ist) r -= 864e5;
  return r - IST * 1000;
}

// ---------------- symbols ----------------
// Canonical symbols: RELIANCE.NS / RELIANCE.BO (stocks), ^NSEI, ^NSEBANK ... (indices), NIFTY-FUT.NFO /
// SENSEX-FUT.BFO / CRUDEOIL-FUT.MCX (the nearest future of that name; stock futures too: RELIANCE-FUT.NFO).
export const INDEX = {
  "^NSEI": { name: "Nifty 50", kite: 256265, upstox: "NSE_INDEX|Nifty 50", dhan: 13, angel: "99926000", fut: "NIFTY" },
  "^NSEBANK": { name: "Nifty Bank", kite: 260105, upstox: "NSE_INDEX|Nifty Bank", dhan: 25, angel: "99926009", fut: "BANKNIFTY" },
  "^CNXIT": { name: "Nifty IT", kite: 259849, upstox: "NSE_INDEX|Nifty IT", dhan: 29, angel: "99926008" },
  "^CNXFIN": { name: "Nifty Financial Services", kite: 257801, upstox: "NSE_INDEX|Nifty Fin Service", dhan: 27, angel: "99926037", fut: "FINNIFTY" },
  "^NSMIDCP": { name: "Nifty Next 50", kite: 270857, upstox: "NSE_INDEX|Nifty Next 50", dhan: 38, fut: "NIFTYNXT50" },
  "^INDIAVIX": { name: "India VIX", kite: 264969, upstox: "NSE_INDEX|India VIX", dhan: 21 },
  "^BSESN": { name: "Sensex", kite: 265, upstox: "BSE_INDEX|SENSEX", dhan: 51, angel: "99919000", bse: true, fut: "SENSEX@BFO" },
};
/** an index's nearest future (for its volume / order flow), or null */
export function indexFuture(symbol) {
  const f = INDEX[symbol]?.fut;
  if (!f) return null;
  const [n, ex] = f.split("@");
  return `${n}-FUT.${ex || "NFO"}`;
}
export function parseIndia(symbol) {
  let m;
  if (INDEX[symbol]) return { kind: "index", ...INDEX[symbol] };
  if ((m = /^([A-Z0-9&\-]+)\.(NS|BO)$/.exec(symbol))) return { kind: "eq", base: m[1], ex: m[2] === "NS" ? "NSE" : "BSE" };
  if ((m = /^([A-Z0-9&]+)-FUT\.(NFO|BFO|MCX)$/.exec(symbol))) return { kind: "fut", base: m[1], ex: m[2] };
  return null;
}
export const isIndia = (symbol) => parseIndia(symbol) != null;

/** nearest expiry that has not passed (rows: [{ expiry (unix s, end of that day), ... }]) */
function nearest(rows) {
  const t = now() - 16 * 3600;  // an expiry stays "current" until the end of its day
  return rows.filter((r) => r.expiry >= t).sort((a, b) => a.expiry - b.expiry)[0] || null;
}
function memo(ttlMs, fn) {
  let at = 0, val = null, busy = null;
  return async () => {
    if (val && Date.now() - at < ttlMs) return val;
    busy ??= fn().then((v) => { val = v; at = Date.now(); return v; }).finally(() => { busy = null; });
    return busy;
  };
}
// CSV with quoted fields (instrument lists)
function csvRows(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (!line.includes('"')) { out.push(line.replace(/\r$/, "").split(",")); continue; }
    const r = []; let cur = "", q = false;
    for (const ch of line.replace(/\r$/, "")) {
      if (ch === '"') q = !q;
      else if (ch === "," && !q) { r.push(cur); cur = ""; }
      else cur += ch;
    }
    r.push(cur); out.push(r);
  }
  return out;
}
const resample = (candles, interval) => {
  if (interval === "1wk" || interval === "1mo") {
    const key = interval === "1mo" ? (t) => { const d = new Date(t * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; } : (t) => { const d = Math.floor(t / DAY); return (d - ((d + 3) % 7)) * DAY; };
    return merge(candles, key, true);
  }
  const s = SECONDS[interval];
  return merge(candles, (t) => t - ((t + IST) % s), false);
};
function merge(candles, key, keepFirst) {
  const out = [];
  for (const c of candles) {
    const k = key(c.time), last = out[out.length - 1];
    if (last && last._k === k) { last.high = Math.max(last.high, c.high); last.low = Math.min(last.low, c.low); last.close = c.close; last.volume += c.volume || 0; }
    else out.push({ _k: k, time: keepFirst ? c.time : k, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume || 0 });
  }
  return out.map(({ _k, ...c }) => c);
}
const clean = (rows) => {
  const seen = new Set();
  return rows.filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite) && !seen.has(c.time) && seen.add(c.time)).sort((a, b) => a.time - b.time);
};

// ---------------- small helpers: TOTP (RFC 6238) and a protobuf reader ----------------
export function base32(s) {
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of s.toUpperCase().replace(/[\s=-]/g, "")) {
    const v = A.indexOf(ch);
    if (v < 0) throw new ProviderError("The TOTP secret has a character that is not base32", 400);
    bits += v.toString(2).padStart(5, "0");
  }
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totp(secret, at = Date.now(), digits = 6, step = 30, algo = "sha1") {
  const key = Buffer.isBuffer(secret) ? secret : base32(secret);
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / step)));
  const h = crypto.createHmac(algo, key).update(ctr).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 10 ** digits).padStart(digits, "0");
}
/** protobuf -> { field: [values] }: varints as Number, fixed64 / fixed32 as Buffer, bytes / messages as Buffer */
export function pb(buf) {
  const out = {};
  let i = 0;
  const varint = () => {
    let r = 0n, s = 0n, b;
    do { b = buf[i++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80 && i < buf.length);
    return r;
  };
  while (i < buf.length) {
    const tag = Number(varint()), f = tag >> 3, w = tag & 7;
    let v;
    if (w === 0) v = Number(BigInt.asIntN(64, varint()));
    else if (w === 1) { v = buf.subarray(i, i + 8); i += 8; }
    else if (w === 2) { const n = Number(varint()); v = buf.subarray(i, i + n); i += n; }
    else if (w === 5) { v = buf.subarray(i, i + 4); i += 4; }
    else throw new Error("protobuf: wire type " + w);
    (out[f] ??= []).push(v);
  }
  return out;
}
const dbl = (b) => (b && b.length === 8 ? b.readDoubleLE(0) : null);

// ======================================================================
// Zerodha Kite Connect
// ======================================================================
const KITE_IV = { "1m": "minute", "5m": "5minute", "15m": "15minute", "30m": "30minute", "60m": "60minute", "1d": "day", "1wk": "day", "1mo": "day" };
const KITE_SPAN = { "1m": 30, "5m": 90, "15m": 180, "30m": 180, "60m": 365, "1d": 1800, "1wk": 1800, "1mo": 1800 };
const kiteList = memo(DAY * 1000, async () => {
  const eq = new Map(), fut = new Map();
  for (const ex of ["NSE", "BSE", "NFO", "BFO", "MCX"]) {
    let text;
    try { text = await (await getText(`https://api.kite.trade/instruments/${ex}`)).text(); } catch { continue; }
    const rows = csvRows(text);
    const h = rows[0];
    const I = Object.fromEntries(h.map((k, j) => [k, j]));
    for (const r of rows.slice(1)) {
      const type = r[I.instrument_type];
      if (type === "EQ" && (ex === "NSE" || ex === "BSE")) eq.set(`${ex}:${r[I.tradingsymbol]}`, +r[I.instrument_token]);
      else if (type === "FUT") {
        const k = `${ex}:${r[I.name]}`;
        if (!fut.has(k)) fut.set(k, []);
        fut.get(k).push({ token: +r[I.instrument_token], sym: r[I.tradingsymbol], expiry: Date.parse(r[I.expiry] + "T23:59:59+05:30") / 1000, tick: +r[I.tick_size] || 0.05 });
      }
    }
  }
  return { eq, fut };
});
function kiteDiv(token) { const seg = token & 0xff; return seg === 3 ? 1e7 : seg === 6 ? 1e4 : 100; }
/** Kite's binary ticks (big-endian): one message holds many packets */
export function kiteParse(buf) {
  const out = [];
  if (buf.length < 2) return out;  // 1-byte heartbeat
  const n = buf.readInt16BE(0);
  let o = 2;
  for (let k = 0; k < n && o + 2 <= buf.length; k++) {
    const len = buf.readInt16BE(o); o += 2;
    const p = buf.subarray(o, o + len); o += len;
    if (p.length < 8) continue;
    const token = p.readUInt32BE(0), div = kiteDiv(token), seg = token & 0xff;
    const t = { token, ltp: p.readInt32BE(4) / div };
    if (seg === 9) { out.push(t); continue; }  // an index: price only (no volume, no book)
    if (p.length >= 44) {
      t.ltq = p.readInt32BE(8); t.vol = p.readInt32BE(16); t.tb = p.readInt32BE(20); t.ts = p.readInt32BE(24);
    }
    if (p.length >= 184) {
      let d5b = 0, d5a = 0;
      for (let j = 0; j < 10; j++) {
        const at = 64 + j * 12, q = p.readInt32BE(at), px = p.readInt32BE(at + 4) / div;
        if (j < 5) { d5b += q; if (j === 0) t.bid = px; } else { d5a += q; if (j === 5) t.ask = px; }
      }
      t.d5b = d5b; t.d5a = d5a;
    }
    out.push(t);
  }
  return out;
}
export const kite = {
  id: "kite", name: "Zerodha Kite Connect", markets: ["india"], live: true, broker: true,
  short: "Zerodha",
  price: "Kite Connect: ₹500 a month per app (includes live data and history). The free Personal plan has no market data.",
  note: "Your own Kite Connect app gives real-time NSE / BSE / F&O / MCX ticks and history. Log in once a day: Zerodha ends every login at 6 AM.",
  fields: [
    { key: "apiKey", label: "API key", placeholder: "Your Kite app's api_key" },
    { key: "apiSecret", label: "API secret", placeholder: "Your Kite app's api_secret", secret: true },
  ],
  guide: [
    ["Open the Kite Connect developer console and sign up / log in", "https://developers.kite.trade/apps"],
    ["Create a new app (type: Connect). As the Redirect URL paste the one below, exactly"],
    ["Copy the app's API key and API secret into the boxes here and press Save"],
    ["Press Log in: the Zerodha login page opens; after you log in it comes back here by itself"],
  ],
  login: { label: "Log in with Zerodha", url: (cfg) => `https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(cfg.apiKey)}` },
  expiresAt: (cfg) => (cfg?.tokenAt ? lastReset(6) + 864e5 : 0),
  ready: (cfg) => !!cfg?.accessToken && (cfg.tokenAt || 0) > lastReset(6),
  /** the redirect brings ?request_token=...&status=success */
  async exchange(cfg, q) {
    const requestToken = q.get("request_token");
    if (q.get("status") !== "success" || !requestToken) throw new ProviderError("Login cancelled", 400);
    const checksum = crypto.createHash("sha256").update(cfg.apiKey + requestToken + cfg.apiSecret).digest("hex");
    const r = await fetch(`${kite.host}/session/token`, {
      method: "POST", headers: { "X-Kite-Version": "3", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ api_key: cfg.apiKey, request_token: requestToken, checksum }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.data?.access_token) throw new ProviderError(body.message || `Zerodha answered ${r.status}`, 400);
    return { accessToken: body.data.access_token, tokenAt: Date.now(), user: body.data.user_name || body.data.user_id || "" };
  },
  host: "https://api.kite.trade",
  testSymbol: "RELIANCE.NS",
  supports: (symbol) => isIndia(symbol),
  async resolve(symbol) {
    const p = parseIndia(symbol);
    if (!p) return null;
    if (p.kind === "index") return { token: p.kite, index: true };
    const L = await kiteList();
    if (p.kind === "eq") { const t = L.eq.get(`${p.ex}:${p.base}`); return t ? { token: t } : null; }
    const f = nearest(L.fut.get(`${p.ex}:${p.base}`) || []);
    return f ? { token: f.token, label: f.sym, tick: f.tick } : null;
  },
  async candles(symbol, interval, cfg) {
    if (!kite.ready(cfg)) throw new ProviderError("Zerodha login has expired: press Log in (Connect a broker)", 401);
    const ins = await kite.resolve(symbol);
    if (!ins) throw new ProviderError("Symbol not in Kite's instrument list", 404);
    const fmt = (u) => istStamp(u).replace(" ", "+");
    const to = now(), from = to - KITE_SPAN[interval] * DAY;
    const body = await getJson(`${kite.host}/instruments/historical/${ins.token}/${KITE_IV[interval]}?from=${fmt(from)}&to=${fmt(to)}`, {
      headers: { "X-Kite-Version": "3", Authorization: `token ${cfg.apiKey}:${cfg.accessToken}` },
    });
    const daily = KITE_IV[interval] === "day";
    const asc = clean((body.data?.candles || []).map(([t, o, h, l, c, v]) => ({ time: daily ? dateNoon(t) : istUnix(t), open: o, high: h, low: l, close: c, volume: v })));
    return interval === "1wk" || interval === "1mo" ? resample(asc, interval) : asc;
  },
  feed(cfg, onTick, onState) {
    return new BinaryFeed({
      url: () => `wss://ws.kite.trade?api_key=${encodeURIComponent(cfg.apiKey)}&access_token=${encodeURIComponent(cfg.accessToken)}`,
      subscribe: (ws, ids) => {
        ws.send(JSON.stringify({ a: "subscribe", v: ids }));
        ws.send(JSON.stringify({ a: "mode", v: ["full", ids] }));
      },
      unsubscribe: (ws, ids) => ws.send(JSON.stringify({ a: "unsubscribe", v: ids })),
      parse: (buf) => kiteParse(buf).map((t) => ({ id: t.token, ...t })),
      onTick, onState,
    });
  },
};

// ======================================================================
// Upstox (API v2 login, market data feed v3)
// ======================================================================
const UPX_UNIT = { "1m": ["minutes", 1], "5m": ["minutes", 5], "15m": ["minutes", 15], "30m": ["minutes", 30], "60m": ["hours", 1], "1d": ["days", 1], "1wk": ["weeks", 1], "1mo": ["months", 1] };
const UPX_SPAN = { "1m": 7, "5m": 30, "15m": 30, "30m": 90, "60m": 90, "1d": 730, "1wk": 3650, "1mo": 3650 };
const upxList = memo(DAY * 1000, async () => {
  const eq = new Map(), fut = new Map();
  for (const ex of ["NSE", "BSE", "MCX"]) {
    let rows;
    try {
      const res = await getText(`https://assets.upstox.com/market-quote/instruments/exchange/${ex}.json.gz`);
      rows = JSON.parse((await gunzip(Buffer.from(await res.arrayBuffer()))).toString("utf8"));
    } catch { continue; }
    for (const r of rows) {
      if (r.segment === `${ex}_EQ`) {
        if (!eq.has(`${ex}:${r.trading_symbol}`) || r.instrument_type === "EQ") eq.set(`${ex}:${r.trading_symbol}`, r.instrument_key);
      } else if (r.instrument_type === "FUT") {
        const exch = r.segment === "NSE_FO" ? "NFO" : r.segment === "BSE_FO" ? "BFO" : r.segment === "MCX_FO" ? "MCX" : null;
        if (!exch) continue;
        const k = `${exch}:${r.asset_symbol || r.name}`;
        if (!fut.has(k)) fut.set(k, []);
        fut.get(k).push({ key: r.instrument_key, sym: r.trading_symbol, expiry: Math.floor(r.expiry / 1000), tick: (r.tick_size || 5) / 100 });
      }
    }
  }
  return { eq, fut };
});
/** Upstox feed v3 (protobuf FeedResponse) -> ticks */
export function upstoxParse(buf) {
  const out = [];
  const top = pb(buf);
  for (const entry of top[2] || []) {
    const e = pb(entry);
    const key = e[1]?.[0]?.toString("utf8");
    const feed = e[2]?.[0] ? pb(e[2][0]) : null;
    if (!key || !feed) continue;
    const t = { id: key };
    const ltpc = (b) => { if (!b) return; const l = pb(b); t.ltp = dbl(l[1]?.[0]); if (l[3]) t.ltq = l[3][0]; };
    if (feed[1]) ltpc(feed[1][0]);
    if (feed[2]) {
      const ff = pb(feed[2][0]);
      if (ff[1]) {
        const m = pb(ff[1][0]);
        ltpc(m[1]?.[0]);
        if (m[2]) {
          const quotes = (pb(m[2][0])[1] || []).map((q) => pb(q));
          let d5b = 0, d5a = 0;
          quotes.slice(0, 5).forEach((q, j) => {
            const bq = q[1]?.[0] || 0, bp = dbl(q[2]?.[0]), aq = q[3]?.[0] || 0, ap = dbl(q[4]?.[0]);
            d5b += bq; d5a += aq;
            if (j === 0) { t.bid = bp || null; t.ask = ap || null; }
          });
          t.d5b = d5b; t.d5a = d5a;
        }
        if (m[6]) t.vol = m[6][0];
        if (m[9]) t.tb = dbl(m[9][0]);
        if (m[10]) t.ts = dbl(m[10][0]);
      } else if (ff[2]) ltpc(pb(ff[2][0])[1]?.[0]);
    }
    if (t.ltp != null) out.push(t);
  }
  return out;
}
export const upstoxlive = {
  id: "upstoxlive", name: "Upstox (your account)", markets: ["india"], live: true, broker: true, beta: true,
  short: "Upstox",
  price: "Upstox API: has been free for Upstox customers; check upstox.com/developer for the current price.",
  note: "Your own Upstox app gives real-time NSE / BSE / F&O / MCX ticks. Log in once a day: Upstox ends logins at 3:30 AM. Beta: built from Upstox's documentation, not yet tested with a live account.",
  fields: [
    { key: "apiKey", label: "API key", placeholder: "Your Upstox app's API key (client id)" },
    { key: "apiSecret", label: "API secret", placeholder: "Your Upstox app's API secret", secret: true },
  ],
  guide: [
    ["Open Upstox's developer apps page and log in with your Upstox account", "https://account.upstox.com/developer/apps"],
    ["Create a new app. As the Redirect URL paste the one below, exactly"],
    ["Copy the app's API key and API secret into the boxes here and press Save"],
    ["Press Log in: the Upstox login page opens; after you log in it comes back here by itself"],
  ],
  login: {
    label: "Log in with Upstox",
    url: (cfg, redirect, state) => `https://api.upstox.com/v2/login/authorization/dialog?response_type=code&client_id=${encodeURIComponent(cfg.apiKey)}&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`,
  },
  expiresAt: (cfg) => (cfg?.tokenAt ? lastReset(3, 30) + 864e5 : 0),
  ready: (cfg) => !!cfg?.accessToken && (cfg.tokenAt || 0) > lastReset(3, 30),
  host: "https://api.upstox.com",
  async exchange(cfg, q, redirect) {
    const code = q.get("code");
    if (!code) throw new ProviderError(q.get("error_description") || q.get("error") || "Login cancelled", 400);
    const r = await fetch(`${upstoxlive.host}/v2/login/authorization/token`, {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: cfg.apiKey, client_secret: cfg.apiSecret, redirect_uri: redirect, grant_type: "authorization_code" }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body.access_token) throw new ProviderError(body.errors?.[0]?.message || body.message || `Upstox answered ${r.status}`, 400);
    return { accessToken: body.access_token, tokenAt: Date.now(), user: body.user_name || body.user_id || "" };
  },
  testSymbol: "RELIANCE.NS",
  supports: (symbol) => isIndia(symbol),
  async resolve(symbol) {
    const p = parseIndia(symbol);
    if (!p) return null;
    if (p.kind === "index") return { token: p.upstox, index: true };
    const L = await upxList();
    if (p.kind === "eq") { const k = L.eq.get(`${p.ex}:${p.base}`); return k ? { token: k } : null; }
    const f = nearest(L.fut.get(`${p.ex}:${p.base}`) || []);
    return f ? { token: f.key, label: f.sym, tick: f.tick } : null;
  },
  async candles(symbol, interval, cfg) {
    const ins = await upstoxlive.resolve(symbol);
    if (!ins) throw new ProviderError("Symbol not in Upstox's instrument list", 404);
    const [unit, n] = UPX_UNIT[interval];
    const k = encodeURIComponent(ins.token);
    const headers = { Accept: "application/json", ...(cfg?.accessToken && upstoxlive.ready(cfg) ? { Authorization: `Bearer ${cfg.accessToken}` } : {}) };
    const hist = await getJson(`${upstoxlive.host}/v3/historical-candle/${k}/${unit}/${n}/${istDate(now())}/${istDate(now() - UPX_SPAN[interval] * DAY)}`, { headers });
    let rows = hist?.data?.candles || [];
    if (["minutes", "hours", "days"].includes(unit)) {
      try { rows = rows.concat((await getJson(`${upstoxlive.host}/v3/historical-candle/intraday/${k}/${unit}/${n}`, { headers }))?.data?.candles || []); } catch { /* closed */ }
    }
    const daily = !["minutes", "hours"].includes(unit);
    return clean(rows.map(([t, o, h, l, c, v]) => ({ time: daily ? dateNoon(t) : istUnix(t), open: o, high: h, low: l, close: c, volume: v })));
  },
  feed(cfg, onTick, onState) {
    return new BinaryFeed({
      url: async () => {
        const r = await fetch(`${upstoxlive.host}/v3/feed/market-data-feed/authorize`, { headers: { Accept: "application/json", Authorization: `Bearer ${cfg.accessToken}` } });
        const b = await r.json().catch(() => ({}));
        const u = b.data?.authorized_redirect_uri || b.data?.authorizedRedirectUri;
        if (!u) throw new ProviderError(b.errors?.[0]?.message || `Upstox feed: ${r.status}`, r.status === 401 ? 401 : 502);
        return u;
      },
      binarySubscribe: true,
      subscribe: (ws, ids) => ws.send(Buffer.from(JSON.stringify({ guid: crypto.randomUUID(), method: "sub", data: { mode: "full", instrumentKeys: ids } }))),
      unsubscribe: (ws, ids) => ws.send(Buffer.from(JSON.stringify({ guid: crypto.randomUUID(), method: "unsub", data: { instrumentKeys: ids } }))),
      parse: upstoxParse,
      onTick, onState,
    });
  },
};

// ======================================================================
// Dhan (DhanHQ v2)
// ======================================================================
const DHAN_SEG = { 0: "IDX_I", 1: "NSE_EQ", 2: "NSE_FNO", 3: "NSE_CURRENCY", 4: "BSE_EQ", 5: "MCX_COMM", 7: "BSE_CURRENCY", 8: "BSE_FNO" };
const dhanList = memo(DAY * 1000, async () => {
  const text = await (await getText("https://images.dhan.co/api-data/api-scrip-master.csv")).text();
  const rows = csvRows(text);
  const I = Object.fromEntries(rows[0].map((k, j) => [k.trim(), j]));
  const eq = new Map(), fut = new Map();
  for (const r of rows.slice(1)) {
    const ex = r[I.SEM_EXM_EXCH_ID], seg = r[I.SEM_SEGMENT], inst = r[I.SEM_INSTRUMENT_NAME], id = r[I.SEM_SMST_SECURITY_ID];
    if (seg === "E" && inst === "EQUITY" && (ex === "NSE" || ex === "BSE")) {
      const s = r[I.SEM_TRADING_SYMBOL], series = r[I.SEM_SERIES];
      if (!eq.has(`${ex}:${s}`) || series === "EQ") eq.set(`${ex}:${s}`, { id, seg: ex === "NSE" ? "NSE_EQ" : "BSE_EQ", inst: "EQUITY" });
    } else if (/^FUT(IDX|STK|COM)$/.test(inst)) {
      const exch = ex === "MCX" ? "MCX" : ex === "BSE" ? "BFO" : "NFO";
      const name = r[I.SEM_TRADING_SYMBOL].split("-")[0];
      const k = `${exch}:${name}`;
      if (!fut.has(k)) fut.set(k, []);
      fut.get(k).push({ id, seg: ex === "MCX" ? "MCX_COMM" : ex === "BSE" ? "BSE_FNO" : "NSE_FNO", inst, sym: r[I.SEM_CUSTOM_SYMBOL] || r[I.SEM_TRADING_SYMBOL],
        expiry: Date.parse(r[I.SEM_EXPIRY_DATE].slice(0, 10) + "T23:59:59+05:30") / 1000, tick: (+r[I.SEM_TICK_SIZE] || 5) / 100 });
    }
  }
  return { eq, fut };
});
/** Dhan feed v2 packets (little-endian, 8-byte header) */
export function dhanParse(buf) {
  const out = [];
  let o = 0;
  const SIZE = { 2: 16, 4: 50, 5: 12, 6: 16, 8: 162, 50: 10 };
  while (o + 8 <= buf.length) {
    const code = buf[o], len = buf.readInt16LE(o + 1) || SIZE[code] || 0, seg = buf[o + 3], id = buf.readInt32LE(o + 4);
    const n = SIZE[code] || len;
    if (!n || o + n > buf.length) break;
    const p = buf.subarray(o, o + n);
    o += n;
    const t = { id: `${DHAN_SEG[seg] || seg}:${id}` };
    if (code === 2) t.ltp = p.readFloatLE(8);
    else if (code === 4) { t.ltp = p.readFloatLE(8); t.ltq = p.readInt16LE(12); t.vol = p.readInt32LE(22); t.ts = p.readInt32LE(26); t.tb = p.readInt32LE(30); }
    else if (code === 8) {
      t.ltp = p.readFloatLE(8); t.ltq = p.readInt16LE(12); t.vol = p.readInt32LE(22); t.ts = p.readInt32LE(26); t.tb = p.readInt32LE(30);
      let d5b = 0, d5a = 0;
      for (let j = 0; j < 5; j++) {
        const a = 62 + j * 20;
        d5b += p.readInt32LE(a); d5a += p.readInt32LE(a + 4);
        if (j === 0) { t.bid = p.readFloatLE(a + 12) || null; t.ask = p.readFloatLE(a + 16) || null; }
      }
      t.d5b = d5b; t.d5a = d5a;
    } else if (code === 50) { t.disconnect = p.length >= 10 ? p.readInt16LE(8) : 0; }
    else continue;
    out.push(t);
  }
  return out;
}
const DHAN_IV = { "1m": 1, "5m": 5, "15m": 15, "30m": 15, "60m": 60 };
export const dhan = {
  id: "dhan", name: "Dhan (DhanHQ)", markets: ["india"], live: true, broker: true, beta: true,
  short: "Dhan",
  price: "DhanHQ Data APIs: ₹499 a month (Trading APIs are free, live data needs the Data plan).",
  note: "Your Dhan account gives real-time NSE / BSE / F&O / MCX ticks and history. Either paste an access token from web.dhan.co (valid 24 hours) or save an API key + secret and log in. Beta: built from Dhan's documentation, not yet tested with a live account.",
  fields: [
    { key: "clientId", label: "Dhan client ID", placeholder: "e.g. 1000000001" },
    { key: "accessToken", label: "Access token (optional: paste one from web.dhan.co)", placeholder: "eyJ…", secret: true, optional: true },
    { key: "apiKey", label: "API key (optional, for the Log in button)", placeholder: "app_id", optional: true },
    { key: "apiSecret", label: "API secret (optional)", placeholder: "app_secret", secret: true, optional: true },
  ],
  guide: [
    ["Subscribe to Dhan's Data APIs and open DhanHQ Trading APIs in your profile", "https://web.dhan.co"],
    ["Quickest: press 'Generate access token' there and paste it here with your client ID (it lasts 24 hours)"],
    ["Or once: create an API key with the Redirect URL below, save its key + secret here, then press Log in each day"],
  ],
  login: {
    label: "Log in with Dhan",
    needsKeys: (cfg) => !!(cfg?.apiKey && cfg?.apiSecret),
    async url(cfg) {
      const r = await fetch(`${dhan.authHost}/app/generate-consent?client_id=${encodeURIComponent(cfg.clientId)}`, { method: "POST", headers: { app_id: cfg.apiKey, app_secret: cfg.apiSecret } });
      const b = await r.json().catch(() => ({}));
      if (!b.consentAppId) throw new ProviderError(b.message || b.errorMessage || `Dhan answered ${r.status}`, 400);
      return `${dhan.authHost}/login/consentApp-login?consentAppId=${encodeURIComponent(b.consentAppId)}`;
    },
  },
  expiresAt: (cfg) => cfg?.expiresAt || (cfg?.tokenAt ? cfg.tokenAt + 864e5 : 0),
  ready: (cfg) => !!cfg?.accessToken && !!cfg?.clientId && Date.now() < (cfg.expiresAt || (cfg.tokenAt || Date.now()) + 864e5),
  async exchange(cfg, q) {
    const tokenId = q.get("tokenId") || q.get("tokenid");
    if (!tokenId) throw new ProviderError("Login cancelled", 400);
    const call = (method) => fetch(`${dhan.authHost}/app/consumeApp-consent?tokenId=${encodeURIComponent(tokenId)}`, { method, headers: { app_id: cfg.apiKey, app_secret: cfg.apiSecret } });
    let r = await call("GET");
    if (r.status === 405) r = await call("POST");
    const b = await r.json().catch(() => ({}));
    if (!b.accessToken) throw new ProviderError(b.message || b.errorMessage || `Dhan answered ${r.status}`, 400);
    const exp = b.expiryTime ? Date.parse(String(b.expiryTime).replace(" ", "T") + (/[zZ+]/.test(b.expiryTime) ? "" : "+05:30")) : 0;
    return { accessToken: b.accessToken, tokenAt: Date.now(), expiresAt: Number.isFinite(exp) && exp > Date.now() ? exp : 0, user: b.dhanClientName || b.dhanClientId || "" };
  },
  host: "https://api.dhan.co",
  authHost: "https://auth.dhan.co",
  testSymbol: "RELIANCE.NS",
  supports: (symbol) => isIndia(symbol),
  async resolve(symbol) {
    const p = parseIndia(symbol);
    if (!p) return null;
    if (p.kind === "index") return { token: `IDX_I:${p.dhan}`, id: String(p.dhan), seg: "IDX_I", inst: "INDEX", index: true };
    const L = await dhanList();
    if (p.kind === "eq") { const e = L.eq.get(`${p.ex}:${p.base}`); return e ? { token: `${e.seg}:${e.id}`, ...e } : null; }
    const f = nearest(L.fut.get(`${p.ex}:${p.base}`) || []);
    return f ? { token: `${f.seg}:${f.id}`, ...f, label: f.sym } : null;
  },
  async candles(symbol, interval, cfg) {
    if (!dhan.ready(cfg)) throw new ProviderError("Dhan login has expired: paste a new access token or press Log in (Connect a broker)", 401);
    const ins = await dhan.resolve(symbol);
    if (!ins) throw new ProviderError("Symbol not in Dhan's instrument list", 404);
    const headers = { "access-token": cfg.accessToken, "client-id": cfg.clientId, "Content-Type": "application/json", Accept: "application/json" };
    const post = async (path, body) => {
      const r = await fetch(dhan.host + path, { method: "POST", headers, body: JSON.stringify(body) });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new ProviderError(b.errorMessage || b.message || `Dhan answered ${r.status}`, r.status);
      return b;
    };
    const rows = (b) => (b.timestamp || []).map((t, i) => ({ time: t, open: b.open[i], high: b.high[i], low: b.low[i], close: b.close[i], volume: b.volume?.[i] || 0 }));
    const base = { securityId: ins.id, exchangeSegment: ins.seg, instrument: ins.inst, oi: false };
    if (DHAN_IV[interval]) {
      const span = { "1m": 20, "5m": 60, "15m": 85, "30m": 85, "60m": 85 }[interval];
      const b = await post("/v2/charts/intraday", { ...base, interval: String(DHAN_IV[interval]), fromDate: istStamp(now() - span * DAY), toDate: istStamp(now() + 60) });
      const c = clean(rows(b));
      return interval === "30m" ? resample(c, "30m") : c;
    }
    const b = await post("/v2/charts/historical", { ...base, expiryCode: 0, fromDate: istDate(now() - 1800 * DAY), toDate: istDate(now() + DAY) });
    const c = clean(rows(b).map((x) => ({ ...x, time: dateNoon(istDate(x.time)) })));
    return interval === "1d" ? c : resample(c, interval);
  },
  feed(cfg, onTick, onState) {
    return new BinaryFeed({
      url: () => `wss://api-feed.dhan.co?version=2&token=${encodeURIComponent(cfg.accessToken)}&clientId=${encodeURIComponent(cfg.clientId)}&authType=2`,
      subscribe: (ws, ids) => {
        for (let i = 0; i < ids.length; i += 100) {
          const list = ids.slice(i, i + 100).map((k) => { const [s, id] = k.split(":"); return { ExchangeSegment: s, SecurityId: id }; });
          ws.send(JSON.stringify({ RequestCode: 21, InstrumentCount: list.length, InstrumentList: list }));
        }
      },
      unsubscribe: (ws, ids) => {
        const list = ids.map((k) => { const [s, id] = k.split(":"); return { ExchangeSegment: s, SecurityId: id }; });
        ws.send(JSON.stringify({ RequestCode: 22, InstrumentCount: list.length, InstrumentList: list }));
      },
      parse: dhanParse,
      onTick, onState,
    });
  },
};

// ======================================================================
// Angel One SmartAPI
// ======================================================================
const ANGEL_EXCH = { NSE: 1, NFO: 2, BSE: 3, BFO: 4, MCX: 5, NCDEX: 7, CDS: 13 };
const ANGEL_IV = { "1m": "ONE_MINUTE", "5m": "FIVE_MINUTE", "15m": "FIFTEEN_MINUTE", "30m": "THIRTY_MINUTE", "60m": "ONE_HOUR", "1d": "ONE_DAY", "1wk": "ONE_DAY", "1mo": "ONE_DAY" };
const ANGEL_SPAN = { "1m": 30, "5m": 90, "15m": 180, "30m": 180, "60m": 365, "1d": 1800, "1wk": 1800, "1mo": 1800 };
const angelList = memo(DAY * 1000, async () => {
  const rows = await getJson("https://margincalculator.angelone.in/OpenAPI_File/files/OpenAPIScripMaster.json");
  const eq = new Map(), fut = new Map();
  const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  for (const r of rows) {
    if ((r.exch_seg === "NSE" && /-EQ$/.test(r.symbol)) || (r.exch_seg === "BSE" && !r.instrumenttype && r.symbol)) {
      eq.set(`${r.exch_seg}:${r.symbol.replace(/-EQ$/, "")}`, { token: r.token, exch: r.exch_seg });
    } else if (/^FUT(IDX|STK|COM)$/.test(r.instrumenttype) && ["NFO", "BFO", "MCX"].includes(r.exch_seg)) {
      const m = /^(\d{2})([A-Z]{3})(\d{4})$/.exec(r.expiry || "");
      if (!m) continue;
      const k = `${r.exch_seg}:${r.name}`;
      if (!fut.has(k)) fut.set(k, []);
      fut.get(k).push({ token: r.token, exch: r.exch_seg, sym: r.symbol, expiry: Date.UTC(+m[3], MON[m[2]], +m[1], 23, 59, 59) / 1000 - IST, tick: (+r.tick_size || 5) / 100 });
    }
  }
  return { eq, fut };
});
/** Angel SmartStream v2 binary (little-endian), LTP / quote / snap quote */
export function angelParse(buf) {
  if (buf.length < 51) return [];
  const mode = buf[0], exch = buf[1];
  const token = buf.subarray(2, 27).toString("utf8").replace(/\0.*$/s, "");
  const div = exch === 13 ? 1e7 : 100;
  const t = { id: `${exch}:${token}`, ltp: Number(buf.readBigInt64LE(43)) / div };
  if (mode >= 2 && buf.length >= 123) {
    t.ltq = Number(buf.readBigInt64LE(51)); t.vol = Number(buf.readBigInt64LE(67));
    t.tb = buf.readDoubleLE(75); t.ts = buf.readDoubleLE(83);
  }
  if (mode === 3 && buf.length >= 347) {
    let d5b = 0, d5a = 0;
    for (let j = 0; j < 10; j++) {
      const a = 147 + j * 20, buy = buf.readInt16LE(a) === 1, q = Number(buf.readBigInt64LE(a + 2)), px = Number(buf.readBigInt64LE(a + 10)) / div;
      if (buy) { d5b += q; if (t.bid == null && px) t.bid = px; } else { d5a += q; if (t.ask == null && px) t.ask = px; }
    }
    t.d5b = d5b; t.d5a = d5a;
  }
  return [t];
}
export const angel = {
  id: "angel", name: "Angel One SmartAPI", markets: ["india"], live: true, broker: true, beta: true,
  short: "Angel One",
  price: "SmartAPI: free for Angel One customers.",
  note: "Your Angel One account gives real-time NSE / BSE / F&O / MCX ticks and history. No browser login: LinkCharts logs in with your PIN and a TOTP code it makes from your TOTP key, and again by itself each day. Beta: built from Angel's documentation, not yet tested with a live account.",
  fields: [
    { key: "apiKey", label: "SmartAPI key", placeholder: "Your SmartAPI app's API key" },
    { key: "clientCode", label: "Client code", placeholder: "Your Angel One client ID, e.g. A123456" },
    { key: "pin", label: "Login PIN", placeholder: "4-digit PIN", secret: true },
    { key: "totpSecret", label: "TOTP key", placeholder: "The key shown when you enabled TOTP (base32)", secret: true },
  ],
  guide: [
    ["Create a SmartAPI app (type: Market Feeds API) and copy its API key", "https://smartapi.angelone.in/create"],
    ["Enable TOTP for your account and copy the TOTP key (the text under the QR code)", "https://smartapi.angelone.in/enable-totp"],
    ["Fill in the four boxes here and press Save, then Log in: no browser page, it connects straight away"],
  ],
  login: { label: "Log in with Angel One", direct: true },
  host: "https://apiconnect.angelone.in",
  expiresAt: (cfg) => (cfg?.tokenAt ? lastReset(0) + 864e5 : 0),
  ready: (cfg) => !!cfg?.accessToken && (cfg.tokenAt || 0) > lastReset(0),
  headers(cfg, jwt) {
    return {
      "Content-Type": "application/json", Accept: "application/json", "X-UserType": "USER", "X-SourceID": "WEB",
      "X-ClientLocalIP": "127.0.0.1", "X-ClientPublicIP": "127.0.0.1", "X-MACAddress": "00:00:00:00:00:00", "X-PrivateKey": cfg.apiKey,
      ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
    };
  },
  /** PIN + a fresh TOTP code -> today's tokens (also used for the silent daily re-login) */
  async direct(cfg) {
    const r = await fetch(`${angel.host}/rest/auth/angelbroking/user/v1/loginByPassword`, {
      method: "POST", headers: angel.headers(cfg), body: JSON.stringify({ clientcode: cfg.clientCode, password: cfg.pin, totp: totp(cfg.totpSecret) }),
    });
    const b = await r.json().catch(() => ({}));
    if (!b.status || !b.data?.jwtToken) throw new ProviderError(b.message || `Angel One answered ${r.status}`, 400);
    return { accessToken: b.data.jwtToken, feedToken: b.data.feedToken, refreshToken: b.data.refreshToken, tokenAt: Date.now(), user: cfg.clientCode };
  },
  testSymbol: "RELIANCE.NS",
  supports: (symbol) => isIndia(symbol),
  async resolve(symbol) {
    const p = parseIndia(symbol);
    if (!p) return null;
    if (p.kind === "index") return p.angel ? { token: `${p.bse ? 3 : 1}:${p.angel}`, tk: p.angel, exch: p.bse ? "BSE" : "NSE", index: true } : null;
    const L = await angelList();
    if (p.kind === "eq") { const e = L.eq.get(`${p.ex}:${p.base}`); return e ? { token: `${ANGEL_EXCH[e.exch]}:${e.token}`, tk: e.token, exch: e.exch } : null; }
    const f = nearest(L.fut.get(`${p.ex}:${p.base}`) || []);
    return f ? { token: `${ANGEL_EXCH[f.exch]}:${f.token}`, tk: f.token, exch: f.exch, label: f.sym, tick: f.tick } : null;
  },
  async candles(symbol, interval, cfg) {
    if (!angel.ready(cfg)) throw new ProviderError("Angel One login has expired: press Log in (Connect a broker)", 401);
    const ins = await angel.resolve(symbol);
    if (!ins) throw new ProviderError("Symbol not in Angel One's instrument list", 404);
    const r = await fetch(`${angel.host}/rest/secure/angelbroking/historical/v1/getCandleData`, {
      method: "POST", headers: angel.headers(cfg, cfg.accessToken),
      body: JSON.stringify({ exchange: ins.exch, symboltoken: ins.tk, interval: ANGEL_IV[interval], fromdate: istStamp(now() - ANGEL_SPAN[interval] * DAY).slice(0, 16), todate: istStamp(now()).slice(0, 16) }),
    });
    const b = await r.json().catch(() => ({}));
    if (!b.status) throw new ProviderError(b.message || `Angel One answered ${r.status}`, r.status === 401 ? 401 : 502);
    const daily = ANGEL_IV[interval] === "ONE_DAY";
    const c = clean((b.data || []).map(([t, o, h, l, cl, v]) => ({ time: daily ? dateNoon(t) : istUnix(t), open: o, high: h, low: l, close: cl, volume: v })));
    return interval === "1wk" || interval === "1mo" ? resample(c, interval) : c;
  },
  feed(cfg, onTick, onState) {
    return new BinaryFeed({
      url: () => `wss://smartapisocket.angelone.in/smart-stream?clientCode=${encodeURIComponent(cfg.clientCode)}&feedToken=${encodeURIComponent(cfg.feedToken)}&apiKey=${encodeURIComponent(cfg.apiKey)}`,
      headers: { Authorization: cfg.accessToken, "x-api-key": cfg.apiKey, "x-client-code": cfg.clientCode, "x-feed-token": cfg.feedToken },
      ping: "ping",
      subscribe: (ws, ids) => ws.send(JSON.stringify({ correlationID: "lc" + Date.now().toString(36).slice(-6), action: 1, params: { mode: 3, tokenList: group(ids) } })),
      unsubscribe: (ws, ids) => ws.send(JSON.stringify({ correlationID: "lc" + Date.now().toString(36).slice(-6), action: 0, params: { mode: 3, tokenList: group(ids) } })),
      parse: (buf) => (typeof buf === "string" || buf.length < 51 ? [] : angelParse(buf)),
      onTick, onState,
    });
    function group(ids) {
      const m = new Map();
      for (const k of ids) { const [e, t] = k.split(":"); if (!m.has(e)) m.set(e, []); m.get(e).push(t); }
      return [...m].map(([e, tokens]) => ({ exchangeType: +e, tokens }));
    }
  },
};

export const BROKERS = { kite, upstoxlive, dhan, angel };

// ======================================================================
// one WebSocket per broker: reconnects, re-subscribes, pings
// ======================================================================
/** Node's built-in WebSocket (Node 22+, Electron); extra headers where the runtime allows them */
export function openWS(url, headers) {
  if (typeof WebSocket !== "function") throw new Error("This Node.js has no WebSocket: use Node 22 or newer");
  const ws = headers ? new WebSocket(url, { headers }) : new WebSocket(url);
  ws.binaryType = "arraybuffer";
  return ws;
}
export class BinaryFeed {
  constructor(o) {
    Object.assign(this, o);
    this.ids = new Set();
    this.state = "connecting";
    this.delay = 2000;
    this.connect();
  }
  setState(s, why) { this.state = s; this.why = why || ""; try { this.onState?.(s, why); } catch { /* listener */ } }
  async connect() {
    if (this.closed) return;
    let url;
    try { url = await this.url(); } catch (e) { this.setState(e.status === 401 ? "login" : "error", e.message); return this.retry(); }
    let ws;
    try { ws = openWS(url, this.headers); } catch (e) { this.setState("error", e.message); return this.retry(); }
    this.ws = ws;
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.delay = 2000;
      this.setState("live");
      if (this.ids.size) try { this.subscribe(ws, [...this.ids]); } catch { /* next reconnect */ }
      clearInterval(this.pinger);
      if (this.ping) this.pinger = setInterval(() => { try { ws.send(this.ping); } catch { /* closed */ } }, 20_000);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") return;  // text: pong / status messages
      let ticks = [];
      try { ticks = this.parse(Buffer.from(ev.data)); } catch { return; }
      for (const t of ticks) {
        if (t.disconnect != null) { this.setState("error", `Disconnected by the broker (code ${t.disconnect})`); continue; }
        try { this.onTick(t); } catch { /* one bad tick */ }
      }
    };
    ws.onerror = (e) => { this.setState(opened ? "error" : "login", opened ? (e?.message || "feed error") : "The broker refused the live feed: log in again"); };
    ws.onclose = () => { clearInterval(this.pinger); if (!this.closed) { if (this.state === "live") this.setState("connecting"); this.retry(); } };
  }
  retry() {
    if (this.closed) return;
    clearTimeout(this.rt);
    this.rt = setTimeout(() => this.connect(), this.delay);
    this.delay = Math.min(60_000, this.delay * 2);
  }
  add(ids) {
    const fresh = ids.filter((x) => !this.ids.has(x));
    fresh.forEach((x) => this.ids.add(x));
    if (fresh.length && this.ws?.readyState === 1) try { this.subscribe(this.ws, fresh); } catch { /* next reconnect */ }
  }
  remove(ids) {
    const gone = ids.filter((x) => this.ids.delete(x));
    if (gone.length && this.ws?.readyState === 1 && this.unsubscribe) try { this.unsubscribe(this.ws, gone); } catch { /* ignore */ }
  }
  close() { this.closed = true; clearInterval(this.pinger); clearTimeout(this.rt); try { this.ws?.close(); } catch { /* gone */ } }
}
