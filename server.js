const express = require("express");
const cors = require("cors");
const http = require("http");
const https = require("https");
const { KiteConnect } = require("kiteconnect");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const NIFTY_INDEX_SYMBOL = "NSE:NIFTY 50";
const NIFTY_INDEX_TOKEN = 256265;
const DEFAULT_LOT_SIZE = 75;
const MAX_DAILY_SL_HITS = 2;
const KITE_ORDER_PRODUCT = "NRML";

const WATCHLIST_STOCKS = [
  { name: "RELIANCE", symbol: "NSE:RELIANCE", sector: "Energy & Telecom" },
  { name: "TCS", symbol: "NSE:TCS", sector: "IT Services" },
  { name: "HDFCBANK", symbol: "NSE:HDFCBANK", sector: "Banking" },
  { name: "ICICIBANK", symbol: "NSE:ICICIBANK", sector: "Banking" },
  { name: "INFY", symbol: "NSE:INFY", sector: "IT Services" },
  { name: "SBIN", symbol: "NSE:SBIN", sector: "PSU Banking" },
  { name: "BHARTIARTL", symbol: "NSE:BHARTIARTL", sector: "Telecom" },
  { name: "LT", symbol: "NSE:LT", sector: "Infra & EPC" },
  { name: "TATAMOTORS", symbol: "NSE:TATAMOTORS", sector: "Auto & EV" },
  { name: "SUNPHARMA", symbol: "NSE:SUNPHARMA", sector: "Pharma" },
  { name: "BAJFINANCE", symbol: "NSE:BAJFINANCE", sector: "NBFC" },
  { name: "NTPC", symbol: "NSE:NTPC", sector: "Power" }
];

const config = {
  mode: process.env.TRADE_MODE === "LIVE" ? "LIVE" : "PAPER",
  autoTrading: process.env.AUTO_TRADING === "true",
  manualEventBlock: false,
  trailingMode: "AUTO",
  maxAllocationPct: 80,
  reinvestPct: 50,
  cooldownMinutes: 3,
  maxDailyTrades: 5,
  capital: 15000,
  apiKey: process.env.KITE_API_KEY || "gekz5nwnv4yy6a3w",
  apiSecret: process.env.KITE_API_SECRET || "996e3uxtwakk563ds298prbzswug90w9",
  accessToken: process.env.KITE_ACCESS_TOKEN || "",
  publicUrl: (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_SERVER_URL || "https://pro-trading-6.onrender.com").replace(/\/+$/, "")
};

const state = {
  connected: false,
  lastQuoteError: "",
  lastUpdatedAt: null,
  niftySpot: 25921.2,
  prevSpot: 25921.2,
  spotDayChangePts: 0,
  spotDayChangePct: 0,
  lotSize: DEFAULT_LOT_SIZE,
  activeExpiry: null,
  optionChain: [],
  premiumMomentum: {
    ce: { symbol: "", strike: 0, ltp: 0, vwap: 0, volume: 0, higherHigh: false, aboveVwap: false, volRising: false, strong: false, summary: "NO DATA" },
    pe: { symbol: "", strike: 0, ltp: 0, vwap: 0, volume: 0, higherHigh: false, aboveVwap: false, volRising: false, strong: false, summary: "NO DATA" }
  },
  indicators: {
    hasRealCandles: false,
    source: "NO_CANDLES",
    emaSpreadPts: null,
    ema3mSpreadPts: null,
    vwapDiffPts: null,
    adx14: null,
    orbPts: null,
    lastClosedCandleDir: "NEUTRAL",
    spotOverExtensionPts: 0,
    trends: { tf5m: "NO DATA", tf3m: "NO DATA" },
    error: null
  },
  newsGuard: {
    status: "FEED OFFLINE",
    safe: false,
    reason: "Waiting for live Kite connection"
  },
  kiteMargin: { availableCash: 0, netMargin: 0, usableMargin: 0, fetchedAt: null },
  paperWallet: { startingCapital: 15000, currentBalance: 15000, compoundingBudget: 15000, totalChargesPaid: 0 },
  bigPlayer: { totalCallOiLakhs: null, totalPutOiLakhs: null, pcr: null, smartMoneyBias: "NEUTRAL" },
  activeTrade: null,
  tradeHistory: [],
  alerts: []
};

let kc = null;
let nfoCache = { fetchedAt: 0, instruments: [] };
let candleCache = { fetchedAt: 0, data: null };
let marginCache = { fetchedAt: 0 };
let lastTickChangeAt = 0;
let prevChainSig = "";

const premiumTracker = new Map();

let lockedSideAfterExit = null;
let lastTradeExitTimestamp = 0;
let lastKitePosSyncAt = 0;
let lastAutoExitRetryAt = 0;
let isServerAutoOrderBusy = false;
let isPositionActionBusy = false;
let isTickLoopRunning = false;

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getIstParts(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(dateObj);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return map;
}

function getCurrentIstHhmm() {
  const p = getIstParts(new Date());
  return Number(p.hour) * 100 + Number(p.minute);
}

function getModeTimeWindows() {
  // NRML orders allow holding safely past 3:20 PM for the 3:25 PM move
  return {
    entryStart: 920,
    entryCutoff: 1523,
    squareOff: 1525,
    label: "09:20–15:23 IST entry · 15:25 IST auto sq-off (NRML)"
  };
}

function getTodayIstKey() {
  const p = getIstParts(new Date());
  return `${p.year}-${p.month}-${p.day}`;
}

function formatIstTime(dateObj = new Date()) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(dateObj);
}

function pushAlert(type, message) {
  state.alerts.unshift({
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type,
    message,
    at: new Date().toISOString()
  });
  if (state.alerts.length > 25) state.alerts.length = 25;
}

function calcCharges(entryPrice, exitPrice, qty) {
  const q = Math.max(1, Number(qty) || DEFAULT_LOT_SIZE);
  const buyVal = Math.max(0, Number(entryPrice) || 0) * q;
  const sellVal = Math.max(0, Number(exitPrice) || 0) * q;
  const turnover = buyVal + sellVal;
  const brokerage = 40;
  const stt = sellVal * 0.0015;
  const exchTxn = turnover * 0.0003553;
  const stampDuty = buyVal * 0.00003;
  const sebi = turnover * 0.000001;
  const gst = 0.18 * (brokerage + exchTxn + sebi);
  const charges = Number((brokerage + stt + exchTxn + stampDuty + sebi + gst).toFixed(2));
  const grossPnl = Number((sellVal - buyVal).toFixed(2));
  const netPnl = Number((grossPnl - charges).toFixed(2));
  return { grossPnl, charges, netPnl };
}

function recomputePaperWallet() {
  const start = Math.max(15000, Number(config.capital) || 15000);
  let totalNet = 0;
  let totalCharges = 0;
  for (const t of state.tradeHistory) {
    if (!t || t.isRealOrder || (t.mode || "PAPER") !== "PAPER") continue;
    totalNet += Number(t.netPnl || 0);
    totalCharges += Number(t.charges || 0);
  }
  const currentBalance = Number((start + totalNet).toFixed(2));
  const reinvRatio = clamp(Number(config.reinvestPct ?? 50), 0, 100) / 100;
  const compoundingBudget = totalNet > 0
    ? Number((start + totalNet * reinvRatio).toFixed(2))
    : currentBalance;

  state.paperWallet = {
    startingCapital: start,
    currentBalance,
    compoundingBudget,
    totalChargesPaid: Number(totalCharges.toFixed(2))
  };
}

function getTodayTradesCount() {
  const today = getTodayIstKey();
  return state.tradeHistory.filter(t => t && t.date === today && /CE|PE/i.test(String(t.symbol || ""))).length;
}

// Count only loss SL hits (netPnl < 0) so profit-trailing SL exits do not lock daily trading
function getTodaySlHitsCount() {
  const today = getTodayIstKey();
  return state.tradeHistory.filter(t => t && t.date === today && /sl/i.test(String(t.reason || "")) && Number(t.netPnl || 0) < 0).length;
}

function initKiteClient() {
  if (!config.apiKey || !config.accessToken) {
    kc = null;
    state.connected = false;
    return;
  }
  kc = new KiteConnect({ api_key: config.apiKey });
  kc.setAccessToken(config.accessToken);
}

