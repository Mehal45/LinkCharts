

// Order-flow and volume add-ons for LinkCharts: order-flow pane, volume profile (visible range + box tool), impulse
// profile, previous day levels, balance breakout, big-trade bubbles, absorption arrows, volume-dimmed candles and
// level ("flow") alerts. Live trade data comes from the local server (/api/orderflow/*), which collects it from
// Binance (exact aggressor side for every trade) or from a connected broker's tick feed (side estimated with the
// quote rule, then the tick rule). Without live trades the tools fall back to candles (estimates, drawn fainter).
import { INDICATORS } from "./indicators.js";
import { Drawings as VPB_Drawings, TOOLS as VPB_TOOLS } from "./drawings.js";
import { beep as FA_beep, askText as FA_askText } from "./util.js";

// ---------------- Live order flow pane ----------------
// Data: /api/orderflow/bars (1-minute buckets). Buy/sell is exact for Binance, an estimate (quote + tick rule) for broker ticks.
const OF = { data: new Map(), views: new Set(), timer: null };
const ofT12 = (s) => new Date(s * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
const ofK = (v) => { const a = Math.abs(v); const s = v < 0 ? "−" : v > 0 ? "+" : ""; return s + (a >= 1e7 ? (a / 1e7).toFixed(2) + "Cr" : a >= 1e5 ? (a / 1e5).toFixed(2) + "L" : a >= 1e3 ? (a / 1e3).toFixed(1) + "k" : String(Math.round(a))); };
const ofQ = (v) => { const a = Math.abs(v); return a >= 1e7 ? (a / 1e7).toFixed(2) + "Cr" : a >= 1e5 ? (a / 1e5).toFixed(2) + "L" : a >= 1e3 ? (a / 1e3).toFixed(1) + "k" : String(Math.round(a)); };

function ofFetch(sym) {
  let e = OF.data.get(sym);
  if (!e) { e = { bars: new Map(), last: 0, busy: false, info: null, at: 0 }; OF.data.set(sym, e); }
  if (e.busy) return;
  e.busy = true;
  const after = e.last ? e.last - 60 : 0;  // the last two minutes again (the newest one is still filling)
  fetch(`/api/orderflow/bars?symbol=${encodeURIComponent(sym)}&after=${after}`).then((r) => r.json()).then((d) => {
    if (d.ok) for (const r of d.bars || []) { e.bars.set(r[0], r); if (r[0] > e.last) e.last = r[0]; }
    // the server filled earlier minutes (from 1-minute candles, after its feed started): fetch them all again
    if (d.ok && e.since != null && d.since != null && d.since < e.since) e.last = 0;
    if (d.ok && d.since != null) e.since = d.since;
    const { bars, ...info } = d;
    e.info = info; e.at = Date.now();
    OF.views.forEach((v) => {
      if (v.meta?.symbol !== sym) return;
      try { const r = v.chart.timeScale().getVisibleLogicalRange(); v.renderStudies(); if (r && !v._dragging) v.setRange(r); } catch { /* chart gone */ }
    });
  }).catch(() => { e.info = { ok: false, error: "LinkCharts server not reachable" }; }).finally(() => { e.busy = false; });
}

function ofPoll() {
  if (document.hidden) return;
  const syms = new Set();
  for (const v of [...OF.views]) {
    if (!v.studies?.some((s) => s.type === "orderflow") || !document.body.contains(v.mainPane)) { OF.views.delete(v); continue; }
    if (v.meta?.symbol) syms.add(v.meta.symbol);
  }
  syms.forEach(ofFetch);
  if (!OF.views.size) { clearInterval(OF.timer); OF.timer = null; }
}

function ofBox(view, html) {
  for (const s of view.studies || []) {
    if (s.type !== "orderflow") continue;
    const pane = view.panes?.get(s.id);
    if (!pane) continue;
    let el = pane.el.querySelector(".of-box");
    if (!el) {
      el = document.createElement("div");
      el.className = "of-box";
      el.style.cssText = "position:absolute;left:92px;top:3px;right:70px;z-index:3;font:11px/1.45 var(--font,Inter,system-ui,sans-serif);color:var(--muted);pointer-events:none;max-height:33px;overflow:hidden";
      pane.el.appendChild(el);
    }
    if (el._h !== html) { el.innerHTML = html; el._h = html; }
  }
}

// the watchlist symbols go to the server, which collects their flow from the open when a broker is connected
function ofSendWatch() {
  try {
    const lists = JSON.parse(localStorage.getItem("bz:watchlists") || "[]");
    const syms = [...new Set(lists.flatMap((l) => (l.items || []).filter((i) => i.t === "sym").map((i) => i.s)))];
    if (syms.length) fetch("/api/orderflow/watchlist", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ symbols: syms }) }).catch(() => {});
  } catch { /* no watchlists */ }
}
setTimeout(ofSendWatch, 4000);
setInterval(ofSendWatch, 300000);

INDICATORS.orderflow = {
  label: "Order flow (live buy/sell, book, liquidity)", kind: "pane", group: "Volume", params: { ofn: 5 },
  compute: (c, p, view) => {
    // candles without data: 0-height bars (not blank points: a pane of only blank points throws the chart's scroll off)
    const zero = c.map((x) => ({ time: x.time, value: 0 })), empty = c.map((x) => ({ time: x.time }));
    const lines = (L) => [
      { data: L ? L.buy : zero, type: "histogram" },
      { data: L ? L.sell : zero, type: "histogram" },
      { data: L ? L.delta : empty, color: "#f59f00", width: 1.5 },
      { data: L ? L.cum : empty, color: "#7950f2", width: 1.5, quiet: true },
      { data: L ? L.imb : empty, color: "#15aabf", width: 1, style: 2, quiet: true },
    ];
    if (!view) return { lines: lines(null) };
    OF.views.add(view);
    if (!OF.timer) OF.timer = setInterval(ofPoll, 1000);
    const sym = view.meta?.symbol;
    const e = sym ? OF.data.get(sym) : null;
    if (sym && (!e || Date.now() - e.at > 1500)) setTimeout(() => ofFetch(sym), 0);
    const info = e?.info;
    const muted = (t) => queueMicrotask(() => ofBox(view, `<span style="color:var(--muted)">${t}</span>`));
    if (!info) { muted("Order flow: loading…"); return { lines: lines(null) }; }
    if (!info.ok) { muted(`Order flow: ${info.error || "no data"}`); return { lines: lines(null) }; }
    if (info.tradable === false) { muted("Order flow: an index has no volume or order book here. Open its future (e.g. NIFTY-FUT.NFO) for the flow."); return { lines: lines(null) }; }

    // the 1-minute buckets into this chart's candles
    const mins = [...e.bars.values()].sort((a, b) => a[0] - b[0]);
    const n = c.length, step = view.barSeconds ? view.barSeconds() : 60;
    const agg = new Array(n).fill(null);
    let j = 0;
    for (const r of mins) {
      const t = r[0];
      if (!n || t < c[0].time) continue;
      while (j + 1 < n && c[j + 1].time <= t) j++;
      if (j === n - 1 && t >= c[j].time + Math.max(step, 60)) continue;  // the chart hasn't drawn this candle yet
      const a = agg[j] || (agg[j] = { buy: 0, sell: 0, neu: 0, imb: null });
      a.buy += r[1]; a.sell += r[2]; a.neu += r[3];
      if (r[4] != null) a.imb = r[4];
    }
    const L = { buy: [], sell: [], delta: [], cum: [], imb: [] };
    let cum = 0, day = null;
    for (let i = 0; i < n; i++) {
      const t = c[i].time, a = agg[i], d = Math.floor(t / 86400);
      if (d !== day) { cum = 0; day = d; }
      if (!a) { L.buy.push({ time: t, value: 0 }); L.sell.push({ time: t, value: 0 }); L.delta.push({ time: t }); L.cum.push({ time: t }); L.imb.push({ time: t }); continue; }
      cum += a.buy - a.sell;
      L.buy.push({ time: t, value: a.buy }); L.sell.push({ time: t, value: -a.sell });
      L.delta.push({ time: t, value: a.buy - a.sell }); L.cum.push({ time: t, value: cum });
      L.imb.push(a.imb == null ? { time: t } : { time: t, value: a.imb });
    }
    // purple and teal on the same scale as the bars, so stretching the axis stretches them too.
    // Purple keeps its shape (fitted to the tallest bar); teal +100% / -100% = the tallest bar up / down.
    let mb = 0, mc = 0;
    for (let i = 0; i < n; i++) { mb = Math.max(mb, Math.abs(L.buy[i].value), Math.abs(L.sell[i].value)); if (L.cum[i].value != null) mc = Math.max(mc, Math.abs(L.cum[i].value)); }
    const kc = mc > 0 ? (0.9 * mb) / mc : 0, kb = (0.9 * mb) / 100;
    for (let i = 0; i < n; i++) { if (L.cum[i].value != null) L.cum[i].value *= kc; if (L.imb[i].value != null) L.imb[i].value *= kb; }

    // who is winning: the last N candles' delta (70%) and the order book (30%)
    const N = Math.max(1, Number(p.ofn) || 5);
    let sd = 0, sv = 0, k = 0;
    for (let i = n - 1; i >= 0 && k < N; i--) if (agg[i]) { sd += agg[i].buy - agg[i].sell; sv += agg[i].buy + agg[i].sell; k++; }
    const b = info.book || {};
    const dp = sv ? (100 * sd) / sv : 0, score = 0.7 * dp + 0.3 * (b.imb ?? 0);
    const who = !sv && b.imb == null ? null : score >= 10 ? ["Buyers", "var(--up)"] : score <= -10 ? ["Sellers", "var(--down)"] : ["Even", "var(--text)"];
    const liqC = { High: "var(--up)", Thin: "var(--down)" }[b.liq] || "var(--text)";
    const since = info.since ? `collecting since ${ofT12(info.since)}` : "waiting for the first live tick";
    const stale = info.tick_age != null && info.tick_age > 60 ? ` · last tick ${Math.round(info.tick_age / 60)} min ago` : "";
    const sep = '<span style="opacity:.45"> · </span>';
    const html = [
      ...(info.fut ? [`<b style="color:var(--text)">from ${info.fut}</b>`] : []),  // an index: its nearest future's flow
      who ? `<b style="color:${who[1]}">${who[0]}</b> <span>(last ${k} candles Δ ${ofK(sd)}${sv ? `, ${dp >= 0 ? "+" : ""}${dp.toFixed(0)}%` : ""})</span>` : "<b>No trades yet</b>",
      `Day Δ <b style="color:${cum >= 0 ? "var(--up)" : "var(--down)"}">${ofK(cum)}</b>`,
      b.imb != null ? `Book <b style="color:${b.imb >= 0 ? "var(--up)" : "var(--down)"}">${b.imb >= 0 ? "+" : ""}${b.imb.toFixed(0)}%</b> <span>(bid ${ofQ(b.tb)} / ask ${ofQ(b.ts)})</span>` : "Book –",
      `Liquidity <b style="color:${liqC}">${b.liq || "–"}</b>${b.liq_ratio ? ` <span>(${b.liq_ratio.toFixed(1)}× normal)</span>` : ""}`,
      `Spread <b style="color:var(--text)">${b.spread != null ? b.spread.toFixed(3) + "%" : "–"}</b>`,
      `<span>${since}${stale}${info.connected ? "" : info.window ? " · connecting…" : " · market closed"}</span>`,
    ].join(sep);
    queueMicrotask(() => ofBox(view, html));
    return { lines: lines(L) };
  },
};


// ---------------- Volume profile (visible range) ----------------
// Horizontal bars from the LEFT edge of the price chart: one per price zone, length = volume traded in that zone
// over the candles VISIBLE on screen. Longest bar = most volume (POC, amber, with a thin line across the chart).
// Each candle's volume is split across the zones its high-low range covers, in proportion to the overlap.
// Drawn as a series primitive: no pointer events, no pane, drawing tools unaffected.
// An index has no volume: with a broker connected that serves futures, an index chart uses its nearest future's
// volume (same timeframe), each future candle spread over the INDEX candle at the same time.
const VP_FUT = { "^NSEI": "NIFTY", "NIFTY_50.NS": "NIFTY", "^NSEBANK": "BANKNIFTY", "NIFTY_BANK.NS": "BANKNIFTY",
  "^CNXFIN": "FINNIFTY", "NIFTY_FIN_SERVICE.NS": "FINNIFTY", "NIFTY_MID_SELECT.NS": "MIDCPNIFTY",
  "^NSMIDCP": "NIFTYNXT50", "NIFTY_NEXT_50.NS": "NIFTYNXT50", "^BSESN": "SENSEX@BFO", "SENSEX.BO": "SENSEX@BFO", "BANKEX.BO": "BANKEX@BFO" };
const VP_IV = { 60: "1m", 300: "5m", 900: "15m", 1800: "30m", 3600: "60m", 86400: "1d" };
const VP_FC = new Map();  // "future|interval" -> { candles, at, busy, err }
// futures the server could not load (no broker connected, or one without futures): the index then has no volume
const FUT_BAD = new Set();
function vpFutSym(sym) {
  const f = VP_FUT[sym];
  if (!f) return null;
  const [name, ex] = f.split("@");
  const fs = `${name}-FUT.${ex || "NFO"}`;
  return FUT_BAD.has(fs) ? null : fs;
}
function vpIv(view) {
  const s = view.barSeconds ? view.barSeconds() : 60;
  return VP_IV[s] || (s >= 5 * 86400 && s < 20 * 86400 ? "1wk" : s >= 20 * 86400 ? "1mo" : null);
}
function vpFutGet(view, prim) {
  const fs = vpFutSym(view.meta?.symbol), iv = vpIv(view);
  if (!fs || !iv) return null;
  const k = `${fs}|${iv}`;
  let e = VP_FC.get(k);
  if (!e) { e = { candles: null, at: 0, busy: false, ver: 0 }; VP_FC.set(k, e); }
  if (!e.busy && Date.now() - e.at > 45000) {
    e.busy = true;
    const u = new URL("/api/chart", location.href);
    u.searchParams.set("symbol", fs); u.searchParams.set("interval", iv);
    fetch(u).then((r) => r.json()).then((d) => {
      if (Array.isArray(d?.candles) && d.candles.length) { e.candles = d.candles; e.off = d.meta?.gmtoffset ?? 0; e.ver++; }  // the chart shifts times by gmtoffset too
      else if (!e.candles) FUT_BAD.add(fs);
    }).catch(() => { if (!e.candles) FUT_BAD.add(fs); }).finally(() => { e.busy = false; e.at = Date.now(); prim.cache = null; prim.req?.(); });
  }
  return { fs, iv, e, label: fs.replace(/-FUT\..*/, "") };
}
// future volume per index candle (same index as view.candles), or null
function vpFutVol(view, prim, c) {
  const F = vpFutGet(view, prim);
  if (!F || !F.e.candles?.length || !c.length) return F ? { pending: true, F } : null;
  const key = `${F.fs}|${F.iv}|${F.e.ver}|${c.length}|${c[0].time}|${c[c.length - 1].time}`;
  if (prim.futVol?.key === key) return prim.futVol;
  const step = view.barSeconds ? view.barSeconds() : 60, out = new Float64Array(c.length);
  const hl = new Float64Array(2 * c.length).fill(NaN);  // the future's high / low per index candle (two-tone profile)
  let j = 0;
  for (const f of F.e.candles) {  // both sorted by time
    const t = f.time + (F.e.off || 0), v = +f.volume || 0;
    if (!(v > 0) || t < c[0].time) continue;
    while (j + 1 < c.length && c[j + 1].time <= t) j++;
    if (t >= c[j].time + step) continue;  // no index candle for this time
    out[j] += v;
    hl[2 * j] = isNaN(hl[2 * j]) ? f.high : Math.max(hl[2 * j], f.high);
    hl[2 * j + 1] = isNaN(hl[2 * j + 1]) ? f.low : Math.min(hl[2 * j + 1], f.low);
  }
  prim.futVol = { key, vol: out, hl, F };
  return prim.futVol;
}

// ---------------- Two-tone (buy / sell) profile bars ----------------
// Each row's bar is split into BUY volume (green, from the left) and SELL volume (red, after it); the whole bar is
// still the row's total volume. The buy share of the volume a candle puts into a row comes from, best first:
//   1. live ticks (orderflow.py /orderflow/api/levels, the top traded prices per minute): buy / (buy + sell) at the
//      traded prices that fall in that row
//   2. the candle's own tick buy / sell, when the row had none of the kept prices
//   3. no ticks, a chart above 1 minute: the 1-minute candles inside it that cover the row, each by its close
//      location (close - low) / (high - low), weighted by volume
//   4. otherwise the candle's own close location (close - low) / (high - low)
// The POC label says the POC row's buy % ("est" = mostly estimated from candles, not ticks).
// An index uses its future's ticks / 1-minute candles, their prices moved onto the index candle's high-low.
// The tick / 1m data loaders live in mac_orderflow_power.js (appended after this file; same module).
const VP_TT = "Two-tone (1 on, 2 off)";
const vpTwoTone = (p) => !(+p?.[VP_TT] >= 1.5);
function vpFlow(view, c, fv, cb) {
  const sym = view.meta?.symbol, step = view.barSeconds ? view.barSeconds() : 60, n = c.length;
  if (typeof bspLevels !== "function" || !sym || !n) return { key: "none", prep: () => null };
  const mins = bspLevels(null, sym, cb), le = BSP_L.get(sym);
  let m1 = null, m1v = 0;
  if (step > 60) {
    const src = vpFutSym(sym) || sym;
    m1 = bspCandles(null, src, "1m", 60000, cb);
    m1v = BSP_C.get(`${src}|1m`)?.ver || 0;
  }
  const key = `${le?.ver || 0}|${mins.size}|${m1v}|${m1?.length || 0}`;
  let memo = null;
  const prep = () => {
    if (memo) return memo;
    const buy = new Float64Array(n), sell = new Float64Array(n), lv = new Array(n).fill(null);
    if (mins.size) {
      const slot = bspSlot(c, Math.max(step, 60));
      for (const t of [...mins.keys()].sort((a, b) => a - b)) {
        const j = slot(t);
        if (j < 0) continue;
        const r = mins.get(t);
        buy[j] += r[0] || 0; sell[j] += r[1] || 0;
        if (r[2]?.length) (lv[j] || (lv[j] = [])).push(...r[2]);
      }
    }
    const hl = fv ? fv.hl : null;
    // a future's price -> the index candle's price (same spot of the high-low); a stock: unchanged
    const map = (i, p) => {
      if (!hl) return p;
      const fh = hl[2 * i], fl = hl[2 * i + 1], x = c[i];
      if (!(fh > fl)) return null;
      return x.low + ((p - fl) / (fh - fl)) * (x.high - x.low);
    };
    const m1t = m1 && m1.length ? m1.map((x) => x.time) : null;
    const m1Range = (i) => {
      if (!m1t) return null;
      let a = 0, b = m1t.length;
      while (a < b) { const md = (a + b) >> 1; if (m1t[md] < c[i].time) a = md + 1; else b = md; }
      let z = a;
      while (z < m1t.length && m1t[z] < c[i].time + step) z++;
      return z > a ? [a, z] : null;
    };
    /** [buy share 0..1, from ticks?] of the volume candle i puts between prices ra..rb (chart prices) */
    const share = (i, ra, rb) => {
      const L = lv[i];
      if (L) {
        let b = 0, s = 0;
        for (const r of L) {
          const p = map(i, r[0]);
          if (p == null || p < ra || p > rb) continue;
          b += r[1] || 0; s += r[2] || 0;
        }
        if (b + s > 0) return [b / (b + s), true];
      }
      if (buy[i] + sell[i] > 0) return [buy[i] / (buy[i] + sell[i]), true];
      const R = m1Range(i);
      if (R) {
        let w = 0, wb = 0;
        for (let k = R[0]; k < R[1]; k++) {
          const s1 = m1[k], v = +s1.volume || 0;
          if (!(v > 0)) continue;
          const h = map(i, s1.high), l = map(i, s1.low), cl = map(i, s1.close);
          if (h == null || l == null) continue;
          const span = h - l, clv = s1.tbv != null ? Math.min(1, Math.max(0, s1.tbv / v)) : span > 0 ? (cl - l) / span : 0.5;  // Binance: exact taker buy share
          const ov = span > 0 ? Math.min(h, rb) - Math.max(l, ra) : (l >= ra && l <= rb ? 1 : 0);
          if (!(ov > 0)) continue;
          const wt = span > 0 ? (v * ov) / span : v;
          w += wt; wb += wt * Math.max(0, Math.min(1, clv));
        }
        if (w > 0) return [wb / w, false];
      }
      const x = c[i], span = x.high - x.low;
      if (x.tbv != null && x.volume > 0) return [Math.min(1, Math.max(0, x.tbv / x.volume)), true];  // Binance: exact
      return [span > 0 ? (x.close - x.low) / span : 0.5, false];
    };
    memo = { share };
    return memo;
  };
  return { key, prep };
}
// the two-tone row bar: buy part (green) from x, then sell (red); POC outlined in amber
function vpDrawRow(ctx, x, top, len, h, buyF, alpha, up, dn, poc, pocC) {
  const bl = len * Math.max(0, Math.min(1, buyF));
  ctx.fillStyle = vpCol(up, alpha, "34,171,148");
  if (bl > 0) ctx.fillRect(x, top, bl, h);
  ctx.fillStyle = vpCol(dn, alpha, "242,54,69");
  if (len - bl > 0) ctx.fillRect(x + bl, top, len - bl, h);
  if (poc) {
    ctx.strokeStyle = `rgba(${pocC},0.95)`; ctx.lineWidth = 1.5;
    ctx.strokeRect(x - 0.25, top - 0.25, Math.max(1, len) + 0.5, h + 0.5);
  }
}
function vpCol(hex, a, fb) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  const rgb = m ? (([n]) => `${n >> 16},${(n >> 8) & 255},${n & 255}`)([parseInt(m[1], 16)]) : fb;
  return `rgba(${rgb},${a.toFixed(3)})`;
}
const vpPct = (pf) => (pf.buy && pf.vol[pf.poc] > 0 ? Math.round((100 * pf.buy[pf.poc]) / pf.vol[pf.poc]) : null);
const vpEst = (pf) => pf.tick && pf.tick[pf.poc] < 0.5 * pf.vol[pf.poc];

