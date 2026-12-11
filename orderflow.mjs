// Live order flow, collected on this computer from real-time trade feeds (Binance trades, or a connected broker's
// ticks). Read only: market data, never orders. Answers /api/orderflow/bars, /levels and /bigtrades for the chart.
//
// Per symbol, in 1-minute buckets (minute times are "exchange clock as UTC" seconds, the same clock as the chart):
//   buy / sell / unknown volume, order-book imbalance %, 5-level depth, spread %,
//   the top traded prices of each minute [[price, buy, sell], ...] (volume profile two-tone, power circles),
//   big trades [[time, price, qty, side 0 buy / 1 sell, big level], ...] (bubbles).
// Aggressor side:
//   * Binance: EXACT, from each trade's "buyer is maker" flag (m = true -> an aggressive SELL).
//   * Broker ticks: an ESTIMATE (Lee-Ready): price at/above the ask that stood before it = buy, at/below the bid =
//     sell, inside the spread = nearer side, exactly the middle = the last price move (tick rule).
// Today's data is saved in <data>/orderflow/<date>/<symbol>.json every 15 s, so a reload or restart keeps it.
import fs from "node:fs";
import path from "node:path";

const BIG_WIN = 1800;        // seconds of prints the "big" level is learned from
const BIG_MED_X = 5, BIG_PCT = 0.98;
const BIG_KEEP = 0.5;        // keep bursts down to half the level, so the chart's sensitivity setting can show more
const BIG_MIN_PRINTS = 30;   // learn this many prints first
const BIG_MERGE_S = 2.0;     // same-side prints within 2 s at about the same price = one burst
const BIG_HIST = 4000, BIG_MAX = 3000;
const GAP = 30;              // a volume jump after more than 30 s without ticks is not split (reconnects, pre-open)

const median = (a) => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0; };
const r3 = (x) => Math.round(x * 1000) / 1000;
const dayOf = (t, off) => new Date((t + off) * 1000).toISOString().slice(0, 10);

/** the k prices with the most buying and the k with the most selling in one minute (kept small) */
function lvTop(d, k = 4) {
  const ps = [...d.keys()];
  const keep = new Set([...[...ps].sort((a, b) => d.get(b)[0] - d.get(a)[0]).slice(0, k), ...[...ps].sort((a, b) => d.get(b)[1] - d.get(a)[1]).slice(0, k)]);
  return [...keep].sort((a, b) => a - b).map((p) => [p, r3(d.get(p)[0]), r3(d.get(p)[1])]);
}

export class FlowSym {
  /**
   * key: a file-safe id; off: the exchange's UTC offset in seconds (chart clock);
   * floor(price): the smallest quantity that can be a big trade; exact: true when the aggressor side is exact (Binance)
   */
  constructor(key, { off = 0, floor = () => 0, tick = 0.01, exact = false, dataDir = null, openSec = 0 } = {}) {
    Object.assign(this, { key, off, floorFn: floor, tickSize: tick, exact, dataDir, openSec });
    this.reset(dayOf(Date.now() / 1000, off));
    this.load();
  }

  reset(day) {
    this.day = day;
    this.bars = new Map();      // minute -> [buy, sell, unknown, imbalance, depth sum, spread sum, book samples]
    this.since = null;
    this.tradable = true;
    this.prev = null;
    this.dir = 0;
    this.book = null;
    this.volCls = 0; this.volSkip = 0;
    this.dirty = false;
    this.lastAt = 0;
    this.lv = new Map();        // minute -> top prices
    this.curM = null; this.curLv = new Map();
    this.qh = [];               // [[at, qty]] recent prints (learning the big level)
    this.thrAt = 0; this.thrV = null;
    this.burst = null;
    this.big = [];
    this.sec = null; this.acc = [[0, 0], [0, 0]];
  }

