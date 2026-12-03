// 12-hour clock on the charts (13 Nov 2026, the user's request: 12-hour time everywhere). Loaded BEFORE the
// lightweight-charts library: every chart it creates gets 12-hour axis and crosshair times (bar times arrive already shifted to the exchange's local time).
(() => {
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const hm = (d) => { const h = d.getUTCHours(); return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
  const toDate = (t) => typeof t === "number" ? new Date(t * 1000) : typeof t === "string" ? new Date(t.slice(0, 10) + "T00:00:00Z")
    : t && t.year ? new Date(Date.UTC(t.year, t.month - 1, t.day)) : null;
  const day = (d) => `${d.getUTCDate()} ${MON[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(2)}`;
  const timeFormatter = (t) => { const d = toDate(t); if (!d || isNaN(d)) return ""; return typeof t === "number" && (d.getUTCHours() || d.getUTCMinutes()) ? `${day(d)}  ${hm(d)}` : day(d); };
  const tickMarkFormatter = (t, type) => { const d = toDate(t); if (!d || isNaN(d)) return ""; return type === 0 ? String(d.getUTCFullYear()) : type === 1 ? MON[d.getUTCMonth()] : type === 2 ? String(d.getUTCDate()) : hm(d); };
  // the library's object is frozen: hand out a copy whose createChart adds the 12-hour formatters
  let src = null, out = null;
  const wrap = (LC) => {
    if (!LC || typeof LC.createChart !== "function") return LC;
    if (LC === src) return out;
    const cc = LC.createChart;
    const fix = (o = {}) => ({ ...o, localization: { ...(o.localization || {}), timeFormatter }, timeScale: { ...(o.timeScale || {}), tickMarkFormatter } });
    const copy = {};
    for (const k of Object.keys(LC)) copy[k] = LC[k];
    copy.createChart = (el, o) => {
      const c = cc.call(LC, el, fix(o));
      const ap = c.applyOptions.bind(c);
      c.applyOptions = (x = {}) => ap({ ...x, ...(x.timeScale ? { timeScale: { ...x.timeScale, tickMarkFormatter } } : {}),
        ...(x.localization ? { localization: { ...x.localization, timeFormatter } } : {}) });
      return c;
    };
    copy.__c12 = true;
    src = LC; out = copy;
    return out;
  };
  let lc;  // the library sets window.LightweightCharts = {} and fills it in: wrap it the first time it is read
  try {
    Object.defineProperty(window, "LightweightCharts", { configurable: true, set: (v) => { lc = v; }, get: () => wrap(lc) });
  } catch (e) { /* already defined: wrap now */ wrap(window.LightweightCharts); }
  window.__clock12 = { timeFormatter, tickMarkFormatter, hm };
})();