function vpPrim(view) {
  if (view._vpPrim) return view._vpPrim;
  const prim = { series: null, req: null, cache: null,
    attached({ requestUpdate }) { prim.req = requestUpdate; }, detached() { prim.req = null; }, updateAllViews() {},
    paneViews() { return prim.pv; },
  };
  const study = () => (view.studies || []).find((s) => s.type === "vprofile");
  const dark = () => {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(view.palette?.bg || "").trim());
    if (!m) return true;
    const n = parseInt(m[1], 16);
    return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) < 140;
  };
  const profile = (p) => {
    const c = view.candles || [];
    if (!c.length) return null;
    const r = view.chart.timeScale().getVisibleLogicalRange();
    if (!r) return null;
    const i0 = Math.max(0, Math.ceil(r.from)), i1 = Math.min(c.length - 1, Math.floor(r.to));
    if (i1 < i0) return null;
    const rows = Math.max(5, Math.min(200, Math.round(+p.rows || 40)));
    const last = c[c.length - 1];
    const fv = vpFutVol(view, prim, c);  // an index: its future's volume (null for stocks: unchanged)
    if (fv?.pending) return null;
    const two = vpTwoTone(p);
    const flow = two ? vpFlow(view, c, fv, prim.onData || (prim.onData = () => { prim.cache = null; prim.req?.(); })) : null;
    const key = `${i0}|${i1}|${rows}|${p.va}|${c.length}|${last.time}|${last.close}|${last.volume}|${c[i0].time}|${fv ? fv.key : ""}|${two ? flow.key : "1"}`;
    if (prim.cache?.key === key) return prim.cache;
    const sh = two ? flow.prep() : null;
    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) { if (c[i].low < lo) lo = c[i].low; if (c[i].high > hi) hi = c[i].high; }
    if (!isFinite(lo) || !isFinite(hi)) return null;
    if (hi <= lo) { hi = lo + Math.max(Math.abs(lo) * 1e-4, 1e-6); }
    const step = (hi - lo) / rows, vol = new Float64Array(rows);
    const buy = sh ? new Float64Array(rows) : null, tick = sh ? new Float64Array(rows) : null;
    const add = (i, k, v) => {  // v of candle i's volume into row k (and its buy part)
      vol[k] += v;
      if (!sh) return;
      const [f, t] = sh.share(i, lo + k * step, lo + (k + 1) * step);
      buy[k] += v * f;
      if (t) tick[k] += v;
    };
    for (let i = i0; i <= i1; i++) {
      const b = c[i], v = fv ? fv.vol[i] : +b.volume || 0;
      if (!(v > 0)) continue;
      const a = Math.max(0, Math.min(rows - 1, Math.floor((b.low - lo) / step)));
      const z = Math.max(0, Math.min(rows - 1, Math.floor((b.high - lo) / step)));
      const span = b.high - b.low;
      if (!(span > 0) || a === z) { add(i, a, v); continue; }
      for (let k = a; k <= z; k++) {
        const ov = Math.min(b.high, lo + (k + 1) * step) - Math.max(b.low, lo + k * step);
        if (ov > 0) add(i, k, (v * ov) / span);
      }
    }
    let poc = 0, max = 0, tot = 0;
    for (let k = 0; k < rows; k++) { tot += vol[k]; if (vol[k] > max) { max = vol[k]; poc = k; } }
    if (!(max > 0)) { prim.cache = { key, empty: true }; return prim.cache; }
    // value area: grow from the POC towards the bigger neighbour until va% of the volume is inside
    const vaPct = Math.max(0, Math.min(100, +p.va || 70)) / 100;
    let vaLo = poc, vaHi = poc, inside = vol[poc];
    while (inside < tot * vaPct && (vaLo > 0 || vaHi < rows - 1)) {
      const dn = vaLo > 0 ? vol[vaLo - 1] : -1, up = vaHi < rows - 1 ? vol[vaHi + 1] : -1;
      if (up >= dn) { vaHi++; inside += vol[vaHi]; } else { vaLo--; inside += vol[vaLo]; }
    }
    prim.cache = { key, lo, step, rows, vol, buy, tick, max, poc, vaLo, vaHi, i0, i1, fut: fv ? fv.F.label : null };
    return prim.cache;
  };
  prim.pv = [{ zOrder: () => "bottom", renderer: () => ({ draw: () => {}, drawBackground: (target) => target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
    const s = prim.series, st = study();
    prim.pocLabel = null;  // no stale POC pill from the previous symbol while the new profile loads
    if (!s || !st) return;
    let pf;
    try { pf = profile(st.params || {}); } catch { return; }
    if (!pf || pf.empty) return;
    const X0 = 34;  // start right of the floating drawing toolbar
    const W = mediaSize.width, maxW = (W - X0) * Math.max(5, Math.min(60, +st.params?.width || 28)) / 100;
    const isDark = dark();
    const base = isDark ? "110,150,255" : "41,98,255", pocC = isDark ? "255,176,32" : "230,126,0";
    for (let k = 0; k < pf.rows; k++) {
      const v = pf.vol[k];
      if (!(v > 0)) continue;
      const yA = s.priceToCoordinate(pf.lo + k * pf.step), yB = s.priceToCoordinate(pf.lo + (k + 1) * pf.step);
      if (yA == null || yB == null) continue;
      const top = Math.min(yA, yB), h = Math.abs(yA - yB);
      const gap = h > 3 ? 1 : 0;
      const f = v / pf.max, len = Math.max(1, f * maxW);
      const inVA = k >= pf.vaLo && k <= pf.vaHi;
      if (pf.buy) {  // two-tone: buy (green) then sell (red), POC outlined amber
        const a = k === pf.poc ? 0.8 : (isDark ? 0.14 : 0.12) + f * (inVA ? 0.5 : 0.3);
        vpDrawRow(ctx, X0, top + gap / 2, len, Math.max(1, h - gap), pf.buy[k] / v, a, view.palette?.up, view.palette?.down, k === pf.poc, pocC);
        continue;
      }
      const a = k === pf.poc ? 0.75 : (isDark ? 0.1 : 0.08) + f * (inVA ? 0.5 : 0.32);
      ctx.fillStyle = `rgba(${k === pf.poc ? pocC : base},${a.toFixed(3)})`;
      ctx.fillRect(X0, top + gap / 2, len, Math.max(1, h - gap));
    }
    // POC: thin line across the chart at the middle of the zone, with its price at the bar's end
    const pocPrice = pf.lo + (pf.poc + 0.5) * pf.step, y = s.priceToCoordinate(pocPrice);
    if (y != null) {
      ctx.strokeStyle = `rgba(${pocC},0.7)`; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(W, Math.round(y) + 0.5); ctx.stroke(); ctx.setLineDash([]);
      const pocTxt = pf.fut ? pocPrice.toLocaleString(undefined, { maximumFractionDigits: 0 }) + " (fut vol)" : pocPrice.toFixed(2);
      const pct = vpPct(pf);
      prim.pocLabel = { y, text: `POC ${pocTxt}${pct != null ? ` · ${pct}% buy${vpEst(pf) ? " (est)" : ""}` : ""}`, color: pocC };  // drawn on top (prim.pv[1]), right side
    } else prim.pocLabel = null;
  }) }) }, { zOrder: () => "top", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
    const L = prim.pocLabel;  // POC price in a small pill at the right edge, never hidden by candles
    if (!L || !study()) return;
    ctx.font = "600 10px Inter, system-ui, sans-serif";
    const w = ctx.measureText(L.text).width + 10, x = mediaSize.width - w - 6, yy = Math.round(L.y);
    ctx.fillStyle = `rgba(${L.color},0.92)`;
    ctx.beginPath(); (ctx.roundRect ? ctx.roundRect(x, yy - 8, w, 16, 4) : ctx.rect(x, yy - 8, w, 16)); ctx.fill();
    ctx.fillStyle = "#111"; ctx.textBaseline = "middle"; ctx.fillText(L.text, x + 5, yy + 0.5);
  }) }) }];
  view._vpPrim = prim;
  // scroll / zoom: redraw (the profile is recomputed for the new visible candles, cached per range)
  view.chart.timeScale().subscribeVisibleLogicalRangeChange(() => { if (prim.series && study()) prim.req?.(); });
  return prim;
}

function vpSync(view) {
  const prim = vpPrim(view);
  const want = (view.studies || []).some((s) => s.type === "vprofile") ? view.price : null;
  if (prim.series !== want) {
    if (prim.series) try { prim.series.detachPrimitive(prim); } catch { /* old series removed */ }
    prim.series = want || null;
    prim.cache = null;
    if (want) want.attachPrimitive(prim);
  }
  prim.req?.();
}

INDICATORS.vprofile = {
  label: "Volume profile (visible range)", kind: "overlay", group: "Volume", params: { rows: 40, width: 28, va: 70, [VP_TT]: 1 },
  compute: (c, p, view) => {
    if (p && p[VP_TT] == null) p[VP_TT] = 1;  // an older saved profile: two-tone on, shown in its settings
    if (view && view.chart && view.price) {
      vpSync(view);
      // when the indicator is removed, compute is no longer called: detach on the next frame if it's gone
      if (!view._vpWatch) {
        view._vpWatch = true;
        const tick = () => {
          if (!view._vpPrim?.series) { view._vpWatch = false; return; }
          if (!(view.studies || []).some((s) => s.type === "vprofile") || view._vpPrim.series !== view.price) vpSync(view);
          setTimeout(tick, 500);
        };
        setTimeout(tick, 500);
      }
    }
    return { lines: [] };
  },
};

// ---------------- Volume profile BOX: a drawing tool ----------------
// Draw a rectangle; the profile counts ONLY the candles whose time is between the box's left and right edges, and
// only the part of each candle's high-low inside the box's top-bottom prices (volume spread over the price rows by
// overlap, like the indicator above). A box is a normal drawing { type: "vpbox", points: [2] }: select, move, resize
// (4 corners), Delete / 🗑, clone, saved with the symbol's drawings. Drawn behind the candles; POC label on top.

const VPB_COLOR = "#5b8cff", VPB_ROWS = 24;
const VPB_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" style="vertical-align:middle;pointer-events:none">'
  + '<rect x="1.5" y="1.5" width="13" height="13" rx="1" stroke-width="1.2"/><path d="M3.5 5h5M3.5 8h8M3.5 11h3.5" stroke-width="1.8"/></svg>';

function vpbDark(view) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(view.palette?.bg || "").trim());
  if (!m) return true;
  const n = parseInt(m[1], 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) < 140;
}

// per chart (Drawings instance): a small "prim" for vpFutVol (future fetch + redraw when it arrives) and a per-box cache
function vpbState(drw) {
  if (!drw._vpb) drw._vpb = { prim: { req: () => drw.redraw(), cache: null, futVol: null }, cache: new Map(), timer: null };
  return drw._vpb;
}

/** The profile of one box: { lo, step, rows, vol, max, tot, poc, vaLo, vaHi, n, fut } or { pending } / { empty } / null. */
function vpbProfile(drw, d) {
  const view = drw.view, c = view.candles || [];
  if (!c.length || !d.points || d.points.length < 2) return null;
  const S = vpbState(drw);
  const tA = Math.min(d.points[0].time, d.points[1].time), tB = Math.max(d.points[0].time, d.points[1].time);
  const pLo = Math.min(d.points[0].price, d.points[1].price), pHi = Math.max(d.points[0].price, d.points[1].price);
  if (!(pHi > pLo)) return { empty: true };
  const rows = Math.max(4, Math.min(200, Math.round(+d.rows || VPB_ROWS)));
  const fv = vpFutVol(view, S.prim, c);  // an index: its future's volume per index candle; null for stocks
  if (fv?.pending) return { pending: true };
  const flow = vpFlow(view, c, fv, S.onData || (S.onData = () => { S.cache.clear(); drw.redraw(); }));  // two-tone data
  let lo = 0, hi = c.length;  // first candle with time >= tA
  while (lo < hi) { const m = (lo + hi) >> 1; if (c[m].time < tA) lo = m + 1; else hi = m; }
  const i0 = lo;
  lo = 0; hi = c.length;  // first candle with time > tB, minus one
  while (lo < hi) { const m = (lo + hi) >> 1; if (c[m].time <= tB) lo = m + 1; else hi = m; }
  const i1 = lo - 1, last = c[c.length - 1];
  const key = `${tA}|${tB}|${pLo}|${pHi}|${rows}|${c.length}|${c[0].time}|${last.time}|${fv ? fv.key : ""}|${flow.key}`;
  const tail = i1 === c.length - 1 ? `${last.high}|${last.low}|${last.volume}` : "";  // live ticks only matter if the box covers the last candle
  const old = S.cache.get(d.id);
  if (old && old.key === key) {
    if (old.tail === tail) return old;
    const wait = 1000 - (Date.now() - old.at);  // live ticks: recompute at most once a second
    if (wait > 0) {
      if (!S.timer) S.timer = setTimeout(() => { S.timer = null; drw.redraw(); }, wait + 20);
      return old;
    }
  }
  const step = (pHi - pLo) / rows, vol = new Float64Array(rows), buy = new Float64Array(rows), tick = new Float64Array(rows);
  const sh = flow.prep();
  const add = (i, k, v) => {  // v of candle i's volume into row k, and its buy part (two-tone)
    vol[k] += v;
    const [f, t] = sh ? sh.share(i, pLo + k * step, pLo + (k + 1) * step) : [0.5, false];
    buy[k] += v * f;
    if (t) tick[k] += v;
  };
  let n = 0;
  for (let i = i0; i <= i1; i++) {
    const b = c[i], v = fv ? fv.vol[i] : +b.volume || 0;
    if (!(v > 0)) continue;
    const span = b.high - b.low;
    if (!(span > 0)) {  // a flat candle: all its volume at its price, if that price is in the box
      if (b.close >= pLo && b.close <= pHi) { add(i, Math.min(rows - 1, Math.floor((b.close - pLo) / step)), v); n++; }
      continue;
    }
    const a = Math.max(b.low, pLo), z = Math.min(b.high, pHi);
    if (!(z > a)) continue;  // candle entirely above / below the box
    n++;
    const ka = Math.max(0, Math.floor((a - pLo) / step)), kz = Math.min(rows - 1, Math.floor((z - pLo) / step));
    for (let k = ka; k <= kz; k++) {
      const ov = Math.min(b.high, pLo + (k + 1) * step) - Math.max(b.low, pLo + k * step);
      if (ov > 0) add(i, k, (v * ov) / span);  // only the part of the candle inside this row (and so inside the box)
    }
  }
  let poc = 0, max = 0, tot = 0;
  for (let k = 0; k < rows; k++) { tot += vol[k]; if (vol[k] > max) { max = vol[k]; poc = k; } }
  let out;
  if (!(max > 0)) out = { key, tail, at: Date.now(), empty: true, n };
  else {
    let vaLo = poc, vaHi = poc, inside = vol[poc];  // value area: 70% of the box's volume, grown from the POC
    while (inside < tot * 0.7 && (vaLo > 0 || vaHi < rows - 1)) {
      const dn = vaLo > 0 ? vol[vaLo - 1] : -1, up = vaHi < rows - 1 ? vol[vaHi + 1] : -1;
      if (up >= dn) { vaHi++; inside += vol[vaHi]; } else { vaLo--; inside += vol[vaLo]; }
    }
    out = { key, tail, at: Date.now(), lo: pLo, step, rows, vol, buy: sh ? buy : null, tick, max, tot, poc, vaLo, vaHi, n, i0, i1, fut: fv ? fv.F.label : null };
  }
  S.cache.set(d.id, out);
  if (S.cache.size > 200) S.cache.delete(S.cache.keys().next().value);
  return out;
}

function vpbBox(drw, d) {
  const v = drw.view;
  const xa = v.timeToX(d.points[0].time), xb = v.timeToX(d.points[1].time), ya = v.priceToY(d.points[0].price), yb = v.priceToY(d.points[1].price);
  if ([xa, xb, ya, yb].some((q) => q == null)) return null;
  return { x1: Math.min(xa, xb), x2: Math.max(xa, xb), y1: Math.min(ya, yb), y2: Math.max(ya, yb), xa, xb, ya, yb };
}

const vpbHex = (hex, a) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  const n = m ? parseInt(m[1], 16) : 0x5b8cff;
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};

