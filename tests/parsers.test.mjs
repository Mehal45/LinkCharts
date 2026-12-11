// Unit tests: broker tick decoders, TOTP, protobuf reader and the order-flow collector.
// Run: npm test   (node --test, no extra packages)
import test from "node:test";
import assert from "node:assert/strict";
import { totp, pb, kiteParse, upstoxParse, dhanParse, angelParse, parseIndia, indexFuture } from "../brokers.mjs";
import { FlowSym } from "../orderflow.mjs";

test("TOTP matches RFC 6238 (SHA1, T=59 s and T=1111111109 s)", () => {
  const key = Buffer.from("12345678901234567890");
  assert.equal(totp(key, 59_000, 8), "94287082");
  assert.equal(totp(key, 1111111109_000, 8), "07081804");
  assert.equal(totp(key, 59_000), "287082");
  // base32 form of the same key
  assert.equal(totp("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59_000, 8), "94287082");
});

// ---- a tiny protobuf writer for the Upstox test ----
const varint = (n) => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
const key = (f, w) => varint((f << 3) | w);
const fV = (f, n) => Buffer.concat([key(f, 0), varint(n)]);
const fD = (f, x) => { const b = Buffer.alloc(8); b.writeDoubleLE(x); return Buffer.concat([key(f, 1), b]); };
const fB = (f, buf) => Buffer.concat([key(f, 2), varint(buf.length), buf]);
const msg = (...parts) => Buffer.concat(parts);

test("protobuf reader: varints, doubles, nested messages", () => {
  const m = pb(msg(fV(1, 300), fD(2, 1.5), fB(3, msg(fV(1, 7)))));
  assert.equal(m[1][0], 300);
  assert.equal(m[2][0].readDoubleLE(0), 1.5);
  assert.equal(pb(m[3][0])[1][0], 7);
});

test("Upstox v3 full feed -> tick", () => {
  const ltpc = msg(fD(1, 2512.4), fV(2, 1765440000000), fV(3, 25), fD(4, 2500));
  const quote = (bq, bp, aq, ap) => msg(fV(1, bq), fD(2, bp), fV(3, aq), fD(4, ap));
  const level = msg(fB(1, quote(100, 2512.3, 80, 2512.5)), fB(1, quote(50, 2512.2, 70, 2512.6)));
  const mff = msg(fB(1, ltpc), fB(2, level), fD(5, 2508.1), fV(6, 1234567), fD(9, 40000), fD(10, 55000));
  const feed = msg(fB(2, msg(fB(1, mff))));
  const entry = msg(fB(1, Buffer.from("NSE_EQ|INE002A01018")), fB(2, feed));
  const ticks = upstoxParse(msg(fV(1, 1), fB(2, entry), fV(3, 1765440000000)));
  assert.equal(ticks.length, 1);
  const t = ticks[0];
  assert.equal(t.id, "NSE_EQ|INE002A01018");
  assert.equal(t.ltp, 2512.4);
  assert.equal(t.vol, 1234567);
  assert.equal(t.bid, 2512.3); assert.equal(t.ask, 2512.5);
  assert.equal(t.d5b, 150); assert.equal(t.d5a, 150);
  assert.equal(t.tb, 40000); assert.equal(t.ts, 55000);
});

test("Kite full packet (184 bytes, big-endian, paise)", () => {
  const p = Buffer.alloc(184);
  p.writeUInt32BE(738561, 0);            // RELIANCE (segment 1 = NSE)
  p.writeInt32BE(251240, 4);             // ltp 2512.40
  p.writeInt32BE(10, 8);                 // ltq
  p.writeInt32BE(1234567, 16);           // volume
  p.writeInt32BE(40000, 20); p.writeInt32BE(55000, 24);
  for (let j = 0; j < 10; j++) { p.writeInt32BE(100 + j, 64 + j * 12); p.writeInt32BE(j < 5 ? 251230 - j * 10 : 251250 + (j - 5) * 10, 68 + j * 12); }
  const buf = Buffer.concat([Buffer.from([0, 1]), Buffer.from([0, 184]), p]);
  const [t] = kiteParse(buf);
  assert.equal(t.token, 738561);
  assert.equal(t.ltp, 2512.4);
  assert.equal(t.vol, 1234567);
  assert.equal(t.bid, 2512.3); assert.equal(t.ask, 2512.5);
  assert.equal(t.d5b, 100 + 101 + 102 + 103 + 104);
  assert.deepEqual(kiteParse(Buffer.from([0])), []);  // heartbeat
});

test("Kite index packet: price only", () => {
  const p = Buffer.alloc(32);
  p.writeUInt32BE(256265, 0);  // NIFTY 50, segment 9
  p.writeInt32BE(2601535, 4);
  const [t] = kiteParse(Buffer.concat([Buffer.from([0, 1, 0, 32]), p]));
  assert.equal(t.ltp, 26015.35);
  assert.equal(t.vol, undefined);
});

test("Dhan full packet (code 8, little-endian floats)", () => {
  const p = Buffer.alloc(162);
  p[0] = 8; p.writeInt16LE(162, 1); p[3] = 1; p.writeInt32LE(2885, 4);
  p.writeFloatLE(2512.5, 8); p.writeInt16LE(10, 12); p.writeInt32LE(1234567, 22); p.writeInt32LE(55000, 26); p.writeInt32LE(40000, 30);
  for (let j = 0; j < 5; j++) { const a = 62 + j * 20; p.writeInt32LE(100, a); p.writeInt32LE(80, a + 4); p.writeFloatLE(2512.25 - j * 0.25, a + 12); p.writeFloatLE(2512.75 + j * 0.25, a + 16); }
  const [t] = dhanParse(p);
  assert.equal(t.id, "NSE_EQ:2885");
  assert.equal(t.ltp, 2512.5);
  assert.equal(t.vol, 1234567);
  assert.equal(t.tb, 40000); assert.equal(t.ts, 55000);
  assert.equal(t.bid, 2512.25); assert.equal(t.ask, 2512.75);
  assert.equal(t.d5b, 500); assert.equal(t.d5a, 400);
});

test("Angel snap quote (mode 3, little-endian)", () => {
  const p = Buffer.alloc(379);
  p[0] = 3; p[1] = 1; p.write("2885", 2);
  p.writeBigInt64LE(251240n, 43); p.writeBigInt64LE(10n, 51); p.writeBigInt64LE(1234567n, 67);
  p.writeDoubleLE(40000, 75); p.writeDoubleLE(55000, 83);
  for (let j = 0; j < 10; j++) {
    const a = 147 + j * 20, buy = j < 5;
    p.writeInt16LE(buy ? 1 : 0, a); p.writeBigInt64LE(BigInt(100 + j), a + 2); p.writeBigInt64LE(BigInt(buy ? 251230 - j * 10 : 251250 + (j - 5) * 10), a + 10);
  }
  const [t] = angelParse(p);
  assert.equal(t.id, "1:2885");
  assert.equal(t.ltp, 2512.4);
  assert.equal(t.vol, 1234567);
  assert.equal(t.bid, 2512.3); assert.equal(t.ask, 2512.5);
});

test("symbols: stocks, indices, futures", () => {
  assert.deepEqual(parseIndia("RELIANCE.NS"), { kind: "eq", base: "RELIANCE", ex: "NSE" });
  assert.equal(parseIndia("NIFTY-FUT.NFO").kind, "fut");
  assert.equal(parseIndia("^NSEI").kind, "index");
  assert.equal(indexFuture("^NSEI"), "NIFTY-FUT.NFO");
  assert.equal(indexFuture("^BSESN"), "SENSEX-FUT.BFO");
  assert.equal(parseIndia("AAPL"), null);
});

test("order flow: quote rule, tick rule, big-trade bursts", () => {
  const f = new FlowSym("TEST", { off: 0, tick: 0.05 });
  const t0 = Math.floor(Date.now() / 1000 / 60) * 60;  // the start of a minute: every tick lands in one bucket
  let vol = 1000;
  const tick = (at, ltp, dv, bid, ask) => { vol += dv; f.onTick({ at, ltp, vol, bid, ask, tb: 1, ts: 1, d5b: 1, d5a: 1 }); };
  tick(t0, 100, 0, 99.95, 100.05);
  tick(t0 + 1, 100.05, 10, 99.95, 100.05);   // at the ask that stood before -> buy
  tick(t0 + 2, 99.95, 20, 99.95, 100.05);    // at the bid -> sell
  tick(t0 + 3, 100.0, 5, 99.95, 100.05);     // exactly the middle -> tick rule (up from 99.95) -> buy
  const bar = f.snapshot(0).bars.find((b) => b[0] === t0);
  assert.equal(bar[1], 15); assert.equal(bar[2], 20);
  // learn 40 small prints, then one big buy burst (two prints within 2 s)
  for (let i = 0; i < 40; i++) tick(t0 + 4 + i, 100.05, 5, 99.95, 100.05);
  tick(t0 + 50, 100.1, 300, 99.95, 100.05);
  tick(t0 + 51, 100.1, 200, 100.0, 100.1);
  tick(t0 + 60, 100.0, 5, 99.95, 100.05);   // a different side / later: closes the burst
  f.closeBurst(Date.now() / 1000 + 10);
  const big = f.bigtrades(0).trades;
  assert.ok(big.some((r) => r[2] === 500 && r[3] === 0), "a 500 buy burst is a big trade: " + JSON.stringify(big));
});

test("order flow: Binance trades with the exact side", () => {
  const f = new FlowSym("BIN", { off: 0, exact: true });
  const t = Math.floor(Date.now() / 60000) * 60000;
  f.onTrade(100, 2, false, t + 100);   // buyer is taker -> buy
  f.onTrade(100, 3, true, t + 200);    // buyer is maker -> sell
  const bar = f.snapshot(0).bars.at(-1);
  assert.equal(bar[1], 2); assert.equal(bar[2], 3);
  const lv = f.levels(0).at(-1);
  assert.deepEqual(lv[3], [[100, 2, 3]]);
});
