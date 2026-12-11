// Broker login, end to end against FAKE broker servers on this computer (no real broker, no real keys):
// save keys -> the login URL -> the broker's redirect to /api/<id>/callback -> token exchange -> connected.
// Also: secrets are never shown back, and Angel One's PIN + TOTP login.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const PORT = 5300 + Math.floor(Math.random() * 400);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lc-test-"));
process.env.LINKCHARTS_PORT = String(PORT);
process.env.LINKCHARTS_CALLBACK_PORT = String(PORT);  // the main server takes the redirect itself
process.env.LINKCHARTS_DATA = dataDir;

// a stand-in for Electron's safeStorage (the desktop app passes the real one): secrets must be saved sealed
globalThis.__lcSafeStorage = {
  encryptString: (v) => Buffer.from("SEALED:" + v).reverse(),
  decryptString: (b) => Buffer.from(b).reverse().toString().replace(/^SEALED:/, ""),
};
let fake, fakeUrl, seen = [];
let srv;
const B = await import("../brokers.mjs");

before(async () => {
  fake = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ url: req.url, body, headers: req.headers });
    const json = (o, code = 200) => res.writeHead(code, { "Content-Type": "application/json" }).end(JSON.stringify(o));
    if (req.url === "/session/token") {
      const f = new URLSearchParams(body);
      const want = crypto.createHash("sha256").update("kitekey" + f.get("request_token") + "kitesecret").digest("hex");
      if (f.get("checksum") !== want) return json({ status: "error", message: "bad checksum" }, 403);
      return json({ status: "success", data: { access_token: "kite-token-1", user_name: "Test User" } });
    }
    if (req.url === "/v2/login/authorization/token") {
      const f = new URLSearchParams(body);
      if (f.get("code") !== "abc123" || f.get("client_secret") !== "upxsecret" || f.get("grant_type") !== "authorization_code") return json({ status: "error", errors: [{ message: "bad code" }] }, 400);
      if (f.get("redirect_uri") !== `http://127.0.0.1:${PORT}/api/upstoxlive/callback`) return json({ status: "error", errors: [{ message: "redirect mismatch" }] }, 400);
      return json({ access_token: "upx-token-1", user_name: "Upstox Tester" });
    }
    if (req.url === "/rest/auth/angelbroking/user/v1/loginByPassword") {
      const b = JSON.parse(body);
      const ok = b.clientcode === "A1" && b.password === "1234" && b.totp === B.totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ") && req.headers["x-privatekey"] === "angelkey";
      return ok ? json({ status: true, data: { jwtToken: "jwt-1", feedToken: "feed-1", refreshToken: "r-1" } }) : json({ status: false, message: "bad login" }, 401);
    }
    json({ error: "not found" }, 404);
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}`;
  B.kite.host = fakeUrl; B.upstoxlive.host = fakeUrl; B.angel.host = fakeUrl;
  ({ server: srv } = await import("../server.mjs"));
  for (let i = 0; i < 50 && !srv.listening; i++) await new Promise((r) => setTimeout(r, 50));
});
after(() => { srv?.close(); fake?.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

const base = () => `http://127.0.0.1:${PORT}`;
const post = async (p, body) => { const r = await fetch(base() + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }); return { status: r.status, body: await r.json() }; };
const prov = async (id) => (await (await fetch(base() + "/api/providers")).json()).providers.find((p) => p.id === id);

test("Zerodha: keys -> login URL -> redirect with request_token -> connected", async () => {
  await post("/api/providers/kite", { apiKey: "kitekey", apiSecret: "kitesecret" });
  let p = await prov("kite");
  assert.equal(p.configured, false);
  assert.equal(p.login.keysSaved, true);
  assert.equal(p.login.redirect, `http://127.0.0.1:${PORT}/api/kite/callback`);
  assert.ok(!JSON.stringify(p).includes("kitesecret"), "the secret is never sent back to the page");
  const l = await post("/api/providers/kite/login");
  assert.match(l.body.url, /^https:\/\/kite\.zerodha\.com\/connect\/login\?v=3&api_key=kitekey/);
  const cb = await fetch(`${base()}/api/kite/callback?request_token=rt42&action=login&status=success`);
  assert.match(await cb.text(), /Connected to Zerodha/);
  p = await prov("kite");
  assert.equal(p.configured, true);
  assert.equal(p.login.user, "Test User");
  assert.ok(p.expiresAt > Date.now());
});

