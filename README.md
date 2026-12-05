# Phoenix Funding Bleed Risk Card

A read-only risk terminal for Phoenix perpetuals on Solana. Enter a market, a side, a position size in USDC, and a leverage. The card answers three questions from live public mainnet data: what the position pays or receives in funding each hour, how far the mark price can move before the liquidation estimate, and what slippage entering against the visible order book would cost right now.

It is built for a trader sizing a Phoenix position on Solana before opening it, when the entry screen shows leverage and size but not the hourly cost of holding the position.

Phoenix markets live on Solana mainnet. The card reads public mainnet data with Solana slot stamps and hourly funding settlements, and it writes nothing to the chain. That is the reason it belongs on Solana: the venue, the data, and the funding clock are Solana-native.

No wallet is connected and no trade can be placed. The page reads the public Phoenix API from the browser and does the math locally.

## Run it

The app is plain HTML, CSS, and JavaScript modules with zero runtime dependencies and no build step. Serve the folder with any static file server:

```sh
python3 -m http.server 8000
```

Then open `http://localhost:8000`. Opening `index.html` as a file will not work, because browsers block ES modules on the file protocol.

Run the tests with the Node.js built-in test runner, Node 20 or newer:

```sh
node --test
```

## How the numbers are computed

Funding settles hourly on Phoenix. The card reads the last settled hourly rate for the market, reported by the API as a percent per hour, and multiplies it by the notional. A positive rate means longs pay shorts. The daily figure repeats the last settled rate 24 times and is labeled as an extrapolation, not a prediction. The last 24 settled hours are charted so a single quiet or violent hour is visible in context.

The liquidation figure is an isolated single-position estimate from the Phoenix margin math documentation. Phoenix solves for the mark price where collateral plus unrealized PnL equals the maintenance requirement, which is the maintenance risk factor times the position notional at that price divided by the active leverage tier maximum. Entry is taken as the current mark and collateral as notional divided by leverage. A real cross-margin account differs, because other positions, unsettled funding, and resting orders move the threshold. The card says so next to the number.

Slippage is a walk of the visible order book. Asks are walked for a long, bids for a short, until the position quantity is filled. The result is the volume-weighted average price against the mark. When visible depth is not enough, the card reports the filled quantity and the shortfall. It never extrapolates past the book.

Leverage is clamped to the maximum of the leverage tier that matches the position size, and the clamp is announced in the interface. The taker fee shown is the market base rate for a one-way entry.

## Data and freshness

All data comes from the public Phoenix mainnet API at `perp-api.phoenix.trade`: the market list with risk factors and leverage tiers, mark price with slot, the order book with slot, and hourly settled funding rates. The header shows the age of the last successful read and the Solana slot. Mark price and order book refresh every 15 seconds while the tab is visible. Funding refreshes on the same poll when the last funding fetch is a minute old or the next hourly settlement time has passed, so an old settled rate is never presented as live. A 429 response is honored with its Retry-After delay. When a refresh fails, the last successful numbers stay on screen with a visible delay notice. Nothing is cached silently and no number is invented.

Share links encode market, side, notional, and leverage in the URL query, so a shared link restores the exact card against fresh data.

## Limits

This is a planning estimate, not financial advice and not an execution simulator. It does not model liquidation fees, auto-deleveraging, funding that accrues before liquidation, or price impact beyond the visible book. Funding rates change every hour. The order book is a snapshot that can move before any real order fills.

## License

MIT. See the LICENSE file.