// behind the candles: box outline, profile bars, POC dashed line
function vpbDrawBg(drw, ctx) {
  const view = drw.view;
  const isDark = vpbDark(view);
  const base = isDark ? "110,150,255" : "41,98,255", pocC = isDark ? "255,176,32" : "230,126,0";
  for (const d of drw.items) {
    if (d.type !== "vpbox") continue;
    const B = vpbBox(drw, d);
    if (!B) continue;
    const bw = B.x2 - B.x1, bh = B.y2 - B.y1;
    ctx.save();
    ctx.fillStyle = vpbHex(d.color || VPB_COLOR, 0.04); ctx.fillRect(B.x1, B.y1, bw, bh);
    ctx.strokeStyle = vpbHex(d.color || VPB_COLOR, 0.75); ctx.lineWidth = Math.max(1, (d.width || 2) / 2);
    ctx.strokeRect(Math.round(B.x1) + 0.5, Math.round(B.y1) + 0.5, Math.round(bw), Math.round(bh));
    let pf;
    try { pf = vpbProfile(drw, d); } catch { pf = null; }
    if (pf && pf.vol && bw > 2) {
      const maxW = bw * 0.7, s = view.price;
      ctx.beginPath(); ctx.rect(B.x1, B.y1, bw, bh); ctx.clip();
      for (let k = 0; k < pf.rows; k++) {
        const v = pf.vol[k];
        if (!(v > 0)) continue;
        const yA = s.priceToCoordinate(pf.lo + k * pf.step), yB = s.priceToCoordinate(pf.lo + (k + 1) * pf.step);
        if (yA == null || yB == null) continue;
        const top = Math.min(yA, yB), h = Math.abs(yA - yB), gap = h > 3 ? 1 : 0;
        const f = v / pf.max, len = Math.max(1, f * maxW);
        const inVA = k >= pf.vaLo && k <= pf.vaHi;
        if (pf.buy) {  // two-tone: buy (green) then sell (red), POC outlined amber
          const a = k === pf.poc ? 0.8 : (isDark ? 0.14 : 0.12) + f * (inVA ? 0.5 : 0.3);
          vpDrawRow(ctx, B.x1 + 1, top + gap / 2, len, Math.max(1, h - gap), pf.buy[k] / v, a, view.palette?.up, view.palette?.down, k === pf.poc, pocC);
          continue;
        }
        const a = k === pf.poc ? 0.75 : (isDark ? 0.1 : 0.08) + f * (inVA ? 0.5 : 0.32);
        ctx.fillStyle = `rgba(${k === pf.poc ? pocC : base},${a.toFixed(3)})`;
        ctx.fillRect(B.x1 + 1, top + gap / 2, len, Math.max(1, h - gap));
      }
      const y = s.priceToCoordinate(pf.lo + (pf.poc + 0.5) * pf.step);
      if (y != null) {
        ctx.strokeStyle = `rgba(${pocC},0.8)`; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(B.x1, Math.round(y) + 0.5); ctx.lineTo(B.x2, Math.round(y) + 0.5); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    ctx.restore();
  }
}

// on top: the POC label (never hidden by candles), a note while the future's volume loads / when the box has none,
// and the two extra corner handles of a selected box
function vpbDrawTop(drw, ctx) {
  const view = drw.view, isDark = vpbDark(view), pocC = isDark ? "255,176,32" : "230,126,0";
  for (const d of drw.items) {
    if (d.type !== "vpbox") continue;
    const B = vpbBox(drw, d);
    if (!B) continue;
    let pf;
    try { pf = vpbProfile(drw, d); } catch { pf = null; }
    ctx.save();
    ctx.font = "600 10px Inter, system-ui, sans-serif"; ctx.textBaseline = "middle";
    if (pf && pf.vol) {
      const price = pf.lo + (pf.poc + 0.5) * pf.step, y = view.price.priceToCoordinate(price);
      if (y != null) {
        const pct = vpPct(pf);
        const txt = `POC ${price.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${pct != null ? ` · ${pct}% buy${vpEst(pf) ? " (est)" : ""}` : ""}${pf.fut ? " · fut vol" : ""}`;
        const w = ctx.measureText(txt).width + 8;
        const x = B.x1 + 1 + Math.max(1, (B.x2 - B.x1) * 0.7) + 4;  // just past the end of the POC bar (the longest one)
        const yy = Math.round(y) - 9;
        ctx.fillStyle = `rgba(${pocC},0.92)`;
        ctx.beginPath(); (ctx.roundRect ? ctx.roundRect(x, yy - 6, w, 13, 3) : ctx.rect(x, yy - 6, w, 13)); ctx.fill();
        ctx.fillStyle = "#111"; ctx.fillText(txt, x + 4, yy + 0.5);
      }
    } else if (pf && (pf.pending || pf.empty)) {
      ctx.fillStyle = isDark ? "rgba(200,205,215,0.7)" : "rgba(60,64,72,0.7)";
      ctx.fillText(pf.pending ? "loading future volume…" : "no volume in box", B.x1 + 5, B.y1 + 9);
    }
    if (d.id === drw.selected) {
      ctx.fillStyle = "#0f1115"; ctx.strokeStyle = "#2962ff"; ctx.lineWidth = 2;
      for (const q of [{ x: B.xa, y: B.yb }, { x: B.xb, y: B.ya }]) { ctx.beginPath(); ctx.arc(q.x, q.y, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke(); }
    }
    ctx.restore();
  }
}

// Drawing fix. Lightweight Charts 4.2 logicalToCoordinate() returns 0 (the left edge) for any
// bar index that is not a whole number, and the chart's timeToX() asks it for one whenever a drawing's time is not on a
// candle of the current timeframe (drawn on 1m, seen on 5m; a gap). Such points jumped to x = 0, and grabbing them
// then stretched the drawing far to the left. Fractional indexes now go between the two neighbouring candles.
function vpbFixTimeToX(view) {
  const VP = view && Object.getPrototypeOf(view);
  if (!VP || VP._fracTimeToX || typeof VP.timeToX !== "function" || typeof VP.timeToLogical !== "function") return;
  VP._fracTimeToX = true;
  VP.timeToX = function (t) {
    const l = this.timeToLogical(t);
    if (l == null || !isFinite(l)) return null;
    const ts = this.chart.timeScale(), f = Math.floor(l), r = Math.round(l);
    if (Math.abs(l - r) < 1e-6) return ts.logicalToCoordinate(r);
    const a = ts.logicalToCoordinate(f), b = ts.logicalToCoordinate(f + 1);
    return a == null || b == null ? null : a + (b - a) * (l - f);
  };
}

(() => {
  if (VPB_TOOLS.some((t) => t.id === "vpbox")) return;
  const at = VPB_TOOLS.findIndex((t) => t.id === "rect");
  VPB_TOOLS.splice(at >= 0 ? at + 1 : VPB_TOOLS.length, 0, { id: "vpbox", icon: VPB_ICON, label: "Volume profile box", key: "", points: 2 });
  const P = VPB_Drawings.prototype;
  const o = { attach: P.attach, draw: P.draw, hitTest: P.hitTest, handleAt: P.handleAt, movePoint: P.movePoint, save: P.save, renderFloat: P.renderFloat };
  P.attach = function (series) {
    vpbFixTimeToX(this.view);
    const views = this.primitive?.views;
    if (views && !views.some((v) => v._vpb)) {  // one more pane view on the drawings primitive: zOrder bottom = behind candles
      const drw = this;
      views.unshift({ _vpb: true, zOrder: () => "bottom", renderer: () => ({ draw: () => {},
        drawBackground: (target) => target.useMediaCoordinateSpace(({ context }) => { try { vpbDrawBg(drw, context); } catch { /* never break the chart */ } }) }) });
    }
    return o.attach.call(this, series);
  };
  P.draw = function (ctx, size) {
    vpbFixTimeToX(this.view);
    o.draw.call(this, ctx, size);
    try { vpbDrawTop(this, ctx); } catch { /* never break the other drawings */ }
  };
  P.hitTest = function (pos) {
    const hit = o.hitTest.call(this, pos);
    if (hit) return hit;
    for (let k = this.items.length - 1; k >= 0; k--) {  // like the rectangle: anywhere inside the box (5 px slack)
      const d = this.items[k];
      if (d.type !== "vpbox") continue;
      const B = vpbBox(this, d);
      if (B && pos.x >= B.x1 - 5 && pos.x <= B.x2 + 5 && pos.y >= B.y1 - 5 && pos.y <= B.y2 + 5) return { d };
    }
    return null;
  };
  P.handleAt = function (d, pos) {
    if (d.type !== "vpbox") return o.handleAt.call(this, d, pos);
    const B = vpbBox(this, d);
    if (!B) return null;
    const corners = [{ x: B.xa, y: B.ya }, { x: B.xb, y: B.yb }, { x: B.xa, y: B.yb }, { x: B.xb, y: B.ya }];
    const i = corners.findIndex((q) => Math.hypot(q.x - pos.x, q.y - pos.y) < 8);
    return i >= 0 ? i : null;
  };
  P.movePoint = function (d, index, p) {
    if (d.type !== "vpbox" || index < 2) return o.movePoint.call(this, d, index, p);
    if (index === 2) { d.points[0] = { ...d.points[0], time: p.time }; d.points[1] = { ...d.points[1], price: p.price }; }
    else { d.points[1] = { ...d.points[1], time: p.time }; d.points[0] = { ...d.points[0], price: p.price }; }
  };
  const fill = (items) => { for (const d of items || []) if (d.type === "vpbox") { if (!d.color) d.color = VPB_COLOR; if (!d.width) d.width = 2; } };
  P.save = function () { fill(this.items); return o.save.call(this); };
  P.renderFloat = function () { fill(this.items); return o.renderFloat.call(this); };
})();


// ================= Auction-market tools =================
// 1) market state = balance vs out of balance, 2) location = low-volume node (LVN) inside the impulse leg,
// 3) trigger = big trades / absorption at the level. Three pieces live here (Impulse profile drawing, Previous day
// levels, Balance breakout); the level alert is further down. All read data only; nothing is saved except drawings.

// ---------------- 1. Impulse profile: a drawing tool ----------------
// Click the swing start, then the swing end (or drag). The profile counts only the candles between the two clicks
// (time) over the leg's own price range (lowest low -> highest high of those candles), two-tone like the box, drawn
// inside the leg's box. LOW-VOLUME NODES = rows that are a local low of the (lightly smoothed) profile, at most 35% of
// the POC row's volume, with clearly busier rows on BOTH sides (each side's peak >= 2x the row and >= 25% of the POC):
// the thin spots a pullback tends to come back to. Up to 3 (the deepest) get a dashed line to the chart's right edge and
// an "LVN 1,234.5" label; the POC gets an amber dashed line inside the box and a label. An index uses its future's volume.
const IMP_ID = "impprofile", IMP_COLOR = "#b07cff", IMP_ROWS = 30, IMP_LVN_MAX = 0.35, IMP_LVN_KEEP = 3;
const IMP_LV = new WeakMap();  // drawing -> { lvn: [prices], poc } as last drawn
const IMP_TIP = "Impulse profile — click swing start, then swing end";
const IMP_ICON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" style="vertical-align:middle;pointer-events:none">'
  + '<path d="M1.5 14.5 L14.5 1.5" stroke-width="1.1" stroke-dasharray="2 1.6"/><path d="M3 12h3.5M3 9.5h6M3 7h1.5M3 4.5h7" stroke-width="1.7"/></svg>';

/** the leg: candles between the two clicks -> { tA, tB, lo, hi, i0, i1 } or null */
function impLeg(drw, d) {
  const c = drw.view.candles || [];
  if (!c.length || !d.points || d.points.length < 2) return null;
  const tA = Math.min(d.points[0].time, d.points[1].time), tB = Math.max(d.points[0].time, d.points[1].time);
  let a = 0, b = c.length;
  while (a < b) { const m = (a + b) >> 1; if (c[m].time < tA) a = m + 1; else b = m; }
  const i0 = a;
  a = 0; b = c.length;
  while (a < b) { const m = (a + b) >> 1; if (c[m].time <= tB) a = m + 1; else b = m; }
  const i1 = a - 1;
  if (i1 < i0) return null;
  let lo = Infinity, hi = -Infinity;
  for (let i = i0; i <= i1; i++) { if (c[i].low < lo) lo = c[i].low; if (c[i].high > hi) hi = c[i].high; }
  if (!(hi > lo)) return null;
  return { tA, tB, lo, hi, i0, i1 };
}
/** the leg's profile (the box's own code: same candle / price rules, two-tone, future volume for an index) */
function impProfile(drw, d) {
  const L = impLeg(drw, d);
  if (!L) return { L: null, pf: null };
  const pf = vpbProfile(drw, { id: `${d.id}:imp`, points: [{ time: L.tA, price: L.lo }, { time: L.tB, price: L.hi }], rows: d.rows || IMP_ROWS });
  return { L, pf };
}
/** low-volume nodes of a profile: [{ k, price, ratio, depth }] sorted by price */
function impLVN(pf) {
  if (!pf || !pf.vol || pf.rows < 5) return [];
  const v = pf.vol, n = pf.rows, max = pf.max;
  const s = Array.from(v, (x, k) => (2 * x + (k > 0 ? v[k - 1] : x) + (k < n - 1 ? v[k + 1] : x)) / 4);
  const left = new Float64Array(n), right = new Float64Array(n);
  for (let k = 1; k < n; k++) left[k] = Math.max(left[k - 1], s[k - 1]);
  for (let k = n - 2; k >= 0; k--) right[k] = Math.max(right[k + 1], s[k + 1]);
  let out = [];
  for (let k = 1; k < n - 1; k++) {
    if (!(v[k] <= IMP_LVN_MAX * max)) continue;
    if (!(s[k] <= s[k - 1] && s[k] <= s[k + 1])) continue;
    const need = Math.max(2 * s[k], 0.25 * max);
    if (left[k] < need || right[k] < need) continue;
    out.push({ k, price: pf.lo + (k + 0.5) * pf.step, ratio: v[k] / max, depth: Math.min(left[k], right[k]) - s[k], s: s[k] });
  }
  const kept = [];  // a flat low stretch: one node (the thinnest)
  for (const o of out) {
    const p = kept[kept.length - 1];
    if (p && o.k - p.k <= 2) { if (o.s < p.s) kept[kept.length - 1] = o; } else kept.push(o);
  }
  out = kept.sort((a, b) => b.depth - a.depth).slice(0, IMP_LVN_KEEP).sort((a, b) => a.price - b.price);
  return out;
}
function impBox(drw, L) {
  const v = drw.view;
  const xa = v.timeToX(L.tA), xb = v.timeToX(L.tB), ya = v.priceToY(L.hi), yb = v.priceToY(L.lo);
  if ([xa, xb, ya, yb].some((q) => q == null)) return null;
  return { x1: Math.min(xa, xb), x2: Math.max(xa, xb), y1: Math.min(ya, yb), y2: Math.max(ya, yb) };
}
const impFmt = (p) => p.toLocaleString(undefined, { minimumFractionDigits: p >= 10000 ? 1 : 2, maximumFractionDigits: p >= 10000 ? 1 : 2 });

function impDrawBg(drw, ctx) {
  const view = drw.view, isDark = vpbDark(view), pocC = isDark ? "255,176,32" : "230,126,0";
  for (const d of drw.items) {
    if (d.type !== IMP_ID) continue;
    let r;
    try { r = impProfile(drw, d); } catch { continue; }
    if (!r.L) continue;
    const B = impBox(drw, r.L);
    if (!B) continue;
    const bw = B.x2 - B.x1, bh = B.y2 - B.y1, col = d.color || IMP_COLOR;
    ctx.save();
    ctx.fillStyle = vpbHex(col, 0.05); ctx.fillRect(B.x1, B.y1, bw, bh);
    ctx.strokeStyle = vpbHex(col, 0.7); ctx.lineWidth = 1; ctx.setLineDash([5, 3]);
    ctx.strokeRect(Math.round(B.x1) + 0.5, Math.round(B.y1) + 0.5, Math.round(bw), Math.round(bh)); ctx.setLineDash([]);
    const pf = r.pf;
    if (pf && pf.vol && bw > 2) {
      const s = view.price, maxW = bw * 0.7;
      ctx.beginPath(); ctx.rect(B.x1, B.y1, bw, bh); ctx.clip();
      for (let k = 0; k < pf.rows; k++) {
        const v = pf.vol[k];
        if (!(v > 0)) continue;
        const yA = s.priceToCoordinate(pf.lo + k * pf.step), yB = s.priceToCoordinate(pf.lo + (k + 1) * pf.step);
        if (yA == null || yB == null) continue;
        const top = Math.min(yA, yB), h = Math.abs(yA - yB), gap = h > 3 ? 1 : 0, f = v / pf.max;
        const inVA = k >= pf.vaLo && k <= pf.vaHi, a = k === pf.poc ? 0.8 : (isDark ? 0.14 : 0.12) + f * (inVA ? 0.5 : 0.3);
        if (pf.buy) vpDrawRow(ctx, B.x1 + 1, top + gap / 2, Math.max(1, f * maxW), Math.max(1, h - gap), pf.buy[k] / v, a, view.palette?.up, view.palette?.down, k === pf.poc, pocC);
        else { ctx.fillStyle = `rgba(${k === pf.poc ? pocC : "110,150,255"},${a.toFixed(3)})`; ctx.fillRect(B.x1 + 1, top + gap / 2, Math.max(1, f * maxW), Math.max(1, h - gap)); }
      }
      const y = s.priceToCoordinate(pf.lo + (pf.poc + 0.5) * pf.step);
      if (y != null) {
        ctx.strokeStyle = `rgba(${pocC},0.85)`; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(B.x1, Math.round(y) + 0.5); ctx.lineTo(B.x2, Math.round(y) + 0.5); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    ctx.restore();
  }
}
// on top: LVN dashed lines to the right edge with labels, the POC label, notes, the selected drawing's outline
function impDrawTop(drw, ctx, size) {
  const view = drw.view, isDark = vpbDark(view), pocC = isDark ? "255,176,32" : "230,126,0";
  const W = view.paneWidth ? view.paneWidth() : size.width, lvnC = isDark ? "77,208,225" : "0,131,143";
  for (const d of drw.items) {
    if (d.type !== IMP_ID) continue;
    let r;
    try { r = impProfile(drw, d); } catch { continue; }
    if (!r.L) continue;
    const B = impBox(drw, r.L);
    if (!B) continue;
    const pf = r.pf;
    ctx.save();
    ctx.font = "600 10px Inter, system-ui, sans-serif"; ctx.textBaseline = "middle";
    const pill = (x, y, txt, rgb, fg) => {
      const w = ctx.measureText(txt).width + 8;
      ctx.fillStyle = `rgba(${rgb},0.92)`;
      ctx.beginPath(); (ctx.roundRect ? ctx.roundRect(x, y - 7, w, 14, 3) : ctx.rect(x, y - 7, w, 14)); ctx.fill();
      ctx.fillStyle = fg; ctx.fillText(txt, x + 4, y + 0.5);
      return w;
    };
    if (pf && pf.vol) {
      const lv = { lvn: impLVN(pf).map((o) => o.price), poc: pf.lo + (pf.poc + 0.5) * pf.step };
      IMP_LV.set(d, lv);  // the level alert uses these (not saved with the drawing)
      const yP = view.price.priceToCoordinate(lv.poc);
      if (yP != null) {  // just right of the box, or inside its right edge when the box reaches the chart's edge
        const txt = `POC ${impFmt(lv.poc)}${pf.fut ? " · fut vol" : ""}`, w = ctx.measureText(txt).width + 8;
        pill(B.x2 + 4 + w <= W - 4 ? B.x2 + 4 : Math.max(B.x1 + 2, Math.min(B.x2, W) - w - 4), Math.round(yP) - (B.x2 + 4 + w <= W - 4 ? 0 : 10), txt, pocC, "#111");
      }
      for (const p of lv.lvn) {
        const y = view.price.priceToCoordinate(p);
        if (y == null) continue;
        const yy = Math.round(y) + 0.5;
        ctx.strokeStyle = `rgba(${lvnC},0.9)`; ctx.lineWidth = 1.2; ctx.setLineDash([6, 4]);
        ctx.beginPath(); ctx.moveTo(B.x1, yy); ctx.lineTo(W, yy); ctx.stroke(); ctx.setLineDash([]);
        const txt = `LVN ${impFmt(p)}`, w = ctx.measureText(txt).width + 8;
        pill(W - w - 4, yy, txt, lvnC, "#0b1216");
      }
      if (!lv.lvn.length) {
        ctx.fillStyle = isDark ? "rgba(200,205,215,0.75)" : "rgba(60,64,72,0.75)";
        ctx.fillText("no LVN in this leg", B.x1 + 4, B.y2 + 9);
      }
    } else if (pf && (pf.pending || pf.empty)) {
      ctx.fillStyle = isDark ? "rgba(200,205,215,0.7)" : "rgba(60,64,72,0.7)";
      ctx.fillText(pf.pending ? "loading future volume…" : "no volume in leg", B.x1 + 5, B.y1 + 9);
    }
    ctx.restore();
  }
}

(() => {
  if (VPB_TOOLS.some((t) => t.id === IMP_ID)) return;
  const at = VPB_TOOLS.findIndex((t) => t.id === "vpbox");
  VPB_TOOLS.splice(at >= 0 ? at + 1 : VPB_TOOLS.length, 0, { id: IMP_ID, icon: IMP_ICON, label: IMP_TIP, key: "", points: 2 });
  const P = VPB_Drawings.prototype;
  const o = { attach: P.attach, draw: P.draw, hitTest: P.hitTest, save: P.save, renderFloat: P.renderFloat };
  P.attach = function (series) {
    vpbFixTimeToX(this.view);
    const views = this.primitive?.views;
    if (views && !views.some((v) => v._imp)) {  // behind the candles, like the box
      const drw = this;
      views.unshift({ _imp: true, zOrder: () => "bottom", renderer: () => ({ draw: () => {},
        drawBackground: (target) => target.useMediaCoordinateSpace(({ context }) => { try { impDrawBg(drw, context); } catch { /* never break the chart */ } }) }) });
    }
    return o.attach.call(this, series);
  };
  P.draw = function (ctx, size) {
    o.draw.call(this, ctx, size);
    try { impDrawTop(this, ctx, size); } catch { /* never break the other drawings */ }
  };
  P.hitTest = function (pos) {
    const hit = o.hitTest.call(this, pos);
    if (hit) return hit;
    for (let k = this.items.length - 1; k >= 0; k--) {  // anywhere inside the leg's box (5 px slack)
      const d = this.items[k];
      if (d.type !== IMP_ID) continue;
      const L = impLeg(this, d), B = L && impBox(this, L);
      if (B && pos.x >= B.x1 - 5 && pos.x <= B.x2 + 5 && pos.y >= B.y1 - 5 && pos.y <= B.y2 + 5) return { d };
    }
    return null;
  };
  const fill = (items) => { for (const d of items || []) if (d.type === IMP_ID) { if (!d.color) d.color = IMP_COLOR; if (!d.width) d.width = 1; } };
  P.save = function () { fill(this.items); return o.save.call(this); };
  P.renderFloat = function () {
    fill(this.items);
    const r = o.renderFloat.call(this);
    const d = this.selected && this.items.find((x) => x.id === this.selected);
    if (d && d.type === IMP_ID) { const m = this.floatEl.querySelector(".muted"); if (m) m.textContent = "Impulse profile"; }
    return r;
  };
})();


// ---------------- shared: one day's volume profile (previous day levels, balance breakout) ----------------
// Per day from 1-minute candles when they cover it (same levels on every timeframe; about a month of 1m history),
// else from the chart's own candles. Volume of an index = its nearest future's 1m volume at the same minute.
// Rows = the day's high-low split in N rows; each candle's volume spread over the rows its high-low covers.
// POC = middle of the busiest row; value area grown from the POC (bigger neighbour first) until va% is inside;
// VAH = top of the highest value-area row, VAL = bottom of the lowest.
const fabDay = (t) => Math.floor(t / 86400);
function fabProfile(list, rows, vaPct) {
  let lo = Infinity, hi = -Infinity, hiT = 0, loT = 0;
  for (const x of list) { if (x.low < lo) { lo = x.low; loT = x.time; } if (x.high > hi) { hi = x.high; hiT = x.time; } }
  if (!isFinite(lo) || !(hi > lo)) return null;
  const step = (hi - lo) / rows, vol = new Float64Array(rows);
  for (const x of list) {
    const v = x.v;
    if (!(v > 0)) continue;
    const span = x.high - x.low;
    if (!(span > 0)) { vol[Math.max(0, Math.min(rows - 1, Math.floor((x.close - lo) / step)))] += v; continue; }
    const a = Math.max(0, Math.min(rows - 1, Math.floor((x.low - lo) / step))), z = Math.max(0, Math.min(rows - 1, Math.floor((x.high - lo) / step)));
    for (let k = a; k <= z; k++) {
      const ov = Math.min(x.high, lo + (k + 1) * step) - Math.max(x.low, lo + k * step);
      if (ov > 0) vol[k] += (v * ov) / span;
    }
  }
  let poc = 0, max = 0, tot = 0;
  for (let k = 0; k < rows; k++) { tot += vol[k]; if (vol[k] > max) { max = vol[k]; poc = k; } }
  if (!(max > 0)) return { hi, lo, hiT, loT, novol: true };
  let vaLo = poc, vaHi = poc, inside = vol[poc];
  while (inside < tot * vaPct && (vaLo > 0 || vaHi < rows - 1)) {
    const dn = vaLo > 0 ? vol[vaLo - 1] : -1, up = vaHi < rows - 1 ? vol[vaHi + 1] : -1;
    if (up >= dn) { vaHi++; inside += vol[vaHi]; } else { vaLo--; inside += vol[vaLo]; }
  }
  return { hi, lo, hiT, loT, poc: lo + (poc + 0.5) * step, vah: lo + (vaHi + 1) * step, val: lo + vaLo * step, step, rows, n: list.length };
}
/** { days: [day, ...] of the chart, levels(day) -> the PREVIOUS trading day's profile for that day, src } */
function fabDayLevels(view, rows, vaPct, cb) {
  const c = view.candles || [], step = view.barSeconds ? view.barSeconds() : 60, sym = view.meta?.symbol;
  if (!c.length || !sym || step >= 86400) return null;
  const fut = vpFutSym(sym);
  const m1 = step === 60 ? c : bspCandles(null, sym, "1m", 120000, cb);
  const fm1 = fut ? bspCandles(null, fut, "1m", 120000, cb) : null;
  const SM = view._fabDL || (view._fabDL = new Map()), sk = `${rows}|${vaPct}`;
  const S = SM.get(sk) || SM.set(sk, { prim: { req: cb, cache: null, futVol: null } }).get(sk);
  S.prim.req = cb;
  const fv = fut ? vpFutVol(view, S.prim, c) : null;  // the chart's own candles' future volume (fallback days)
  const key = [sym, step, c.length, c[0].time, c[c.length - 1].time, m1 ? m1.length : 0, m1 && m1.length ? m1[m1.length - 1].time : 0,
    fm1 ? fm1.length : -1, fv ? (fv.pending ? "p" : fv.key) : "", rows, vaPct].join("|");
  if (S.key === key) return S.out;
  // per day: 1m candles with volume
  const byDay = new Map(), add = (m, d, x) => (m.get(d) || m.set(d, []).get(d)).push(x);
  if (m1 && m1.length && (!fut || (fm1 && fm1.length))) {
    let fvol = null;
    if (fut) { fvol = new Map(); for (const x of fm1) fvol.set(x.time, +x.volume || 0); }
    for (const x of m1) add(byDay, fabDay(x.time), { time: x.time, high: x.high, low: x.low, close: x.close, v: fut ? fvol.get(x.time) || 0 : +x.volume || 0 });
  }
  const own = new Map(), days = [];
  for (let i = 0; i < c.length; i++) {
    const d = fabDay(c[i].time);
    if (days[days.length - 1] !== d) days.push(d);
    add(own, d, { time: c[i].time, high: c[i].high, low: c[i].low, close: c[i].close, v: fv ? (fv.pending ? 0 : fv.vol[i]) : +c[i].volume || 0 });
  }
  const prof = new Map();
  const dayProf = (d) => {
    if (prof.has(d)) return prof.get(d);
    const a = byDay.get(d), b = own.get(d);
    // 1m data for the day if it has (nearly) the whole session; else the chart's own candles
    const use1m = a && b && a.length >= 0.8 * ((b[b.length - 1].time - b[0].time) / 60 + Math.min(step, 300) / 60) && a.some((x) => x.v > 0);
    const p = fabProfile(use1m ? a : b || a || [], rows, vaPct);
    if (p) p.src = use1m ? "1m" : "chart";
    prof.set(d, p);
    return p;
  };
  const prevDay = new Map();
  for (let k = 1; k < days.length; k++) prevDay.set(days[k], days[k - 1]);
  const out = { days, levels: (d) => (prevDay.has(d) ? dayProf(prevDay.get(d)) : null), today: days[days.length - 1],
    pending: !!(fv && fv.pending) || (fut && !fm1) };
  S.key = key; S.out = out;
  return out;
}

// a generic overlay primitive (behind the candles + on top), attached to the price series while the study is on
function fabPrim(view, type, drawBg, drawTop) {
  const slot = `_fab_${type}`;
  if (view[slot]) return view[slot];
  const prim = { series: null, req: null, p: {},
    attached({ requestUpdate }) { prim.req = requestUpdate; }, detached() { prim.req = null; }, updateAllViews() {},
    paneViews() { return prim.pv; },
  };
  const on = () => prim.series && (view.studies || []).some((s) => s.type === type);
  prim.pv = [
    { zOrder: () => "bottom", renderer: () => ({ draw: () => {}, drawBackground: (t) => t.useMediaCoordinateSpace(({ context, mediaSize }) => {
      if (on() && drawBg) try { drawBg(view, prim, context, mediaSize); } catch (e) { console.warn(type, e); } }) }) },
    { zOrder: () => "top", renderer: () => ({ draw: (t) => t.useMediaCoordinateSpace(({ context, mediaSize }) => {
      if (on() && drawTop) try { drawTop(view, prim, context, mediaSize); } catch (e) { console.warn(type, e); } }) }) },
  ];
  view[slot] = prim;
  view.chart.timeScale().subscribeVisibleLogicalRangeChange(() => { if (prim.series) prim.req?.(); });
  return prim;
}
function fabSync(view, type, prim) {
  const want = (view.studies || []).some((s) => s.type === type) ? view.price || null : null;
  if (prim.series !== want) {
    if (prim.series) try { prim.series.detachPrimitive(prim); } catch { /* old series removed */ }
    prim.series = want;
    if (want) want.attachPrimitive(prim);
  }
  prim.req?.();
  const w = `_fabW_${type}`;
  if (!view[w] && prim.series) {  // removed from the chart: compute is no longer called, detach on the next check
    view[w] = true;
    const tick = () => {
      if (!prim.series) { view[w] = false; return; }
      if (!(view.studies || []).some((s) => s.type === type) || prim.series !== view.price) { fabSync(view, type, prim); if (!prim.series) { view[w] = false; return; } }
      setTimeout(tick, 500);
    };
    setTimeout(tick, 500);
  }
}
const fabRgb = (hex, fb) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return fb;
  const n = parseInt(m[1], 16);
  return `${n >> 16},${(n >> 8) & 255},${n & 255}`;
};
function fabPill(ctx, x, y, txt, rgb, fg) {
  ctx.font = "600 10px Inter, system-ui, sans-serif"; ctx.textBaseline = "middle";
  const w = ctx.measureText(txt).width + 8;
  ctx.fillStyle = `rgba(${rgb},0.92)`;
  ctx.beginPath(); (ctx.roundRect ? ctx.roundRect(x, y - 7, w, 14, 3) : ctx.rect(x, y - 7, w, 14)); ctx.fill();
  ctx.fillStyle = fg; ctx.fillText(txt, x + 4, y + 0.5);
  return w;
}
/** x of a chart time (between candles allowed), or null */
const fabX = (view, t) => { try { return view.timeToX(t); } catch { return null; } };


// ---------------- 2. Previous day levels (fx overlay) ----------------
// Yesterday's value area high / low (va%, default 70) and POC from yesterday's intraday volume profile (index: its
// future's volume), plus yesterday's high / low. Horizontal lines across TODAY only (from today's first candle to the
// right edge), small labels at the right edge: pVAH, pPOC, pVAL, PDH, PDL. "Days to show" 2+ also draws them on the
// previous days (each day with its own previous day). Intraday timeframes only.
const PDL_ID = "Prev day levels";
const PDL_P = { "Value area %": 70, "Show PDH/PDL (1 on, 2 off)": 1, "Days to show": 1, "Profile rows": 60 };
function pdlParams(p) {
  return { va: Math.max(10, Math.min(99, +p?.["Value area %"] || 70)) / 100, hl: !(+p?.["Show PDH/PDL (1 on, 2 off)"] >= 1.5),
    days: Math.max(1, Math.min(30, Math.round(+p?.["Days to show"] || 1))), rows: Math.max(10, Math.min(300, Math.round(+p?.["Profile rows"] || 60))) };
}
function pdlDraw(view, prim, ctx, size) {
  const P = pdlParams(prim.p), cb = prim.cb || (prim.cb = () => prim.req?.());
  const DL = fabDayLevels(view, P.rows, P.va, cb);
  const isDark = vpbDark(view);
  if (!DL) {
    if ((view.barSeconds?.() || 60) >= 86400) { ctx.font = "11px Inter, system-ui, sans-serif"; ctx.fillStyle = "rgba(150,150,150,0.85)"; ctx.fillText("Prev day levels: intraday charts only", 44, size.height - 8); }
    return;
  }
  const c = view.candles, W = view.paneWidth ? view.paneWidth() : size.width, s = view.price;
  const shown = DL.days.slice(-P.days);
  const cols = { pVAH: isDark ? "77,171,247" : "25,113,194", pVAL: isDark ? "77,171,247" : "25,113,194", pPOC: isDark ? "255,176,32" : "230,126,0",
    PDH: isDark ? "190,75,219" : "156,54,181", PDL: isDark ? "190,75,219" : "156,54,181" };
  prim.last = null;
  for (const d of shown) {
    const pf = DL.levels(d);
    if (!pf) continue;
    let i0 = -1, i1 = -1;
    for (let i = c.length - 1; i >= 0; i--) { const dd = fabDay(c[i].time); if (dd === d) { if (i1 < 0) i1 = i; i0 = i; } else if (dd < d) break; }
    if (i0 < 0) continue;
    const step = view.barSeconds ? view.barSeconds() : 60;
    const xa = fabX(view, c[i0].time), isToday = d === DL.today, xb = isToday ? W : fabX(view, c[i1].time + step);
    if (xa == null || xb == null || xb < 0 || xa > W) continue;
    const L = [];
    if (!pf.novol) L.push(["pVAH", pf.vah, [5, 3]], ["pPOC", pf.poc, []], ["pVAL", pf.val, [5, 3]]);
    if (P.hl) L.push(["PDH", pf.hi, [2, 3]], ["PDL", pf.lo, [2, 3]]);
    if (isToday) prim.last = { day: d, ...pf };
    const ys = [];
    for (const [name, price, dash] of L) {
      const y = s.priceToCoordinate(price);
      if (y == null) continue;
      const yy = Math.round(y) + 0.5, rgb = cols[name];
      ctx.strokeStyle = `rgba(${rgb},${name === "pPOC" ? 0.95 : 0.85})`; ctx.lineWidth = name === "pPOC" ? 1.5 : 1.2; ctx.setLineDash(dash);
      ctx.beginPath(); ctx.moveTo(Math.max(0, xa), yy); ctx.lineTo(Math.min(W, xb), yy); ctx.stroke(); ctx.setLineDash([]);
      ys.push([name, price, yy, rgb]);
    }
    // labels at the segment's right end, nudged apart so they never sit on each other
    ys.sort((a, b) => a[2] - b[2]);
    for (let k = 1; k < ys.length; k++) if (ys[k][2] - ys[k - 1][2] < 15) ys[k][2] = ys[k - 1][2] + 15;
    for (const [name, price, yy, rgb] of ys) {
      const txt = `${name} ${impFmt(price)}`;
      ctx.font = "600 10px Inter, system-ui, sans-serif";
      const w = ctx.measureText(txt).width + 8, x = Math.min(W, xb) - w - 4;
      fabPill(ctx, Math.max(Math.max(0, xa) + 2, x), yy, txt, rgb, name === "pPOC" ? "#111" : "#fff");
    }
  }
  if (DL.pending) { ctx.font = "11px Inter, system-ui, sans-serif"; ctx.fillStyle = "rgba(150,150,150,0.85)"; ctx.fillText("Prev day levels: loading future volume…", 44, size.height - 8); }
}
INDICATORS[PDL_ID] = {
  label: "Previous day levels (pVAH / pPOC / pVAL, PDH / PDL)", kind: "overlay", group: "Volume", params: { ...PDL_P },
  compute: (c, p, view) => {
    if (view && view.chart && view.price) {
      if (p) for (const [k, v] of Object.entries(PDL_P)) if (p[k] == null) p[k] = v;
      const prim = fabPrim(view, PDL_ID, null, pdlDraw);
      prim.p = p || {};
      queueMicrotask(() => fabSync(view, PDL_ID, prim));
    }
    return { lines: [] };
  },
};


// ---------------- 3. Balance breakout (fx overlay) ----------------
// Balance (the market at fair value) vs out of balance (trending). Two kinds of balance area, shaded lightly:
//   a) yesterday's value area (pVAL - pVAH, from the profile above), from today's open;
//   b) intraday compression: N candles in a row (default 12 on 5 minutes = 1 hour; scaled to the timeframe: 60 on 1m,
//      4 on 15m) whose whole high-low range <= k x ATR, ATR = the average true range of the ~50 five-minute bars
//      before (scaled to 5-minute size, so k means the same on every timeframe). k default 1.8 = about the
//      quietest 10% of hours on liquid NSE stocks and NIFTY.
// BREAKOUT: a candle CLOSES outside the area with volume >= 1.5x the average of the previous 20 candles (an index: its
// future's volume) -> "Breakout ↑ / ↓" mark, the area ends there. A close outside on low volume is only a poke (the area
// stays), unless price runs more than half the area's height beyond it (then the area ends quietly, no mark).
// After a breakout a thin band along the bottom of the chart shows the direction (out of balance up / down) until a
// candle closes back through the OTHER side of that area: with volume >= 1.5x it flips (a breakout the other way),
// without it the band just ends. Everything resets at the day's end (intraday). Intraday timeframes only.
// The first 15 minutes of the day ("Skip first minutes") give no breakout: the opening candles always carry big volume
// and the direction is not decided yet. Yesterday's value
// area ends only on a volume-confirmed close outside it (or at the day's end), so a gap that stays out of value still
// gets its breakout mark on the first big-volume candle after the skip.
const BRK_ID = "Balance breakout";
const BRK_P = { "Min candles (5m)": 12, "Max range x ATR": 1.8, "Breakout vol x": 1.5, "Use prev day VA (1 on, 2 off)": 1, "Value area %": 70, "Skip first minutes": 15 };
function brkCompute(view, prim) {
  const p = prim.p || {}, c = view.candles || [], n = c.length, step = view.barSeconds ? view.barSeconds() : 60;
  if (n < 30 || step >= 86400) return null;
  const sc = 300 / step, N = Math.max(3, Math.round((+p["Min candles (5m)"] || 12) * sc)), K = +p["Max range x ATR"] || 1.8;
  const SKIP = Math.max(0, +p["Skip first minutes"] || 0) * 60;
  const VX = +p["Breakout vol x"] || 1.5, useVA = !(+p["Use prev day VA (1 on, 2 off)"] >= 1.5), va = Math.max(10, Math.min(99, +p["Value area %"] || 70)) / 100;
  const cb = prim.cb || (prim.cb = () => { prim.res = null; prim.req?.(); });
  const S = view._brkS || (view._brkS = { prim: { req: cb, cache: null, futVol: null } });
  S.prim.req = cb;
  const fv = vpFutSym(view.meta?.symbol) ? vpFutVol(view, S.prim, c) : null;
  if (fv && fv.pending) return { pending: true };
  const DL = useVA ? fabDayLevels(view, 60, va, cb) : null;
  const last = c[n - 1];
  const key = [view.meta?.symbol, step, n, c[0].time, last.time, last.close, last.volume, fv ? fv.key : "", DL ? DL.days.length + (DL.pending ? "p" : "") : "-", N, K, VX, useVA, va, SKIP,
    S.prim.futVol?.key || ""].join("|");
  if (prim.res && prim.res.key === key) return prim.res;
  const vol = (i) => (fv ? fv.vol[i] : +c[i].volume || 0);
  // true range prefix sums (ATR over L bars before a window, scaled to 5-minute size)
  const L = Math.max(10, Math.round(50 * sc)), trP = new Float64Array(n + 1), vP = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const tr = i ? Math.max(c[i].high, c[i - 1].close) - Math.min(c[i].low, c[i - 1].close) : c[i].high - c[i].low;
    trP[i + 1] = trP[i] + tr; vP[i + 1] = vP[i] + vol(i);
  }
  const atr5 = (i) => { const a = Math.max(0, i - L); return i > a ? ((trP[i] - trP[a]) / (i - a)) * Math.sqrt(sc) : 0; };
  const avgVol = (i) => { const a = Math.max(0, i - 20); return i > a ? (vP[i] - vP[a]) / (i - a) : 0; };
  const boxes = [], marks = [], bands = [];
  let day = null, act = [], trend = null, lastEnd = -1, open0 = 0;
  const endTrend = (i) => { if (trend) { trend.end = i; bands.push(trend); trend = null; } };
  for (let i = 0; i < n; i++) {
    const x = c[i], d = fabDay(x.time);
    if (d !== day) {  // a new day: close everything from the day before
      for (const b of act) b.alive = false;
      act = []; endTrend(i - 1); day = d; lastEnd = i - 1; open0 = x.time;
      if (DL) {
        const pf = DL.levels(d);
        if (pf && !pf.novol && pf.vah > pf.val) { const b = { kind: "va", lo: pf.val, hi: pf.vah, start: i, end: i, alive: true }; boxes.push(b); act.push(b); }
      }
    }
    const cl = x.close, v = vol(i), av = avgVol(i), big = av > 0 && v >= VX * av && x.time >= open0 + SKIP;
    // 1. a close outside an area
    for (const b of act) {
      if (!b.alive || i < b.from) continue;
      if (cl > b.hi || cl < b.lo) {
        const dir = cl > b.hi ? 1 : -1;
        if (big) {
          b.alive = false; b.end = i; b.broke = dir;
          marks.push({ i, time: x.time, dir, price: dir > 0 ? x.high : x.low, kind: b.kind, lvl: dir > 0 ? b.hi : b.lo, vx: v / av });
          endTrend(i - 1);
          trend = { dir, lo: b.lo, hi: b.hi, start: i, kind: b.kind };
          lastEnd = i;
        } else if (b.kind !== "va" && (dir > 0 ? cl - b.hi : b.lo - cl) > 0.5 * (b.hi - b.lo)) { b.alive = false; b.end = i; b.quiet = true; lastEnd = i; }
        else b.end = i;
      } else b.end = i;
    }
    act = act.filter((b) => b.alive);
    // 2. the trend ends when a candle closes back through the other side of its area (with volume: it flips)
    if (trend && i > trend.start && (trend.dir > 0 ? cl < trend.lo : cl > trend.hi)) {
      const t0 = trend;
      endTrend(i - 1);
      if (big) {
        marks.push({ i, time: x.time, dir: -t0.dir, price: t0.dir > 0 ? x.low : x.high, kind: "flip", lvl: t0.dir > 0 ? t0.lo : t0.hi, vx: v / av });
        trend = { dir: -t0.dir, lo: t0.lo, hi: t0.hi, start: i, kind: "flip" };
      }
    }
    // 3. a new compression area: the last N candles (same day, after the last area ended) inside k x ATR
    if (!act.some((b) => b.kind === "comp") && i - N + 1 > lastEnd && fabDay(c[i - N + 1]?.time) === d) {
      let lo = Infinity, hi = -Infinity;
      for (let k = i - N + 1; k <= i; k++) { if (c[k].low < lo) lo = c[k].low; if (c[k].high > hi) hi = c[k].high; }
      const a5 = atr5(i - N + 1);
      if (a5 > 0 && hi - lo <= K * a5) { const b = { kind: "comp", lo, hi, start: i - N + 1, end: i, alive: true, from: i + 1, atr: a5 }; boxes.push(b); act.push(b); }
    }
  }
  if (trend) { trend.end = n - 1; trend.open = true; bands.push(trend); }
  prim.res = { key, boxes, marks, bands, N, K };
  return prim.res;
}
function brkDrawBg(view, prim, ctx, size) {
  const R = brkCompute(view, prim);
  if (!R || R.pending) return;
  const c = view.candles, s = view.price, step = view.barSeconds ? view.barSeconds() : 60, isDark = vpbDark(view);
  const W = view.paneWidth ? view.paneWidth() : size.width, H = size.height;
  const upC = fabRgb(view.palette?.up, "34,171,148"), dnC = fabRgb(view.palette?.down, "242,54,69");
  for (const b of R.boxes) {
    const xa = fabX(view, c[b.start].time - step / 2), xb = fabX(view, c[b.end].time + step / 2);
    const ya = s.priceToCoordinate(b.hi), yb = s.priceToCoordinate(b.lo);
    if ([xa, xb, ya, yb].some((q) => q == null) || xb < 0 || xa > W) continue;
    const rgb = b.kind === "va" ? (isDark ? "151,117,250" : "112,72,232") : (isDark ? "140,150,170" : "90,100,120");
    ctx.fillStyle = `rgba(${rgb},${b.kind === "va" ? 0.07 : 0.1})`;
    ctx.fillRect(xa, Math.min(ya, yb), xb - xa, Math.abs(yb - ya));
    ctx.strokeStyle = `rgba(${rgb},0.45)`; ctx.lineWidth = 1; ctx.setLineDash(b.kind === "va" ? [4, 3] : []);
    ctx.strokeRect(Math.round(xa) + 0.5, Math.round(Math.min(ya, yb)) + 0.5, Math.round(xb - xa), Math.round(Math.abs(yb - ya))); ctx.setLineDash([]);
  }
  // the trend band along the bottom of the chart
  for (const t of R.bands) {
    if (t.end < t.start) continue;
    const xa = fabX(view, c[t.start].time - step / 2), xb = t.open ? W : fabX(view, c[t.end].time + step / 2);
    if (xa == null || xb == null || xb < 0 || xa > W) continue;
    const rgb = t.dir > 0 ? upC : dnC;
    ctx.fillStyle = `rgba(${rgb},0.75)`; ctx.fillRect(xa, H - 6, Math.min(W, xb) - xa, 4);
    ctx.fillStyle = `rgba(${rgb},0.06)`; ctx.fillRect(xa, 0, Math.min(W, xb) - xa, H - 6);
  }
}
function brkDrawTop(view, prim, ctx, size) {
  const R = prim.res;
  const W = view.paneWidth ? view.paneWidth() : size.width, H = size.height;
  if (!R) { if ((view.barSeconds?.() || 60) >= 86400) { ctx.font = "11px Inter, system-ui, sans-serif"; ctx.fillStyle = "rgba(150,150,150,0.85)"; ctx.fillText("Balance breakout: intraday charts only", 44, H - 10); } return; }
  if (R.pending) { ctx.font = "11px Inter, system-ui, sans-serif"; ctx.fillStyle = "rgba(150,150,150,0.85)"; ctx.fillText("Balance breakout: loading future volume…", 44, H - 10); return; }
  const s = view.price, isDark = vpbDark(view);
  const upC = fabRgb(view.palette?.up, "34,171,148"), dnC = fabRgb(view.palette?.down, "242,54,69");
  ctx.save();
  for (const m of R.marks) {
    const x = fabX(view, m.time), y = s.priceToCoordinate(m.price);
    if (x == null || y == null || x < -40 || x > W + 40) continue;
    const up = m.dir > 0, rgb = up ? upC : dnC, yy = up ? y - 8 : y + 8;
    ctx.fillStyle = `rgba(${rgb},0.95)`;
    ctx.beginPath();  // a small triangle pointing the way of the break
    if (up) { ctx.moveTo(x, yy - 7); ctx.lineTo(x - 5, yy); ctx.lineTo(x + 5, yy); } else { ctx.moveTo(x, yy + 7); ctx.lineTo(x - 5, yy); ctx.lineTo(x + 5, yy); }
    ctx.closePath(); ctx.fill();
    const txt = `Breakout ${up ? "↑" : "↓"}${m.kind === "va" ? " pVA" : m.kind === "flip" ? " (flip)" : ""}`;
    ctx.font = "600 10px Inter, system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = up ? "bottom" : "top";
    ctx.fillStyle = isDark ? "rgba(235,238,245,0.95)" : "rgba(20,22,28,0.95)";
    ctx.fillText(txt, x, up ? yy - 9 : yy + 9);
  }
  ctx.restore();
  const t = R.bands[R.bands.length - 1];
  if (t && t.open) {
    const rgb = t.dir > 0 ? upC : dnC;
    fabPill(ctx, 44, H - 17, t.dir > 0 ? "▲ Out of balance up" : "▼ Out of balance down", rgb, "#fff");
  }
}
INDICATORS[BRK_ID] = {
  label: "Balance breakout (balance areas, breakout marks, trend band)", kind: "overlay", group: "Volume", params: { ...BRK_P },
  compute: (c, p, view) => {
    if (view && view.chart && view.price) {
      if (p) for (const [k, v] of Object.entries(BRK_P)) if (p[k] == null) p[k] = v;  // settings added later: their defaults
      const prim = fabPrim(view, BRK_ID, brkDrawBg, brkDrawTop);
      if (JSON.stringify(p || {}) !== JSON.stringify(prim.p)) prim.res = null;
      prim.p = { ...(p || {}) };
      view._brkLast = prim;  // for checking
      queueMicrotask(() => fabSync(view, BRK_ID, prim));
    }
    return { lines: [] };
  },
};


// ---------------- Big-trade bubbles / buyer-seller power ----------------
// MODE 1 (default): order-flow BIG-TRADE BUBBLES. Each bubble is one large aggressive trade (or a burst of them within
// ~2 s at about the same price) from the live trade feed (/api/orderflow/bigtrades): drawn on the candle that contains
// its time, at its exact price. GREEN = aggressive buy, RED = aggressive sell, whatever the candle's colour.
// Area grows with the quantity; the quantity is written inside the large ones. "Min trade size x" = how many times the
// symbol's big level a trade must be (the collector's level: max(5 x median print, 98th percentile) of the last 30 min
// and at least a minimum value; 0.5 = more bubbles, 2 = only the biggest). Every candle on screen also gets backfilled
// bubbles at once (today's recorded trade levels, else 1-minute candles, else the chart's own candles; see bfPoints),
// fainter when estimated. Binance candles carry the exact taker-buy volume, so their backfill split is exact.
// An index: its nearest future's trades, the price placed at the same spot of the index candle's high-low.
// MODE 2: per-candle buyer / seller power circles. Weak candle = nothing; strong buying = green, strong selling = red;
// the stronger, the bigger. Each circle sits at the PRICE in that candle where the big buying / selling happened:
//   1. live trades (/api/orderflow/levels): the price zone with the most buy (green) / sell (red) volume
//   2. none: the 1-minute candle inside it with the most volume in the candle's direction, at its (high+low+close)/3
//   3. a 1-minute chart without trades (or no 1m history): the candle's own (high+low+close)/3
// Score per candle:  min(vol_x, 4) x body x close_pos x min(range_x, 3) x flow factor
//   vol_x = volume / average of the previous 20 candles; body = |close-open| / (high-low); close_pos = where the close
//   sits in the range in the candle's direction (1 = green closing at the high / red at the low); range_x = (high-low) /
//   average range of the previous 20; flow = trade buy/sell (buy-sell)/(buy+sell) in the candle's direction: agreeing 1,
//   disagreeing cuts it (1 + 2 x imbalance, down to 0); no trade data = 1. Min power 1.1 = roughly the strongest 12%.
const BSP_T = 1.1, BSP_MAX = 14;
const bspFut = (sym) => vpFutSym(sym);  // an index's nearest future (or null), same table as the volume profile
const BSP_IV = { 60: "1m", 300: "5m", 900: "15m", 1800: "30m", 3600: "60m", 86400: "1d" };
const BSP_C = new Map();  // "symbol|interval" -> { candles, at, busy, ver }   (chart candles, times shifted like the chart)
const BSP_L = new Map();  // symbol -> { mins: Map(minute -> [buy, sell, [[price, buy, sell], ...]]), last, at, busy, ok }

function bspRedraw(view) {
  if (view._liveStudies) { try { view._liveStudies(); } catch { /* chart gone */ } return; }  // the chart's own 1 s throttle, never mid-drag
  try { const r = view.chart.timeScale().getVisibleLogicalRange(); view.renderStudies(); if (r && !view._dragging) view.setRange(r); } catch { /* chart gone */ }
}
// cb (optional): called when new data arrives (the volume profile box / two-tone profile redraw with it);
// view may be null (then only cb). Pass the same function each time: it is kept in a Set.
function bspCandles(view, sym, iv, maxAge, cb) {
  const k = `${sym}|${iv}`;
  let e = BSP_C.get(k);
  if (!e) { e = { candles: null, at: 0, busy: false, ver: 0, subs: new Set() }; BSP_C.set(k, e); }
  if (cb) e.subs.add(cb);
  if (!e.busy && Date.now() - e.at > maxAge) {
    e.busy = true;
    const u = new URL("/api/chart", location.href);
    u.searchParams.set("symbol", sym); u.searchParams.set("interval", iv);
    fetch(u).then((r) => r.json()).then((d) => {
      if (Array.isArray(d?.candles) && d.candles.length) { const off = d.meta?.gmtoffset ?? 0; e.candles = d.candles.map((x) => ({ ...x, time: x.time + off })); e.ver++; }
      else if (!e.candles && /-FUT\./.test(sym)) FUT_BAD.add(sym);
    }).catch(() => { if (!e.candles && /-FUT\./.test(sym)) FUT_BAD.add(sym); }).finally(() => {
      e.busy = false; e.at = Date.now();
      if (view) bspRedraw(view);
      for (const f of e.subs) try { f(); } catch { /* a closed chart */ }
    });
  }
  return e.candles;
}
function bspLevels(view, sym, cb) {
  let e = BSP_L.get(sym);
  if (!e) { e = { mins: new Map(), last: 0, at: 0, busy: false, ok: false, ver: 0, subs: new Set() }; BSP_L.set(sym, e); }
  if (cb) e.subs.add(cb);
  if (!e.busy && Date.now() - e.at > 5000) {
    e.busy = true;
    const after = e.last ? e.last - 60 : 0;  // the newest minute again (it is still filling)
    fetch(`/api/orderflow/levels?symbol=${encodeURIComponent(sym)}&after=${after}`).then((r) => r.json()).then((d) => {
      if (!d?.ok) return;
      e.ok = true;
      let got = 0;
      for (const r of d.levels || []) { e.mins.set(r[0], [r[1], r[2], r[3]]); if (r[0] > e.last) e.last = r[0]; got++; }
      if (got) {
        e.ver++;
        if (view) bspRedraw(view);
        for (const f of e.subs) try { f(); } catch { /* a closed chart */ }
      }
    }).catch(() => {}).finally(() => { e.busy = false; e.at = Date.now(); });
  }
  return e.mins;
}
// rows (sorted by time) into the chart's candles: index of the candle each row falls in (or -1)
function bspSlot(c, step) {
  let j = 0;
  return (t) => {
    if (!c.length || t < c[0].time) return -1;
    if (j > 0 && t < c[j].time) j = 0;
    while (j + 1 < c.length && c[j + 1].time <= t) j++;
    return t < c[j].time + step ? j : -1;
  };
}

// The data both circle indicators (power, absorption) and the dimmed candles use:
// volume per chart candle (an index: its nearest future's), the future's high/low per index candle, and with
// levels = true the tick buy / sell per candle and the traded prices [[price, buy, sell], ...] inside it.
function bspFlow(view, levels = true) {
  const c = view.candles || [], n = c.length, sym = view.meta?.symbol;
  if (!n || !sym) return null;
  const step = view.barSeconds ? view.barSeconds() : 60, iv = BSP_IV[step];
  const fut = bspFut(sym);
  const src = fut || sym;  // where volume / 1m candles come from
  const F = { c, n, sym, step, iv, fut, src, vol: null, fhl: null, buy: null, sell: null, lv: null, ticks: false, futVer: 0 };

  // volume per candle (an index: its future's, plus the future's high/low per index candle for placing the price)
  let vol = c.map((x) => +x.volume || 0), fhl = null;
  if (fut) {
    if (!iv) return null;
    const fc = bspCandles(view, fut, iv, 45000);
    if (!fc) return { ...F, wait: true };
    F.futVer = BSP_C.get(`${fut}|${iv}`)?.ver || 0;
    vol = new Array(n).fill(0); fhl = new Array(n).fill(null);
    const slot = bspSlot(c, step);
    for (const x of fc) {
      const j = slot(x.time);
      if (j < 0) continue;
      vol[j] += +x.volume || 0;
      const h = fhl[j];
      fhl[j] = h ? [Math.max(h[0], x.high), Math.min(h[1], x.low)] : [x.high, x.low];
    }
  }
  F.vol = vol; F.fhl = fhl;
  if (!levels) return F;

  // live ticks: buy / sell per candle and per price
  const mins = bspLevels(view, sym);
  const buy = new Array(n).fill(0), sell = new Array(n).fill(0), lv = new Array(n).fill(null);
  if (mins.size) {
    const slot = bspSlot(c, Math.max(step, 60));
    for (const t of [...mins.keys()].sort((a, b) => a - b)) {
      const j = slot(t);
      if (j < 0) continue;
      const r = mins.get(t);
      buy[j] += r[0] || 0; sell[j] += r[1] || 0;
      (lv[j] || (lv[j] = [])).push(...(r[2] || []));
      F.ticks = true;
    }
  }
  F.buy = buy; F.sell = sell; F.lv = lv;
  return F;
}
// a future's price -> the same spot of the index candle's high-low (a stock: kept inside the candle)
function bspPlace(F, i, price) {
  const x = F.c[i];
  if (F.fut) {
    const h = F.fhl && F.fhl[i];
    if (!h || !(h[0] > h[1])) return (x.high + x.low + x.close) / 3;
    const k = Math.max(0, Math.min(1, (price - h[1]) / (h[0] - h[1])));
    return x.low + k * (x.high - x.low);
  }
  return Math.max(x.low, Math.min(x.high, price));
}
// the volume-weighted price of the busiest zone (an eighth of the candle's range) on one side (1 buy, 2 sell), or null
function bspBusiest(F, i, side) {
  const L = F.lv && F.lv[i], x = F.c[i];
  if (!L || !L.length) return null;
  const hi = F.fut && F.fhl && F.fhl[i] ? F.fhl[i][0] : x.high, lo = F.fut && F.fhl && F.fhl[i] ? F.fhl[i][1] : x.low;
  const w = Math.max((hi - lo) / 8, 1e-9), bins = new Map();
  for (const r of L) {
    const v = r[side] || 0;
    if (!(v > 0)) continue;
    const b = Math.floor((r[0] - lo) / w), z = bins.get(b) || [0, 0];
    z[0] += v; z[1] += v * r[0]; bins.set(b, z);
  }
  let best = null;
  for (const z of bins.values()) if (!best || z[0] > best[0]) best = z;
  return best ? { price: bspPlace(F, i, best[1] / best[0]), vol: best[0] } : null;
}

function bspCompute(view, p) {
  const c = view.candles || [], n = c.length, sym = view.meta?.symbol;
  if (n < 22 || !sym) return { pts: [], all: [] };
  const F = bspFlow(view);
  if (!F) return { pts: [], all: [] };
  if (F.wait) return { pts: [], all: [], wait: true };
  const { step, fut, src, vol, buy, sell } = F;

  // scores
  const all = new Array(n).fill(null);
  let sv = 0, sr = 0;
  for (let i = 0; i < n; i++) {
    if (i >= 20) {
      const x = c[i], R = x.high - x.low, av = sv / 20, ar = sr / 20;
      if (R > 0 && av > 0 && ar > 0) {
        const up = x.close >= x.open;
        const vx = vol[i] / av, body = Math.abs(x.close - x.open) / R, cp = up ? (x.close - x.low) / R : (x.high - x.close) / R, rx = R / ar;
        let df = 1, imb = null;
        if (buy[i] + sell[i] > 0) { imb = (buy[i] - sell[i]) / (buy[i] + sell[i]); const a = up ? imb : -imb; if (a < 0) df = Math.max(0, 1 + 2 * a); }
        all[i] = { i, time: x.time, up, s: Math.min(vx, 4) * body * cp * Math.min(rx, 3) * df, vx, body, cp, rx, df, imb };
      }
      sv -= vol[i - 20]; sr -= c[i - 20].high - c[i - 20].low;
    }
    sv += vol[i]; sr += c[i].high - c[i].low;
  }

  // the price level of each strong candle
  const thr = Math.max(0.01, +p.pwt || BSP_T);
  const strong = all.filter((x) => x && x.s >= thr);
  let m1 = null;
  if (step > 60 && strong.some((x) => !(F.lv[x.i] && F.lv[x.i].length))) m1 = bspCandles(view, src, "1m", 60000);
  const m1t = m1 ? m1.map((x) => x.time) : null;
  const place = (i, price) => bspPlace(F, i, price);
  for (const o of strong) {
    const x = c[o.i];
    o.price = null;
    const bz = bspBusiest(F, o.i, o.up ? 1 : 2);  // 1. ticks: the busiest price zone on the candle's side
    if (bz) { o.price = bz.price; o.src = "ticks"; o.lvVol = bz.vol; }
    if (o.price == null && m1t) {  // 2. the 1-minute candle inside it with the most volume in its direction
      let a = 0, b = m1t.length;
      while (a < b) { const md = (a + b) >> 1; if (m1t[md] < x.time) a = md + 1; else b = md; }
      let best = null, bestAny = null;
      for (let k = a; k < m1t.length && m1t[k] < x.time + step; k++) {
        const s1 = m1[k], v = +s1.volume || 0;
        if (!bestAny || v > (+bestAny.volume || 0)) bestAny = s1;
        if ((s1.close >= s1.open) === o.up && (!best || v > (+best.volume || 0))) best = s1;
      }
      const s1 = best || bestAny;
      if (s1 && (+s1.volume || 0) > 0) { o.price = place(o.i, (s1.high + s1.low + s1.close) / 3); o.src = "1m"; o.subTime = s1.time; }
    }
    if (o.price == null) { o.price = (x.high + x.low + x.close) / 3; o.src = "candle"; }  // 3. the candle itself
  }
  return { pts: strong, all, thr, fut };
}

const bspRgba = (hex, a, fb) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim()) || /^#?([0-9a-f]{6})$/i.exec(fb);
  const v = parseInt(m[1], 16);
  return `rgba(${v >> 16},${(v >> 8) & 255},${v & 255},${a})`;
};

// ---- big-trade bubbles (mode 1)
const BB_STRONG = 1.4;  // 2 hid too many, 1.4 = in between
const BB_DEF = { bbmode: 1, bbx: 1, bbmax: 28, bbcap: 0 };  // bbcap: most bubbles per candle per side, 0 = no limit (replaces the short-lived bbper)  // bbper: bubbles per candle per side
const BB_L = new Map();  // symbol -> { rows: [[time, price, qty, side, level], ...] sorted, keys, last, at, busy, ok, ver, views }
const bbMode = (p) => (Math.round(+p?.bbmode || 1) === 2 ? 2 : 1);
function bbFetch(view, sym) {
  if (!sym) return null;
  let e = BB_L.get(sym);
  if (!e) { e = { rows: [], keys: new Set(), last: 0, at: 0, busy: false, ok: false, ver: 0, views: new Set() }; BB_L.set(sym, e); }
  if (view) e.views.add(view);
  if (!e.busy && Date.now() - e.at > 2000) {
    e.busy = true;
    const after = e.last ? e.last - 5 : 0;  // a few seconds back: a burst is written once it is complete
    fetch(`/api/orderflow/bigtrades?symbol=${encodeURIComponent(sym)}&after=${after}`).then((r) => r.json()).then((d) => {
      if (!d?.ok) return;
      e.ok = true;
      const was = e.learning + "|" + e.prints;
      e.learning = !!d.learning; e.prints = d.prints || 0; e.need = d.need || 30;  // show "learning n/30"
      if (was !== e.learning + "|" + e.prints) for (const v of e.views) v._bspPrim?.req?.();
      let got = 0;
      for (const r of d.trades || []) {
        const k = r.slice(0, 4).join("|");
        if (e.keys.has(k)) continue;
        e.keys.add(k); e.rows.push(r); got++;
        if (r[0] > e.last) e.last = r[0];
      }
      if (got) {
        e.rows.sort((a, b) => a[0] - b[0]);
        e.ver++;
        for (const v of e.views) bbRefresh(v, sym);
      }
    }).catch(() => {}).finally(() => { e.busy = false; e.at = Date.now(); });
  }
  return e;
}
// new trades arrived: rebuild this chart's bubbles and repaint (no full study recompute)
function bbRefresh(view, sym) {
  const prim = view._bspPrim;
  if (!prim || prim.mode !== 1 || view.meta?.symbol !== sym || !(view.studies || []).some((s) => s.type === "bspower")) return;
  try { prim.bub = bbPoints(view, prim.p); view._bbLast = prim.bub; } catch (e) { console.warn("Big trades:", e); }
  prim.req?.();
}
// the trades -> bubbles on this chart: x = the candle holding the trade's time, y = its price.
// live prints PLUS a backfill from data
// that is already there (bfPoints below), so the chart is full of bubbles the moment it opens.
function bbPoints(view, p) {
  const c = view.candles || [], n = c.length, sym = view.meta?.symbol;
  if (!n || !sym) return [];
  const e = BB_L.get(sym), rows = (e && e.rows) || [];
  const step = view.barSeconds ? view.barSeconds() : 60;
  let F = null;
  if (bspFut(sym)) {  // an index: the future's price -> the same spot of the index candle
    F = bspFlow(view, false);
    if (!F || F.wait) {  // one retry timer per chart (was a new one per redraw: they piled up)
      if (F?.wait && !view._bbWaitT) view._bbWaitT = setTimeout(() => { view._bbWaitT = null; bbRefresh(view, sym); }, 1500);
      return [];
    }
  }
  // a trade must be at least
  // BB_STRONG x the big level (x the 'Min trade size x' setting) to show; weak ones are dropped.
  const mult = BB_STRONG * Math.max(0.5, +p?.bbx || 1), out = [];
  for (const r of rows) {
    const [t, price, qty, side, lvl] = r;
    if (!(qty >= mult * lvl)) continue;
    const j = bfIdx(c, t, step);
    if (j < 0) continue;
    out.push({ time: c[j].time, price: F ? bspPlace(F, j, price) : price, qty, buy: side === 0, k: qty / lvl, t, raw: price, src: "live" });
  }
  if (globalThis.__bfDebug) globalThis.__bfDebug.add(view);  // checking only (off unless a test sets it)
  let bf = [];
  try { bf = bfPoints(view, F, rows, mult, step); } catch (err) { console.warn("Big trades backfill:", err); }
  const all = out.concat(bf);
  all.sort((a, b) => a.k - b.k);  // small first, big last -> a big circle covers the small ones under it
  // keep only the biggest per candle and side (default 1 green + 1 red)
  const per = Math.round(+p?.bbcap || 0), cnt = new Map(), keep = [];  // 0 = no limit per candle
  if (per <= 0) return all;
  for (const o of all) {
    const key = o.time + (o.buy ? "b" : "s"), n0 = cnt.get(key) || 0;
    if (n0 >= per) continue;
    cnt.set(key, n0 + 1); keep.push(o);
  }
  return keep;
}

// ---- backfill. Candidate bubbles from data already loaded, per minute:
//  A. ticks recorded today (/orderflow/api/levels): each [price, buy, sell] -> a green (buy qty) and a red (sell qty)
//     candidate at that exact price (real tick-classified volume).
//  B. any other minute: the 1-minute candle (the index future's for an index; a 1m chart: its own candles). Volume split
//     buy = vol x (close-low)/(high-low), sell = the rest (no range: half / half); when today's ticks have the minute's
//     buy/sell totals (but no prices) those real totals are used instead. Green at (high+close)/2 (where the buying
//     pushed), red at (low+close)/2. Minutes that already have a live big print are skipped (no double bubbles).
//  C. older than the 1m history (about a month) or charts of 2 hours and up: the chart's own candles, split the same way.
// "Big" per symbol and per source (the three have different sizes): qty >= max(3 x median, 95th percentile) of that
// source's candidates, x "Min trade size x"; on intraday charts per day (each day against its own candidates, so a quiet
// day is not left empty next to a busy one), daily+ charts over the loaded history. B and C are estimates: drawn fainter.
function bfIdx(c, t, step) {  // the chart candle holding time t, or -1
  let a = 0, b = c.length - 1;
  if (b < 0 || t < c[0].time) return -1;
  while (a < b) { const m = (a + b + 1) >> 1; if (c[m].time <= t) a = m; else b = m - 1; }
  return t < c[a].time + step ? a : -1;
}
function bfThr(q) {
  if (q.length < 20) return null;
  const s = Float64Array.from(q).sort();
  const med = s[s.length >> 1], p95 = s[Math.min(s.length - 1, Math.floor(0.95 * s.length))];
  const p98 = s[Math.min(s.length - 1, Math.floor(0.98 * s.length))];
  return Math.max(5 * med, p95, p98) || null;  // was max(3 x median, 95th pct)
}
function bfSplit(b) {
  const v = +b.volume || 0;
  if (b.tbv != null && v > 0) { const tb = Math.max(0, Math.min(v, +b.tbv || 0)); return [tb, v - tb]; }  // Binance: exact taker buy volume
  const R = b.high - b.low, k = R > 0 ? Math.max(0, Math.min(1, (b.close - b.low) / R)) : 0.5;
  return [v * k, v - v * k];
}
function bfPoints(view, F, rows, mult, step) {
  const c = view.candles, n = c.length, sym = view.meta.symbol, idx = !!bspFut(sym);
  const iv = BSP_IV[step], fut = F && F.fut, src = fut || sym;
  const cb = view._bfCb || (view._bfCb = () => bbRefresh(view, view.meta?.symbol));
  const mins = bspLevels(null, sym, cb);
  const lvE = BSP_L.get(sym);
  const use1m = step <= 3600;
  let m1 = null, m1Ver = 0;
  view._bfSrc = use1m && !(step === 60 && !idx) ? src : null;  // the tick loop keeps these 1m candles fresh
  if (use1m) {
    if (step === 60 && !idx) { m1 = c; m1Ver = -1; }
    else { m1 = bspCandles(null, src, "1m", 60000, cb); m1Ver = BSP_C.get(`${src}|1m`)?.ver || 0; }
  }
  const coarse = idx ? (iv ? BSP_C.get(`${fut}|${iv}`)?.candles : null) : c;
  const key = [sym, step, n, c[0].time, c[n - 1].time, m1 === c ? -1 : m1Ver, lvE?.ver || 0, F?.futVer || 0,
    rows.length, mult, coarse ? coarse.length : 0].join("|");
  // a 1-minute chart's live candle volume (every tick) recomputes at most every 5 s
  const tail = m1 === c ? c[n - 1].volume : 0, bc = view._bfCache;
  if (bc && bc.key === key && (bc.tail === tail || Date.now() - bc.at < 5000)) return bc.out;

  const liveMin = new Set(rows.map((r) => Math.floor(r[0] / 60) * 60));
  const liveBy = new Map();  // minute -> live prints (for not drawing a tick bubble on top of the same print)
  for (const r of rows) { const m = Math.floor(r[0] / 60) * 60; (liveBy.get(m) || liveBy.set(m, []).get(m)).push(r); }
  const cand = { A: [], B: [], C: [] };  // [time, price, qty, buy]
  const aMin = new Set(), tot = new Map();
  for (const [t, r] of mins) {
    const L = r[2] || [];
    if (L.length) {
      aMin.add(t);
      const lp = liveBy.get(t);
      for (const [pr, bq, sq] of L) {
        const dup = (buy) => lp && lp.some((x) => (x[3] === 0) === buy && Math.abs(x[1] - pr) <= pr * 0.0005);
        if (bq > 0 && !dup(true)) cand.A.push([t, pr, bq, true]);
        if (sq > 0 && !dup(false)) cand.A.push([t, pr, sq, false]);
      }
    } else if ((r[0] || 0) + (r[1] || 0) > 0) tot.set(t, [r[0] || 0, r[1] || 0]);
  }
  const m1Start = m1 && m1.length ? m1[0].time : Infinity;
  if (m1) for (const b of m1) {
    const t = b.time;
    if (aMin.has(t) || liveMin.has(t)) continue;
    const [bq, sq] = tot.get(t) || bfSplit(b);
    if (bq > 0) cand.B.push([t, (b.high + b.close) / 2, bq, true]);
    if (sq > 0) cand.B.push([t, (b.low + b.close) / 2, sq, false]);
  }
  if (coarse) for (const b of coarse) {
    if (b.time + step > m1Start) break;  // the 1m candles cover it
    const [bq, sq] = bfSplit(b);
    if (bq > 0) cand.C.push([b.time, (b.high + b.close) / 2, bq, true]);
    if (sq > 0) cand.C.push([b.time, (b.low + b.close) / 2, sq, false]);
  }
  const out = [];
  const perDay = step < 86400;  // intraday: each day against its own candidates (a quiet day still shows its big ones)
  for (const pool of ["A", "B", "C"]) {
    const L = cand[pool], all = bfThr(L.map((x) => x[2])), days = new Map();
    if (!all) continue;
    if (perDay) for (const x of L) { const d = Math.floor(x[0] / 86400); (days.get(d) || days.set(d, []).get(d)).push(x[2]); }
    for (const [d, q] of days) days.set(d, bfThr(q) || all);
    // a bubble SHOWS when it
    // is big for its own stretch of time (30-min block +- one block), so quieter moves get their bubbles too; its SIZE
    // still comes from the whole day (k = qty / day level), so the busiest stretch keeps the biggest circles.
    const blk = new Map(), BK = Math.max(1800, step);
    if (perDay) for (const x of L) { const b = Math.floor(x[0] / BK); (blk.get(b) || blk.set(b, []).get(b)).push(x[2]); }
    const loc = new Map();
    const locThr = (b) => {
      if (loc.has(b)) return loc.get(b);
      const q = [].concat(blk.get(b - 1) || [], blk.get(b) || [], blk.get(b + 1) || []);
      const v = bfThr(q); loc.set(b, v); return v;
    };
    for (const [t, raw, qty, buy] of L) {
      const thr = perDay ? days.get(Math.floor(t / 86400)) : all;
      const lt = perDay ? locThr(Math.floor(t / BK)) : null, show = lt ? Math.min(thr, lt) : thr;
      if (qty < mult * show) continue;
      const j = bfIdx(c, t, step);
      if (j < 0) continue;
      const x = c[j];
      const price = idx ? bspPlace(F, j, raw) : Math.max(x.low, Math.min(x.high, raw));
      out.push({ time: x.time, price, qty, buy, k: qty / thr, t, raw, src: pool, est: pool !== "A" });
    }
  }
  view._bfCache = { key, tail, at: Date.now(), out };
  return out;
}
const bbFmt = (q) => (q >= 1e7 ? (q / 1e7).toFixed(1) + "Cr" : q >= 1e5 ? (q / 1e5).toFixed(1) + "L" : q >= 1e3 ? (q / 1e3).toFixed(q >= 1e4 ? 0 : 1) + "k" : String(Math.round(q)));
function bbDraw(view, prim, ctx, mediaSize) {
  const s = prim.series, pts = prim.bub;
  const e0 = BB_L.get(view.meta?.symbol);
  if (e0 && e0.ok && !(pts && pts.length)) {  // say why there are no bubbles (only when none at all)
    const txt = e0.learning ? `Big trades: learning trade sizes ${Math.min(e0.prints || 0, e0.need)}/${e0.need}` : "Big trades: none yet today";
    ctx.save(); ctx.font = "11px Inter, system-ui, sans-serif"; ctx.textBaseline = "bottom";
    ctx.fillStyle = "rgba(150,150,150,0.85)"; ctx.fillText(txt, 44, mediaSize.height - 8); ctx.restore();
  }
  if (!pts || !pts.length) return;
  const ts = view.chart.timeScale(), Rmax = Math.max(6, Math.min(60, +prim.p?.bbmax || BB_DEF.bbmax));
  const mult = Math.max(0.5, +prim.p?.bbx || 1);
  const bg = String(view.palette?.bg || "#000"), m = /^#?([0-9a-f]{6})$/i.exec(bg);
  const dark = m ? (() => { const v = parseInt(m[1], 16); return 0.299 * (v >> 16) + 0.587 * ((v >> 8) & 255) + 0.114 * (v & 255) < 128; })() : true;
  ctx.save();
  // Radius grows faster with size, up to 1.6 x the max setting.
  const vis = [];
  for (const o of pts) {
    const x = ts.timeToCoordinate(o.time), y = s.priceToCoordinate(o.price);
    const r = Math.max(3.5, Math.min(Rmax * 1.6, 5.5 * Math.pow(Math.max(0.05, o.k / (BB_STRONG * mult)), 0.7)));
    if (x == null || y == null || x < -r || x > mediaSize.width + r || y < -r || y > mediaSize.height + r) continue;
    vis.push([o, x, y, r]);
  }
  const big = vis.filter((v) => v[3] >= 9).sort((p, q) => q[3] - p[3]).slice(0, 400);
  for (const [o, x, y, r] of vis) {
    if (big.some((B) => B[3] > r && Math.hypot(B[1] - x, B[2] - y) + r * 0.5 < B[3])) continue;  // mostly under a bigger one
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    const fa = o.est ? 0.24 : 0.38, sa = o.est ? 0.7 : 0.95;  // estimated (from candles) a little fainter
    ctx.fillStyle = o.buy ? `rgba(38,194,129,${fa})` : `rgba(242,54,69,${fa})`;
    ctx.fill();
    ctx.lineWidth = o.est ? 1 : 1.2;
    ctx.strokeStyle = o.buy ? `rgba(38,194,129,${sa})` : `rgba(242,54,69,${sa})`;
    ctx.stroke();
    if (r >= 11) {
      ctx.font = `600 ${r >= 18 ? 11 : 9}px -apple-system, system-ui, sans-serif`;
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillStyle = dark ? "rgba(255,255,255,0.95)" : "rgba(15,17,21,0.9)";
      ctx.fillText(bbFmt(o.qty), x, y + 0.5);
    }
  }
  ctx.restore();
}

function bspPrim(view) {
  if (view._bspPrim) return view._bspPrim;
  const prim = { series: null, req: null, pts: [], thr: BSP_T, max: BSP_MAX, mode: 1, bub: [], p: {},
    attached({ requestUpdate }) { prim.req = requestUpdate; }, detached() { prim.req = null; }, updateAllViews() {},
    paneViews() { return prim.pv; },
  };
  prim.pv = [{ zOrder: () => "top", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
    const s = prim.series;
    if (s && prim.mode === 1) return bbDraw(view, prim, ctx, mediaSize);
    if (!s || !prim.pts.length) return;
    const ts = view.chart.timeScale(), up = view.palette?.up, dn = view.palette?.down;
    const R = Math.max(4, Math.min(40, prim.max));
    for (const o of prim.pts) {
      const x = ts.timeToCoordinate(o.time), y = s.priceToCoordinate(o.price);
      if (x == null || y == null || x < -R || x > mediaSize.width + R) continue;
      const k = Math.max(0, Math.min(1, Math.log(o.s / prim.thr) / Math.log(5)));  // min power = smallest, 5x = biggest
      const r = 3 + k * (R - 3);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, 2 * Math.PI);
      ctx.fillStyle = o.up ? bspRgba(up, 0.22 + 0.4 * k, "#22ab94") : bspRgba(dn, 0.22 + 0.4 * k, "#f23645");
      ctx.fill();
      ctx.lineWidth = 1;
      ctx.strokeStyle = o.up ? bspRgba(up, 0.55 + 0.45 * k, "#22ab94") : bspRgba(dn, 0.55 + 0.45 * k, "#f23645");
      ctx.stroke();
    }
  }) }) }];
  view._bspPrim = prim;
  return prim;
}

