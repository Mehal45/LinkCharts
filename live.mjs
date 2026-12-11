// Live data hub: which source streams a symbol, and who is listening.
//  * Binance spot / perpetual symbols: order flow from Binance's trade + book streams (binance-live.mjs).
//  * Indian symbols: ticks from your connected broker (brokers.mjs) feed the order flow (side estimated) and the
//    live candles that /api/stream sends to the chart.
// An index has no volume or order book: its order flow comes from its nearest future when a broker serves futures.
import { FlowSym } from "./orderflow.mjs";
import { BROKERS, INDEX, indexFuture, isIndia, parseIndia } from "./brokers.mjs";
import { LIVE as BINANCE } from "./binance-live.mjs";

const IDLE_MS = 10 * 60_000;
const IST = 19800;
const ORDER = ["kite", "upstoxlive", "dhan", "angel"];

export class LiveHub {
  /** getCfg(id) -> that broker's saved settings (decrypted); routing() -> the India routing choice */
  constructor({ dataDir, getCfg, routing }) {
    Object.assign(this, { dataDir, getCfg, routing });
    this.feeds = new Map();     // broker id -> { feed, key, state, why }
    this.subs = new Map();      // symbol -> entry
    this.byToken = new Map();   // "broker|token" -> Set(entry)
    this.watch = new Set();
    BINANCE.init(dataDir);
    this.timer = setInterval(() => this.sweep(), 15_000);
    this.timer.unref?.();
  }

  connected(id) { const b = BROKERS[id], c = this.getCfg(id); return !!(b && c && b.fields.every((f) => f.optional || c[f.key]) && b.ready(c)); }
  brokerFor() {
    const r = this.routing();
    if (BROKERS[r] && this.connected(r)) return r;
    return ORDER.find((id) => this.connected(id)) || null;
  }
  status() {
    return {
      brokers: ORDER.map((id) => ({ id, connected: this.connected(id), feed: this.feeds.get(id)?.state || null, why: this.feeds.get(id)?.why || "" })),
      binance: BINANCE.status(), watch: this.watch.size,
    };
  }

  feedOf(id) {
    const cfg = this.getCfg(id);
    const key = `${cfg?.accessToken || ""}|${cfg?.feedToken || ""}`;
    let f = this.feeds.get(id);
    if (f && f.key !== key) { f.feed.close(); this.feeds.delete(id); f = null; }
    if (!f) {
      f = { key, state: "connecting", why: "" };
      f.feed = BROKERS[id].feed(cfg, (t) => this.onTick(id, t), (s, why) => { f.state = s; f.why = why || ""; });
      this.feeds.set(id, f);
    }
    return f.feed;
  }

  /** start (or keep) collecting a symbol; returns its entry or { error } */
  async want(symbol) {
    let e = this.subs.get(symbol);
    if (e) { e.used = Date.now(); if (e.broker && !this.connected(e.broker)) { this.drop(symbol); e = null; } }
    if (e) return e;
    if (BINANCE.supports(symbol)) {
      const b = BINANCE.want(symbol);
      e = { symbol, kind: "binance", flow: b.flow, src: b, used: Date.now() };
      this.subs.set(symbol, e);
      return e;
    }
    if (!isIndia(symbol)) return { error: "Live order flow needs a Binance symbol (e.g. BTC-USD, XAUUSD) or a connected Indian broker" };
    const broker = this.brokerFor();
    if (!broker) return { error: "Connect a broker (Zerodha, Upstox, Dhan or Angel One) for live Indian order flow" };
    const B = BROKERS[broker];
    const p = parseIndia(symbol);
    e = { symbol, kind: "broker", broker, used: Date.now(), listeners: new Set(), last: null };
    this.subs.set(symbol, e);
    try {
      e.ins = await B.resolve(symbol);
      if (!e.ins) throw new Error(`${B.short} has no instrument for ${symbol}`);
      // the order flow: from the symbol itself, or from an index's nearest future
      const fsym = p.kind === "index" ? indexFuture(symbol) : null;
      if (p.kind === "index") {
        e.tradable = false;
        if (fsym) {
          const fe = await this.want(fsym);
          if (!fe.error) { e.flowFrom = fsym; e.flow = fe.flow; e.fut = fe.ins?.label || fsym; }
        }
      } else {
        const tick = e.ins.tick || 0.05;
        const mcx = p.ex === "MCX";
        e.flow = new FlowSym(`${broker}_${symbol}`, { off: IST, tick, dataDir: this.dataDir, openSec: mcx ? 9 * 3600 : 9 * 3600 + 15 * 60, floor: (px) => (px > 0 ? 200_000 / px : Infinity) });
      }
      const k = `${broker}|${e.ins.token}`;
      if (!this.byToken.has(k)) this.byToken.set(k, new Set());
      this.byToken.get(k).add(e);
      this.feedOf(broker).add([e.ins.token]);
    } catch (err) {
      this.subs.delete(symbol);
      return { error: err.message };
    }
    return e;
  }