test("live candles from broker ticks (/api/stream) and order flow, with a fake feed", async () => {
  const t0 = Math.floor(Date.now() / 60000) * 60;
  B.kite.resolve = async () => ({ token: 738561 });
  B.kite.candles = async () => [{ time: t0 - 60, open: 100, high: 101, low: 99, close: 100.5, volume: 1000 }];
  let vol = 5000;
  B.kite.feed = (cfg, onTick, onState) => {
    const timers = [];
    onState("live");
    return {
      add(ids) { for (let i = 1; i <= 8; i++) timers.push(setTimeout(() => { vol += 10; onTick({ id: ids[0], ltp: 100 + i / 10, vol, bid: 100 + i / 10 - 0.05, ask: 100 + i / 10 + 0.05, tb: 10, ts: 10, d5b: 5, d5a: 5 }); }, i * 300)); },
      remove() {}, close() { timers.forEach(clearTimeout); },
    };
  };
  const chart = await (await fetch(`${base()}/api/chart?symbol=RELIANCE.NS&interval=1m`)).json();
  assert.equal(chart.source.id, "kite");
  assert.equal(chart.source.live, true);
  assert.equal(chart.source.stream, "/api/stream?symbol=RELIANCE.NS&interval=1m");
  const ac = new AbortController();
  const r = await fetch(base() + chart.source.stream, { signal: ac.signal });
  assert.match(r.headers.get("content-type"), /text\/event-stream/);
  const reader = r.body.getReader();
  let text = "";
  const until = Date.now() + 4000;
  while (Date.now() < until && (text.match(/^data:/gm) || []).length < 2) { const { value, done } = await reader.read(); if (done) break; text += Buffer.from(value).toString(); }
  ac.abort();
  const msgs = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)).k);
  assert.ok(msgs.length >= 2, text);
  const k = msgs.at(-1);
  assert.ok(k.c > 100 && k.h >= k.c && k.l <= k.o, JSON.stringify(k));
  const of = await (await fetch(`${base()}/api/orderflow/bars?symbol=RELIANCE.NS&after=0`)).json();
  assert.equal(of.ok, true, JSON.stringify(of));
  assert.match(of.source, /Zerodha/);
});

test("Zerodha: a cancelled login does not connect", async () => {
  await post("/api/providers/kite/logout");
  const cb = await fetch(`${base()}/api/kite/callback?status=cancelled`);
  assert.match(await cb.text(), /log in/i);
  assert.equal((await prov("kite")).configured, false);
});

test("Upstox: OAuth code with state -> token -> connected", async () => {
  await post("/api/providers/upstoxlive", { apiKey: "upxkey", apiSecret: "upxsecret" });
  const l = await post("/api/providers/upstoxlive/login");
  const u = new URL(l.body.url);
  assert.equal(u.origin + u.pathname, "https://api.upstox.com/v2/login/authorization/dialog");
  assert.equal(u.searchParams.get("client_id"), "upxkey");
  const state = u.searchParams.get("state");
  // a wrong state is refused
  const bad = await fetch(`${base()}/api/upstoxlive/callback?code=abc123&state=nope`);
  assert.match(await bad.text(), /expired/i);
  const cb = await fetch(`${base()}/api/upstoxlive/callback?code=abc123&state=${state}`);
  assert.match(await cb.text(), /Connected to Upstox/);
  assert.equal((await prov("upstoxlive")).configured, true);
});

test("Angel One: PIN + TOTP login, no browser", async () => {
  await post("/api/providers/angel", { apiKey: "angelkey", clientCode: "A1", pin: "1234", totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" });
  const l = await post("/api/providers/angel/login");
  assert.equal(l.status, 200, JSON.stringify(l.body));
  assert.equal(l.body.done, true);
  assert.equal((await prov("angel")).configured, true);
});

test("saved keys stay in the data folder only, secrets sealed", () => {
  const cfg = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
  for (const secret of ["kitesecret", "upxsecret", "kite-token-1", "upx-token-1", "1234", "GEZDGNBVGY3TQOJQ", "jwt-1"]) assert.ok(!cfg.includes(secret), `${secret} is not in plain text`);
  assert.match(cfg, /"enc:/);
  const c = JSON.parse(cfg).providers.kite;
  assert.equal(globalThis.__lcSafeStorage.decryptString(Buffer.from(c.apiSecret.slice(4), "base64")), "kitesecret");
  assert.ok(!fs.existsSync(path.join(process.cwd(), "data", "config.json")) || !fs.readFileSync(path.join(process.cwd(), "data", "config.json"), "utf8").includes("kitekey"));
});
