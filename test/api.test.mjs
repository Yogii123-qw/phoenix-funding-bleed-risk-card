import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMarkets, parseMarkPrice, parseOrderbook, parseFundingRates, ApiError } from "../js/api.js";

const market = (symbol, extra = {}) => ({
  symbol,
  marketStatus: "active",
  takerFee: 0.00035,
  baseLotsDecimals: 2,
  maxFundingRatePerIntervalPercentage: 0.24,
  riskFactors: { maintenance: 50 },
  leverageTiers: [{ maxLeverage: 25, maxSizeBaseLots: 100000 }],
  metadata: { name: symbol + " name" },
  statsSnapshot: { slot: 123 },
  ...extra,
});

test("parseMarkets keeps active markets, SOL first", () => {
  const out = parseMarkets([market("ETH"), market("SOL"), market("BTC")]);
  assert.deepEqual(out.map((m) => m.symbol), ["SOL", "BTC", "ETH"]);
  assert.equal(out[0].maintenanceFactor, 0.5);
});

test("parseMarkets drops inactive and incomplete markets", () => {
  const out = parseMarkets([
    market("SOL"),
    market("OLD", { marketStatus: "inactive" }),
    market("BAD", { riskFactors: {} }),
  ]);
  assert.deepEqual(out.map((m) => m.symbol), ["SOL"]);
});

test("parseMarkets rejects non-array payload", () => {
  assert.throws(() => parseMarkets({}), ApiError);
});

test("parseMarkPrice reads price and slot", () => {
  const out = parseMarkPrice({ slot: 99, markPrice: { price: 67.15, slot: 98 } });
  assert.equal(out.price, 67.15);
  assert.equal(out.slot, 99);
});

test("parseMarkPrice rejects missing price", () => {
  assert.throws(() => parseMarkPrice({ slot: 1 }), ApiError);
});

test("parseOrderbook filters bad levels", () => {
  const out = parseOrderbook({ slot: 7, bids: [[10, 2], [0, 5], ["x", 1]], asks: [[11, 3]] });
  assert.deepEqual(out.bids, [[10, 2]]);
  assert.deepEqual(out.asks, [[11, 3]]);
  assert.equal(out.slot, 7);
});

test("parseOrderbook rejects empty book", () => {
  assert.throws(() => parseOrderbook({ bids: [], asks: [] }), ApiError);
});

test("parseFundingRates sorts and parses string percents", () => {
  const out = parseFundingRates({
    rates: [
      { timestamp: 200, fundingRatePercentage: "0.001192" },
      { timestamp: 100, fundingRatePercentage: "-0.002" },
    ],
  });
  assert.equal(out[0].timestamp, 100);
  assert.equal(out[1].ratePercent, 0.001192);
});

test("parseFundingRates rejects empty payload", () => {
  assert.throws(() => parseFundingRates({ rates: [] }), ApiError);
});

test("parseOrderbook sorts best first and merges duplicate prices", () => {
  const out = parseOrderbook({
    slot: 9,
    bids: [[10, 1], [12, 2], [10, 3], [11, 1]],
    asks: [[15, 1], [13, 2], [13, 1], [14, 1]],
  });
  assert.deepEqual(out.bids, [[12, 2], [11, 1], [10, 4]]);
  assert.deepEqual(out.asks, [[13, 3], [14, 1], [15, 1]]);
});