  onTick(broker, t) {
    const set = this.byToken.get(`${broker}|${t.id}`);
    if (!set) return;
    const at = Date.now() / 1000;
    for (const e of set) {
      e.last = { ...t, at };
      if (e.flow && e.tradable !== false) e.flow.onTick({ ...t, at });
      for (const f of e.listeners) try { f(e.last); } catch { /* a closed stream */ }
    }
  }

  /** live ticks for /api/stream (broker symbols only; Binance charts stream straight from Binance) */
  async listen(symbol, fn) {
    const e = await this.want(symbol);
    if (e.error || e.kind !== "broker") return e.error ? e : { error: "not a broker symbol" };
    e.listeners.add(fn);
    return { stop: () => e.listeners.delete(fn), entry: e };
  }

  setWatch(symbols) {
    this.watch = new Set(symbols.filter((s) => typeof s === "string" && (isIndia(s) || BINANCE.supports(s))).slice(0, 200));
    if (this.brokerFor()) for (const s of this.watch) if (isIndia(s)) this.want(s).catch(() => {});
    return this.watch.size;
  }

  drop(symbol) {
    const e = this.subs.get(symbol);
    if (!e) return;
    this.subs.delete(symbol);
    try { e.flow?.save(); } catch { /* next time */ }
    if (e.kind !== "broker" || !e.ins) return;
    const k = `${e.broker}|${e.ins.token}`;
    const set = this.byToken.get(k);
    set?.delete(e);
    if (set && !set.size) { this.byToken.delete(k); this.feeds.get(e.broker)?.feed.remove([e.ins.token]); }
  }

  sweep() {
    const keep = new Set([...this.watch]);
    for (const e of this.subs.values()) if (e.flowFrom && Date.now() - e.used < IDLE_MS) keep.add(e.flowFrom);
    for (const [s, e] of this.subs) {
      try { if (e.kind === "broker") e.flow?.save(); } catch { /* next time */ }
      if (Date.now() - e.used > IDLE_MS && !keep.has(s) && !e.listeners?.size) this.drop(s);
    }
    // a broker that is no longer connected (logged out / expired): close its socket
    for (const [id, f] of this.feeds) if (!this.connected(id)) { f.feed.close(); this.feeds.delete(id); }
  }

  /** answers for /api/orderflow/* */
  async bars(symbol, after) {
    const e = await this.want(symbol);
    if (e.error) return { ok: false, error: e.error };
    if (e.tradable === false && !e.flow) return { ok: true, symbol, tradable: false, bars: [] };
    const out = e.flow.snapshot(after);
    const feed = e.kind === "binance" ? (e.src.connected ? "live" : "connecting") : this.feeds.get(e.broker)?.state;
    Object.assign(out, { ok: true, symbol, connected: feed === "live", window: true, source: e.kind === "binance" ? "Binance (exact buy/sell)" : `${BROKERS[e.broker].short} (buy/sell estimated)` });
    if (e.fut) out.fut = e.fut;
    if (feed && feed !== "live" && feed !== "connecting") out.error = this.feeds.get(e.broker)?.why || feed;
    if (out.error && out.bars.length) delete out.error;
    return out;
  }
  async levels(symbol, after) {
    const e = await this.want(symbol);
    if (e.error) return { ok: false, error: e.error };
    if (!e.flow) return { ok: true, symbol, levels: [] };
    return { ok: true, symbol, key: e.flow.key, levels: e.flow.levels(after) };
  }
  async bigtrades(symbol, after) {
    const e = await this.want(symbol);
    if (e.error) return { ok: false, error: e.error };
    if (!e.flow) return { ok: true, symbol, trades: [] };
    return { ok: true, symbol, connected: true, ...e.flow.bigtrades(after) };
  }
}

export { INDEX };