function bspSync(view) {
  const prim = bspPrim(view), on = (view.studies || []).some((s) => s.type === "bspower");
  const want = on ? view.price || null : null;
  if (prim.series !== want) {
    if (prim.series) try { prim.series.detachPrimitive(prim); } catch { /* old series removed */ }
    prim.series = want;
    if (want) want.attachPrimitive(prim);
  }
  prim.req?.();
}

INDICATORS.bspower = {
  label: "Big trades (bubbles) / buyer-seller power", kind: "overlay", group: "Volume", params: { ...BB_DEF, pwt: BSP_T, pwmax: BSP_MAX },
  compute: (c, p, view) => {
    if (view && view.chart && view.price) {
      try {
        p = p || {};
        for (const [k, v] of Object.entries(BB_DEF)) if (p[k] == null) p[k] = v;  // older saved settings: the new defaults
        const prim = bspPrim(view);
        prim.mode = bbMode(p); prim.p = p;
        if (prim.mode === 1) {
          prim.pts = [];
          bbFetch(view, view.meta?.symbol);
          prim.bub = bbPoints(view, p);
          view._bbLast = prim.bub;
        } else {
          prim.bub = [];
          const r = bspCompute(view, p);
          prim.pts = r.pts; prim.thr = r.thr || BSP_T; prim.max = +p.pwmax || BSP_MAX;
          view._bspLast = r;  // for checking (top candles)
        }
      } catch (e) { console.warn("B/S power:", e); }
      queueMicrotask(() => bspSync(view));
      // when the indicator is removed, compute is no longer called: detach on the next check if it's gone
      if (!view._bspWatch) {
        view._bspWatch = true;
        const tick = () => {
          if (!view._bspPrim?.series) { view._bspWatch = false; return; }
          if (!(view.studies || []).some((s) => s.type === "bspower") || view._bspPrim.series !== view.price) bspSync(view);
          else if (view._bspPrim.mode === 1) {
            bbFetch(view, view.meta?.symbol);  // live bubbles, about every 2 s
            if (view._bfCb && view.meta?.symbol) {  // backfill: today's tick levels (every 5 s) and 1m candles (every minute,
              bspLevels(null, view.meta.symbol, view._bfCb);  // or a retry after a failed load) even with no live ticks
              if (view._bfSrc) bspCandles(null, view._bfSrc, "1m", 60000, view._bfCb);
            }
          }
          setTimeout(tick, 500);
        };
        setTimeout(tick, 500);
      }
    }
    return { lines: [] };
  },
};


