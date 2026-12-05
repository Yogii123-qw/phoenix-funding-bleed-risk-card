// Read-only client for the public Phoenix mainnet API.
// No auth, no wallet, no writes. Responses are shape-checked before
// use; a malformed payload throws instead of rendering bad numbers.

export const API_BASE = "https://perp-api.phoenix.trade";

export class ApiError extends Error {
  constructor(message, { status = null, retryAfterSec = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

function parseRetryAfter(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const when = Date.parse(headerValue);
  if (Number.isFinite(when)) return Math.max(0, Math.round((when - Date.now()) / 1000));
  return null;
}

export async function fetchJson(path, { timeoutMs = 12000, fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(API_BASE + path, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new ApiError("Phoenix API timed out. Check the connection and retry.");
    }
    throw new ApiError("Could not reach the Phoenix API. Check the connection and retry.");
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 429) {
    const retryAfterSec = parseRetryAfter(response.headers.get("retry-after"));
    throw new ApiError("Phoenix API rate limit reached.", { status: 429, retryAfterSec });
  }
  if (!response.ok) {
    throw new ApiError("Phoenix API returned HTTP " + response.status + ".", { status: response.status });
  }
  try {
    return await response.json();
  } catch {
    throw new ApiError("Phoenix API returned unreadable data.");
  }
}

function num(value) {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

// Keeps only active markets with the fields the card needs. A market
// missing risk parameters is dropped rather than guessed at.
export function parseMarkets(payload) {
  if (!Array.isArray(payload)) throw new ApiError("Market list has an unexpected shape.");
  const markets = [];
  for (const raw of payload) {
    if (!raw || raw.marketStatus !== "active" || typeof raw.symbol !== "string") continue;
    const maintenance = raw.riskFactors ? num(raw.riskFactors.maintenance) : null;
    const takerFee = num(raw.takerFee);
    const tiers = Array.isArray(raw.leverageTiers)
      ? raw.leverageTiers
          .map((t) => ({ maxLeverage: num(t.maxLeverage), maxSizeBaseLots: num(t.maxSizeBaseLots) }))
          .filter((t) => t.maxLeverage > 0 && t.maxSizeBaseLots > 0)
      : [];
    if (maintenance === null || takerFee === null || tiers.length === 0) continue;
    markets.push({
      symbol: raw.symbol,
      name: raw.metadata && typeof raw.metadata.name === "string" ? raw.metadata.name : raw.symbol,
      takerFee,
      maintenanceFactor: maintenance / 100,
      leverageTiers: tiers,
      baseLotsDecimals: num(raw.baseLotsDecimals) ?? 0,
      maxFundingRatePercentPerHour: num(raw.maxFundingRatePerIntervalPercentage),
      slot: raw.statsSnapshot ? num(raw.statsSnapshot.slot) : null,
    });
  }
  if (markets.length === 0) throw new ApiError("No active Phoenix markets were returned.");
  const priority = { SOL: 0, BTC: 1, ETH: 2 };
  markets.sort((a, b) => {
    const pa = priority[a.symbol] ?? 99;
    const pb = priority[b.symbol] ?? 99;
    return pa !== pb ? pa - pb : a.symbol.localeCompare(b.symbol);
  });
  return markets;
}

export function parseMarkPrice(payload) {
  const price = payload && payload.markPrice ? num(payload.markPrice.price) : null;
  if (price === null || price <= 0) throw new ApiError("Mark price has an unexpected shape.");
  return { price, slot: num(payload.slot) ?? num(payload.markPrice.slot) };
}

// Levels are returned best first (bids descending, asks ascending)
// with duplicate prices merged, so the slippage walk never depends
// on the API keeping that order for us.
function parseLevels(levels, descending) {
  if (!Array.isArray(levels)) return [];
  const byPrice = new Map();
  for (const level of levels) {
    if (!Array.isArray(level) || level.length < 2) continue;
    const price = num(level[0]);
    const size = num(level[1]);
    if (price > 0 && size > 0) byPrice.set(price, (byPrice.get(price) ?? 0) + size);
  }
  return [...byPrice.entries()].sort((a, b) => (descending ? b[0] - a[0] : a[0] - b[0]));
}

export function parseOrderbook(payload) {
  if (!payload || typeof payload !== "object") throw new ApiError("Order book has an unexpected shape.");
  const bids = parseLevels(payload.bids, true);
  const asks = parseLevels(payload.asks, false);
  if (bids.length === 0 && asks.length === 0) throw new ApiError("Order book is empty.");
  return { bids, asks, slot: num(payload.slot), mid: num(payload.mid) };
}

// Hourly settled funding rates, oldest first. The latest point is the
// last settled hour; its timestamp is kept so the UI can label age.
export function parseFundingRates(payload) {
  if (!payload || !Array.isArray(payload.rates) || payload.rates.length === 0) {
    throw new ApiError("Funding history has an unexpected shape.");
  }
  const points = [];
  for (const raw of payload.rates) {
    const timestamp = num(raw.timestamp);
    const ratePercent = num(raw.fundingRatePercentage);
    if (timestamp === null || ratePercent === null) continue;
    points.push({ timestamp, ratePercent });
  }
  if (points.length === 0) throw new ApiError("Funding history has no usable points.");
  points.sort((a, b) => a.timestamp - b.timestamp);
  return points;
}

export const fetchMarkets = (opts) => fetchJson("/v1/view/exchange/markets", opts).then(parseMarkets);
export const fetchMarkPrice = (symbol, opts) =>
  fetchJson("/v1/market/" + encodeURIComponent(symbol) + "/mark-price", opts).then(parseMarkPrice);
export const fetchOrderbook = (symbol, opts) =>
  fetchJson("/v1/view/orderbook/" + encodeURIComponent(symbol), opts).then(parseOrderbook);
export const fetchFundingRates = (symbol, opts) =>
  fetchJson("/v1/funding/" + encodeURIComponent(symbol) + "/rates", opts).then(parseFundingRates);
