// Eye buttons: show / hide indicators. An eye on every indicator chip in the chart legend hides / shows just that
// indicator (its settings stay), and one eye before the chips hides / shows ALL indicators of that chart. A separate
// pane (RSI, order flow...) has its eye next to its ✕; a hidden pane folds away and its chip waits, dimmed, in the legend.
// How: ChartView.setStudies gets only the shown studies, so a hidden one is not computed or drawn at all, and every
// add-on cleans up exactly as if it had been removed. The full list stays on view._eyeAll for the legend.
// Hidden state: localStorage "lc-eye:hidden" = { "<slot no>|<study id>": 1 } (kept out of the synced user data).
// Work happens only on a click or when the app sets the studies; nothing per frame.
import { INDICATORS, shortLabel } from "./indicators.js";

(() => {
  if (window.__lcEye) return;
  window.__lcEye = true;
  const KEY = "lc-eye:hidden";
  let H = {};
  try { H = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch { H = {}; }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(H)); } catch { /* private mode / full */ } };
  const VIEWS = new Set();
  const EYE = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;pointer-events:none"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;pointer-events:none"><path d="M17.9 17.9A10.4 10.4 0 0 1 12 19C5 19 1 12 1 12a18.5 18.5 0 0 1 5.1-5.9M9.9 5.2A9.1 9.1 0 0 1 12 5c7 0 11 7 11 7a18.5 18.5 0 0 1-2.2 3.2M1 1l22 22"/></svg>';
  const escH = (x) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const css = document.createElement("style");
  css.textContent = `.leg-study b[data-eye],.leg-study b[data-eye-all]{visibility:visible!important;display:inline-block!important;opacity:.85}.leg-study.eye-off{opacity:.5}.leg-study.eye-off b[data-eye]{visibility:visible}
    .leg-study.eye-all{padding-left:5px;padding-right:5px}.leg-study.eye-all b{margin-left:0;visibility:visible}
    .pane-eye{position:absolute;right:96px;top:2px;z-index:3;border:0;background:none;color:var(--muted);padding:2px 6px;display:none;cursor:pointer;line-height:1}
    .pane.sub:hover .pane-eye{display:block}.pane-eye:hover{color:var(--text)}`;
  document.head.appendChild(css);

  const slotNo = (v) => {
    const el = v.chartsEl?.closest?.(".slot"), par = el?.parentElement;
    return par ? [...par.querySelectorAll(":scope > .slot")].indexOf(el) : 0;
  };
  const hidden = (n, id) => !!H[n + "|" + id];
  // Taking the last line series off the price chart (e.g. EMA after the add-ons are gone; the same happens with ✕) can
  // leave Lightweight Charts' time axis knowing only the newest candle: the chart shows a few bars at the edge. After a
  // click (2 frames later, and after the add-ons' 0.5 s clean-up) check that the last candle sits at its own bar number;
  // if not, give the candles to the chart again and put the user's view back. Only on a click, never per frame.
  // The same guard runs after EVERY study change (✕ too), not only after an eye click.
  const apply = (v) => { v.setStudies(v._eyeAll || v.studies || []); };
  const guard = (v, ts, r, n) => {
    if (!ts || !r || !n) return;
    const keep = () => {
      try {
        const c = v.candles || [];
        if (!c.length || !v.price) return;
        const x = ts.logicalToCoordinate(c.length - 1);
        if (x == null || ts.coordinateToTime(x) === c[c.length - 1].time) return;
        v.price.setData(v.priceData(c));
        if (c.length === n && !v._dragging) v.setRange({ from: r.from, to: r.to });
      } catch { /* chart gone */ }
    };
    requestAnimationFrame(() => requestAnimationFrame(keep));
    setTimeout(keep, 700);
  };

  // eyes in the legend (runs after each legend render: a few small DOM edits, only for this chart)
  function decorate(v) {
    const l3 = v.legendEl?.querySelector?.(".l3"), all = v._eyeAll || v.studies || [];
    if (!l3 || !all.length) return;
    const n = slotNo(v);
    for (const chip of l3.querySelectorAll(".leg-study[data-study]")) {
      const id = chip.dataset.study, off = hidden(n, id);
      if (chip.querySelector("[data-eye]")) continue;
      chip.classList.toggle("eye-off", off);
      const x = chip.querySelector("[data-remove]");
      const b = `<b data-eye="${escH(id)}" title="${off ? "Show" : "Hide"}">${off ? EYE_OFF : EYE}</b>`;
      if (x) x.insertAdjacentHTML("beforebegin", b); else chip.insertAdjacentHTML("beforeend", b);
    }
    // a hidden pane has folded away: its chip waits in the legend
    let extra = "";
    for (const s of all) {
      if (INDICATORS[s.type]?.kind !== "pane" || !hidden(n, s.id)) continue;
      const id = escH(s.id);
      extra += `<span class="leg-study eye-off" data-study="${id}">${escH(shortLabel(s.type, s.params))}<b data-edit="${id}" title="Settings">⚙</b><b data-eye="${id}" title="Show">${EYE_OFF}</b><b data-remove="${id}" title="Remove">✕</b></span>`;
    }
    if (extra) l3.insertAdjacentHTML("beforeend", extra);
    const anyOn = all.some((s) => !hidden(n, s.id));
    l3.insertAdjacentHTML("afterbegin", `<span class="leg-study eye-all${anyOn ? "" : " eye-off"}"><b data-eye-all="1" title="${anyOn ? "Hide all indicators" : "Show all indicators"}">${anyOn ? EYE : EYE_OFF}</b></span>`);
  }

  function paneEyes(v) {
    for (const [id, p] of v.panes || []) {
      if (!p?.el || p.el.querySelector(":scope > .pane-eye")) continue;
      const b = document.createElement("button");
      b.className = "pane-eye";
      b.dataset.eyeId = id;
      b.title = "Hide";
      b.innerHTML = EYE;
      p.el.insertBefore(b, p.el.querySelector(":scope > .pane-x"));
    }
  }

  // The legend is rebuilt on every live tick / mouse move, so the
  // eye under the mouse is often a NEW element by mouse-up and the browser drops the "click". Act on pointer-down
  // instead (one per press), and swallow the click that may follow.
  const EYE_SEL = "[data-eye],[data-eye-all],.pane-eye";
  document.addEventListener("click", (e) => {
    if (e.target.closest?.(EYE_SEL)) { e.stopPropagation(); e.preventDefault(); }
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const t = e.target.closest?.(EYE_SEL);
    if (!t) return;
    let v = null;
    for (const w of VIEWS) if (w.chartsEl?.contains(t)) { v = w; break; }
    if (!v) return;
    e.stopPropagation();
    e.preventDefault();
    const n = slotNo(v), all = v._eyeAll || v.studies || [];
    if (t.dataset.eyeAll) {
      const anyOn = all.some((s) => !hidden(n, s.id));
      for (const s of all) { if (anyOn) H[n + "|" + s.id] = 1; else delete H[n + "|" + s.id]; }
    } else {
      const id = t.dataset.eye || t.dataset.eyeId, k = n + "|" + id;
      if (!id) return;
      if (H[k]) delete H[k]; else H[k] = 1;
    }
    // forget removed indicators of the charts on screen (other slots' entries stay for when that layout comes back)
    const live = new Set(), slots = new Set();
    for (const w of VIEWS) {
      if (!w.chartsEl?.isConnected) continue;
      const m = slotNo(w);
      slots.add(String(m));
      for (const s of w._eyeAll || w.studies || []) live.add(m + "|" + s.id);
    }
    for (const k of Object.keys(H)) if (slots.has(k.split("|")[0]) && !live.has(k)) delete H[k];
    save();
    try { apply(v); } catch (err) { console.warn("eye:", err); }
  }, true);

  import("./chart.js").then(({ ChartView }) => {
    const P = ChartView?.prototype;
    if (!P || P._lcEye) return;
    P._lcEye = true;
    const oSet = P.setStudies, oLeg = P.renderLegend, oLay = P.layoutPanes, oData = P.setData, oDisp = P.dispose;
    P.setStudies = function (studies) {
      VIEWS.add(this);
      const all = Array.isArray(studies) ? studies : [];
      this._eyeAll = all;
      const n = slotNo(this);
      const shown = all.some((s) => hidden(n, s.id)) ? all.filter((s) => !hidden(n, s.id)) : all;
      let ts = null, r = null, nc = 0;
      try { ts = this.chart?.timeScale?.(); r = ts?.getVisibleLogicalRange?.(); nc = this.candles?.length || 0; } catch { /* no chart yet */ }
      const out = oSet.call(this, shown);
      try { guard(this, ts, r, nc); } catch { /* never break the chart */ }
      return out;
    };
    P.renderLegend = function (...a) {
      const all = this._eyeAll, shown = this.studies;
      if (all && all !== shown) this.studies = all;  // the legend lists every chip, hidden ones too
      try { return oLeg.apply(this, a); } finally {
        this.studies = shown;
        try { decorate(this); } catch { /* never break the legend */ }
      }
    };
    if (typeof oLay === "function") P.layoutPanes = function (...a) {
      const r = oLay.apply(this, a);
      try { paneEyes(this); } catch { /* never break the chart */ }
      return r;
    };
    // charts made before this file's hook (the page's first charts): take them over on their first data
    P.setData = function (...a) {
      if (!this._eyeAll) { try { this.setStudies(this.studies || []); } catch { /* keep going */ } }
      return oData.apply(this, a);
    };
    P.dispose = function (...a) { VIEWS.delete(this); return oDisp.apply(this, a); };
  }).catch(() => {});
})();
