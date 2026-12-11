// "Connect a broker": real-time Indian data from your own broker account, step by step.
// Pick a broker -> make an API app on the broker's site (links + the exact redirect URL to paste) -> save the keys
// -> Log in (the broker's page opens in your browser and comes back to LinkCharts by itself) -> connected.
// Shown once on the first start (Skip keeps the free data), from the 🔌 button any time, and by itself when the
// day's login has run out. Keys stay on this computer; see server.mjs / brokers.mjs.
import { api, esc, modal, toast, bus, store } from "./util.js";

const ORDER = ["kite", "upstoxlive", "dhan", "angel"];
let open = null;  // the dialog that is showing

async function brokers() {
  const data = await api("/api/providers");
  return ORDER.map((id) => data.providers.find((p) => p.id === id)).filter(Boolean);
}
const t12 = (ms) => new Date(ms).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", hour12: true });

export async function openConnect({ id = null, reason = "" } = {}) {
  if (open) open.close();
  const m = modal("🔌 Connect a broker", `<div class="bk-body muted">Loading…</div>`, { wide: true });
  open = m;
  const close = m.close;
  m.close = () => { close(); if (open === m) open = null; };
  m.el.closest(".modal-bg")?.querySelector("[data-close]")?.addEventListener("click", () => { if (open === m) open = null; });
  const body = m.el.querySelector(".bk-body");
  let poll = null;
  const stopPoll = () => { clearInterval(poll); poll = null; };

  const list = async () => {
    stopPoll();
    const bs = await brokers();
    body.className = "bk-body";
    body.innerHTML = `
      ${reason ? `<p class="bk-reason">${esc(reason)}</p>` : ""}
      <p class="muted">Crypto, gold and silver (Binance) are real-time and free with no account. For <b>live Indian prices</b>
      (NSE, BSE, F&amp;O, MCX) with order flow, connect your own broker account. Your keys stay on this computer and are only sent to that broker.</p>
      <div class="bk-grid">${bs.map((b) => `<button class="bk-card ${b.configured ? "on" : ""}" data-pick="${b.id}">
        <b>${esc(b.short)}</b>${b.beta ? `<span class="pill warn" title="Built from the broker's documentation; not yet tested with a live account">beta</span>` : ""}
        <span class="small ${b.configured ? "up" : "muted"}">${b.configured ? `✓ Connected${b.login?.user ? ` · ${esc(b.login.user)}` : ""}` : b.login?.keysSaved ? "Log in needed today" : "Not set up"}</span>
        <span class="small muted">${esc(b.price)}</span></button>`).join("")}</div>
      <div class="row-end"><button data-skip>${bs.some((b) => b.configured) ? "Close" : "Skip: use the free data"}</button></div>`;
    body.querySelector("[data-skip]").onclick = () => { store.set("broker-seen", true); m.close(); };
    body.querySelectorAll("[data-pick]").forEach((b) => (b.onclick = () => detail(b.dataset.pick)));
  };

  const detail = async (bid) => {
    stopPoll();
    const b = (await brokers()).find((x) => x.id === bid);
    if (!b) return list();
    const step = (i, [text, link]) => `<li>${esc(text)}${link ? ` <a href="${esc(link)}" target="_blank" rel="noopener">${esc(link.replace(/^https:\/\//, ""))} ↗</a>` : ""}</li>`;
    const exp = b.configured && b.expiresAt ? `Logged in${b.login?.user ? ` as ${esc(b.login.user)}` : ""}, until ${esc(t12(b.expiresAt))}.` : "";
    body.innerHTML = `
      <button class="bk-back" data-back>← All brokers</button>
      <h3 style="margin:6px 0">${esc(b.name)} ${b.beta ? `<span class="pill warn">beta</span>` : ""} ${b.configured ? `<span class="pill ok">Connected</span>` : ""}</h3>
      <p class="muted small">${esc(b.note)}</p>
      <p class="small"><b>Cost:</b> ${esc(b.price)}</p>
      <ol class="bk-steps">${(b.guide || []).map((g, i) => step(i, g)).join("")}</ol>
      ${b.login?.redirect ? `<div class="bk-redirect"><span class="small">Redirect URL</span><code>${esc(b.login.redirect)}</code><button type="button" data-copy="${esc(b.login.redirect)}">Copy</button></div>` : ""}
      <form class="bk-form">${b.fields.map((f) => `<label class="field"><span>${esc(f.label)}</span>
        <input name="${f.key}" ${f.secret ? 'type="password" autocomplete="off"' : 'autocomplete="off"'} placeholder="${esc(f.placeholder || "")}" value="${esc(f.value)}" /></label>`).join("")}
        <div class="row-end"><span class="bk-msg small">${exp}</span>
          ${b.login?.keysSaved || b.configured ? `<button type="button" data-remove class="danger">Remove</button>` : ""}
          <button type="submit">Save</button>
          ${b.login ? `<button type="button" data-login class="primary" ${b.login.keysSaved ? "" : "disabled"}>${esc(b.configured ? "Log in again" : b.login.label)}</button>` : ""}
        </div></form>`;
    const msg = body.querySelector(".bk-msg");
    const say = (t, cls = "muted") => { msg.textContent = t; msg.className = `bk-msg small ${cls}`; };
    body.querySelector("[data-back]").onclick = list;
    body.querySelector("[data-copy]")?.addEventListener("click", (e) => {
      navigator.clipboard?.writeText(e.target.dataset.copy).then(() => toast("Redirect URL copied", "ok"), () => toast("Select it and copy it by hand"));
    });
    const form = body.querySelector(".bk-form");
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`/api/providers/${bid}`, { body: Object.fromEntries(new FormData(form)) });
        toast("Saved on this computer", "ok");
        bus.emit("sources-changed");
        await detail(bid);
        const nb = (await brokers()).find((x) => x.id === bid);
        if (nb?.configured) { connected(nb); return; }
        if (nb?.login?.keysSaved) body.querySelector(".bk-msg").textContent = "Now press " + (nb.login.label || "Log in") + ".";
      } catch (err) { say(err.message, "down"); }
    };
    body.querySelector("[data-remove]")?.addEventListener("click", async () => {
      await api(`/api/providers/${bid}`, { method: "DELETE" });
      bus.emit("sources-changed");
      toast("Removed from this computer");
      detail(bid);
    });
    body.querySelector("[data-login]")?.addEventListener("click", async () => {
      say("Opening the login…");
      try {
        const r = await api(`/api/providers/${bid}/login`, {});
        if (r.done) { const nb = (await brokers()).find((x) => x.id === bid); bus.emit("sources-changed"); return connected(nb); }
        window.open(r.url, "_blank", "noopener");
        say("Log in on the page that opened in your browser. This updates by itself when you're done.");
        const started = Date.now();
        poll = setInterval(async () => {
          if (!body.isConnected || Date.now() - started > 10 * 60e3) return stopPoll();
          const nb = (await brokers().catch(() => [])).find((x) => x.id === bid);
          if (nb?.configured) { stopPoll(); bus.emit("sources-changed"); connected(nb); }
        }, 2000);
      } catch (err) { say(err.message, "down"); }
    });
  };

  const connected = (b) => {
    store.set("broker-seen", true);
    body.innerHTML = `<div class="bk-done"><div style="font-size:40px">✓</div><h3>Connected to ${esc(b.short)}</h3>
      <p class="muted">${b.login?.user ? `Logged in as ${esc(b.login.user)}. ` : ""}Indian charts now use ${esc(b.short)}'s live data${b.expiresAt ? `, until ${esc(t12(b.expiresAt))}` : ""}.
      Try RELIANCE.NS or NIFTY-FUT.NFO, and add the Order flow indicator.</p>
      <div class="row-end"><button data-back>All brokers</button><button class="primary" data-ok>Done</button></div></div>`;
    body.querySelector("[data-ok]").onclick = m.close;
    body.querySelector("[data-back]").onclick = list;
  };

  try { if (id) await detail(id); else await list(); } catch (err) { body.textContent = err.message; }
  return m;
}

/** on start: the first time, offer the broker screen; later, open the login of a broker whose day has ended */
export async function brokerStartup({ firstRun }) {
  let bs;
  try { bs = await brokers(); } catch { return; }
  const expired = bs.find((b) => !b.configured && b.login?.keysSaved && !b.login.direct);
  if (expired) {
    openConnect({ id: expired.id, reason: `Your ${expired.short} login has ended for the day. Press "${expired.login.label}" to keep live Indian data.` });
    return;
  }
  if (firstRun && !store.get("broker-seen", false) && !bs.some((b) => b.configured || b.login?.keysSaved)) openConnect();
}
