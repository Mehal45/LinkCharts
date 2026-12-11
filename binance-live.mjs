// Free real-time data from Binance (public market data: no account, no key).
//  * Spot pairs (BTC-USD -> BTCUSDT ...): candles from data-api.binance.vision, live candles straight from Binance's
//    WebSocket in the page (providers.mjs).
//  * USD-M perpetual futures (fapi.binance.com): any "<PAIR>.P" symbol (e.g. BTCUSDT.P), plus XAUUSD and XAGUSD =
//    gold and silver through Binance's XAUUSDT / XAGUSDT USDT perpetuals. These are perpetual futures priced in USDT,
//    not spot gold: the price follows spot closely but is not the same thing.
//  * Order flow for both: every trade (@aggTrade, with the EXACT aggressor side) and the top 5 book levels
//    (@depth5) go into orderflow.mjs while a chart or alert asks for the symbol. Futures streams are split by Binance:
//    trades and candles on wss://fstream.binance.com/market/..., the order book on /public/... .
import { openWS } from "./brokers.mjs";
import { FlowSym } from "./orderflow.mjs";
import { getJson, ProviderError } from "./providers.mjs";

const SPOT_REST = "https://data-api.binance.vision";
const SPOT_WS = "wss://data-stream.binance.vision";
const FUT_REST = "https://fapi.binance.com";
const FUT_WS = "wss://fstream.binance.com";
const IV = { "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m", "60m": "1h", "1d": "1d", "1wk": "1w", "1mo": "1M" };

export const METALS = {
  XAUUSD: { pair: "XAUUSDT", name: "Gold (Binance XAUUSDT USDT perpetual)", aliases: ["GOLD", "XAU", "XAUUSD", "XAUUSDT"], floor: 50_000 },
  XAGUSD: { pair: "XAGUSDT", name: "Silver (Binance XAGUSDT USDT perpetual)", aliases: ["SILVER", "XAG", "XAGUSD", "XAGUSDT"], floor: 25_000 },
};

/** BTC-USD -> BTCUSDT (spot), or null */
export function spotPair(symbol) {
  const m = /^([A-Z0-9]{2,12})-(USD|USDT|EUR|BTC|ETH)$/.exec(symbol);
  return m ? m[1] + (m[2] === "USD" ? "USDT" : m[2]) : null;
}
/** XAUUSD / BTCUSDT.P -> the perpetual's pair, or null */
export function perpPair(symbol) {
  if (METALS[symbol]) return METALS[symbol].pair;
  const m = /^([A-Z0-9]{2,15}USDT)\.P$/.exec(symbol);
  return m ? m[1] : null;
}
const kline = (k) => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], tbv: +k[9] });

export async function spotCandles(pair, interval, limit = 1000) {
  const rows = await getJson(`${SPOT_REST}/api/v3/klines?symbol=${pair}&interval=${IV[interval]}&limit=${limit}`);
  return rows.map(kline);
}
export async function perpCandles(pair, interval, limit = 1500) {
  const rows = await getJson(`${FUT_REST}/fapi/v1/klines?symbol=${pair}&interval=${IV[interval]}&limit=${limit}`);
  return rows.map(kline);
}

/** USDT perpetuals that are trading now (cached for a day) */
let perpCache = { at: 0, list: [] };
async function perpList() {
  if (Date.now() - perpCache.at < 864e5 && perpCache.list.length) return perpCache.list;
  const info = await getJson(`${FUT_REST}/fapi/v1/exchangeInfo`);
  const list = (info.symbols || []).filter((x) => x.status === "TRADING" && x.quoteAsset === "USDT" && /PERPETUAL/.test(x.contractType || "")).map((x) => x.symbol);
  perpCache = { at: Date.now(), list };
  return list;
}

/** The provider for perpetuals (registered in providers.mjs order by server.mjs). */
export const binanceFutures = {
  id: "binancefut", name: "Binance USDT perpetuals", builtIn: true, markets: ["crypto"], live: true,
  note: "Free, no key. Real-time USDT perpetual futures: XAUUSD / XAGUSD (gold / silver perpetuals) and any PAIR.P symbol, e.g. BTCUSDT.P.",
  supports: (symbol) => perpPair(symbol) != null,
  async candles(symbol, interval) {
    const pair = perpPair(symbol);
    if (!pair) throw new ProviderError("Not a Binance perpetual", 400);
    return perpCandles(pair, interval);
  },
  stream: (symbol, interval) => {
    const pair = perpPair(symbol);
    return pair ? `${FUT_WS}/market/ws/${pair.toLowerCase()}@kline_${IV[interval]}` : null;
  },
  /** chart header for a perpetual (Yahoo doesn't know these symbols) */
  async meta(symbol) {
    const pair = perpPair(symbol);
    const d = await perpCandles(pair, "1d", 2);
    const cur = d[d.length - 1], prev = d[d.length - 2];
    const live = LIVE.price(symbol);
    return {
      symbol, name: METALS[symbol]?.name || `${pair} USDT perpetual (Binance)`, exchange: "Binance Futures", currency: "USD", type: "FUTURE",  // priced in USDT (about 1:1 with USD)
      gmtoffset: 0, timezone: "UTC", price: live ?? cur?.close, prevClose: prev?.close, dayHigh: cur?.high, dayLow: cur?.low, volume: cur?.volume,
      marketTime: Math.floor(Date.now() / 1000), market: "crypto", marketOpen: true, spark: d.map((x) => x.close),
    };
  },
  async search(q) {
    const Q = q.toUpperCase().replace(/[\s/]/g, "");
    if (!Q) return [];
    const out = [];
    for (const [s, v] of Object.entries(METALS)) {
      if (v.aliases.some((a) => a.startsWith(Q)) || s.startsWith(Q) || v.name.toUpperCase().split(/[\s()]+/).some((w) => w && w.startsWith(Q))) {
        out.push({ symbol: s, name: v.name, exchange: "Binance Futures", type: "Perpetual", market: "crypto" });
      }
    }
    if (Q.length >= 2) {
      let list = [];
      try { list = await perpList(); } catch { /* offline */ }
      const base = Q.replace(/\.P$/, "").replace(/USDT$/, "");
      for (const pair of list) {
        if (out.length >= 6) break;
        if (pair === "XAUUSDT" || pair === "XAGUSDT") continue;
        if (pair === base + "USDT") out.push({ symbol: `${pair}.P`, name: `${base} / USDT perpetual (Binance)`, exchange: "Binance Futures", type: "Perpetual", market: "crypto" });
      }
    }
    return out;
  },
};