function evaluateNewsAndTimeGuard() {
  if (config.manualEventBlock) {
    state.newsGuard = { status: "EVENT PAUSED", safe: false, reason: "Manual Event Pause ON by user" };
    return;
  }
  if (!state.connected) {
    state.newsGuard = { status: "FEED OFFLINE", safe: false, reason: "Kite session not active" };
    return;
  }
  const win = getModeTimeWindows();
  const hhmm = getCurrentIstHhmm();
  if (hhmm < win.entryStart || hhmm > win.entryCutoff) {
    state.newsGuard = {
      status: "TIME LOCK",
      safe: false,
      reason: `Outside ${win.label}`
    };
    return;
  }
  state.newsGuard = {
    status: "SAFE",
    safe: true,
    reason: `Clear (${win.label})`
  };
}

function calcEma(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function calcAdx(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period * 2) return null;
  const slice = candles.slice(-Math.max(period * 4, 60));
  const trs = [];
  const plusDms = [];
  const minusDms = [];

  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i];
    const prev = slice[i - 1];
    const high = Number(cur.high);
    const low = Number(cur.low);
    const prevHigh = Number(prev.high);
    const prevLow = Number(prev.low);
    const prevClose = Number(prev.close);

    const upMove = high - prevHigh;
    const downMove = prevLow - low;
    plusDms.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDms.push(downMove > upMove && downMove > 0 ? downMove : 0);
    trs.push(Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose)));
  }

  let atr = trs.slice(0, period).reduce((a, b) => a + b, 0);
  let pDm = plusDms.slice(0, period).reduce((a, b) => a + b, 0);
  let mDm = minusDms.slice(0, period).reduce((a, b) => a + b, 0);
  const dxs = [];

  for (let i = period; i < trs.length; i++) {
    atr = atr - atr / period + trs[i];
    pDm = pDm - pDm / period + plusDms[i];
    mDm = mDm - mDm / period + minusDms[i];
    const pDi = atr > 0 ? (pDm / atr) * 100 : 0;
    const mDi = atr > 0 ? (mDm / atr) * 100 : 0;
    const sum = pDi + mDi;
    dxs.push(sum > 0 ? (Math.abs(pDi - mDi) / sum) * 100 : 0);
  }

  if (!dxs.length) return null;
  if (dxs.length < period) {
    const avg = dxs.reduce((a, b) => a + b, 0) / dxs.length;
    return Number(avg.toFixed(1));
  }

  let adx = dxs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxs.length; i++) {
    adx = (adx * (period - 1) + dxs[i]) / period;
  }
  return Number(adx.toFixed(1));
}

function getTodayIstKeyFromDate(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return "";
  const p = getIstParts(dt);
  return `${p.year}-${p.month}-${p.day}`;
}

function calcSessionVwap(candles) {
  if (!Array.isArray(candles) || !candles.length) return null;
  const todayKey = getTodayIstKey();
  const todayBars = candles.filter(c => getTodayIstKeyFromDate(c.date) === todayKey);
  const bars = todayBars.length >= 2 ? todayBars : candles.slice(-20);

  let pvSum = 0;
  let volSum = 0;
  let typicalSum = 0;

  for (const b of bars) {
    const typ = (Number(b.high) + Number(b.low) + Number(b.close)) / 3;
    const vol = Number(b.volume || 0);
    typicalSum += typ;
    if (vol > 0) {
      pvSum += typ * vol;
      volSum += vol;
    }
  }

  return volSum > 0 ? pvSum / volSum : typicalSum / Math.max(1, bars.length);
}

function classifyTfEmaTrend(candles, liveSpot = null, minSpread = 2.5) {
  if (!Array.isArray(candles) || candles.length < 22) return { trend: "NO DATA", spread: null, ema9: null };
  const closes = candles.map(c => Number(c.close));
  const currentPx = Number(liveSpot) > 0 ? Number(liveSpot) : closes[closes.length - 1];

  const liveSeries = [...closes.slice(0, -1), currentPx];
  const e9 = calcEma(liveSeries, 9);
  const e21 = calcEma(liveSeries, 21);
  if (e9 === null || e21 === null) return { trend: "NO DATA", spread: null, ema9: null };

  const spread = Number((e9 - e21).toFixed(1));
  const vwap = calcSessionVwap(candles);
  const recent3 = candles.slice(-3);

  let greenCandles = 0;
  let redCandles = 0;
  for (let i = 0; i < recent3.length; i++) {
    const c = recent3[i];
    const o = Number(c.open || c.close);
    const cl = i === recent3.length - 1 ? currentPx : Number(c.close || 0);
    if (cl > o) greenCandles++;
    else if (cl < o) redCandles++;
  }

  const aboveVwap = vwap === null ? spread > 0 : currentPx >= vwap;
  const belowVwap = vwap === null ? spread < 0 : currentPx <= vwap;

  let trend = "SIDEWAYS";
  if (spread >= minSpread && aboveVwap && greenCandles >= 1) {
    trend = "BULLISH";
  } else if (spread <= -minSpread && belowVwap && redCandles >= 1) {
    trend = "BEARISH";
  }

  return { trend, spread, ema9: e9 };
}

function getEffective5mFlow(candles, liveSpot) {
  if (!Array.isArray(candles) || candles.length < 2) return "NEUTRAL";
  const lastBar = candles[candles.length - 1];
  const prevBar = candles[candles.length - 2];

  const curOpen = Number(lastBar.open || lastBar.close || 0);
  const curPx = Number(liveSpot) > 0 ? Number(liveSpot) : Number(lastBar.close || 0);

  if (curOpen > 0 && curPx > 0) {
    if (curPx < curOpen) return "BEARISH";
    if (curPx > curOpen) return "BULLISH";
  }

  const pOpen = Number(prevBar.open || prevBar.close || 0);
  const pClose = Number(prevBar.close || 0);
  if (pClose > pOpen) return "BULLISH";
  if (pClose < pOpen) return "BEARISH";
  return "NEUTRAL";
}

function computeIndicatorsFromCandles(c5m, c3m = null) {
  if (!Array.isArray(c5m) || c5m.length < 25) {
    state.indicators = {
      hasRealCandles: false,
      source: "NO_CANDLES",
      emaSpreadPts: null,
      ema3mSpreadPts: null,
      vwapDiffPts: null,
      adx14: null,
      orbPts: null,
      lastClosedCandleDir: "NEUTRAL",
      spotOverExtensionPts: 0,
      trends: { tf5m: "NO DATA", tf3m: "NO DATA" },
      error: "Insufficient 5m historical candles"
    };
    return;
  }

  const liveSpot = Number(state.niftySpot) > 0 ? Number(state.niftySpot) : Number(c5m[c5m.length - 1].close);
  const tf5mRes = classifyTfEmaTrend(c5m, liveSpot, 2.5);
  const tf3mRes = Array.isArray(c3m) && c3m.length >= 22
    ? classifyTfEmaTrend(c3m, liveSpot, 2.0)
    : tf5mRes;

  const emaSpreadPts = tf5mRes.spread;
  const ema3mSpreadPts = tf3mRes.spread !== null ? tf3mRes.spread : emaSpreadPts;
  const anchorEma9 = tf3mRes.ema9 !== null ? tf3mRes.ema9 : tf5mRes.ema9;
  const spotOverExtensionPts = anchorEma9 !== null ? Number((liveSpot - anchorEma9).toFixed(1)) : 0;
  const lastClosedCandleDir = getEffective5mFlow(c5m, liveSpot);

  const todayKey = getTodayIstKey();
  const todayBars = c5m.filter(c => getTodayIstKeyFromDate(c.date) === todayKey);
  const sessionBars = todayBars.length >= 3 ? todayBars : c5m.slice(-24);

  const sessionVwap = calcSessionVwap(c5m);
  const vwapDiffPts = sessionVwap !== null ? Number((liveSpot - sessionVwap).toFixed(1)) : null;

  const orbBars = sessionBars.slice(0, 3);
  const orbHigh = Math.max(...orbBars.map(b => Number(b.high)));
  const orbLow = Math.min(...orbBars.map(b => Number(b.low)));
  let orbPts = 0;
  if (liveSpot > orbHigh) orbPts = Number((liveSpot - orbHigh).toFixed(1));
  else if (liveSpot < orbLow) orbPts = Number((liveSpot - orbLow).toFixed(1));

  const liveCandlesForAdx = c5m.map((b, idx) => {
    if (idx !== c5m.length - 1) return b;
    return {
      ...b,
      high: Math.max(Number(b.high), liveSpot),
      low: Math.min(Number(b.low), liveSpot),
      close: liveSpot
    };
  });
  const adx14 = calcAdx(liveCandlesForAdx, 14);

  state.indicators = {
    hasRealCandles: true,
    source: "KITE_HISTORICAL",
    emaSpreadPts,
    ema3mSpreadPts,
    vwapDiffPts,
    adx14,
    orbPts,
    lastClosedCandleDir,
    spotOverExtensionPts,
    trends: {
      tf5m: tf5mRes.trend,
      tf3m: tf3mRes.trend
    },
    error: null
  };
}

