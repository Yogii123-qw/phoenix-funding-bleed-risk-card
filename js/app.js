import { fetchMarkets, fetchMarkPrice, fetchOrderbook, fetchFundingRates, ApiError } from "./api.js";
import { fundingCost, marginRequired, clampLeverage, selectTier, liquidationEstimate, slippageWalk, takerFee, fundingNeedsRefresh, verdictLine, fundingChartSummary } from "./calc.js";

const $ = (id) => document.getElementById(id);
const els = {
  market: $("market"),
  sideLong: $("side-long"),
  sideShort: $("side-short"),
  notional: $("notional"),
  notionalError: $("notional-error"),
  leverage: $("leverage"),
  leverageOut: $("leverage-out"),
  leverageNote: $("leverage-note"),
  shareBtn: $("share-btn"),
  shareNote: $("share-note"),
  errorBox: $("error-box"),
  errorText: $("error-text"),
  retryBtn: $("retry-btn"),
  freshness: $("freshness"),
  cardMeta: $("card-meta"),
  positionLine: $("position-line"),
  verdict: $("verdict"),
  statMark: $("stat-mark"),
  statMargin: $("stat-margin"),
  statQty: $("stat-qty"),
  statFee: $("stat-fee"),
  fundingHour: $("funding-hour"),
  fundingDay: $("funding-day"),
  fundingNote: $("funding-note"),
  fundingHistory: $("funding-history"),
  fundingRange: $("funding-range"),
  liqPrice: $("liq-price"),
  liqDistance: $("liq-distance"),
  liqFill: $("liq-fill"),
  slipPct: $("slip-pct"),
  slipDetail: $("slip-detail"),
  slipNote: $("slip-note"),
  book: $("book"),
  themeToggle: $("theme-toggle"),
};

const POLL_MS = 15000;
const STALE_MS = 45000;

const state = {
  markets: [],
  market: null,
  side: "long",
  notional: 10000,
  leverage: 5,
  mark: null,
  book: null,
  funding: null,
  fetchedAt: null,
  slot: null,
  pollTimer: null,
  backoffUntil: 0,
  loading: false,
  queuedRefresh: false,
  fundingFetchedAt: null,
};

const usd = (v, digits = 2) =>
  v.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: digits, maximumFractionDigits: digits });
const num = (v, digits = 4) =>
  v.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits });
const pct = (v, digits = 3) => (v > 0 ? "+" : "") + v.toFixed(digits) + "%";

function readUrlState() {
  const q = new URLSearchParams(location.search);
  const symbol = q.get("m");
  const side = q.get("side");
  const notional = Number(q.get("n"));
  const leverage = Number(q.get("lev"));
  return {
    symbol: symbol && /^[A-Za-z0-9._-]{1,20}$/.test(symbol) ? symbol.toUpperCase() : "SOL",
    side: side === "short" ? "short" : "long",
    notional: Number.isFinite(notional) && notional > 0 ? notional : 10000,
    leverage: Number.isFinite(leverage) && leverage >= 1 ? leverage : 5,
  };
}

function writeUrlState() {
  const q = new URLSearchParams({
    m: state.market ? state.market.symbol : "SOL",
    side: state.side,
    n: String(state.notional),
    lev: String(state.leverage),
  });
  history.replaceState(null, "", location.pathname + "?" + q.toString());
}

function setSide(side) {
  state.side = side;
  els.sideLong.setAttribute("aria-pressed", String(side === "long"));
  els.sideShort.setAttribute("aria-pressed", String(side === "short"));
}

function showError(message) {
  els.errorText.textContent = message;
  els.errorBox.hidden = false;
  els.freshness.textContent = "Data delayed";
  els.freshness.className = "freshness error";
}

function clearError() {
  els.errorBox.hidden = true;
}

function updateFreshness() {
  const waitMs = state.backoffUntil - Date.now();
  els.retryBtn.disabled = waitMs > 0;
  els.retryBtn.textContent = waitMs > 0 ? "Retry in " + Math.ceil(waitMs / 1000) + "s" : "Retry now";
  if (!state.fetchedAt) return;
  const ageSec = Math.max(0, Math.round((Date.now() - state.fetchedAt) / 1000));
  const slotText = state.slot ? " · slot " + state.slot.toLocaleString("en-US") : "";
  els.freshness.textContent = "Live mainnet data · updated " + ageSec + "s ago" + slotText;
  els.freshness.className = "freshness" + (Date.now() - state.fetchedAt > STALE_MS ? " stale" : "");
  if (Date.now() - state.fetchedAt > STALE_MS) {
    els.freshness.textContent += " · stale, retrying";
  }
}

