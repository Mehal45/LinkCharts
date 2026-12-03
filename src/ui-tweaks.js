// Look-and-feel add-ons: header buttons, drag-to-resize panels, watchlist arrows, dark-mode switch, screener fold.
import { bus } from "./util.js";
import { applyTheme, currentTheme } from "./themes.js";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const ls = {
  get(k, d) { try { const v = localStorage.getItem("lc-ui-" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { v == null ? localStorage.removeItem("lc-ui-" + k) : localStorage.setItem("lc-ui-" + k, JSON.stringify(v)); } catch {} },
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- 1. Layout + Fit buttons into the header (the bar above the chart is hidden) ----------
const badge = $("sourceBadge"), cbar = document.querySelector(".chart-bar");
if (badge && cbar) cbar.querySelectorAll(":scope > .menu, :scope > #fitBtn").forEach((n) => badge.before(n));
if ($("fitBtn")) $("fitBtn").textContent = "⤢";

// ---------- 2. drag to resize ----------
const right = document.querySelector("aside.right"), center = document.querySelector("section.center");
const det = $("details"), bp = $("bottomPanel");
function applySizes() {
  const w = ls.get("right-w", null), d = ls.get("det-h", null), b = ls.get("bp-h", null);
  w ? root.style.setProperty("--lc-right-w", w + "px") : root.style.removeProperty("--lc-right-w");
  d ? root.style.setProperty("--lc-det-h", d + "px") : root.style.removeProperty("--lc-det-h");
  b ? root.style.setProperty("--lc-bp-h", b + "px") : root.style.removeProperty("--lc-bp-h");
  right?.classList.toggle("lc-sized", !!d);
}
function grip(cls, place, onMove, key) {
  const had = document.querySelector("." + cls);  // already in the page since 1 Dec 2026 (linkcharts_first.py)
  const g = had || document.createElement("div");
  g.className = "lc-grip " + cls;
  g.title = "Drag to resize · double-click to reset";
  if (!had) place(g);
  g.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add("on"); document.body.classList.add("lc-dragging");
    const mv = (ev) => { onMove(ev); applySizes(); };
    const up = () => {
      g.removeEventListener("pointermove", mv); g.removeEventListener("pointerup", up); g.removeEventListener("pointercancel", up);
      g.classList.remove("on"); document.body.classList.remove("lc-dragging");
      window.dispatchEvent(new Event("resize"));
    };
    g.addEventListener("pointermove", mv); g.addEventListener("pointerup", up); g.addEventListener("pointercancel", up);
  });
  g.addEventListener("dblclick", () => { ls.set(key, null); applySizes(); });
}
if (right && det) {
  // chart <-> right column: drag left = wider right column, right = bigger chart
  grip("lc-grip-x", (g) => right.appendChild(g), (e) => {
    const r = right.getBoundingClientRect();
    ls.set("right-w", Math.round(clamp(r.right - e.clientX, 220, window.innerWidth * 0.6)));
  }, "right-w");
  // watchlist <-> details
  grip("lc-grip-y", (g) => right.insertBefore(g, det), (e) => {
    const r = right.getBoundingClientRect();
    ls.set("det-h", Math.round(clamp(r.bottom - e.clientY, 60, r.height - 130)));
  }, "det-h");
}
if (center && bp) {
  // chart <-> bottom (paper account) panel
  grip("lc-grip-bp", (g) => center.insertBefore(g, bp), (e) => {
    const r = center.getBoundingClientRect();
    ls.set("bp-h", Math.round(clamp(r.bottom - e.clientY, 80, r.height - 160)));
  }, "bp-h");
}
applySizes();

// ---------- 3. watchlist: Down / Up after clicking a row ----------
let wlNav = false;
document.addEventListener("pointerdown", (e) => { wlNav = !!e.target.closest?.("#watchPanel .wl-rows"); }, true);
const typing = (t) => t?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']");
const screenerOpen = () => { const s = $("screenerView"); return s && !s.hidden; };
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || document.querySelector(".modal-bg")) return;
  if (wlNav && !e.shiftKey && (e.key === "ArrowDown" || e.key === "ArrowUp") && !screenerOpen()) {
    const rows = [...document.querySelectorAll("#watchPanel .wl-row")];
    if (!rows.length) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const i = rows.findIndex((r) => r.classList.contains("sel"));
    const next = rows[i < 0 ? 0 : clamp(i + (e.key === "ArrowDown" ? 1 : -1), 0, rows.length - 1)];
    if (next && next !== rows[i]) {
      next.click();
      requestAnimationFrame(() => document.querySelector("#watchPanel .wl-row.sel")?.scrollIntoView({ block: "nearest" }));
    }
  }
}, true);

// ---------- 4. dark mode switch ----------
const themeBtn = $("themeBtn");
if (themeBtn) {
  const had = $("lcDark");  // already in the page since 1 Dec 2026 (linkcharts_first.py)
  const b = had || document.createElement("button");
  b.id = "lcDark"; b.className = "icon";
  const paint = () => {
    const dark = (root.dataset.theme || currentTheme().id) === "studio-dark";
    b.textContent = dark ? "☀" : "☾";
    b.title = dark ? "Light mode" : "Dark mode";
  };
  b.onclick = () => { applyTheme(currentTheme().id === "studio-dark" ? "studio" : "studio-dark"); paint(); };
  bus.on("theme", paint);
  if (!had) themeBtn.before(b);
  paint();
}

// ---------- 5. screener: fold options, full screen, close ----------
const sv = $("screenerView");
if (sv) sv.classList.toggle("sc-folded", !!ls.get("sc-folded", false));
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("#sc-fold, #sc-full, #sc-x");
  if (!b || !sv) return;
  if (b.id === "sc-fold") { const f = !sv.classList.contains("sc-folded"); sv.classList.toggle("sc-folded", f); ls.set("sc-folded", f); }
  if (b.id === "sc-full") { document.fullscreenElement ? document.exitFullscreen?.() : root.requestFullscreen?.().catch(() => {}); }
  if (b.id === "sc-x") $("sc-close")?.click();
});