async function refreshCandlesIfNeeded() {
  if (!kc) return;
  if (Date.now() - candleCache.fetchedAt < 5000 && candleCache.data) {
    computeIndicatorsFromCandles(candleCache.data.c5m, candleCache.data.c3m);
    return;
  }
  try {
    const to = new Date();
    const from5m = new Date(to.getTime() - 6 * 24 * 60 * 60 * 1000);
    const from3m = new Date(to.getTime() - 4 * 24 * 60 * 60 * 1000);
    const [c5m, c3m] = await Promise.all([
      kc.getHistoricalData(NIFTY_INDEX_TOKEN, "5minute", from5m, to),
      kc.getHistoricalData(NIFTY_INDEX_TOKEN, "3minute", from3m, to).catch(() => null)
    ]);

    candleCache = { fetchedAt: Date.now(), data: { c5m, c3m } };
    computeIndicatorsFromCandles(c5m, c3m);
  } catch (err) {
    state.indicators.error = err && err.message ? err.message : "Historical candle permission error";
  }
}

async function getNfoNiftyInstruments() {
  if (!kc) return [];
  if (Date.now() - nfoCache.fetchedAt < 6 * 60 * 60 * 1000 && nfoCache.instruments.length) {
    return nfoCache.instruments;
  }
  const allNfo = await kc.getInstruments("NFO");
  const niftyOpts = allNfo.filter(i => i.name === "NIFTY" && (i.instrument_type === "CE" || i.instrument_type === "PE"));
  nfoCache = { fetchedAt: Date.now(), instruments: niftyOpts };
  return niftyOpts;
}

async function refreshMarginsIfNeeded(force = false) {
  if (!kc) return;
  if (!force && Date.now() - marginCache.fetchedAt < 30000) return;
  try {
    const m = await kc.getMargins("equity");
    const avail = Number(m?.available?.cash || 0);
    const net = Number(m?.net ?? avail);
    state.kiteMargin = {
      availableCash: avail,
      netMargin: net,
      usableMargin: Math.max(0, net),
      fetchedAt: new Date().toISOString()
    };
    marginCache.fetchedAt = Date.now();
  } catch (_) {}
}

function getSizingPoolBudget() {
  if (config.mode === "LIVE") {
    return Math.max(0, Number(state.kiteMargin.usableMargin || 0));
  }
  recomputePaperWallet();
  return Math.max(0, Number(state.paperWallet.compoundingBudget || state.paperWallet.currentBalance || config.capital || 15000));
}

function getPerTradeBudgetCap() {
  const pool = getSizingPoolBudget();
  const allocRatio = clamp(Number(config.maxAllocationPct) || 80, 5, 95) / 100;
  return Math.max(0, Math.round(pool * allocRatio));
}

function getMoneynessTag(direction, strike, atm) {
  const k = Number(strike);
  if (k === atm) return "ATM";
  if (direction === "CE") return k < atm ? "ITM" : "OTM";
  return k > atm ? "ITM" : "OTM";
}

function selectBestStrikeFromChain(direction, requestedStrike = null, poolBudget = 0, capBudget = 0) {
  const atm = Math.round(state.niftySpot / 50) * 50;
  const baseLotSize = Number(state.lotSize) || DEFAULT_LOT_SIZE;
  const chain = state.optionChain || [];

  // 1-step ITM priority (50 pts ITM) -> ATM fallback -> 2-step ITM -> 1-step OTM
  const basePriority = direction === "PE"
    ? [atm + 50, atm, atm + 100, atm - 50]
    : [atm - 50, atm, atm - 100, atm + 50];

  const ordered = requestedStrike
    ? Array.from(new Set([Number(requestedStrike), ...basePriority]))
    : basePriority;

  const isLive = config.mode === "LIVE";
  const liveHardMax = isLive ? poolBudget * 0.95 : Infinity;

  const inspectRow = (strikeVal) => {
    const row = chain.find(r => Number(r.strike) === Number(strikeVal));
    if (!row) return null;
    const ltp = direction === "PE" ? Number(row.peLtp || 0) : Number(row.ceLtp || 0);
    const sym = direction === "PE" ? row.peSymbol : row.ceSymbol;
    const lotSz = Number(direction === "PE" ? row.peLotSize : row.ceLotSize) || baseLotSize;
    const spread = direction === "PE" ? Number(row.peSpread || 0) : Number(row.ceSpread || 0);
    if (!sym || ltp <= 0) return null;

    // In LIVE mode, skip freak-tick / illiquid wide bid-ask spreads (> ₹5 or > 3% of LTP)
    const wideSpread = isLive && spread > Math.max(5, ltp * 0.03);
    if (wideSpread) return null;

    return {
      strike: Number(strikeVal),
      symbol: sym,
      ltp,
      lotSize: lotSz,
      oneLotCost: ltp * lotSz,
      moneyness: getMoneynessTag(direction, strikeVal, atm)
    };
  };

  // Pass 1: Fit inside per-trade cap (e.g. 80% wallet) AND live margin limit
  for (const k of ordered) {
    const item = inspectRow(k);
    if (!item) continue;
    if (item.oneLotCost <= capBudget && item.oneLotCost <= liveHardMax) {
      return item;
    }
  }

  // Pass 2: Fallback if 1 lot of ITM slightly exceeds capBudget — try ATM / affordable strike within total margin
  const fallbackOrder = Array.from(new Set([atm, direction === "PE" ? atm - 50 : atm + 50, ...ordered]));
  for (const k of fallbackOrder) {
    const item = inspectRow(k);
    if (!item) continue;
    if (isLive) {
      if (item.oneLotCost <= liveHardMax) return item;
    } else {
      return item;
    }
  }

  return null;
}

function resolveAutoTrailing(adx14, tf5m) {
  const trending5m = tf5m === "BULLISH" || tf5m === "BEARISH";
  if (typeof adx14 === "number" && adx14 >= 26 && trending5m) {
    return { mode: "AGGRESSIVE", gap: 18 };
  }
  if (typeof adx14 === "number" && adx14 < 18) {
    return { mode: "CONSERVATIVE", gap: 25 };
  }
  return { mode: "NORMAL", gap: 22 };
}

function computeSmartLotsForStrike(ltp, lotSize) {
  const ls = Math.max(1, Number(lotSize) || Number(state.lotSize) || DEFAULT_LOT_SIZE);
  const px = Number(ltp || 0);
  const capRupees = getPerTradeBudgetCap();

  if (px <= 0) {
    return { lots: 1, qty: ls, cost: 0 };
  }

  const lots = Math.max(1, Math.floor(capRupees / (px * ls)));
  return { lots, qty: lots * ls, cost: Math.round(px * lots * ls) };
}

