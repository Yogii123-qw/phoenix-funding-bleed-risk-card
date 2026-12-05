// Pure risk math for the Phoenix Funding Bleed Risk Card.
// No DOM, no fetch. Every function validates its inputs and throws
// RangeError on values it cannot defend, so the UI never renders a
// number built on invalid input.

function requireFinite(name, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(name + " must be a finite number");
  }
  return value;
}

function requirePositive(name, value) {
  requireFinite(name, value);
  if (value <= 0) throw new RangeError(name + " must be greater than zero");
  return value;
}

function requireSide(side) {
  if (side !== "long" && side !== "short") {
    throw new RangeError("side must be long or short");
  }
  return side;
}

// Funding settles hourly on Phoenix. The rates endpoint reports the
// settled hourly rate as a percent, for example 0.001192 means
// 0.001192 percent per hour. A positive rate means longs pay shorts.
// The returned cost is signed: positive means the position pays,
// negative means the position receives. The daily figure is the
// hourly figure times 24, an extrapolation of the last settled rate,
// not a prediction.
export function fundingCost({ notional, side, ratePercentPerHour }) {
  requirePositive("notional", notional);
  requireSide(side);
  requireFinite("ratePercentPerHour", ratePercentPerHour);
  const rateFraction = ratePercentPerHour / 100;
  const longCostPerHour = notional * rateFraction;
  const perHour = side === "long" ? longCostPerHour : -longCostPerHour;
  return {
    perHour,
    perDay: perHour * 24,
    ratePercentPerHour,
    payer: ratePercentPerHour > 0 ? "long" : ratePercentPerHour < 0 ? "short" : "none",
  };
}

export function marginRequired(notional, leverage) {
  requirePositive("notional", notional);
  requirePositive("leverage", leverage);
  return notional / leverage;
}

// Leverage is clamped to the market tier maximum. The clamp is
// reported so the UI can say so instead of silently changing input.
export function clampLeverage(requested, maxLeverage) {
  requirePositive("leverage", requested);
  requirePositive("maxLeverage", maxLeverage);
  const leverage = Math.min(Math.max(requested, 1), maxLeverage);
  return { leverage, clamped: leverage !== requested };
}

// Phoenix selects the leverage tier from position size in base lots.
// Tiers arrive ordered by size. Returns the first tier whose size cap
// covers the position, or the last tier with overCap set when the
// position exceeds every published cap.
export function selectTier(tiers, qtyBase, baseLotsDecimals) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new RangeError("leverage tiers are missing");
  }
  requirePositive("qtyBase", qtyBase);
  requireFinite("baseLotsDecimals", baseLotsDecimals);
  const qtyLots = qtyBase * 10 ** baseLotsDecimals;
  for (const tier of tiers) {
    requirePositive("tier.maxLeverage", tier.maxLeverage);
    requirePositive("tier.maxSizeBaseLots", tier.maxSizeBaseLots);
    if (qtyLots <= tier.maxSizeBaseLots) {
      return { maxLeverage: tier.maxLeverage, overCap: false };
    }
  }
  const last = tiers[tiers.length - 1];
  return { maxLeverage: last.maxLeverage, overCap: true };
}

// Isolated single-position liquidation estimate from the Phoenix
// margin math documentation. Phoenix solves for the mark price P
// where collateral plus unrealized PnL equals the maintenance
// requirement f * |q| * P / L, with f the maintenance risk factor
// (0.5 when the API reports 50) and L the active leverage tier.
// Entry is taken as the current mark E and collateral as
// notional / leverage, which reduces the equation to the closed
// forms below. A real cross-margin account differs: other positions,
// unsettled funding, and resting orders all move the threshold.
export function liquidationEstimate({ entry, leverage, tierMaxLeverage, maintenanceFactor, side }) {
  requirePositive("entry", entry);
  requirePositive("leverage", leverage);
  requirePositive("tierMaxLeverage", tierMaxLeverage);
  requireFinite("maintenanceFactor", maintenanceFactor);
  if (maintenanceFactor < 0 || maintenanceFactor >= 1) {
    throw new RangeError("maintenanceFactor must be in [0, 1)");
  }
  requireSide(side);
  const k = maintenanceFactor / tierMaxLeverage;
  let price;
  if (side === "long") {
    price = (entry * (1 - 1 / leverage)) / (1 - k);
  } else {
    price = (entry * (1 + 1 / leverage)) / (1 + k);
  }
  if (!Number.isFinite(price) || price < 0) {
    throw new RangeError("liquidation price is not computable for these inputs");
  }
  return {
    price,
    distancePct: ((price - entry) / entry) * 100,
  };
}

// Walks one side of the live order book for a target base quantity.
// Levels are [price, size] pairs in book order, best first. The walk
// never extrapolates past visible depth: a shortfall is reported
// with the filled quantity and the VWAP of the filled part only.
// Slippage is signed as a cost: positive means worse than mark.
export function slippageWalk({ levels, qtyBase, mark, side }) {
  requirePositive("qtyBase", qtyBase);
  requirePositive("mark", mark);
  requireSide(side);
  if (!Array.isArray(levels)) throw new RangeError("order book levels are missing");
  let remaining = qtyBase;
  let filledQty = 0;
  let filledNotional = 0;
  let depthQty = 0;
  let levelsUsed = 0;
  for (const level of levels) {
    if (!Array.isArray(level) || level.length < 2) continue;
    const [price, size] = level;
    if (!Number.isFinite(price) || !Number.isFinite(size) || price <= 0 || size <= 0) continue;
    depthQty += size;
    if (remaining > 0) {
      const take = Math.min(remaining, size);
      filledQty += take;
      filledNotional += take * price;
      remaining -= take;
      levelsUsed += 1;
    }
  }
  const vwap = filledQty > 0 ? filledNotional / filledQty : null;
  const slippagePct =
    vwap === null ? null : side === "long" ? ((vwap - mark) / mark) * 100 : ((mark - vwap) / mark) * 100;
  return {
    filledQty,
    shortfallQty: Math.max(0, qtyBase - filledQty),
    fullyFilled: filledQty >= qtyBase - 1e-12,
    vwap,
    slippagePct,
    depthQty,
    levelsUsed,
  };
}

export function takerFee(notional, feeRate) {
  requirePositive("notional", notional);
  requireFinite("feeRate", feeRate);
  if (feeRate < 0) throw new RangeError("feeRate must not be negative");
  return notional * feeRate;
}
