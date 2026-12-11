# Changelog

## 1.5.0 (11 Dec 2026)

### Free real-time data
- **Binance USDT perpetuals:** gold `XAUUSD` and silver `XAGUSD` (Binance's XAUUSDT / XAGUSDT perpetuals) and any perpetual as `PAIR.P` (e.g. `SOLUSDT.P`), live over WebSocket, no account.
- Binance spot crypto now carries each candle's taker-buy volume, so buy/sell splits on crypto are exact.
- The source badge says **● LIVE** or **Delayed** on every chart.
- Upstox's free public history now also serves the nearest futures (`NIFTY-FUT.NFO`, `SENSEX-FUT.BFO`, `CRUDEOIL-FUT.MCX` …).

### Indian brokers (live data from your own account)
- New **🔌 Connect a broker** screen: Zerodha Kite Connect, Upstox, Dhan and Angel One SmartAPI, with the exact links, the redirect URL to copy, and a one-click daily login. It opens on the first start (Skip keeps the free data) and by itself when a login has run out.
- Live NSE / BSE / F&O / MCX ticks become live candles on the chart and feed the order-flow tools.
- Angel One logs in by itself each day (PIN + a TOTP code made on your computer).
- Keys and tokens stay on your computer; in the desktop app secrets are encrypted with the system keychain (Electron safeStorage).
- Upstox, Dhan and Angel One are **beta** (built from their documentation, not yet tried with a live account).

### Order flow and volume tools
- **Order flow** pane: live buy/sell volume per candle, cumulative delta, order-book imbalance, spread and liquidity.
- **Big trades:** bubbles for large prints (adaptive size level, merged bursts, overlap hiding) and **absorption arrows**; a "candle score" mode; volume-dimmed candles.
- **Volume profile** (visible range) in two tones (buy / sell) with a POC pill; **Volume profile box** drawing tool; impulse profile with low-volume-node lines; **previous day levels**; **balance breakout**.
- **⚡ Level alerts:** a level (line, box, profile) plus a big trade or absorption there; optional phone push to a URL you choose (ntfy or any webhook), rate-limited.
- Exact aggressor side from Binance trades; bid/ask (quote) + tick rule estimate for broker ticks. Today's data is kept in the data folder.

### Chart
- **Eye buttons:** hide / show each indicator, or all of them at once; hidden panes fold away.
- **Clock and candle countdown** in the corner of every chart.
- Panes follow the main chart's crosshair; the Order flow pane is taller.

### Apps
- **macOS app**: `.dmg` for Apple Silicon (arm64) and Intel (x64), ad-hoc signed (right-click → Open the first time; see the README).
- Windows installs from 1.2 on keep updating themselves; the Mac app shows new versions and opens the download.
- `npm test`: tests for the broker decoders, TOTP, order-flow maths and the broker logins (against fake local servers).
- Needs Node.js 22+ when run from source (built-in WebSocket); still no dependencies to install.

## 1.4.0 (3 Dec 2026)
- Studio Dark theme, smoother charts, measure tool, better screener.

## 1.3.0
- New Studio look; Log in with Zerodha.

## 1.2.0 – 1.2.1
- LinkCharts updates itself; Log in with Zerodha (no more pasting an access token).

## 1.1.0
- Windows app with an installer.