function updateOptionPremiumMomentum(symbol, strike, ltp, avgPrice, volume) {
  const px = Number(ltp || 0);
  const vol = Number(volume || 0);
  const vwap = Number(avgPrice) > 0 ? Number(avgPrice) : px;

  if (!symbol || px <= 0) {
    return {
      symbol: symbol || "",
      strike: Number(strike || 0),
      ltp: px,
      vwap,
      volume: vol,
      higherHigh: false,
      aboveVwap: false,
      volRising: false,
      weakening: false,
      strong: false,
      summary: "NO DATA"
    };
  }

  const prev = premiumTracker.get(symbol) || {
    lastLtp: px,
    peakLtp: px,
    prevPeakLtp: px,
    lastVol: vol
  };

  let prevPeak = prev.prevPeakLtp;
  let peak = prev.peakLtp;
  let higherHigh = false;

  if (px > peak) {
    prevPeak = peak;
    peak = px;
    higherHigh = true;
  } else if (px >= prev.lastLtp || px >= peak * 0.96) {
    higherHigh = true;
  }

  const aboveVwap = px >= vwap * 0.99;
  const volRising = vol === 0 || vol >= prev.lastVol * 0.95;
  const weakening = px < peak - 15 || (px < vwap - 6 && px < prev.lastLtp);

  premiumTracker.set(symbol, {
    lastLtp: px,
    peakLtp: peak,
    prevPeakLtp: prevPeak,
    lastVol: Math.max(prev.lastVol, vol)
  });

  const strong = higherHigh && aboveVwap && volRising;
  const summary = `HH:${higherHigh ? "✓" : "•"} · VWAP:${aboveVwap ? "✓" : "•"} · Vol:${volRising ? "↑" : "•"}`;

  return {
    symbol,
    strike: Number(strike || 0),
    ltp: px,
    vwap: Number(vwap.toFixed(2)),
    volume: vol,
    higherHigh,
    aboveVwap,
    volRising,
    weakening,
    strong,
    summary
  };
}

function evaluateServerSetups() {
  const ind = state.indicators;
  const trends = ind.trends || {};
  const hasReal = Boolean(state.connected && ind.hasRealCandles);
  const emaSpread3m = hasReal && typeof ind.ema3mSpreadPts === "number"
    ? ind.ema3mSpreadPts
    : (hasReal && typeof ind.emaSpreadPts === "number" ? ind.emaSpreadPts : null);
  const vwapDiff = hasReal && typeof ind.vwapDiffPts === "number" ? ind.vwapDiffPts : null;
  const adx14 = hasReal && typeof ind.adx14 === "number" ? ind.adx14 : null;
  const orbPts = hasReal && typeof ind.orbPts === "number" ? ind.orbPts : null;
  const closedDir = ind.lastClosedCandleDir || "NEUTRAL";
  const overExt = Number(ind.spotOverExtensionPts || 0);
  const pcr = state.connected && typeof state.bigPlayer.pcr === "number" ? state.bigPlayer.pcr : null;
  const guardSafe = Boolean(state.newsGuard && state.newsGuard.safe) && !config.manualEventBlock;
  const marketActive = state.connected && (Date.now() - lastTickChangeAt <= 30000);

  const ceMom = state.premiumMomentum?.ce || { strong: false, ltp: 0 };
  const peMom = state.premiumMomentum?.pe || { strong: false, ltp: 0 };
  const ceReady = Boolean(state.connected && Number(ceMom.ltp || 0) > 0);
  const peReady = Boolean(state.connected && Number(peMom.ltp || 0) > 0);

  const tf5m = trends.tf5m || "NO DATA";
  const tf5mNotBearish = tf5m !== "BEARISH";
  const tf5mNotBullish = tf5m !== "BULLISH";

  const ceNotStretched = overExt <= 250;
  const peNotStretched = overExt >= -250;

  const ceMet = [
    emaSpread3m !== null && emaSpread3m >= 4 && ceNotStretched && tf5mNotBearish,
    orbPts !== null && orbPts >= 15,
    adx14 !== null && adx14 >= 18,
    vwapDiff !== null && vwapDiff >= 8 && closedDir === "BULLISH",
    pcr !== null && pcr >= 1.0,
    guardSafe,
    marketActive,
    ceReady && Boolean(ceMom.strong)
  ].filter(Boolean).length;

  const peMet = [
    emaSpread3m !== null && emaSpread3m <= -4 && peNotStretched && tf5mNotBullish,
    orbPts !== null && orbPts <= -15,
    adx14 !== null && adx14 >= 18,
    vwapDiff !== null && vwapDiff <= -8 && closedDir === "BEARISH",
    pcr !== null && pcr <= 1.0,
    guardSafe,
    marketActive,
    peReady && Boolean(peMom.strong)
  ].filter(Boolean).length;

  const totalSteps = 8;
  const cooldownMs = clamp(Number(config.cooldownMinutes) || 3, 1, 120) * 60 * 1000;
  const cooldownDone = lastTradeExitTimestamp === 0 || (Date.now() - lastTradeExitTimestamp) >= cooldownMs;
  if (cooldownDone) {
    lockedSideAfterExit = null;
  } else {
    if (lockedSideAfterExit === "CE" && ceMet < totalSteps) lockedSideAfterExit = null;
    if (lockedSideAfterExit === "PE" && peMet < totalSteps) lockedSideAfterExit = null;
  }

  const isChoppy = tf5m === "SIDEWAYS" && typeof adx14 === "number" && adx14 < 15 && closedDir === "NEUTRAL";

  return {
    totalSteps,
    marketActive,
    ceMet,
    peMet,
    isChoppy,
    adx14,
    tf5m
  };
}

// Verify real Kite order completion so rejected/cancelled orders never create ghost positions
async function verifyKiteOrderFill(orderId, fallbackPrice) {
  if (!kc || !orderId) return { status: "UNKNOWN", avgPrice: fallbackPrice, filledQty: 0, reason: "" };
  for (let i = 0; i < 6; i++) {
    await sleep(400);
    try {
      const history = await kc.getOrderHistory(orderId);
      if (Array.isArray(history) && history.length) {
        const latest = history[history.length - 1];
        const status = String(latest.status || "").toUpperCase();
        if (status === "COMPLETE") {
          const avg = Number(latest.average_price) > 0 ? Number(latest.average_price) : fallbackPrice;
          return { status: "COMPLETE", avgPrice: avg, filledQty: Number(latest.filled_quantity || 0), reason: "" };
        }
        if (status === "REJECTED" || status === "CANCELLED") {
          return {
            status,
            avgPrice: fallbackPrice,
            filledQty: Number(latest.filled_quantity || 0),
            reason: latest.status_message || `Order ${status} by Kite`
          };
        }
      }
    } catch (_) {}
  }
  return { status: "PENDING", avgPrice: fallbackPrice, filledQty: 0, reason: "" };
}

async function getLiveKitePositionQty(tradingsymbol, product = KITE_ORDER_PRODUCT) {
  if (!kc) return null;
  try {
    const pos = await kc.getPositions();
    const netList = Array.isArray(pos?.net) ? pos.net : [];
    const match = netList.find(p => p.tradingsymbol === tradingsymbol && p.product === product);
    if (!match) return 0;
    return Number(match.quantity || 0);
  } catch (_) {
    return null;
  }
}

async function placeKiteSellWithRetry(symbol, qty, product = KITE_ORDER_PRODUCT, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const resp = await kc.placeOrder("regular", {
        exchange: "NFO",
        tradingsymbol: symbol,
        transaction_type: "SELL",
        quantity: qty,
        product,
        validity: "DAY",
        order_type: "MARKET"
      });
      return resp;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries) {
        await sleep(400 * attempt);
      }
    }
  }
  throw lastErr || new Error("Kite SELL order failed after retries");
}