function renderFundingHistory(points) {
  const last = points.slice(-24);
  const maxAbs = Math.max(...last.map((p) => Math.abs(p.ratePercent)), 1e-9);
  els.fundingHistory.replaceChildren(
    ...last.map((p) => {
      const bar = document.createElement("div");
      bar.className = "bar" + (p.ratePercent < 0 ? " negative" : "");
      bar.style.height = Math.max(4, Math.round((Math.abs(p.ratePercent) / maxAbs) * 100)) + "%";
      bar.title = new Date(p.timestamp * 1000).toUTCString() + " · " + p.ratePercent.toFixed(6) + "% per hour";
      return bar;
    }),
  );
  const summary = fundingChartSummary(last);
  els.fundingRange.textContent = summary;
  els.fundingHistory.setAttribute("aria-label", summary);
}

function renderBook(book) {
  const rows = [];
  const asks = book.asks.slice(0, 5).reverse();
  const bids = book.bids.slice(0, 5);
  for (const [price, size] of asks) rows.push(["ask", price, size]);
  for (const [price, size] of bids) rows.push(["bid", price, size]);
  const table = document.createElement("table");
  const head = document.createElement("tr");
  for (const label of ["Side", "Price (USD)", "Size (" + (state.market ? state.market.symbol : "base") + ")"]) {
    const th = document.createElement("th");
    th.textContent = label;
    head.append(th);
  }
  table.append(head);
  for (const [side, price, size] of rows) {
    const tr = document.createElement("tr");
    const tdSide = document.createElement("td");
    tdSide.className = side;
    tdSide.textContent = side === "ask" ? "Ask" : "Bid";
    const tdPrice = document.createElement("td");
    tdPrice.textContent = num(price, 4);
    const tdSize = document.createElement("td");
    tdSize.textContent = num(size, 4);
    tr.append(tdSide, tdPrice, tdSize);
    table.append(tr);
  }
  els.book.replaceChildren(table);
}