  file() { return this.dataDir ? path.join(this.dataDir, "orderflow", this.day, this.key.replace(/[^A-Za-z0-9_-]+/g, "_") + ".json") : null; }
  load() {
    const f = this.file();
    if (!f) return;
    try {
      const d = JSON.parse(fs.readFileSync(f, "utf8"));
      for (const r of d.bars || []) this.bars.set(r[0], r.slice(1));
      this.since = d.since ?? null; this.volCls = d.vol_cls || 0; this.volSkip = d.vol_skip || 0; this.tradable = d.tradable ?? true;
      for (const [t, v] of d.lv || []) this.lv.set(t, v);
      this.big = (d.big || []).slice(-BIG_MAX);
      this.qh = (d.qh || []).slice(-BIG_HIST);
    } catch { /* nothing saved today */ }
  }
  save() {
    this.closeBurst(Date.now() / 1000);
    const f = this.file();
    if (!f || !this.dirty) return;
    const lv = new Map(this.lv);
    if (this.curLv.size) lv.set(this.curM, lvTop(this.curLv));
    const d = {
      key: this.key, day: this.day, since: this.since, tradable: this.tradable, vol_cls: this.volCls, vol_skip: this.volSkip,
      bars: [...this.bars.keys()].sort((a, b) => a - b).map((t) => [t, ...this.bars.get(t)]),
      lv: [...lv.entries()].sort((a, b) => a[0] - b[0]), big: this.big, qh: this.qh.slice(-1000).map(([a, q]) => [Math.round(a * 10) / 10, q]),
    };
    this.dirty = false;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f + ".tmp", JSON.stringify(d));
      fs.renameSync(f + ".tmp", f);
    } catch (e) { console.warn("order flow: not saved:", e.message); }
  }

  rollDay(at) {
    const d = dayOf(at, this.off);
    if (d !== this.day) { this.save(); this.reset(d); this.load(); }
  }
  minute(at) { const f = Math.floor(at) + this.off; return f - (f % 60); }
  bar(m) { let b = this.bars.get(m); if (!b) { b = [0, 0, 0, null, 0, 0, 0]; this.bars.set(m, b); } return b; }

  addLevel(m, price, side, qty) {
    if (this.curM !== m) {
      if (this.curLv.size) this.lv.set(this.curM, lvTop(this.curLv));
      this.curM = m; this.curLv = new Map();
    }
    let r = this.curLv.get(price);
    if (!r) { r = [0, 0]; this.curLv.set(price, r); }
    r[side] += qty;
  }

  // ---------------- Binance: one trade with its exact aggressor ----------------
  onTrade(price, qty, sell, tMs) {
    const at = tMs / 1000, side = sell ? 1 : 0;
    this.rollDay(at);
    this.lastAt = Date.now() / 1000;
    if (this.since == null) this.since = Math.floor(at);
    const m = this.minute(at), b = this.bar(m);
    if (this.firstLive == null) this.firstLive = m + 60;  // minutes from here on are seen whole by the live feed
    b[side] = r3(b[side] + qty);
    this.volCls = r3(this.volCls + qty);
    this.addLevel(m, price, side, qty);
    // big trades learn from one "print" per second and side (all aggressive buys / sells in that second at their
    // average price): the same size of print as a broker tick (~1 a second), so the adaptive level means the same
    const sec = Math.floor(at);
    if (sec !== this.sec) { this.flushSec(); this.sec = sec; }
    this.acc[side][0] += qty; this.acc[side][1] += price * qty;
    this.dirty = true;
  }
  flushSec() {
    if (this.sec == null) return;
    for (const side of [0, 1]) {
      const [q, pq] = this.acc[side];
      if (q > 0) { const qq = r3(q); this.learn(this.sec, qq); this.print(this.sec, Math.round((pq / q) * 1e4) / 1e4, qq, side); }
      this.acc[side] = [0, 0];
    }
    this.sec = null;
  }

  // ---------------- broker tick: { at (s), ltp, vol (day volume), bid, ask, tb, ts, d5b, d5a } ----------------
  onTick(t) {
    const at = t.at ?? Date.now() / 1000;
    this.rollDay(at);
    this.lastAt = Date.now() / 1000;
    const { ltp, vol } = t;
    if (ltp == null) return;
    const m = this.minute(at), p = this.prev;
    const live = ((Math.floor(at) + this.off) % 86400) >= this.openSec;
    if (vol != null && live && this.since == null) { this.since = Math.floor(at); this.dirty = true; }
    if (p && vol != null && p.vol != null) {
      const dv = vol - p.vol;
      if (dv > 0) {
        if (live && at - p.at <= GAP) {
          const side = this.side(ltp, p);
          this.bar(m)[side] += dv;
          this.volCls += dv;
          if (side < 2) this.addLevel(m, ltp, side, dv);
          try {
            this.learn(at, dv);
            const sd = this.aggr(ltp, p);
            if (sd < 2) this.print(at, ltp, dv, sd);
          } catch { /* bubbles never break the bars */ }
        } else this.volSkip += dv;
        this.dirty = true;
      }
      if (ltp !== p.ltp) this.dir = ltp > p.ltp ? 1 : -1;
    }
    this.setBook(t.bid, t.ask, t.tb ?? t.d5b ?? 0, t.ts ?? t.d5a ?? 0, t.d5b ?? 0, t.d5a ?? 0, ltp, at, live);
    this.prev = { at, vol: vol ?? p?.vol ?? null, ltp, bid: t.bid, ask: t.ask };
  }
  /** quote rule against the quote that stood before, then the tick rule: 0 buy, 1 sell, 2 unknown */
  side(ltp, p) {
    const { bid, ask } = p;
    if (bid && ask && ask > bid) {
      if (ltp >= ask) return 0;
      if (ltp <= bid) return 1;
      const mid = (bid + ask) / 2;
      if (ltp > mid) return 0;
      if (ltp < mid) return 1;
    }
    const d = ltp > p.ltp ? 1 : ltp < p.ltp ? -1 : this.dir;
    return d > 0 ? 0 : d < 0 ? 1 : 2;
  }
  /** aggressor for bubbles: at/above the ask = buy, at/below the bid = sell, else the tick rule */
  aggr(ltp, p) {
    const { bid, ask } = p;
    if (ask && (!bid || ask > bid)) { if (ltp >= ask) return 0; if (bid && ltp <= bid) return 1; }
    else if (bid && !ask && ltp <= bid) return 1;
    const d = ltp > p.ltp ? 1 : ltp < p.ltp ? -1 : this.dir;
    return d > 0 ? 0 : d < 0 ? 1 : 2;
  }

  /** book: best bid / ask, total (or 5-level) bid / ask quantity; one sample a second goes into the minute */
  setBook(bid, ask, tb, ts, d5b, d5a, ltp, at = Date.now() / 1000, live = true) {
    const imb = tb + ts ? Math.round((1000 * (tb - ts)) / (tb + ts)) / 10 : null;
    const spread = bid > 0 && ask >= bid ? Math.round((1e6 * (ask - bid)) / ((ask + bid) / 2)) / 1e4 : null;
    this.book = { bid, ask, tb, ts, imb, d5b, d5a, depth: r3(d5b + d5a), spread, ltp, at: Math.floor(at) };
    const s = Math.floor(at);
    if (live && (bid || ask) && s !== this._bkS) {
      this._bkS = s;
      const bar = this.bar(this.minute(at));
      bar[3] = imb; bar[4] += d5b + d5a; bar[5] += spread || 0; bar[6] += 1;
      this.dirty = true;
    }
  }

  // ---------------- big trades ----------------
  learn(at, qty) {
    const q = this.qh;
    q.push([at, qty]);
    while (q.length && ((at - q[0][0] > BIG_WIN && q.length > 200) || q.length > BIG_HIST)) q.shift();
  }
  thr(at, price) {
    if (this.thrV == null || at - this.thrAt > 10) {
      this.thrAt = at;
      const qs = this.qh.map((x) => x[1]).sort((a, b) => a - b);
      this.thrV = qs.length < BIG_MIN_PRINTS ? null : Math.max(BIG_MED_X * median(qs), qs[Math.min(qs.length - 1, Math.floor(BIG_PCT * qs.length))]);
    }
    return this.thrV == null ? null : Math.max(this.thrV, this.floorFn(price));
  }
  tol(price) { return Math.max(3 * this.tickSize, price * 0.0003); }
  print(at, price, qty, side) {
    const b = this.burst;
    if (b && b.side === side && at - b.t0 <= BIG_MERGE_S && Math.abs(price - b.pq / b.q) <= this.tol(price)) {
      b.q += qty; b.pq += price * qty; b.last = at; return;
    }
    this.closeBurst();
    this.burst = { t0: at, last: at, side, q: qty, pq: price * qty };
  }
  /** judge the open burst (now given: only once it can no longer grow) */
  closeBurst(now) {
    if (this.exact && now != null && this.sec != null && now - this.sec >= 1) this.flushSec();
    const b = this.burst;
    if (!b || (now != null && now - b.t0 <= BIG_MERGE_S)) return;
    this.burst = null;
    const price = b.pq / b.q, thr = this.thr(b.last, price);
    if (thr == null || b.q < Math.max(BIG_KEEP * thr, this.floorFn(price))) return;
    this.big.push([Math.floor(b.t0) + this.off, Math.round(price * 1e4) / 1e4, r3(b.q), b.side, Math.round(thr * 100) / 100]);
    if (this.big.length > BIG_MAX) this.big.splice(0, this.big.length - BIG_MAX);
    this.dirty = true;
  }

  /** minutes the live feed missed, from 1-minute candles with an exact taker-buy volume (Binance) */
  fill(candles, uptoM) {
    let n = 0;
    for (const c of candles) {
      const m = c.time + this.off;
      if (m > uptoM || dayOf(c.time, this.off) !== this.day || c.tbv == null) continue;
      const b = this.bar(m);
      if (b[0] + b[1] > 0 && m >= (this.firstLive ?? Infinity)) continue;  // a minute seen whole live stays as it is
      b[0] = r3(c.tbv); b[1] = r3(Math.max(0, c.volume - c.tbv)); b[2] = 0;
      n++;
    }
    if (n) {
      this.volCls = r3([...this.bars.values()].reduce((s, b) => s + b[0] + b[1], 0));
      const day0 = Date.parse(this.day + "T00:00:00Z") / 1000 - this.off;
      if (this.since == null || this.since > day0) this.since = day0;
      this.dirty = true;
    }
    return n;
  }

  // ---------------- answers ----------------
  bigtrades(after = 0) {
    this.closeBurst(Date.now() / 1000);
    return { key: this.key, since: this.since, trades: this.big.filter((r) => r[0] >= after),
      learning: this.thrV == null && this.qh.length < BIG_MIN_PRINTS, level: this.thrV, prints: this.qh.length, need: BIG_MIN_PRINTS };
  }
  snapshot(after = 0) {
    const ts = [...this.bars.keys()].sort((a, b) => a - b);
    const rows = [];
    for (const t of ts) {
      if (t < after) continue;
      const b = this.bars.get(t), n = b[6] || 0;
      rows.push([t, r3(b[0]), r3(b[1]), r3(b[2]), b[3], n ? Math.round(b[4] / n) : null, n ? Math.round((b[5] / n) * 1e4) / 1e4 : null]);
    }
    // liquidity: this minute's average 5-level depth against the symbol's own normal today (median of its minutes)
    const mins = ts.filter((t) => this.bars.get(t)[6]).map((t) => this.bars.get(t)[4] / this.bars.get(t)[6]);
    const book = this.book ? { ...this.book } : null;
    if (book && mins.length >= 5) {
      const med = median(mins.slice(0, -1)), r = med ? mins[mins.length - 1] / med : null;
      book.liq_ratio = r != null ? Math.round(r * 100) / 100 : null;
      book.liq = r == null ? null : r >= 1.5 ? "High" : r <= 0.6 ? "Thin" : "Normal";
    } else if (book) { book.liq_ratio = null; book.liq = "Learning"; }
    return { key: this.key, since: this.since, tradable: this.tradable, bars: rows, book, vol_cls: this.volCls, vol_skip: this.volSkip,
      tick_age: this.lastAt ? Math.round((Date.now() / 1000 - this.lastAt) * 10) / 10 : null };
  }
  levels(after = 0) {
    const lv = new Map(this.lv);
    if (this.curLv.size) lv.set(this.curM, lvTop(this.curLv));
    const ts = [...new Set([...lv.keys(), ...this.bars.keys()])].filter((t) => t >= after).sort((a, b) => a - b);
    return ts.map((t) => { const b = this.bars.get(t) || [0, 0]; return [t, r3(b[0]), r3(b[1]), lv.get(t) || []]; });
  }
}
