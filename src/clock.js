// Live clock + candle countdown on every chart: bottom-right of the chart's lowest pane, just above the time axis and
// left of the price scale. Shows the exchange's clock (the same time zone as the chart's time axis) and, below it,
// "closes in 02:46" for the current candle (intraday timeframes only). One 1-second timer for the whole page, no
// per-frame work, no pointer events. Never throws into the chart.
(() => {
  if (window.__lcClock) return;
  window.__lcClock = true;
  const VIEWS = new Set();  // ChartView instances seen (registered from their own method calls)
  const IV_SEC = { "1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1H": 3600, "60m": 3600 };
  // chart times are "exchange clock as UTC": format now + the chart offset in UTC
  const FMT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
  const css = document.createElement("style");
  css.textContent = `.lc-clock{position:absolute;z-index:4;pointer-events:none;user-select:none;text-align:right;line-height:1.15;
    color:var(--text,#9aa1ac);opacity:.55;font-family:var(--font,Inter,sans-serif);font-variant-numeric:tabular-nums;white-space:nowrap}
    .lc-clock b{display:block;font-size:11px;font-weight:600}.lc-clock i{display:block;font-size:9.5px;font-style:normal;opacity:.85}`;
  document.head.appendChild(css);

  const reg = (v) => { if (v && v.chartsEl) VIEWS.add(v); };
  setTimeout(() => {
    import("./chart.js").then(({ ChartView }) => {
      const P = ChartView?.prototype;
      if (!P) return;
      for (const m of ["setData", "mergeTail", "setStudies", "renderLegend", "applyTheme"]) {
        const o = P[m];
        if (typeof o !== "function") continue;
        P[m] = function (...a) { reg(this); return o.apply(this, a); };
      }
      const od = P.dispose;
      P.dispose = function (...a) { VIEWS.delete(this); try { this._clk?.remove(); } catch { /* gone */ } return od.apply(this, a); };
    }).catch(() => {});
  }, 0);

  const pad = (n) => String(n).padStart(2, "0");
  function countdown(v, now) {
    const tag = v.chartsEl.parentElement?.querySelector(".slot-tag")?.textContent?.trim();
    let step = tag ? IV_SEC[tag] : null;
    if (tag && step == null) return "";  // 1D / 1W / 1M: no countdown
    if (step == null) { const s = v.barSeconds?.() || 0; if (!(s > 0 && s < 86400)) return ""; step = s; }
    const c = v.candles, last = c?.[c.length - 1];
    if (!last) return "";
    const t = now / 1000 + (v.meta?.gmtoffset ?? 0);  // candle times are shifted by the exchange's offset
    const el = t - last.time;
    if (el < 0 || el >= 3 * step) return "";  // market closed / no fresh data
    const rem = Math.ceil(step - (el % step)) % step || step;
    const h = Math.floor(rem / 3600), m = Math.floor((rem % 3600) / 60), s = Math.floor(rem % 60);
    return `closes in ${h ? h + ":" + pad(m) : pad(m)}:${pad(s)}`;
  }
  function place(v, box) {
    const panes = v.chartsEl.querySelectorAll(":scope > .pane");
    const low = panes[panes.length - 1];
    if (!low) return;
    let ch = v.chart;
    for (const p of v.panes?.values?.() || []) if (p.el === low) ch = p.chart;
    const cr = v.chartsEl.getBoundingClientRect(), pr = low.getBoundingClientRect();
    let psw = 0, tsh = 0;
    try { psw = ch.priceScale("right").width(); tsh = ch.timeScale().height(); } catch { /* chart closing */ }
    const r = Math.round(cr.right - pr.right + psw + 6) + "px", b = Math.round(cr.bottom - pr.bottom + tsh + 4) + "px";
    if (box.style.right !== r) box.style.right = r;
    if (box.style.bottom !== b) box.style.bottom = b;
  }
  function tick() {
    const now = Date.now();
    setTimeout(tick, 1000 - (now % 1000) + 5);  // the one timer: re-armed on each second boundary
    if (document.hidden) return;
    for (const v of VIEWS) {
      try {
        const time = FMT.format(now + (v.meta?.gmtoffset ?? v.offset ?? 0) * 1000);
        if (!v.chartsEl.isConnected) { VIEWS.delete(v); continue; }
        let box = v._clk;
        if (!box || box.parentElement !== v.chartsEl) {
          box = v._clk = document.createElement("div");
          box.className = "lc-clock";
          box.innerHTML = "<b></b><i></i>";
          v.chartsEl.appendChild(box);
        }
        const b = box.firstChild, i = box.lastChild, cd = countdown(v, now);
        if (b.textContent !== time) b.textContent = time;
        if (i.textContent !== cd) i.textContent = cd;
        i.style.display = cd ? "" : "none";
        place(v, box);
      } catch { /* never break the chart */ }
    }
  }
  setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
})();