async function openTradePosition(direction, requestedStrike = null, customReason = "Sniper Entry", preferredLots = null) {
  if (config.manualEventBlock) {
    throw new Error("Manual Event Pause is active");
  }
  if (isPositionActionBusy) {
    throw new Error("Order execution already in progress");
  }
  if (state.activeTrade) {
    throw new Error("Active position already open");
  }
  if (getTodaySlHitsCount() >= MAX_DAILY_SL_HITS) {
    throw new Error(`Daily limit reached: ${MAX_DAILY_SL_HITS} loss hits today`);
  }

  isPositionActionBusy = true;
  try {
    if (config.mode === "LIVE") {
      if (!kc || !state.connected) {
        throw new Error("Kite session inactive for LIVE order");
      }
      await refreshMarginsIfNeeded(true);
    }

    const poolBudget = getSizingPoolBudget();
    const capBudget = getPerTradeBudgetCap();
    if (config.mode === "LIVE" && poolBudget <= 0) {
      throw new Error("Insufficient usable margin in Kite account");
    }

    const picked = selectBestStrikeFromChain(direction, requestedStrike, poolBudget, capBudget);
    if (!picked) {
      throw new Error(
        config.mode === "LIVE"
          ? "Insufficient Kite margin or wide bid-ask spread on live ITM/ATM strikes"
          : "No live option strike available in chain"
      );
    }

    const ev = evaluateServerSetups();
    const autoTm = resolveAutoTrailing(ev.adx14, ev.tf5m);
    const smart = computeSmartLotsForStrike(picked.ltp, picked.lotSize);
    const safeLiveMargin = config.mode === "LIVE" ? poolBudget * 0.95 : poolBudget;
    const maxMarginLots = Math.max(1, Math.floor(safeLiveMargin / (picked.ltp * picked.lotSize)));
    const reqLots = Number(preferredLots) > 0 ? Math.max(1, Math.round(Number(preferredLots))) : smart.lots;
    const lots = Math.max(1, Math.min(smart.lots, reqLots, maxMarginLots));
    let qty = Math.max(picked.lotSize, lots * picked.lotSize);

    let isRealOrder = false;
    let orderId = null;
    let actualEntryPrice = picked.ltp;

    if (config.mode === "LIVE") {
      const orderResp = await kc.placeOrder("regular", {
        exchange: "NFO",
        tradingsymbol: picked.symbol,
        transaction_type: "BUY",
        quantity: qty,
        product: KITE_ORDER_PRODUCT,
        validity: "DAY",
        order_type: "MARKET"
      });
      orderId = orderResp && orderResp.order_id ? String(orderResp.order_id) : "";
      const fill = await verifyKiteOrderFill(orderId, picked.ltp);

      if (fill.status === "REJECTED" || fill.status === "CANCELLED") {
        pushAlert("EXIT", `REAL BUY REJECTED (${picked.symbol}): ${fill.reason}`);
        throw new Error(`Kite BUY rejected: ${fill.reason}`);
      }

      isRealOrder = true;
      actualEntryPrice = fill.avgPrice;
      if (fill.filledQty > 0) {
        qty = fill.filledQty;
      }
      await refreshMarginsIfNeeded(true);
    }

    const actualLots = Math.max(1, Math.round(qty / picked.lotSize));
    const initialSl = Number(Math.max(1, actualEntryPrice - autoTm.gap).toFixed(2));
    const nowObj = new Date();
    const entryTimeStr = formatIstTime(nowObj);

    state.activeTrade = {
      symbol: picked.symbol,
      direction,
      strike: picked.strike,
      moneyness: picked.moneyness,
      product: KITE_ORDER_PRODUCT,
      lots: actualLots,
      qty,
      entryPrice: actualEntryPrice,
      ltp: actualEntryPrice,
      peakLtp: actualEntryPrice,
      sl: initialSl,
      costLocked: false,
      trailingMode: `AUTO (${autoTm.mode})`,
      trailingGap: autoTm.gap,
      unrealizedPnl: 0,
      isRealOrder,
      orderId,
      exitRetryNeeded: false,
      entryTime: entryTimeStr,
      openedAt: nowObj.toISOString(),
      reason: customReason
    };
    lastKitePosSyncAt = Date.now();
    lastAutoExitRetryAt = 0;

    pushAlert("BUY", `${isRealOrder ? "REAL NRML" : "PAPER"} BUY ${picked.symbol} [${picked.moneyness}] (${actualLots}L / ${qty}Q) @ ₹${actualEntryPrice} [${entryTimeStr}]`);
    return state.activeTrade;
  } finally {
    isPositionActionBusy = false;
  }
}

async function closeActiveTradePosition(reason = "Manual Exit", skipBrokerSell = false) {
  const t = state.activeTrade;
  if (!t) return null;
  if (isPositionActionBusy) {
    throw new Error("Position exit already in progress");
  }

  isPositionActionBusy = true;
  try {
    let actualExitPrice = Number(t.ltp || t.entryPrice);
    let finalReason = reason;
    const tradeProduct = t.product || KITE_ORDER_PRODUCT;

    if (t.isRealOrder && !skipBrokerSell) {
      if (!kc || !state.connected) {
        t.exitRetryNeeded = true;
        pushAlert("EXIT", `URGENT: Kite offline while exiting ${t.symbol}. Check Kite app!`);
        throw new Error("Kite session offline — exit order could not be placed");
      }

      // Check real Kite net position first so we do not place a duplicate SELL (accidental short)
      const liveQty = await getLiveKitePositionQty(t.symbol, tradeProduct);
      if (liveQty === 0) {
        t.exitRetryNeeded = false;
        finalReason = `${reason} (Synced: Closed on Kite)`;
      } else {
        const sellQty = liveQty !== null && liveQty > 0 ? Math.min(t.qty, liveQty) : t.qty;
        try {
          const sellResp = await placeKiteSellWithRetry(t.symbol, sellQty, tradeProduct, 3);
          const sellId = sellResp && sellResp.order_id ? String(sellResp.order_id) : "";
          const fill = await verifyKiteOrderFill(sellId, actualExitPrice);
          if (fill.status === "REJECTED" || fill.status === "CANCELLED") {
            t.exitRetryNeeded = true;
            pushAlert("EXIT", `URGENT: Kite SELL rejected for ${t.symbol}: ${fill.reason}`);
            throw new Error(`Kite SELL rejected: ${fill.reason}`);
          }
          actualExitPrice = fill.avgPrice;
          t.exitRetryNeeded = false;
          await refreshMarginsIfNeeded(true);
        } catch (err) {
          t.exitRetryNeeded = true;
          pushAlert("EXIT", `URGENT: Failed to exit ${t.symbol}: ${err.message}`);
          throw new Error(`Kite exit order failed: ${err.message}`);
        }
      }
    }

    const calc = calcCharges(t.entryPrice, actualExitPrice, t.qty);
    const now = new Date();

    const closed = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      time: formatIstTime(now),
      entryTime: t.entryTime || (t.openedAt ? formatIstTime(new Date(t.openedAt)) : ""),
      date: getTodayIstKey(),
      closedAt: now.toISOString(),
      reason: finalReason,
      symbol: t.symbol,
      moneyness: t.moneyness || "",
      product: tradeProduct,
      mode: t.isRealOrder ? "LIVE" : "PAPER",
      isRealOrder: Boolean(t.isRealOrder),
      qty: t.qty,
      entryPrice: t.entryPrice,
      exitPrice: actualExitPrice,
      grossPnl: calc.grossPnl,
      charges: calc.charges,
      netPnl: calc.netPnl
    };

    state.tradeHistory.unshift(closed);
    if (state.tradeHistory.length > 100) state.tradeHistory.length = 100;
    state.activeTrade = null;
    lastKitePosSyncAt = 0;
    lastAutoExitRetryAt = 0;

    lockedSideAfterExit = t.direction === "PE" ? "PE" : "CE";
    lastTradeExitTimestamp = Date.now();

    recomputePaperWallet();
    pushAlert("EXIT", `EXIT ${closed.symbol} (${finalReason}) · Net ${closed.netPnl >= 0 ? "+" : ""}₹${closed.netPnl}`);
    return closed;
  } finally {
    isPositionActionBusy = false;
  }
}