// ---------------- Absorption rings ----------------
// Does a pullback candle have real buyers (or sellers) behind it? Absorption = heavy AGGRESSIVE volume on one side but the price barely moved, so someone
// passive soaked it all up:
//   volume >= 1.5x the average of the previous 20 candles, AND a small move (range <= 0.8x the average range OR
//   body <= 35% of the range), AND the tick order flow clearly one-sided (>= 60% of the classified volume), AND
//   - sellers >= 60% but the close is NOT at the low (in the upper 65% of the range)  -> BUYERS absorbing (green ring)
//   - buyers  >= 60% but the close is NOT at the high (in the lower 65% of the range) -> SELLERS absorbing (red ring)
// Needs tick data (orderflow.py /orderflow/api/levels) covering at least half the candle's volume: without it, nothing
// is drawn (no guessing from candles). The ring sits at the price where the ABSORBED side traded most (green ring: where
// the selling hit; red ring: where the buying hit). Bigger + thicker = stronger (volume x one-sidedness).
// Hollow rings, so they never look like the filled buyer/seller power circles. An index uses its future's ticks/volume.
const ABS_ID = "Absorption", ABS_P = { "Min vol x": 1.5, "Max range x": 0.8, "Min side %": 60 };
const ABS_BODY = 0.35, ABS_HOLD = 0.35, ABS_COVER = 0.5, ABS_R = 16;

