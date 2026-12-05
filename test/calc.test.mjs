import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fundingCost,
  marginRequired,
  clampLeverage,
  selectTier,
  liquidationEstimate,
  slippageWalk,
  takerFee,
  fundingNeedsRefresh,
  verdictLine,
  fundingChartSummary,
} from "../js/calc.js";

const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

// Funding: rate is a percent per hour. 0.01 percent of 10000 is 1.
test("funding long pays on positive rate", () => {
  const r = fundingCost({ notional: 10000, side: "long", ratePercentPerHour: 0.01 });
  assert.ok(close(r.perHour, 1));
  assert.ok(close(r.perDay, 24));
  assert.equal(r.payer, "long");
});

test("funding short receives on positive rate", () => {
  const r = fundingCost({ notional: 10000, side: "short", ratePercentPerHour: 0.01 });
  assert.ok(close(r.perHour, -1));
  assert.equal(r.payer, "long");
});

test("funding long receives on negative rate", () => {
  const r = fundingCost({ notional: 5000, side: "long", ratePercentPerHour: -0.02 });
  assert.ok(close(r.perHour, -1));
  assert.equal(r.payer, "short");
});

test("funding short pays on negative rate", () => {
  const r = fundingCost({ notional: 5000, side: "short", ratePercentPerHour: -0.02 });
  assert.ok(close(r.perHour, 1));
  assert.ok(close(r.perDay, 24));
});

test("funding zero rate costs nothing", () => {
  const r = fundingCost({ notional: 5000, side: "long", ratePercentPerHour: 0 });
  assert.equal(r.perHour, 0);
  assert.equal(r.payer, "none");
});

// Liquidation: entry 100, maintenance factor 0.5, tier max 25.
// k = 0.02. Long 5x: 100 * 0.8 / 0.98. Short 5x: 100 * 1.2 / 1.02.
test("liquidation long 5x", () => {
  const r = liquidationEstimate({ entry: 100, leverage: 5, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "long" });
  assert.ok(close(r.price, 80 / 0.98, 1e-9));
  assert.ok(r.distancePct < 0);
});

test("liquidation short 5x", () => {
  const r = liquidationEstimate({ entry: 100, leverage: 5, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "short" });
  assert.ok(close(r.price, 120 / 1.02, 1e-9));
  assert.ok(r.distancePct > 0);
});

test("liquidation long 1x reaches zero", () => {
  const r = liquidationEstimate({ entry: 100, leverage: 1, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "long" });
  assert.equal(r.price, 0);
  assert.ok(close(r.distancePct, -100));
});

test("liquidation short 1x", () => {
  const r = liquidationEstimate({ entry: 100, leverage: 1, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "short" });
  assert.ok(close(r.price, 200 / 1.02, 1e-9));
});

test("liquidation long 25x at tier max", () => {
  const r = liquidationEstimate({ entry: 100, leverage: 25, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "long" });
  assert.ok(close(r.price, 96 / 0.98, 1e-9));
});

test("liquidation short 25x at tier max", () => {
  const r = liquidationEstimate({ entry: 100, leverage: 25, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "short" });
  assert.ok(close(r.price, 104 / 1.02, 1e-9));
});

// Slippage walk.
test("slippage empty book reports full shortfall", () => {
  const r = slippageWalk({ levels: [], qtyBase: 10, mark: 100, side: "long" });
  assert.equal(r.filledQty, 0);
  assert.equal(r.shortfallQty, 10);
  assert.equal(r.vwap, null);
  assert.equal(r.fullyFilled, false);
});

test("slippage partial fill reports shortfall and filled VWAP", () => {
  const r = slippageWalk({ levels: [[101, 4]], qtyBase: 10, mark: 100, side: "long" });
  assert.equal(r.filledQty, 4);
  assert.equal(r.shortfallQty, 6);
  assert.ok(close(r.vwap, 101));
  assert.ok(close(r.slippagePct, 1));
});

test("slippage exact fill across levels", () => {
  const r = slippageWalk({ levels: [[100, 5], [102, 5]], qtyBase: 10, mark: 100, side: "long" });
  assert.equal(r.fullyFilled, true);
  assert.ok(close(r.vwap, 101));
  assert.ok(close(r.slippagePct, 1));
  assert.equal(r.levelsUsed, 2);
});

test("slippage short side signs cost positive below mark", () => {
  const r = slippageWalk({ levels: [[99, 5], [98, 5]], qtyBase: 10, mark: 100, side: "short" });
  assert.ok(close(r.vwap, 98.5));
  assert.ok(close(r.slippagePct, 1.5));
});

