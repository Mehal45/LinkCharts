// Opens LinkCharts in your saved theme from the very first frame (no flash of the default look).
// server.mjs puts this script into index.html at <!--LC_FIRST_PAINT-->, with the theme list cut out of
// src/themes.js and the theme saved on disk. If anything here fails, the page is served as it is.
export const HEAD = "<script>(() => { try {\n  const disk = __DISK__;\n  __THEMES__\n  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };\n  let id = null;\n  if (disk.any && disk.savedAt > +(get(\"bz:__savedAt\") || 0)) id = disk.theme;\n  else try { id = JSON.parse(get(\"bz:theme\")); } catch {}\n  const t = THEMES.find((x) => x.id === id) || THEMES.find((x) => x.id === \"studio\") || THEMES[0];\n  const root = document.documentElement;\n  for (const [k, v] of Object.entries(t.vars)) root.style.setProperty(k, v);\n  root.dataset.theme = t.id;\n  root.style.colorScheme = t.light || [\"daylight\", \"aesthetic\", \"paper\"].includes(t.id) ? \"light\" : \"dark\";\n  const cls = [t.bodyClass, t.id === \"studio-dark\" && \"theme-studio-dark\"].filter(Boolean);\n  const size = (k) => { try { return +JSON.parse(get(\"lc-ui-\" + k)) || 0; } catch { return 0; } };\n  for (const k of [\"right-w\", \"det-h\", \"bp-h\"]) if (size(k)) root.style.setProperty(\"--lc-\" + k, size(k) + \"px\");\n  window.__lcFirst = { cls, dark: t.id === \"studio-dark\", sized: !!size(\"det-h\") };\n} catch (e) { console.warn(\"first paint theme:\", e); } })();</script>";

export function themesCode(js) {
  const a = js.indexOf("const base = {"), b = js.indexOf("const byId =");
  if (a < 0 || b < a) throw new Error("themes.js looks different");
  const code = js.slice(a, b).replace("export const THEMES", "const THEMES");
  if (!code.includes("const THEMES = [") || code.includes("export ") || /<\/script|<!--/i.test(code)) throw new Error("themes.js looks different");
  return code;
}

export function firstPaint(html, themesJs, disk) {
  const items = (disk && disk.items) || {};
  let theme = null;
  try { theme = JSON.parse(items["bz:theme"] ?? "null"); } catch { theme = null; }
  if (!(typeof theme === "string" && /^[a-z0-9-]{1,40}$/.test(theme))) theme = null;
  const info = { savedAt: Number.isFinite(disk?.savedAt) ? disk.savedAt : 0, any: Object.keys(items).length > 0, theme };
  const head = HEAD.replace("__DISK__", JSON.stringify(info)).replace("__THEMES__", () => themesCode(themesJs));
  return html.replace("<!--LC_FIRST_PAINT-->", () => head);
}