function absCompute(view, p) {
  const F = bspFlow(view);
  if (!F || F.wait || F.n < 22 || !F.ticks) return [];
  const { c, n, vol, buy, sell } = F;
  const vxMin = +p["Min vol x"] || ABS_P["Min vol x"], rxMax = +p["Max range x"] || ABS_P["Max range x"];
  const side = Math.max(0.51, Math.min(0.99, (+p["Min side %"] || ABS_P["Min side %"]) / 100));
  const out = [];
  let sv = 0, sr = 0;
  for (let i = 0; i < n; i++) {
    if (i >= 20) {
      const x = c[i], R = x.high - x.low, av = sv / 20, ar = sr / 20, tot = buy[i] + sell[i];
      if (R > 0 && av > 0 && ar > 0 && tot > 0 && tot >= ABS_COVER * vol[i]) {
        const vx = vol[i] / av, rx = R / ar, body = Math.abs(x.close - x.open) / R, clv = (x.close - x.low) / R;
        if (vx >= vxMin && (rx <= rxMax || body <= ABS_BODY)) {
          const sp = sell[i] / tot, bp = buy[i] / tot;
          let o = null;
          if (sp >= side && clv >= ABS_HOLD) o = { buyers: true, share: sp };            // sells hit, price held
          else if (bp >= side && clv <= 1 - ABS_HOLD) o = { buyers: false, share: bp };   // buys hit, price did not rise
          if (o) {
            const bz = bspBusiest(F, i, o.buyers ? 2 : 1);  // where the absorbed side's volume was heaviest
            if (bz) out.push({ ...o, i, time: x.time, price: bz.price, hi: x.high, vx, rx, body, clv, cover: tot / vol[i],
              s: (vx / vxMin) * ((o.share - 0.5) / (side - 0.5)) });
          }
        }
      }
      sv -= vol[i - 20]; sr -= c[i - 20].high - c[i - 20].low;
    }
    sv += vol[i]; sr += c[i].high - c[i].low;
  }
  return out;
}