async function manageOpenPosition() {
  const t = state.activeTrade;
  if (!t || isPositionActionBusy) return;

  const row = (state.optionChain || []).find(r => r.ceSymbol === t.symbol || r.peSymbol === t.symbol);
  const liveLtp = row
    ? Number(t.direction === "PE" ? row.peLtp : row.ceLtp)
    : Number(t.ltp);

  if (liveLtp > 0) {
    t.ltp = liveLtp;
    if (liveLtp > Number(t.peakLtp || t.entryPrice)) {
      t.peakLtp = liveLtp;
    }
  }

  const gainPts = Number((t.ltp - t.entryPrice).toFixed(2));
  t.unrealizedPnl = Number((gainPts * t.qty).toFixed(2));

  // Periodic real Kite position sync (every 15s) to catch manual exits on Kite mobile app
  if (t.isRealOrder && state.connected && (Date.now() - lastKitePosSyncAt >= 15000)) {
    lastKitePosSyncAt = Date.now();
    const liveQty = await getLiveKitePositionQty(t.symbol, t.product || KITE_ORDER_PRODUCT);
    if (liveQty === 0) {
      try {
        await closeActiveTradePosition("Synced: Closed on Kite App", true);
      } catch (_) {}
      return;
    } else if (liveQty !== null && liveQty > 0 && liveQty < t.qty) {
      t.qty = liveQty;
    }
  }

  // Hard Auto Square-Off at 15:25 IST (with 5s retry throttle if a broker exit fails)
  const win = getModeTimeWindows();
  const hhmm = getCurrentIstHhmm();
  if (hhmm >= win.squareOff) {
    if (Date.now() - lastAutoExitRetryAt < 5000) return;
    lastAutoExitRetryAt = Date.now();
    const hh = String(Math.floor(win.squareOff / 100)).padStart(2, "0");
    const mm = String(win.squareOff % 100).padStart(2, "0");
    try {
      await closeActiveTradePosition(`Auto Square-Off (${hh}:${mm} IST)`);
    } catch (_) {}
    return;
  }

  // Feed stale protection (45s grace so brief network blips don't panic-exit real trades)
  const feedStale = !state.connected || (lastTickChangeAt > 0 && (Date.now() - lastTickChangeAt) > 45000);
  if (feedStale || (state.optionChain && state.optionChain.length > 0 && (!row || liveLtp <= 0))) {
    if (state.connected) {
      try {
        await closeActiveTradePosition("Exit: Feed / Position Unconfirmed");
      } catch (_) {}
    }
    return;
  }

  const gainPct = Number(t.entryPrice) > 0 ? ((gainPts / Number(t.entryPrice)) * 100) : 0;
  const ind = state.indicators || {};
  const adx14 = typeof ind.adx14 === "number" ? ind.adx14 : null;
  const tf5m = ind.trends?.tf5m || "NO DATA";
  const ema3m = typeof ind.ema3mSpreadPts === "number" ? ind.ema3mSpreadPts : ind.emaSpreadPts;
  const vwapDiff = typeof ind.vwapDiffPts === "number" ? ind.vwapDiffPts : null;
  const sideMom = t.direction === "PE" ? state.premiumMomentum?.pe : state.premiumMomentum?.ce;

  const isStrongMove = (
    adx14 !== null && adx14 >= 24 &&
    ((t.direction === "CE" && tf5m === "BULLISH" && (typeof ema3m !== "number" || ema3m >= 6) && (vwapDiff === null || vwapDiff >= 10)) ||
     (t.direction === "PE" && tf5m === "BEARISH" && (typeof ema3m !== "number" || ema3m <= -6) && (vwapDiff === null || vwapDiff <= -10))) &&
    Boolean(sideMom && sideMom.strong)
  );

  if (gainPct >= 18 && !isStrongMove) {
    try {
      await closeActiveTradePosition(`Target Book (${gainPct.toFixed(1)}% · Move Not Strong)`);
    } catch (_) {}
    return;
  }

  if (!t.costLocked && gainPts >= 12) {
    t.costLocked = true;
    t.sl = Math.max(Number(t.sl), Number((t.entryPrice + 3).toFixed(2)));
    pushAlert("TRAIL_SL", `Cost Locked on ${t.symbol} · SL moved to ₹${t.sl}`);
  }

  if (t.peakLtp > t.entryPrice + 10) {
    const trailed = Number((t.peakLtp - Number(t.trailingGap || 22)).toFixed(2));
    if (trailed > Number(t.sl)) {
      t.sl = trailed;
    }
  }

  if (t.ltp <= Number(t.sl)) {
    const isProfitTrail = Number(t.sl) >= Number(t.entryPrice);
    try {
      await closeActiveTradePosition(isProfitTrail ? "Trail SL Profit Lock Hit" : "SL Hit");
    } catch (_) {}
  }
}