// ---------------- live trades -> order flow ----------------

const IDLE_MS = 10 * 60_000;   // nobody asked for 10 min: close the sockets
class BinanceSym {
  constructor(symbol, dataDir) {
    this.symbol = symbol;
    this.perp = perpPair(symbol) != null;
    this.pair = this.perp ? perpPair(symbol) : spotPair(symbol);
    const floor = METALS[symbol]?.floor ?? 25_000;  // a big trade is worth at least this many USDT
    this.flow = new FlowSym(`BINANCE${this.perp ? "F" : ""}_${this.pair}`, { off: 0, floor: (p) => (p > 0 ? floor / p : Infinity), exact: true, dataDir });
    this.used = Date.now();
    this.socks = [];
    this.price = null; this.priceAt = 0;
    this.connected = false;
    this.start();
  }
  start() {
    const s = this.pair.toLowerCase();
    const trades = this.perp ? `${FUT_WS}/market/stream?streams=${s}@aggTrade` : `${SPOT_WS}/stream?streams=${s}@aggTrade`;
    const book = this.perp ? `${FUT_WS}/public/stream?streams=${s}@depth5@500ms` : `${SPOT_WS}/stream?streams=${s}@depth5@100ms`;
    this.open(trades, true);
    this.open(book, false);
  }
  open(url, trades, delay = 1000) {
    if (this.closed) return;
    let ws;
    try { ws = openWS(url); } catch { return; }
    const slot = { ws };
    this.socks.push(slot);
    let silent = null;
    const watchdog = () => { clearTimeout(silent); silent = setTimeout(() => { try { ws.close(); } catch { /* gone */ } }, 60_000); };  // no message for 60 s: reconnect
    ws.onopen = () => {
      watchdog();
      if (trades) { this.connected = true; this.fillSoon(); }
    };
    ws.onmessage = (ev) => {
      watchdog();
      try {
        const m = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")), x = m.data || m;
        if (x.e === "aggTrade") {
          const p = +x.p, q = +x.q;
          this.price = p; this.priceAt = Date.now();
          this.flow.onTrade(p, q, !!x.m, +x.T);
        } else if (x.e === "depthUpdate" || x.bids || x.b) {
          const bids = x.b || x.bids || [], asks = x.a || x.asks || [];
          if (!bids.length || !asks.length) return;
          const bq = bids.reduce((s, r) => s + +r[1], 0), aq = asks.reduce((s, r) => s + +r[1], 0);
          this.flow.setBook(+bids[0][0], +asks[0][0], bq, aq, bq, aq, this.price);
        }
      } catch { /* a bad message never stops the feed */ }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      clearTimeout(silent);
      if (trades) this.connected = false;
      this.socks = this.socks.filter((x) => x !== slot);
      if (!this.closed) setTimeout(() => this.open(url, trades, Math.min(60_000, delay * 2)), delay);
    };
  }
  /** today's minutes before the socket opened (and the first, partly live one) from 1m candles: exact taker-buy split */
  fillSoon() {
    for (const wait of [1500, 70_000]) {
      setTimeout(async () => {
        if (this.closed) return;
        try {
          const rows = this.perp ? await perpCandles(this.pair, "1m", 1500) : await spotCandles(this.pair, "1m", 1000);
          const now = Math.floor(Date.now() / 1000);
          this.flow.fill(rows, now - (now % 60) - 60);
        } catch { /* fill later */ }
      }, wait);
    }
  }
  close() { this.closed = true; for (const s of this.socks) try { s.ws.close(); } catch { /* gone */ } this.flow.save(); }
}

export const LIVE = {
  syms: new Map(), dataDir: null, timer: null,
  init(dataDir) {
    this.dataDir = dataDir;
    this.timer ??= setInterval(() => {
      for (const [k, b] of this.syms) {
        try { b.flow.save(); } catch { /* next time */ }
        if (Date.now() - b.used > IDLE_MS) { b.close(); this.syms.delete(k); }
      }
    }, 15_000);
    this.timer.unref?.();
  },
  supports: (symbol) => spotPair(symbol) != null || perpPair(symbol) != null,
  want(symbol) {
    if (!this.supports(symbol)) return null;
    let b = this.syms.get(symbol);
    if (!b) { b = new BinanceSym(symbol, this.dataDir); this.syms.set(symbol, b); }
    b.used = Date.now();
    return b;
  },
  price(symbol) { const b = this.syms.get(symbol); return b && Date.now() - b.priceAt < 120_000 ? b.price : null; },
  status() { return [...this.syms.values()].map((b) => ({ symbol: b.symbol, connected: b.connected, price: b.price })); },
};