function render() {
  const { market, mark, book, funding } = state;
  if (!market || !mark || !book || !funding) return;

  const notional = state.notional;
  const qty = notional / mark.price;
  const tier = selectTier(market.leverageTiers, qty, market.baseLotsDecimals);
  const { leverage, clamped } = clampLeverage(state.leverage, tier.maxLeverage);

  els.leverage.max = String(tier.maxLeverage);
  els.leverageOut.textContent = num(leverage, 1) + "x";
  els.leverageNote.textContent = clamped
    ? "Capped at the " + num(tier.maxLeverage, 1) + "x tier maximum for this size on " + market.symbol + "."
    : "Tier maximum for this size on " + market.symbol + " is " + num(tier.maxLeverage, 1) + "x." +
      (tier.overCap ? " This size exceeds every published tier cap." : "");

  els.cardMeta.textContent =
    market.symbol + " perp · maintenance factor " + num(market.maintenanceFactor * 100, 0) +
    "% of initial margin at the tier maximum leverage · taker fee " + num(market.takerFee * 100, 3) + "%";
  els.positionLine.textContent =
    (state.side === "long" ? "Long " : "Short ") + usd(notional, 0) + " of " + market.symbol +
    " at " + num(leverage, 1) + "x, entry at mark";
  els.statMark.textContent = usd(mark.price, mark.price < 1 ? 6 : 2);
  els.statMargin.textContent = usd(marginRequired(notional, leverage));
  els.statQty.textContent = num(qty, 4) + " " + market.symbol;
  els.statFee.textContent = usd(takerFee(notional, market.takerFee));

  const latest = funding[funding.length - 1];
  const fc = fundingCost({ notional, side: state.side, ratePercentPerHour: latest.ratePercent });
  const settledAt = new Date(latest.timestamp * 1000);
  els.fundingHour.textContent = (fc.perHour >= 0 ? "Pay " : "Receive ") + usd(Math.abs(fc.perHour)) + " / hour";
  els.fundingHour.className = "metric-big " + (fc.perHour > 0 ? "pay" : fc.perHour < 0 ? "receive" : "");
  els.fundingDay.textContent =
    (fc.perDay >= 0 ? "Pay " : "Receive ") + usd(Math.abs(fc.perDay)) +
    " per day if the last settled rate repeated for 24 hours";
  els.fundingNote.textContent =
    "Last settled rate " + latest.ratePercent.toFixed(6) + "% per hour at " +
    settledAt.toUTCString() + ". " +
    (fc.payer === "none"
      ? "Neither side paid at that rate."
      : (fc.payer === "long" ? "Longs paid shorts" : "Shorts paid longs") + " at that rate.") +
    (market.maxFundingRatePercentPerHour
      ? " Market cap is " + market.maxFundingRatePercentPerHour.toFixed(3) + "% per hour."
      : "") +
    " The daily figure is an extrapolation, not a prediction.";
  renderFundingHistory(funding);

  const liq = liquidationEstimate({
    entry: mark.price,
    leverage,
    tierMaxLeverage: tier.maxLeverage,
    maintenanceFactor: market.maintenanceFactor,
    side: state.side,
  });
  els.liqPrice.textContent = liq.price === 0 ? "No liquidation above $0" : usd(liq.price, liq.price < 1 ? 6 : 2);
  els.liqDistance.textContent =
    "Mark would need to move " + pct(liq.distancePct, 2) + " from " + usd(mark.price, mark.price < 1 ? 6 : 2) +
    " to reach the estimate";
  const closeness = Math.min(1, Math.max(0, 1 - Math.abs(liq.distancePct) / 100));
  els.liqFill.style.transform = "scaleX(" + closeness.toFixed(3) + ")";
  els.liqFill.style.width = "100%";

  const walk = slippageWalk({
    levels: state.side === "long" ? book.asks : book.bids,
    qtyBase: qty,
    mark: mark.price,
    side: state.side,
  });
  if (walk.vwap === null) {
    els.slipPct.textContent = "No visible depth";
    els.slipDetail.textContent = "The " + (state.side === "long" ? "ask" : "bid") + " side of the book is empty right now.";
  } else {
    els.slipPct.textContent = pct(walk.slippagePct, 3) + " vs mark";
    els.slipDetail.textContent =
      "Average fill " + usd(walk.vwap, walk.vwap < 1 ? 6 : 2) + " across " + walk.levelsUsed +
      " level" + (walk.levelsUsed === 1 ? "" : "s") + ", visible depth " + num(walk.depthQty, 2) + " " + market.symbol;
  }
  els.slipNote.textContent = walk.fullyFilled
    ? "Snapshot walk of the visible book at this moment. A thin book can move before any real order fills."
    : "Visible depth fills only " + num(walk.filledQty, 4) + " of " + num(qty, 4) + " " + market.symbol +
      ". The shortfall is not extrapolated. Reduce the size or expect to move the book.";
  els.verdict.textContent = verdictLine({
    fundingPerHour: fc.perHour,
    liqDistancePct: liq.distancePct,
    slippagePct: walk.slippagePct,
    fullyFilled: walk.fullyFilled,
  });
  renderBook(book);
  updateFreshness();
}

async function refresh({ fundingToo = false } = {}) {
  if (!state.market) return;
  if (state.loading) {
    // A market switch during a refresh queues an immediate follow-up
    // instead of waiting for the next poll.
    state.queuedRefresh = true;
    return;
  }
  if (Date.now() < state.backoffUntil) return;
  state.loading = true;
  try {
    const symbol = state.market.symbol;
    const latestSettledSec = state.funding ? state.funding[state.funding.length - 1].timestamp : null;
    const needFunding = fundingToo || !state.funding || fundingNeedsRefresh({
      nowMs: Date.now(),
      lastFetchedAtMs: state.fundingFetchedAt,
      latestSettledSec,
    });
    const [mark, book, funding] = await Promise.all([
      fetchMarkPrice(symbol),
      fetchOrderbook(symbol),
      needFunding ? fetchFundingRates(symbol) : Promise.resolve(state.funding),
    ]);
    if (!state.market || state.market.symbol !== symbol) return;
    state.mark = mark;
    state.book = book;
    state.funding = funding;
    if (needFunding) state.fundingFetchedAt = Date.now();
    state.slot = book.slot ?? mark.slot;
    state.fetchedAt = Date.now();
    clearError();
    render();
  } catch (err) {
    if (err instanceof ApiError && err.status === 429) {
      const waitSec = err.retryAfterSec ?? 30;
      state.backoffUntil = Date.now() + waitSec * 1000;
      showError("Phoenix API rate limit reached. Retrying in " + waitSec + " seconds. Numbers below are the last successful read.");
    } else {
      showError((err && err.message ? err.message : "Live data failed to load.") +
        (state.fetchedAt ? " Numbers below are the last successful read." : ""));
    }
  } finally {
    state.loading = false;
    if (state.queuedRefresh) {
      state.queuedRefresh = false;
      refresh({ fundingToo: true });
    }
  }
}