function absPrim(view) {
  if (view._absPrim) return view._absPrim;
  const prim = { series: null, req: null, pts: [],
    attached({ requestUpdate }) { prim.req = requestUpdate; }, detached() { prim.req = null; }, updateAllViews() {},
    paneViews() { return prim.pv; },
  };
  prim.pv = [{ zOrder: () => "top", renderer: () => ({ draw: (target) => target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
    const s = prim.series;
    if (!s || !prim.pts.length) return;
    const ts = view.chart.timeScale(), up = view.palette?.up, dn = view.palette?.down;
    // an ARROW above the candle instead.
    // Buyers absorbing -> green arrow pointing up; sellers absorbing -> red arrow pointing down. Bigger = stronger.
    for (const o of prim.pts) {
      const x = ts.timeToCoordinate(o.time), yh = s.priceToCoordinate(o.hi != null ? o.hi : o.price);
      if (x == null || yh == null || x < -ABS_R || x > mediaSize.width + ABS_R) continue;
      const k = Math.max(0, Math.min(1, Math.log(Math.max(1, o.s)) / Math.log(6)));
      const col = o.buyers ? up : dn, fb = o.buyers ? "#22ab94" : "#f23645";
      const h = 10 + k * 10, w = 5 + k * 4, bot = yh - 6, top = bot - h, hd = w * 1.3;
      ctx.beginPath();
      if (o.buyers) {  // tip at the top
        ctx.moveTo(x, top); ctx.lineTo(x + w, top + hd); ctx.lineTo(x + w * 0.4, top + hd);
        ctx.lineTo(x + w * 0.4, bot); ctx.lineTo(x - w * 0.4, bot); ctx.lineTo(x - w * 0.4, top + hd); ctx.lineTo(x - w, top + hd);
      } else {  // tip at the bottom
        ctx.moveTo(x, bot); ctx.lineTo(x + w, bot - hd); ctx.lineTo(x + w * 0.4, bot - hd);
        ctx.lineTo(x + w * 0.4, top); ctx.lineTo(x - w * 0.4, top); ctx.lineTo(x - w * 0.4, bot - hd); ctx.lineTo(x - w, bot - hd);
      }
      ctx.closePath();
      ctx.fillStyle = bspRgba(col, 0.55 + 0.4 * k, fb); ctx.fill();
      ctx.lineWidth = 1; ctx.strokeStyle = "rgba(128,128,128,0.45)"; ctx.stroke();
    }
  }) }) }];
  view._absPrim = prim;
  return prim;
}

function absSync(view) {
  const prim = absPrim(view), want = (view.studies || []).some((s) => s.type === ABS_ID) ? view.price || null : null;
  if (prim.series !== want) {
    if (prim.series) try { prim.series.detachPrimitive(prim); } catch { /* old series removed */ }
    prim.series = want;
    if (want) want.attachPrimitive(prim);
  }
  prim.req?.();
}

INDICATORS[ABS_ID] = {
  label: "Absorption (arrows above the candle, needs tick data)", kind: "overlay", group: "Volume", params: { ...ABS_P },
  compute: (c, p, view) => {
    if (view && view.chart && view.price) {
      try { absPrim(view).pts = absCompute(view, p || {}); view._absLast = view._absPrim.pts; } catch (e) { console.warn("Absorption:", e); }
      queueMicrotask(() => absSync(view));
      if (!view._absWatch) {
        view._absWatch = true;
        const tick = () => {
          if (!view._absPrim?.series) { view._absWatch = false; return; }
          if (!(view.studies || []).some((s) => s.type === ABS_ID) || view._absPrim.series !== view.price) absSync(view);
          setTimeout(tick, 500);
        };
        setTimeout(tick, 500);
      }
    }
    return { lines: [] };
  },
};


// ---------------- Volume-dimmed candles ----------------
// Candles on low volume fade out, candles on real volume stay solid, so a weak (fake) pullback candle is easy to tell
// from one with real participation. Volume vs the average of the previous N candles (N = "Avg length", 20):
//   opacity 0.25 at <= 0.25x average, rising in a straight line to full at >= 1.5x average.
// The newest candle while it is still forming is compared with the share of the average for the time gone so far (at
// least 15%), so a candle that just opened is not faded only because it is young.
// Done with per-candle colours on the main candle series: the chart's priceData() is wrapped on this chart only, so
// live ticks, new bars, history loads, timeframe / symbol changes and Light/Dark (which rebuild the series) keep it.
// Colours come from the series' own options (so custom candle colours are kept, just faded).
// Removing the indicator puts priceData back and redraws the candles with their normal colours.
// An index: its nearest future's volume (same mapping as the other indicators). Line / area charts: nothing to fade.
const VD_ID = "Vol dim";
const vdCv = document.createElement("canvas").getContext("2d");
const VD_CC = new Map();
function vdRgba(col, a) {  // any CSS colour x alpha a -> "rgba(...)"
  if (col == null) return undefined;
  const k = `${col}|${a.toFixed(3)}`;
  let v = VD_CC.get(k);
  if (v) return v;
  vdCv.fillStyle = "#000"; vdCv.fillStyle = String(col);
  const s = vdCv.fillStyle;
  let r = 0, g = 0, b = 0, al = 1, m;
  if ((m = /^#([0-9a-f]{6})$/i.exec(s))) { const n = parseInt(m[1], 16); r = n >> 16; g = (n >> 8) & 255; b = n & 255; }
  else if ((m = /^rgba?\(([^)]+)\)$/i.exec(s))) { const q = m[1].split(",").map((t) => parseFloat(t)); [r, g, b] = q; if (q.length > 3) al = q[3]; }
  v = `rgba(${r},${g},${b},${+(al * a).toFixed(3)})`;
  if (VD_CC.size > 2000) VD_CC.clear();
  VD_CC.set(k, v);
  return v;
}
function vdOn(view) { return (view.studies || []).find((s) => s.type === VD_ID); }
function vdLen(view) { const st = vdOn(view); return Math.max(2, Math.min(500, Math.round(+st?.params?.["Avg length"] || 20))); }
function vdAlpha(r) { return r >= 1.5 ? 1 : 0.25 + 0.75 * Math.max(0, Math.min(1, (r - 0.25) / 1.25)); }

// colours each bar of out (priceData's result for the candles cs) by its volume
function vdPaint(view, cs, out) {
  if (!(view.type === "candles" || view.type === "hollow" || view.type === "bars") || !view.price || !out.length) return;
  const c = view.candles || [], n = c.length, L = vdLen(view);
  if (n <= L) return;
  const fv = view._vdFut;  // an index: the future's volume per candle (set by compute); null for a stock
  if (fv === undefined) return;  // an index whose future volume is not here yet
  const volAt = (i) => (fv ? (i < fv.length ? fv[i] : NaN) : +c[i].volume || 0);
  // the index in view.candles of the first bar of cs
  let i0 = 0;
  if (cs !== c) {
    const t = cs[0].time;
    let a = 0, b = n;
    while (a < b) { const m = (a + b) >> 1; if (c[m].time < t) a = m + 1; else b = m; }
    if (a >= n || c[a].time !== t) return;
    i0 = a;
  }
  const o = view.price.options(), bars = view.type === "bars";
  const step = view.barSeconds ? view.barSeconds() : 60, now = Date.now() / 1000 + (view.offset || 0);
  let sum = 0;
  for (let k = Math.max(0, i0 - L); k < i0; k++) sum += volAt(k) || 0;
  for (let j = 0; j < out.length; j++) {
    const i = i0 + j;
    if (i >= L) {
      const v = volAt(i);
      let av = sum / L;
      if (i === n - 1 && view.intraday) {  // still forming: the share of the average for the time gone so far
        const f = (now - c[i].time) / step;
        if (f > 0 && f < 1) av *= Math.max(0.15, f);
      }
      if (av > 0 && isFinite(v)) {
        const a = vdAlpha(v / av);
        if (a < 0.999) {
          const x = out[j], up = cs[j].close >= cs[j].open;
          if (bars) x.color = vdRgba(up ? o.upColor : o.downColor, a);
          else {
            x.color = vdRgba(up ? o.upColor : o.downColor, a);
            x.borderColor = vdRgba(up ? o.borderUpColor : o.borderDownColor, a);
            x.wickColor = vdRgba(up ? o.wickUpColor : o.wickDownColor, a);
          }
        }
      }
      sum -= volAt(i - L) || 0;
    }
    sum += volAt(i) || 0;
  }
}

function vdInstall(view) {
  if (view._vdOrig) return;
  view._vdOwn = Object.prototype.hasOwnProperty.call(view, "priceData") ? view.priceData : null;
  const orig = view._vdOrig = view.priceData;
  view.priceData = function (cs) {
    const out = orig.call(this, cs);
    if (vdOn(this)) try { vdPaint(this, cs, out); } catch (e) { console.warn("Vol dim:", e); }
    return out;
  };
}
// redraw the candles (keeping the view) after the colours changed
function vdRepaint(view) {
  if (!view.price || !view.candles?.length) return;
  const r = view.chart.timeScale().getVisibleLogicalRange();
  view.price.setData(view.priceData(view.candles));
  if (r && !view._dragging) view.setRange(r);
}
function vdUninstall(view) {
  if (!view._vdOrig) return;
  if (view._vdOwn) view.priceData = view._vdOwn; else delete view.priceData;
  view._vdOrig = null; view._vdOwn = null; view._vdKey = null; view._vdFut = null;
  try { vdRepaint(view); } catch { /* chart gone */ }
}

INDICATORS[VD_ID] = {
  label: "Volume-dimmed candles (weak volume = faded)", kind: "overlay", group: "Volume", params: { "Avg length": 20 },
  compute: (c, p, view) => {
    if (view && view.chart && view.price) {
      try {
        vdInstall(view);
        const F = bspFlow(view, false);
        const fut = F && F.fut ? (F.wait ? undefined : F.vol) : F ? null : (bspFut(view.meta?.symbol) ? undefined : null);
        view._vdFut = fut;
        // repaint all bars only when something other than the live tail changed
        const key = [view.price._vdTag || (view.price._vdTag = Math.random()), view.type, vdLen(view), c[0]?.time, F?.futVer || 0,
          fut === undefined ? "wait" : "ok"].join("|");
        if (key !== view._vdKey) { view._vdKey = key; vdRepaint(view); }
      } catch (e) { console.warn("Vol dim:", e); }
      if (!view._vdWatch) {
        view._vdWatch = true;
        const tick = () => {
          if (!view._vdOrig) { view._vdWatch = false; return; }
          if (!vdOn(view)) { vdUninstall(view); view._vdWatch = false; return; }
          setTimeout(tick, 500);
        };
        setTimeout(tick, 500);
      }
    }
    return { lines: [] };
  },
};


// ---------------- 4. Level alert: price + big bubble / absorption ----------------
// No limit order at the level: an ALERT a little before it, then wait to see big trades there. Select a horizontal
// line, horizontal ray, rectangle, volume profile box or impulse profile and press "⚡ Flow alert" in its bar (the 🔔
// Alert next to it is the plain price alert): "Alert when price reaches this + a big bubble or absorption shows within
// N minutes" (N = 0: alert on the touch alone).
//   1. TOUCH: price trades at the level (a line: within 0.03%; a box: anywhere between its top and bottom; an impulse
//      profile: its LVN nearest to the price, else its POC). A quiet note in the page, then it watches N minutes.
//   2. FLOW: within those N minutes a live big-trade bubble (not an estimated backfill one) or an absorption arrow at
//      the level (within 0.15% of it) -> ALERT: a note that stays, a sound, and (optional) a push to your phone through
//      a notification URL you set in the ⚡ list (for example an ntfy.sh topic). No flow in N minutes: "expired".
// Alerts are kept in this browser only (localStorage "lc-flow:alerts") and work while LinkCharts is open.
const FA_KEY = "lc-flow:alerts", FA_TOL = 0.0003, FA_NEAR = 0.0015;
const FA = { list: null, drws: new Set(), timer: null, panel: null, abs: new Map() };
function faList() {
  if (!FA.list) { try { FA.list = JSON.parse(localStorage.getItem(FA_KEY) || "[]"); } catch { FA.list = []; } if (!Array.isArray(FA.list)) FA.list = []; }
  return FA.list;
}
function faSave() {
  try { localStorage.setItem(FA_KEY, JSON.stringify(FA.list || [])); } catch { /* storage full / off */ }
  faRenderPanel();
  for (const d of FA.drws) d.redraw?.();
}
addEventListener("storage", (e) => { if (e.key === FA_KEY) { FA.list = null; faRenderPanel(); faStart(); } });
const faNow = (off) => Math.floor(Date.now() / 1000) + (off || 0);  // chart time (exchange clock as UTC seconds)
const faT12 = (s) => new Date(s * 1000).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "UTC" }).toUpperCase();
const faSym = (s) => String(s || "").replace(/\.(NS|BO)$/, "").replace(/^\^NSEI$/, "NIFTY 50").replace(/^\^NSEBANK$/, "NIFTY BANK");
const faLvl = (a) => (a.lo === a.hi ? impFmt(a.lo) : `${impFmt(a.lo)}–${impFmt(a.hi)}`);