async function runMarketTickLoop() {
  if (!kc) {
    state.connected = false;
    evaluateNewsAndTimeGuard();
    return;
  }
  if (isTickLoopRunning) return;
  isTickLoopRunning = true;

  try {
    const instruments = await getNfoNiftyInstruments();
    const todayStr = getTodayIstKey();
    const expiries = Array.from(
      new Set(
        instruments
          .map(i => (i.expiry instanceof Date ? i.expiry.toISOString().slice(0, 10) : String(i.expiry || "").slice(0, 10)))
          .filter(e => e && e >= todayStr)
      )
    ).sort();

    const activeExpiry = expiries[0] || null;
    state.activeExpiry = activeExpiry;

    const spotQuote = await kc.getQuote([NIFTY_INDEX_SYMBOL]);
    const qSpot = spotQuote?.[NIFTY_INDEX_SYMBOL] || {};
    const spotVal = Number(qSpot.last_price || 0);
    const prevClose = Number(qSpot.ohlc?.close || 0);
    if (spotVal > 0) {
      state.prevSpot = state.niftySpot;
      state.niftySpot = spotVal;
      if (prevClose > 0) {
        const diffPts = Number((spotVal - prevClose).toFixed(2));
        const diffPct = Number(((diffPts / prevClose) * 100).toFixed(2));
        state.spotDayChangePts = diffPts;
        state.spotDayChangePct = diffPct;
      }
    }

    const atm = Math.round(state.niftySpot / 50) * 50;
    const strikes = [];
    for (let s = atm - 200; s <= atm + 200; s += 50) strikes.push(s);

    const expInstruments = instruments.filter(i => {
      const exp = i.expiry instanceof Date ? i.expiry.toISOString().slice(0, 10) : String(i.expiry || "").slice(0, 10);
      return exp === activeExpiry && strikes.includes(Number(i.strike));
    });

    const latestNiftyInst = expInstruments.find(i => Number(i.lot_size) > 0)
      || instruments.find(i => i.name === "NIFTY" && Number(i.lot_size) > 0);
    if (latestNiftyInst && Number(latestNiftyInst.lot_size) > 0) {
      state.lotSize = Number(latestNiftyInst.lot_size);
    }

    const quoteKeys = expInstruments.map(i => `NFO:${i.tradingsymbol}`);
    const optQuotes = quoteKeys.length ? await kc.getQuote(quoteKeys) : {};

    let totalCallOi = 0;
    let totalPutOi = 0;
    const rows = strikes.map(k => {
      const ceInst = expInstruments.find(i => Number(i.strike) === k && i.instrument_type === "CE");
      const peInst = expInstruments.find(i => Number(i.strike) === k && i.instrument_type === "PE");
      const ceQ = ceInst ? optQuotes[`NFO:${ceInst.tradingsymbol}`] : null;
      const peQ = peInst ? optQuotes[`NFO:${peInst.tradingsymbol}`] : null;

      const ceOi = Number(ceQ?.oi || 0);
      const peOi = Number(peQ?.oi || 0);
      totalCallOi += ceOi;
      totalPutOi += peOi;

      const ceBid = Number(ceQ?.depth?.buy?.[0]?.price || 0);
      const ceAsk = Number(ceQ?.depth?.sell?.[0]?.price || 0);
      const peBid = Number(peQ?.depth?.buy?.[0]?.price || 0);
      const peAsk = Number(peQ?.depth?.sell?.[0]?.price || 0);

      const ceSpread = (ceBid > 0 && ceAsk > 0) ? Number(Math.max(0, ceAsk - ceBid).toFixed(2)) : 0;
      const peSpread = (peBid > 0 && peAsk > 0) ? Number(Math.max(0, peAsk - peBid).toFixed(2)) : 0;

      const callOiLakhs = Number((ceOi / 100000).toFixed(2));
      const putOiLakhs = Number((peOi / 100000).toFixed(2));
      const rowPcr = ceOi > 0 ? Number((peOi / ceOi).toFixed(2)) : 0;

      return {
        strike: k,
        ceSymbol: ceInst ? ceInst.tradingsymbol : "",
        peSymbol: peInst ? peInst.tradingsymbol : "",
        ceLotSize: Number(ceInst?.lot_size || state.lotSize),
        peLotSize: Number(peInst?.lot_size || state.lotSize),
        ceLtp: Number(ceQ?.last_price || 0),
        peLtp: Number(peQ?.last_price || 0),
        ceSpread,
        peSpread,
        ceAvgPrice: Number(ceQ?.average_price || 0),
        peAvgPrice: Number(peQ?.average_price || 0),
        ceVolume: Number(ceQ?.volume || 0),
        peVolume: Number(peQ?.volume || 0),
        callOiLakhs,
        putOiLakhs,
        pcr: rowPcr
      };
    });

    state.optionChain = rows;

    // Track 1-step ITM strikes first (ATM-50 CE, ATM+50 PE), falling back to ATM if unavailable
    const atmRow = rows.find(r => Number(r.strike) === atm) || null;
    const ceTrackRow = rows.find(r => Number(r.strike) === atm - 50 && Number(r.ceLtp) > 0) || atmRow;
    const peTrackRow = rows.find(r => Number(r.strike) === atm + 50 && Number(r.peLtp) > 0) || atmRow;

    const ceMom = updateOptionPremiumMomentum(
      ceTrackRow?.ceSymbol || "",
      ceTrackRow?.strike || 0,
      ceTrackRow?.ceLtp || 0,
      ceTrackRow?.ceAvgPrice || 0,
      ceTrackRow?.ceVolume || 0
    );
    const peMom = updateOptionPremiumMomentum(
      peTrackRow?.peSymbol || "",
      peTrackRow?.strike || 0,
      peTrackRow?.peLtp || 0,
      peTrackRow?.peAvgPrice || 0,
      peTrackRow?.peVolume || 0
    );

    if (state.activeTrade) {
      const trRow = rows.find(r => r.ceSymbol === state.activeTrade.symbol || r.peSymbol === state.activeTrade.symbol);
      if (trRow) {
        const isPe = state.activeTrade.direction === "PE";
        const trMom = updateOptionPremiumMomentum(
          state.activeTrade.symbol,
          trRow.strike,
          isPe ? trRow.peLtp : trRow.ceLtp,
          isPe ? trRow.peAvgPrice : trRow.ceAvgPrice,
          isPe ? trRow.peVolume : trRow.ceVolume
        );
        if (isPe) state.premiumMomentum.pe = trMom;
        else state.premiumMomentum.ce = trMom;
      }
    }

    state.premiumMomentum = {
      ce: state.activeTrade?.direction === "CE" ? state.premiumMomentum.ce : ceMom,
      pe: state.activeTrade?.direction === "PE" ? state.premiumMomentum.pe : peMom
    };

    const pcr = totalCallOi > 0 ? Number((totalPutOi / totalCallOi).toFixed(2)) : null;
    state.bigPlayer = {
      totalCallOiLakhs: Number((totalCallOi / 100000).toFixed(2)),
      totalPutOiLakhs: Number((totalPutOi / 100000).toFixed(2)),
      pcr,
      smartMoneyBias: pcr === null ? "NEUTRAL" : pcr >= 1.05 ? "BULLISH" : pcr <= 0.95 ? "BEARISH" : "NEUTRAL"
    };

    const sig = `${state.niftySpot}|${rows.map(r => `${r.ceLtp}:${r.peLtp}`).join(",")}`;
    if (sig !== prevChainSig) {
      lastTickChangeAt = Date.now();
      prevChainSig = sig;
    }

    state.connected = true;
    state.lastQuoteError = "";
    state.lastUpdatedAt = new Date().toISOString();

    await refreshCandlesIfNeeded();
    await refreshMarginsIfNeeded();
    evaluateNewsAndTimeGuard();
    await manageOpenPosition();

    const ev = evaluateServerSetups();
    const cooldownMs = clamp(Number(config.cooldownMinutes) || 3, 1, 120) * 60 * 1000;
    const maxTradesDay = clamp(Number(config.maxDailyTrades) || 5, 1, 20);
    const cooldownActive = lastTradeExitTimestamp > 0 && (Date.now() - lastTradeExitTimestamp) < cooldownMs;
    const dailyCapHit = getTodayTradesCount() >= maxTradesDay || getTodaySlHitsCount() >= MAX_DAILY_SL_HITS;

    if (
      config.autoTrading &&
      !config.manualEventBlock &&
      ev.marketActive &&
      !state.activeTrade &&
      !isServerAutoOrderBusy &&
      !isPositionActionBusy &&
      !cooldownActive &&
      !dailyCapHit &&
      !ev.isChoppy
    ) {
      if (ev.ceMet === ev.totalSteps && ev.peMet < ev.totalSteps && lockedSideAfterExit !== "CE") {
        isServerAutoOrderBusy = true;
        try {
          await openTradePosition("CE", null, "Server Smart Auto CE (ITM)");
        } catch (err) {
          pushAlert("EXIT", `Auto CE skipped: ${err.message}`);
        } finally {
          isServerAutoOrderBusy = false;
        }
      } else if (ev.peMet === ev.totalSteps && ev.ceMet < ev.totalSteps && lockedSideAfterExit !== "PE") {
        isServerAutoOrderBusy = true;
        try {
          await openTradePosition("PE", null, "Server Smart Auto PE (ITM)");
        } catch (err) {
          pushAlert("EXIT", `Auto PE skipped: ${err.message}`);
        } finally {
          isServerAutoOrderBusy = false;
        }
      }
    }
  } catch (err) {
    const msg = err && err.message ? err.message : "Quote fetch failed";
    if (/token|session|api_key|invalid/i.test(msg)) {
      state.connected = false;
    }
    state.lastQuoteError = msg;
    evaluateNewsAndTimeGuard();
  } finally {
    isTickLoopRunning = false;
  }
}

function pingSelfDuringMarketHours() {
  const hhmm = getCurrentIstHhmm();
  if (hhmm < 910 || hhmm > 1535) return;
  const url = `${config.publicUrl}/ping`;
  const client = url.startsWith("https://") ? https : http;
  client.get(url, res => {
    res.resume();
  }).on("error", () => {});
}

async function handleKiteCallback(req, res) {
  const requestToken = String(req.query.request_token || "").trim();
  if (!requestToken) {
    return res.json({
      ok: true,
      service: "Ritesh Patidar Pro Fintech Sniper Server",
      product: KITE_ORDER_PRODUCT,
      autoTrading: config.autoTrading,
      mode: config.mode,
      connected: state.connected,
      time: new Date().toISOString()
    });
  }

  try {
    const tempKc = new KiteConnect({ api_key: config.apiKey });
    const session = await tempKc.generateSession(requestToken, config.apiSecret);
    config.accessToken = session.access_token;
    initKiteClient();
    await runMarketTickLoop();
    res.send(
      `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"/></head>` +
      `<body style="font-family:sans-serif;background:#0e1222;color:#f3f5ff;padding:24px;">` +
      `<h3 style="color:#38d9a9;">Kite Session Connected Successfully!</h3>` +
      `<p>Daily access token active hai. Ab wapas apne Sniper Terminal mein jaakar sirf <strong>↻</strong> ya <strong>Check /api/status</strong> dabayein (same Request Token dobara paste na karein).</p>` +
      `<p style="color:#9aa4c7;font-size:13px;">Request Token: <code>${requestToken}</code></p>` +
      `</body></html>`
    );
  } catch (err) {
    res.status(500).send(`Kite Session Error: ${err.message}`);
  }
}

app.get(["/", "/health", "/ping"], handleKiteCallback);
app.get("/api/kite/callback", handleKiteCallback);

app.get("/api/status", (_req, res) => {
  recomputePaperWallet();
  evaluateNewsAndTimeGuard();
  const cooldownMs = clamp(Number(config.cooldownMinutes) || 3, 1, 120) * 60 * 1000;
  const cooldownRemainingMs = lastTradeExitTimestamp > 0
    ? Math.max(0, (lastTradeExitTimestamp + cooldownMs) - Date.now())
    : 0;

  res.json({
    ok: true,
    config: {
      mode: config.mode,
      product: KITE_ORDER_PRODUCT,
      autoTrading: config.autoTrading,
      manualEventBlock: config.manualEventBlock,
      trailingMode: config.trailingMode,
      maxAllocationPct: config.maxAllocationPct,
      reinvestPct: config.reinvestPct,
      cooldownMinutes: config.cooldownMinutes,
      maxDailyTrades: config.maxDailyTrades,
      capital: config.capital
    },
    guards: {
      lockedSideAfterExit,
      cooldownRemainingMs,
      todayTradesCount: getTodayTradesCount(),
      todaySlHitsCount: getTodaySlHitsCount()
    },
    s: state
  });
});