function schedulePoll() {
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => {
    if (document.visibilityState === "visible") refresh();
  }, POLL_MS);
}

async function selectMarket(symbol) {
  const market = state.markets.find((m) => m.symbol === symbol) || state.markets[0];
  state.market = market;
  els.market.value = market.symbol;
  state.mark = null;
  state.book = null;
  state.funding = null;
  state.fundingFetchedAt = null;
  state.fetchedAt = null;
  els.freshness.textContent = "Loading " + market.symbol + " from Phoenix mainnet";
  els.freshness.className = "freshness";
  writeUrlState();
  await refresh({ fundingToo: true });
}

function onInputsChanged() {
  const raw = Number(els.notional.value);
  if (!Number.isFinite(raw) || raw <= 0) {
    els.notional.setAttribute("aria-invalid", "true");
    els.notionalError.textContent = "Enter a position size above zero, in USDC.";
    els.notionalError.hidden = false;
    return;
  }
  els.notional.removeAttribute("aria-invalid");
  els.notionalError.hidden = true;
  state.notional = raw;
  state.leverage = Number(els.leverage.value) || 1;
  writeUrlState();
  render();
}

async function init() {
  const initial = readUrlState();
  setSide(initial.side);
  state.notional = initial.notional;
  state.leverage = initial.leverage;
  els.notional.value = String(initial.notional);
  els.leverage.value = String(Math.min(initial.leverage, 25));

  try {
    state.markets = await fetchMarkets();
  } catch (err) {
    showError(err && err.message ? err.message : "Market list failed to load.");
    els.market.innerHTML = "<option>Markets unavailable</option>";
    return;
  }
  els.market.replaceChildren(
    ...state.markets.map((m) => {
      const option = document.createElement("option");
      option.value = m.symbol;
      option.textContent = m.symbol + " · " + m.name;
      return option;
    }),
  );
  els.market.disabled = false;
  await selectMarket(initial.symbol);
  schedulePoll();
  setInterval(updateFreshness, 1000);
}

els.market.addEventListener("change", () => selectMarket(els.market.value));
els.sideLong.addEventListener("click", () => { setSide("long"); writeUrlState(); render(); });
els.sideShort.addEventListener("click", () => { setSide("short"); writeUrlState(); render(); });
els.notional.addEventListener("input", onInputsChanged);
els.leverage.addEventListener("input", onInputsChanged);
els.retryBtn.addEventListener("click", () => {
  const waitMs = state.backoffUntil - Date.now();
  if (waitMs > 0) {
    els.errorText.textContent = "Phoenix API rate limit reached. Retry in " + Math.ceil(waitMs / 1000) + " seconds. Numbers below are the last successful read.";
    return;
  }
  refresh({ fundingToo: true });
});
els.shareBtn.addEventListener("click", async () => {
  writeUrlState();
  try {
    await navigator.clipboard.writeText(location.href);
    els.shareNote.textContent = "Link copied. It restores this exact card.";
  } catch {
    els.shareNote.textContent = "Copy this link from the address bar: " + location.href;
  }
});
els.themeToggle.addEventListener("click", () => {
  const current = document.documentElement.dataset.theme ||
    (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("risk-card-theme", next); } catch { /* theme stays for this visit */ }
});
try {
  const savedTheme = localStorage.getItem("risk-card-theme");
  if (savedTheme === "light" || savedTheme === "dark") document.documentElement.dataset.theme = savedTheme;
} catch { /* storage unavailable, system theme applies */ }

init();