test("slippage size beyond depth never extrapolates", () => {
  const r = slippageWalk({ levels: [[100, 3], [110, 2]], qtyBase: 100, mark: 100, side: "long" });
  assert.equal(r.filledQty, 5);
  assert.equal(r.depthQty, 5);
  assert.ok(close(r.vwap, 104));
});

// Leverage clamp and tier selection.
test("clamp leverage above tier max", () => {
  const r = clampLeverage(50, 25);
  assert.equal(r.leverage, 25);
  assert.equal(r.clamped, true);
});

test("clamp leverage inside range is untouched", () => {
  const r = clampLeverage(5, 25);
  assert.equal(r.leverage, 5);
  assert.equal(r.clamped, false);
});

test("select tier by size in base lots", () => {
  const tiers = [
    { maxLeverage: 25, maxSizeBaseLots: 100000 },
    { maxLeverage: 1, maxSizeBaseLots: 100001 },
  ];
  // 500 base units at 2 decimals is 50000 lots, inside tier one.
  assert.equal(selectTier(tiers, 500, 2).maxLeverage, 25);
  // 2000 base units is 200000 lots, beyond every cap.
  const over = selectTier(tiers, 2000, 2);
  assert.equal(over.maxLeverage, 1);
  assert.equal(over.overCap, true);
});

// Margin and fee.
test("margin and taker fee", () => {
  assert.ok(close(marginRequired(10000, 5), 2000));
  assert.ok(close(takerFee(10000, 0.00035), 3.5));
});

// Invalid input rejection.
test("zero and negative inputs are rejected", () => {
  assert.throws(() => fundingCost({ notional: 0, side: "long", ratePercentPerHour: 0.01 }), RangeError);
  assert.throws(() => fundingCost({ notional: -5, side: "long", ratePercentPerHour: 0.01 }), RangeError);
  assert.throws(() => fundingCost({ notional: 100, side: "flat", ratePercentPerHour: 0.01 }), RangeError);
  assert.throws(
    () => liquidationEstimate({ entry: 0, leverage: 5, tierMaxLeverage: 25, maintenanceFactor: 0.5, side: "long" }),
    RangeError,
  );
  assert.throws(() => slippageWalk({ levels: [], qtyBase: 0, mark: 100, side: "long" }), RangeError);
  assert.throws(() => clampLeverage(0, 25), RangeError);
  assert.throws(() => takerFee(100, -0.1), RangeError);
});

// Funding freshness: a minute-old fetch or a passed settlement
// boundary both force a refresh on the regular poll.
test("funding refresh when fetch is a minute old", () => {
  assert.equal(fundingNeedsRefresh({ nowMs: 120000, lastFetchedAtMs: 1000, latestSettledSec: 100 }), true);
  assert.equal(fundingNeedsRefresh({ nowMs: 30000, lastFetchedAtMs: 1000, latestSettledSec: 100 }), false);
  assert.equal(fundingNeedsRefresh({ nowMs: 30000, lastFetchedAtMs: null, latestSettledSec: null }), true);
});

test("funding refresh when next settlement has passed", () => {
  const settled = 1000000;
  assert.equal(
    fundingNeedsRefresh({ nowMs: (settled + 3600) * 1000, lastFetchedAtMs: (settled + 3590) * 1000, latestSettledSec: settled }),
    true,
  );
});

test("verdict line repeats headline numbers without a safety claim", () => {
  const line = verdictLine({ fundingPerHour: 1.2, liqDistancePct: -18.5, slippagePct: 0.04, fullyFilled: true });
  assert.match(line, /pay funding/);
  assert.match(line, /18\.50% away/);
  assert.match(line, /0\.040% vs mark/);
  assert.doesNotMatch(line, /safe|green|low risk/i);
  const short = verdictLine({ fundingPerHour: -1, liqDistancePct: 20, slippagePct: null, fullyFilled: false });
  assert.match(short, /receive funding/);
  assert.match(short, /no visible book depth/);
});

test("funding chart summary carries scale and sign meaning", () => {
  const s = fundingChartSummary([
    { timestamp: 1, ratePercent: -0.002 },
    { timestamp: 2, ratePercent: 0.001 },
  ]);
  assert.match(s, /tallest bar is 0\.002000% per hour/);
  assert.match(s, /zero is the bottom line/);
  assert.match(s, /shorts paid longs/);
});