app.post("/api/config", (req, res) => {
  const b = req.body || {};
  if (b.mode === "PAPER" || b.mode === "LIVE") config.mode = b.mode;
  if (typeof b.autoTrading === "boolean") config.autoTrading = b.autoTrading;
  if (typeof b.manualEventBlock === "boolean") config.manualEventBlock = b.manualEventBlock;
  if (typeof b.trailingMode === "string") config.trailingMode = b.trailingMode;
  if (Number(b.maxAllocationPct) > 0) {
    config.maxAllocationPct = clamp(Number(b.maxAllocationPct), 5, 95);
  }
  if (typeof b.reinvestPct === "number") {
    config.reinvestPct = clamp(b.reinvestPct, 0, 100);
  }
  if (Number(b.cooldownMinutes) > 0) {
    config.cooldownMinutes = clamp(Math.round(Number(b.cooldownMinutes)), 1, 120);
  }
  if (Number(b.maxDailyTrades) > 0) {
    config.maxDailyTrades = clamp(Math.round(Number(b.maxDailyTrades)), 1, 20);
  }
  if (Number(b.capital) >= 15000) {
    config.capital = Number(b.capital);
  }
  if (typeof b.apiKey === "string" && b.apiKey.trim()) config.apiKey = b.apiKey.trim();
  if (typeof b.apiSecret === "string" && b.apiSecret.trim()) config.apiSecret = b.apiSecret.trim();
  if (typeof b.accessToken === "string" && b.accessToken.trim()) {
    config.accessToken = b.accessToken.trim();
    initKiteClient();
  }
  recomputePaperWallet();
  evaluateNewsAndTimeGuard();
  res.json({ ok: true, config });
});

app.post("/api/kite/session", async (req, res) => {
  const { apiKey, apiSecret, requestToken } = req.body || {};
  if (apiKey) config.apiKey = String(apiKey).trim();
  if (apiSecret) config.apiSecret = String(apiSecret).trim();
  if (!requestToken) return res.status(400).json({ ok: false, error: "requestToken required" });

  try {
    const tempKc = new KiteConnect({ api_key: config.apiKey });
    const session = await tempKc.generateSession(String(requestToken).trim(), config.apiSecret);
    config.accessToken = session.access_token;
    initKiteClient();
    await runMarketTickLoop();
    res.json({ ok: true, connected: state.connected, accessToken: config.accessToken });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/trigger-sniper", async (req, res) => {
  const { direction, strike, reason, smartLots, maxAllocationPct, reinvestPct } = req.body || {};
  if (direction !== "CE" && direction !== "PE") {
    return res.status(400).json({ ok: false, error: "Invalid direction (CE/PE)" });
  }
  if (Number(maxAllocationPct) > 0) {
    config.maxAllocationPct = clamp(Number(maxAllocationPct), 5, 95);
  }
  if (typeof reinvestPct === "number") {
    config.reinvestPct = clamp(reinvestPct, 0, 100);
  }
  try {
    const trade = await openTradePosition(direction, strike, reason || `Fast Buy ${direction}`, smartLots);
    res.json({ ok: true, isRealOrder: trade.isRealOrder, orderId: trade.orderId, trade });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/manual-exit", async (_req, res) => {
  try {
    const closedTrade = await closeActiveTradePosition("Manual Exit");
    if (!closedTrade) return res.status(400).json({ ok: false, error: "No open position" });
    res.json({ ok: true, closedTrade });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/backtest", async (req, res) => {
  if (!kc || !state.connected) {
    return res.status(400).json({ ok: false, error: "Active Kite session required for real 5m candle backtest" });
  }
  try {
    const qty = Math.max(DEFAULT_LOT_SIZE, Number(req.body?.qty) || DEFAULT_LOT_SIZE);
    const to = new Date();
    const from = new Date(to.getTime() - 5 * 24 * 60 * 60 * 1000);
    const bars = await kc.getHistoricalData(NIFTY_INDEX_TOKEN, "5minute", from, to);
    if (!Array.isArray(bars) || bars.length < 30) {
      return res.status(400).json({ ok: false, error: "Not enough 5m candles returned" });
    }

    const closes = bars.map(b => Number(b.close));
    let wins = 0;
    let losses = 0;
    let netPts = 0;
    let grossWinPts = 0;
    let grossLossPts = 0;
    let peak = 0;
    let maxDd = 0;
    const legs = [];

    for (let i = 22; i < bars.length - 4; i++) {
      const subCloses = closes.slice(0, i + 1);
      const e9 = calcEma(subCloses, 9);
      const e21 = calcEma(subCloses, 21);
      if (e9 === null || e21 === null) continue;
      const spread = e9 - e21;
      const entry = closes[i];
      const exit = closes[i + 3];

      if (spread >= 8) {
        const pts = Number((exit - entry).toFixed(1));
        netPts += pts;
        if (pts >= 0) { wins++; grossWinPts += pts; } else { losses++; grossLossPts += Math.abs(pts); }
        legs.push({ side: "CE", entrySpot: entry, exitSpot: exit, pts, reason: pts >= 0 ? "Target" : "SL", time: formatIstTime(new Date(bars[i].date)) });
        i += 3;
      } else if (spread <= -8) {
        const pts = Number((entry - exit).toFixed(1));
        netPts += pts;
        if (pts >= 0) { wins++; grossWinPts += pts; } else { losses++; grossLossPts += Math.abs(pts); }
        legs.push({ side: "PE", entrySpot: entry, exitSpot: exit, pts, reason: pts >= 0 ? "Target" : "SL", time: formatIstTime(new Date(bars[i].date)) });
        i += 3;
      }

      if (netPts > peak) peak = netPts;
      if (peak - netPts > maxDd) maxDd = peak - netPts;
    }

    const total = wins + losses;
    const winRate = total ? Math.round((wins / total) * 100) : 0;
    const profitFactor = grossLossPts > 0 ? (grossWinPts / grossLossPts).toFixed(2) : "∞";
    const estRupees = Math.round(netPts * 0.55 * qty);

    res.json({
      ok: true,
      data: {
        barsAnalyzed: bars.length,
        fromStamp: formatIstTime(new Date(bars[0].date)),
        toStamp: formatIstTime(new Date(bars[bars.length - 1].date)),
        qtyUsed: qty,
        wins,
        losses,
        winRate,
        netPoints: `${netPts >= 0 ? "+" : ""}${netPts.toFixed(1)} pts`,
        estRupees: `${estRupees >= 0 ? "+" : ""}₹${estRupees.toLocaleString("en-IN")}`,
        profitFactor,
        maxDdPts: maxDd.toFixed(1),
        legs: legs.slice(-10).reverse()
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/multibaggers", async (req, res) => {
  if (!kc || !state.connected) {
    return res.status(400).json({ ok: false, error: "Kite session active karein live stock scan ke liye" });
  }
  try {
    const customSymRaw = String(req.query.symbol || "").trim().toUpperCase().replace(/^NSE:/, "");
    const targets = customSymRaw
      ? [{ name: customSymRaw, symbol: `NSE:${customSymRaw}`, sector: "Custom NSE Search" }]
      : WATCHLIST_STOCKS;

    const syms = targets.map(s => s.symbol);
    const quotes = await kc.getQuote(syms);
    const ranked = targets.map(item => {
      const q = quotes[item.symbol] || {};
      const ltp = Number(q.last_price || 0);
      const prevClose = Number(q.ohlc?.close || ltp);
      const chgPct = prevClose > 0 ? ((ltp - prevClose) / prevClose) * 100 : 0;
      const abilityScore = clamp(Math.round(55 + chgPct * 12), 10, 99);
      return {
        name: item.name,
        sector: item.sector,
        price: ltp,
        chgPct: Number(chgPct.toFixed(2)),
        abilityScore,
        driver: `Day Chg ${chgPct >= 0 ? "+" : ""}${chgPct.toFixed(2)}% · Live Kite NSE Feed`
      };
    })
      .filter(s => s.price > 0)
      .sort((a, b) => b.abilityScore - a.abilityScore);

    if (!ranked.length && customSymRaw) {
      return res.status(404).json({ ok: false, error: `NSE symbol "${customSymRaw}" ke liye live quote nahi mila` });
    }

    res.json({ ok: true, scannedAt: formatIstTime(new Date()), stocks: ranked });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

initKiteClient();
setInterval(runMarketTickLoop, 2000);
setInterval(pingSelfDuringMarketHours, 4 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Ritesh Patidar Sniper Server (${KITE_ORDER_PRODUCT}) running on port ${PORT}`);
});