/** the level / zone a drawing stands for, or null */
function faLevelOf(drw, d) {
  const P = d.points || [];
  if ((d.type === "hline" || d.type === "hray") && P[0]) return { lo: P[0].price, hi: P[0].price, what: d.type === "hline" ? "line" : "ray" };
  if ((d.type === "rect" || d.type === "vpbox") && P[1]) return { lo: Math.min(P[0].price, P[1].price), hi: Math.max(P[0].price, P[1].price), what: "box" };
  if (d.type === IMP_ID) {
    const lv = IMP_LV.get(d), last = drw.view.candles?.[drw.view.candles.length - 1]?.close;
    if (!lv) return null;
    const pick = lv.lvn.length && last != null ? lv.lvn.reduce((b, p) => (Math.abs(p - last) < Math.abs(b - last) ? p : b), lv.lvn[0]) : lv.poc;
    return { lo: pick, hi: pick, what: lv.lvn.includes(pick) ? "LVN" : "POC" };
  }
  return null;
}
async function faCreate(drw, d) {
  const L = faLevelOf(drw, d), view = drw.view, sym = view.meta?.symbol, c = view.candles || [];
  if (!L || !sym || !c.length) return;
  const txt = await FA_askText(`⚡ Flow alert — ${faSym(sym)} ${faLvl(L)} (${L.what})`, {
    label: "Minutes to wait for a big bubble or absorption after price gets there (0 = alert on the touch alone)", value: "10", okText: "Create alert" });
  if (txt == null || txt === "") return;
  const mins = Math.max(0, Math.min(240, Math.round(+txt)));
  if (!isFinite(mins)) return;
  const p0 = c[c.length - 1].close;
  faList().push({ id: Math.random().toString(36).slice(2, 10), sym, lo: L.lo, hi: L.hi, what: L.what, mins, p0, mn: p0, mx: p0,
    off: view.offset || 0, t0: faNow(view.offset), created: Date.now(), state: "waiting" });
  faSave(); faStart();
  faToast(`⚡ Flow alert set: ${faSym(sym)} ${faLvl(L)}${mins ? ` + big bubble / absorption within ${mins} min` : " (touch)"}`, false);
}
/** a chart (Drawings) showing this symbol, or null */
function faView(sym) {
  for (const d of FA.drws) {
    const v = d.view;
    if (!v?.mainPane?.isConnected) { FA.drws.delete(d); continue; }
    if (v.meta?.symbol === sym && v.candles?.length) return v;
  }
  return null;
}
function faToast(msg, loud) {
  let box = document.getElementById("fa-toasts");
  if (!box) {
    box = document.createElement("div"); box.id = "fa-toasts";
    box.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:9999;display:flex;flex-direction:column;gap:8px;max-width:380px";
    document.body.appendChild(box);
  }
  const el = document.createElement("div");
  el.style.cssText = `padding:10px 12px;border-radius:8px;font:12px/1.4 Inter,system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.35);`
    + (loud ? "background:#f59f00;color:#111;font-weight:600" : "background:var(--panel,#1c2028);color:var(--text,#e6e8eb);border:1px solid var(--border,#2a2f38)");
  el.textContent = msg; el.title = "Click to close";
  el.onclick = () => el.remove();
  box.appendChild(el);
  setTimeout(() => el.remove(), loud ? 120000 : 8000);
  if (loud) { try { FA_beep(); setTimeout(() => { try { FA_beep(); } catch { /* no audio */ } }, 700); } catch { /* no audio */ } }
}
// optional phone push: the server forwards to the notification URL you saved (nothing is sent when none is set)
function faPush(title, message) {
  fetch("/api/notify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, message }) })
    .then((r) => r.json()).then((d) => { if (!d?.ok && !d?.off) console.warn("flow alert push:", d?.error); }).catch(() => {});
}
function faFire(a, why) {
  a.state = "fired"; a.firedAt = Date.now(); a.why = why;
  const msg = `${faSym(a.sym)} ${faLvl(a)}: ${why}`;
  faToast(`⚡ ${msg}`, true);
  faPush(`Level alert ${faSym(a.sym)}`, msg);
}
/** the price range traded since the alert was set: live closes + candles after the one it was set in */
function faTouch(a, c, step) {
  if (!c?.length) return false;
  const cur = c[c.length - 1].close, t1 = Math.floor(a.t0 / step) * step + step;
  a.mn = Math.min(a.mn, cur); a.mx = Math.max(a.mx, cur);
  for (let i = c.length - 1; i >= 0 && c[i].time >= t1; i--) { a.mn = Math.min(a.mn, c[i].low); a.mx = Math.max(a.mx, c[i].high); }
  a.last = cur;
  const tol = Math.max(0.05, ((a.lo + a.hi) / 2) * FA_TOL);
  return a.mn <= a.hi + tol && a.mx >= a.lo - tol;
}
/** a live big bubble / absorption ring at the level since the touch: a text or null */
function faFlow(a, v) {
  const near = Math.max(((a.lo + a.hi) / 2) * FA_NEAR, 0.1), inZone = (p) => p >= a.lo - near && p <= a.hi + near;
  const from = Math.max(a.touchT - 60, a.t0), sym = a.sym;  // a minute before the touch, never before it was set / re-armed
  const e = bbFetch(v || null, sym);  // keep the live bubbles coming (every ~2 s)
  let pts = null;
  if (v) { try { pts = bbPoints(v, { bbx: 1 }); } catch { pts = null; } }
  else if (!bspFut(sym) && e) pts = e.rows.filter((r) => r[2] >= r[4]).map((r) => ({ t: r[0], price: r[1], qty: r[2], buy: r[3] === 0, src: "live" }));
  for (const o of pts || []) {
    if (o.est || !(o.t >= from) || !inZone(o.price)) continue;
    return `big ${o.buy ? "BUY" : "SELL"} bubble ${bbFmt(o.qty)} at ${impFmt(o.price)} (${faT12(o.t)})`;
  }
  if (v) {  // absorption (needs the tick data), at most every 3 s per symbol
    const k = sym, prev = FA.abs.get(k);
    let rings = prev && Date.now() - prev.at < 3000 ? prev.rings : null;
    if (!rings) {
      const st = (v.studies || []).find((s) => s.type === ABS_ID);
      try { rings = absCompute(v, st?.params || ABS_P); } catch { rings = []; }
      FA.abs.set(k, { at: Date.now(), rings });
    }
    const step = v.barSeconds ? v.barSeconds() : 60, tc = Math.floor(a.touchT / step) * step - step;
    for (const r of rings) if (r.time >= tc && inZone(r.price)) return `absorption: ${r.buyers ? "BUYERS" : "SELLERS"} absorbing at ${impFmt(r.price)} (${faT12(r.time)})`;
  }
  return null;
}
function faTick() {
  const L = faList(), live = L.filter((a) => a.state === "waiting" || a.state === "touched");
  if (!live.length) { clearInterval(FA.timer); FA.timer = null; return; }
  let dirty = false;
  for (const a of live) {
    try {
      const v = faView(a.sym);
      let c = v ? v.candles : null, step = v ? (v.barSeconds ? v.barSeconds() : 60) : 60;
      if (!c) c = bspCandles(null, a.sym, "1m", 15000);  // no chart of it open: its 1-minute candles, every 15 s
      if (a.state === "waiting") {
        if (!faTouch(a, c, step)) continue;
        a.state = "touched"; a.touchT = faNow(a.off); a.touchedAt = Date.now(); dirty = true;
        if (!a.mins) { faFire(a, `price reached it (${faT12(a.touchT)})`); continue; }
        faToast(`${faSym(a.sym)} reached ${faLvl(a)} — watching ${a.mins} min for a big bubble / absorption there`, false);
      }
      if (a.state === "touched") {
        const why = faFlow(a, v);
        if (why) { faFire(a, `price reached it + ${why}`); dirty = true; }
        else if (Date.now() - a.touchedAt > a.mins * 60000) {
          a.state = "expired"; dirty = true;
          faToast(`${faSym(a.sym)} ${faLvl(a)}: no big bubble / absorption within ${a.mins} min (expired)`, false);
        }
      }
    } catch (e) { console.warn("flow alert:", e); }
  }
  if (dirty) faSave();
}
function faStart() {
  if (!FA.timer && faList().some((a) => a.state === "waiting" || a.state === "touched")) FA.timer = setInterval(faTick, 1000);
}
function faRenderPanel() {
  const el = FA.panel;
  if (!el || el.hidden) return;
  const L = faList();
  const st = { waiting: "waiting", touched: "at level, watching", fired: "ALERTED", expired: "expired" };
  const row = (a) => `<div style="display:flex;gap:6px;align-items:center;padding:4px 0;border-top:1px solid var(--border,#2a2f38)">
    <div style="flex:1"><b>${faSym(a.sym)}</b> ${faLvl(a)} <span style="opacity:.7">(${a.what}${a.mins ? `, ${a.mins} min` : ", touch"})</span><br>
    <span style="color:${a.state === "fired" ? "#f59f00" : "var(--muted,#9aa1ac)"}">${st[a.state] || a.state}${a.why ? ": " + a.why.replace(/</g, "&lt;") : ""}</span></div>
    ${a.state === "fired" || a.state === "expired" ? `<button data-re="${a.id}" title="Watch again">↻</button>` : ""}<button data-rm="${a.id}" title="Remove">✕</button></div>`;
  el.innerHTML = `<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px"><b style="flex:1">⚡ Level alerts</b><button data-push title="Optional: also push each alert to your phone (for example an ntfy.sh topic URL)">📱 Push</button><button data-x>✕</button></div>`
    + (L.length ? L.map(row).join("") : `<div style="opacity:.75">None. Select a line / box / impulse profile and press ⚡ Flow alert in its bar.</div>`);
}
async function faPushSetup() {
  let cur = "";
  try { cur = (await (await fetch("/api/notify")).json()).url || ""; } catch { /* server not reachable */ }
  const url = await FA_askText("📱 Push alerts to your phone (optional)", { label: "Notification URL: an ntfy topic like https://ntfy.sh/your-secret-topic (install the ntfy app and subscribe to the same topic). Leave empty to turn it off.", value: cur, okText: "Save", maxLength: 400 });
  if (url === null && !cur) return;
  try {
    const r = await (await fetch("/api/notify/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: url || "" }) })).json();
    faToast(r.ok ? (r.url ? "Phone push on: a test message was sent" : "Phone push off") : `Could not save: ${r.error || "error"}`, false);
  } catch { faToast("Could not save the push setting", false); }
}
function faTogglePanel(anchor) {
  if (!FA.panel) {
    const el = FA.panel = document.createElement("div");
    el.id = "fa-panel";
    el.style.cssText = "position:fixed;z-index:9998;width:320px;max-height:60vh;overflow:auto;padding:10px 12px;border-radius:8px;font:12px/1.4 Inter,system-ui,sans-serif;"
      + "background:var(--panel,#1c2028);color:var(--text,#e6e8eb);border:1px solid var(--border,#2a2f38);box-shadow:0 6px 24px rgba(0,0,0,.4)";
    el.hidden = true;
    el.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.x != null) { el.hidden = true; return; }
      if (b.dataset.push != null) { faPushSetup(); return; }
      const L = faList();
      if (b.dataset.rm) FA.list = L.filter((a) => a.id !== b.dataset.rm);
      if (b.dataset.re) {
        const a = L.find((x) => x.id === b.dataset.re), v = a && faView(a.sym), last = v?.candles?.[v.candles.length - 1]?.close ?? a?.last;
        if (a) Object.assign(a, { state: "waiting", p0: last, mn: last, mx: last, t0: faNow(a.off), touchT: null, touchedAt: null, why: null, firedAt: null });
      }
      faSave(); faStart();
    };
    document.body.appendChild(el);
  }
  const el = FA.panel;
  el.hidden = !el.hidden;
  if (!el.hidden) {
    const r = anchor?.getBoundingClientRect?.();
    el.style.left = `${(r ? r.right : 44) + 8}px`; el.style.top = `${Math.max(8, r ? r.top - 10 : 90)}px`;
    faRenderPanel();
  }
}
const FA_TYPES = new Set(["hline", "hray", "rect", "vpbox", IMP_ID]);
(() => {
  if (VPB_TOOLS.some((t) => t.id === "flowalerts")) return;
  const at = VPB_TOOLS.findIndex((t) => t.id === "measure");
  VPB_TOOLS.splice(at >= 0 ? at + 1 : VPB_TOOLS.length, 0, { id: "flowalerts", icon: "⚡", label: "Level alerts (price + big bubble / absorption): list, re-arm, remove", key: "" });
  const P = VPB_Drawings.prototype;
  const o = { setTool: P.setTool, renderFloat: P.renderFloat, draw: P.draw, attach: P.attach };
  P.setTool = function (tool) {
    if (tool === "flowalerts") {  // not a drawing tool: opens the list
      faTogglePanel(document.querySelector('[data-tool="flowalerts"]'));
      return;
    }
    return o.setTool.call(this, tool);
  };
  P.attach = function (series) { FA.drws.add(this); return o.attach.call(this, series); };
  P.renderFloat = function () {
    const r = o.renderFloat.call(this);
    FA.drws.add(this);
    const d = this.selected && this.items.find((x) => x.id === this.selected);
    if (d && FA_TYPES.has(d.type) && !this.floatEl.querySelector('[data-f="flowalert"]')) {
      const b = document.createElement("button");
      b.dataset.f = "flowalert"; b.textContent = "⚡ Flow alert";
      b.title = "Alert when price reaches this + a big bubble or absorption shows within N minutes";
      const del = this.floatEl.querySelector('[data-f="delete"]');
      this.floatEl.insertBefore(b, del || null);
      const orig = this.floatEl.onclick, drw = this;
      this.floatEl.onclick = (e) => {
        if (e.target.closest("button")?.dataset.f === "flowalert") { faCreate(drw, d); return; }
        return orig?.call(this.floatEl, e);
      };
    }
    return r;
  };
  // a small ⚡ tag at the right edge for each alert of this symbol that is still watching
  P.draw = function (ctx, size) {
    o.draw.call(this, ctx, size);
    try {
      FA.drws.add(this);
      const sym = this.view.meta?.symbol, W = this.view.paneWidth ? this.view.paneWidth() : size.width;
      for (const a of faList()) {
        if (a.sym !== sym || !(a.state === "waiting" || a.state === "touched")) continue;
        const y1 = this.view.priceToY(a.hi), y0 = this.view.priceToY(a.lo);
        if (y1 == null || y0 == null) continue;
        const y = Math.round((y0 + y1) / 2);
        ctx.save();
        ctx.font = "600 11px Inter, system-ui, sans-serif"; ctx.textBaseline = "middle";
        ctx.fillStyle = a.state === "touched" ? "rgba(245,159,0,0.95)" : "rgba(245,159,0,0.6)";
        ctx.beginPath(); (ctx.roundRect ? ctx.roundRect(W - 96, y - 8, 18, 16, 3) : ctx.rect(W - 96, y - 8, 18, 16)); ctx.fill();
        ctx.fillStyle = "#111"; ctx.fillText("⚡", W - 92, y + 0.5);
        ctx.restore();
      }
    } catch { /* never break the drawings */ }
  };
  setTimeout(faStart, 1500);
})();

// ---------------- Speed fixes for the order-flow pane ----------------
// A long 1-minute chart with the order-flow pane and all the add-ons froze when the pane re-sent all 5 series for every
// candle each second. Now:
//  1. the poll redraws only when the minutes or the header info changed, through the chart's own live throttle
//     (_liveStudies: at most once a second, never mid-drag, shared with the live ticks);
//  2. same data + same candles = the pane's last result is reused and nothing is sent to the chart;
//  3. otherwise only what changed is sent, per series: series.update for the newest point / new points at the end,
//     a full setData of that one series only when older points changed; the chart's full path only when the pane is
//     new or its settings / theme changed.
const OFS_SAME = (a, b) => a === b || (a && b && a.time === b.time && a.value === b.value);
const ofsAlpha = (color, a) => {  // the chart's alpha(): "#rrggbb" + opacity -> rgba, other colours unchanged
  const m = /^#([0-9a-f]{6})$/i.exec(color || "");
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};
function ofsPaneHook(view) {
  if (view._ofsPane || typeof view._setPane !== "function") return;
  view._ofsPane = true;
  const orig = view._setPane;
  view._setPane = function (study, out) {
    const pane = study?.type === "orderflow" ? this.panes?.get(study.id) : null;
    if (!pane) return orig.call(this, study, out);
    const pal = `${this.palette?.up}|${this.palette?.down}`, prev = pane._ofsLines;
    if (out?.lines && prev && pane._ofsOut && pane._ofsPal === pal && pane.series.length === out.lines.length
      && prev.length === out.lines.length && pane._sig === JSON.stringify(study.params)) {
      if (pane._ofsOut === out) return;  // this very result is already on the pane
      try {
        const up = ofsAlpha(this.palette.up, 0.6), dn = ofsAlpha(this.palette.down, 0.6);
        out.lines.forEach((L, i) => {
          const a = prev[i], d = L.data, se = pane.series[i], hist = L.type === "histogram", m = a.length;
          if (d === a) return;
          const col = (x) => (hist ? { ...x, color: x.value >= 0 ? up : dn } : x);
          let k = 0;
          if (d.length >= m && d.length - m <= 5 && m > 1) while (k < m && OFS_SAME(a[k], d[k])) k++;
          if (m > 1 && k >= m - 1) { for (let j = k; j < d.length; j++) se.update(col(d[j])); }  // only the newest point(s)
          else se.setData(hist ? d.map(col) : d);  // older points changed: this series only
        });
        pane._ofsOut = out; pane._ofsLines = out.lines.map((l) => l.data);
        return;
      } catch { /* the chart's own full path below */ }
    }
    const r = orig.call(this, study, out);
    pane._ofsOut = out; pane._ofsPal = pal; pane._ofsLines = out?.lines ? out.lines.map((l) => l.data) : null;
    return r;
  };
}
if (typeof ofBox === "function" && !ofBox._ofs) {  // remember each chart's header so a reused result can show it again
  const box0 = ofBox;
  ofBox = function (view, html) { if (view) view._ofsHtml = html; return box0(view, html); };  // eslint-disable-line no-func-assign
  ofBox._ofs = true;
}
const OFS_MEMO = new WeakMap();  // study params -> { key, out }
if (INDICATORS.orderflow && !INDICATORS.orderflow._ofsWrapped) {
  const def = INDICATORS.orderflow, comp = def.compute;
  def._ofsWrapped = true;
  def.compute = (c, p, view) => {
    if (!view?.panes || !p || !c?.length) return comp(c, p, view);
    ofsPaneHook(view);
    const sym = view.meta?.symbol, e = sym ? OF.data.get(sym) : null, n = c.length;
    const key = e && e.info ? [sym, e.ver || 0, e.sig, n, c[0].time, c[n - 1].time, view.barSeconds ? view.barSeconds() : 60, p.ofn,
      view.palette?.up, view.palette?.down].join("|") : null;
    const m = OFS_MEMO.get(p);
    if (key && m && m.key === key) {  // same data, same candles: reuse the last result (nothing is re-sent)
      if (Date.now() - e.at > 1500) setTimeout(() => ofFetch(sym), 0);
      if (view._ofsHtml != null) { const h = view._ofsHtml; queueMicrotask(() => ofBox(view, h)); }
      return m.out;
    }
    const out = comp(c, p, view);
    if (key) OFS_MEMO.set(p, { key, out }); else OFS_MEMO.delete(p);
    return out;
  };
}
if (typeof ofFetch === "function") {
  ofFetch = function (sym) {  // eslint-disable-line no-func-assign
    let e = OF.data.get(sym);
    if (!e) { e = { bars: new Map(), last: 0, busy: false, info: null, at: 0, ver: 0 }; OF.data.set(sym, e); }
    if (e.busy) return;
    e.busy = true;
    const after = e.last ? e.last - 60 : 0;  // the last two minutes again (the newest one is still filling)
    fetch(`/api/orderflow/bars?symbol=${encodeURIComponent(sym)}&after=${after}`).then((r) => r.json()).then((d) => {
      let changed = !e.info;
      if (d.ok) for (const r of d.bars || []) {
        const o = e.bars.get(r[0]);
        if (!o || o.length !== r.length || o.some((x, i) => x !== r[i])) changed = true;
        e.bars.set(r[0], r);
        if (r[0] > e.last) e.last = r[0];
      }
      // the server filled earlier minutes (from 1-minute candles, after its feed started): fetch them all again
      if (d.ok && e.since != null && d.since != null && d.since < e.since) e.last = 0;
      if (d.ok && d.since != null) e.since = d.since;
      const { bars, ...info } = d;
      // what the pane's header shows (the tick age only once it is over a minute)
      const sig = JSON.stringify([info.ok, info.error, info.tradable, info.fut, info.since, info.connected, info.window, info.book,
        info.vol_cls, info.vol_skip, info.tick_age != null && info.tick_age > 60 ? Math.round(info.tick_age / 60) : 0]);
      if (sig !== e.sig) { e.sig = sig; changed = true; }
      if (changed) e.ver = (e.ver || 0) + 1;
      e.info = info; e.at = Date.now();
      if (!changed) return;
      OF.views.forEach((v) => {
        if (v.meta?.symbol !== sym) return;
        try {
          if (v._liveStudies) v._liveStudies();
          else { const r = v.chart.timeScale().getVisibleLogicalRange(); v.renderStudies(); if (r && !v._dragging) v.setRange(r); }
        } catch { /* chart gone */ }
      });
    }).catch(() => { e.info = { ok: false, error: "LinkCharts server not reachable" }; e.sig = null; e.ver = (e.ver || 0) + 1; }).finally(() => { e.busy = false; });
  };
}
