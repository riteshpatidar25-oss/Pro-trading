const express = require("express");
const cors = require("cors");
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const { KiteConnect } = require("kiteconnect");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 3000;
const NIFTY_INDEX_SYMBOL = "NSE:NIFTY 50";
const NIFTY_INDEX_TOKEN = 256265;
const DEFAULT_LOT_SIZE = 75;
const MAX_DAILY_SL_HITS = 2;
const KITE_ORDER_PRODUCT = "NRML";
const REQUIRED_CONFIRM_TICKS = 2;
const LOT_PROFIT_TARGET_PCT = 15;
const STAGNATION_EXIT_MINUTES = 25;
const EXPIRY_TIGHT_TIME_HHMM = 1445;
const JOURNAL_FILE_PATH = process.env.JOURNAL_FILE_PATH || path.join(__dirname, "trades.json");

const MIN_3M_EMA_SPREAD = 4.0;
const MIN_ADX_STRENGTH = 18.0;
const MIN_ORB_BREAKOUT = 15.0;
const MAX_ORB_STRETCH = 165.0;
const MIN_VWAP_DIFF = 8.0;
const MAX_VWAP_STRETCH = 180.0;
const MAX_SPOT_OVEREXT = 240.0;
const PE_MAX_PCR = 1.0;
const CE_MIN_PCR = 1.0;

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

const taxConfig = {
  brokeragePerOrder: Number(process.env.TAX_BROKERAGE_PER_ORDER ?? 20),
  sttSellRate: Number(process.env.TAX_STT_SELL_RATE ?? 0.0015),
  txnRate: Number(process.env.TAX_TXN_RATE ?? 0.0003553),
  stampBuyRate: Number(process.env.TAX_STAMP_BUY_RATE ?? 0.00003),
  sebiRate: Number(process.env.TAX_SEBI_RATE ?? 0.000001),
  gstRate: Number(process.env.TAX_GST_RATE ?? 0.18),
  useActualKiteCharges: process.env.USE_ACTUAL_KITE_CHARGES !== "false"
};

const config = {
  mode: process.env.TRADE_MODE === "LIVE" ? "LIVE" : "PAPER",
  autoTrading: process.env.AUTO_TRADING === "true",
  manualEventBlock: false,
  trailingMode: "AUTO",
  maxAllocationPct: 80,
  reinvestPct: 50,
  cooldownMinutes: 15,
  maxDailyTrades: 5,
  capital: 20000,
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
  newsGuard: { status: "FEED OFFLINE", safe: false, reason: "Waiting for live Kite connection" },
  kiteMargin: { availableCash: 0, netMargin: 0, usableMargin: 0, fetchedAt: null },
  paperWallet: { startingCapital: 20000, currentBalance: 20000, compoundingBudget: 20000, totalChargesPaid: 0 },
  bigPlayer: { totalCallOiLakhs: null, totalPutOiLakhs: null, pcr: null, smartMoneyBias: "NEUTRAL" },
  activeTrade: null,
  tradeHistory: [],
  alerts: [],
  journalClearedAt: 0,
  alertsClearedAt: 0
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
let confirmSide = null;
let confirmTickCount = 0;
let lastEntryBlockReason = "Waiting for 8/8 setup";

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function getIstParts(dateObj = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  }).formatToParts(dateObj);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return map;
}

function getCurrentIstHhmm() { const p = getIstParts(new Date()); return Number(p.hour) * 100 + Number(p.minute); }
function getTodayIstKey() { const p = getIstParts(new Date()); return `${p.year}-${p.month}-${p.day}`; }
function formatIstTime(dateObj = new Date()) {
  return new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(dateObj);
}
function getModeTimeWindows() {
  return { entryStart: 920, entryCutoff: 1523, squareOff: 1525, label: "09:20–15:23 IST entry · 15:25 IST auto sq-off (NRML)" };
}

function pushAlert(type, message) {
  state.alerts.unshift({ id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`, type, message, at: new Date().toISOString() });
  if (state.alerts.length > 25) state.alerts.length = 25;
  savePersistedJournal();
}

function calcCharges(entryPrice, exitPrice, qty, overrideCharges = null) {
  const q = Math.max(1, Number(qty) || DEFAULT_LOT_SIZE);
  const buyVal = Math.max(0, Number(entryPrice) || 0) * q;
  const sellVal = Math.max(0, Number(exitPrice) || 0) * q;
  const points = Number((Number(exitPrice || 0) - Number(entryPrice || 0)).toFixed(2));
  const grossPnl = Number((sellVal - buyVal).toFixed(2));

  let charges;
  let chargeSource = "CONFIG_FORMULA";
  if (typeof overrideCharges === "number" && Number.isFinite(overrideCharges) && overrideCharges >= 0) {
    charges = Number(overrideCharges.toFixed(2));
    chargeSource = "KITE_ACTUAL";
  } else {
    const turnover = buyVal + sellVal;
    const brokerage = Math.max(0, Number(taxConfig.brokeragePerOrder || 20)) * 2;
    const stt = sellVal * Math.max(0, Number(taxConfig.sttSellRate || 0));
    const exchTxn = turnover * Math.max(0, Number(taxConfig.txnRate || 0));
    const stampDuty = buyVal * Math.max(0, Number(taxConfig.stampBuyRate || 0));
    const sebi = turnover * Math.max(0, Number(taxConfig.sebiRate || 0));
    const gst = Math.max(0, Number(taxConfig.gstRate || 0)) * (brokerage + exchTxn + sebi);
    charges = Number((brokerage + stt + exchTxn + stampDuty + sebi + gst).toFixed(2));
  }

  const netPnl = Number((grossPnl - charges).toFixed(2));
  return { points, grossPnl, charges, netPnl, chargeSource };
}

function summarizeLedgerByMode(isLiveFilter) {
  const list = (state.tradeHistory || []).filter(t => t && (Boolean(t.isRealOrder) || t.mode === "LIVE") === isLiveFilter);
  let netPnl = 0, charges = 0, points = 0, wins = 0;
  const dayNetMap = new Map();
  for (const t of list) {
    const n = Number(t.netPnl || 0);
    const dt = t.date || t.entryDate || getTodayIstKey();
    netPnl = Number((netPnl + n).toFixed(2));
    charges = Number((charges + Number(t.charges || 0)).toFixed(2));
    points = Number((points + Number(t.points ?? (Number(t.exitPrice || 0) - Number(t.entryPrice || 0)))).toFixed(2));
    if (n > 0) wins += 1;
    dayNetMap.set(dt, Number(((dayNetMap.get(dt) || 0) + n).toFixed(2)));
  }
  const activeDays = dayNetMap.size;
  const winDays = Array.from(dayNetMap.values()).filter(v => v > 0).length;
  const dayWinRatePct = activeDays > 0 ? Number(((winDays / activeDays) * 100).toFixed(1)) : 0;
  const tradeWinRatePct = list.length > 0 ? Number(((wins / list.length) * 100).toFixed(1)) : 0;
  const avgPerDay = activeDays > 0 ? Number((netPnl / activeDays).toFixed(2)) : 0;
  return { trades: list.length, wins, activeDays, winDays, dayWinRatePct, tradeWinRatePct, points, netPnl, charges, avgPerDay };
}

function recomputePaperWallet() {
  const start = Math.max(15000, Number(config.capital) || 20000);
  const paper = summarizeLedgerByMode(false);
  const currentBalance = Number((start + paper.netPnl).toFixed(2));
  const reinvRatio = clamp(Number(config.reinvestPct ?? 50), 0, 100) / 100;
  const compoundingBudget = paper.netPnl > 0 ? Number((start + paper.netPnl * reinvRatio).toFixed(2)) : currentBalance;
  state.paperWallet = { startingCapital: start, currentBalance, compoundingBudget, totalChargesPaid: paper.charges };
}

function loadPersistedJournal() {
  try {
    if (!fs.existsSync(JOURNAL_FILE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(JOURNAL_FILE_PATH, "utf8"));
    if (raw?.config) {
      if (raw.config.mode === "PAPER" || raw.config.mode === "LIVE") config.mode = raw.config.mode;
      if (typeof raw.config.autoTrading === "boolean") config.autoTrading = raw.config.autoTrading;
      if (typeof raw.config.manualEventBlock === "boolean") config.manualEventBlock = raw.config.manualEventBlock;
      if (Number(raw.config.capital) >= 15000) config.capital = Number(raw.config.capital);
      if (Number(raw.config.maxAllocationPct) > 0) config.maxAllocationPct = clamp(Number(raw.config.maxAllocationPct), 5, 95);
      if (typeof raw.config.reinvestPct === "number") config.reinvestPct = clamp(raw.config.reinvestPct, 0, 100);
      if (Number(raw.config.cooldownMinutes) > 0) config.cooldownMinutes = clamp(Math.round(Number(raw.config.cooldownMinutes)), 1, 120);
      if (Number(raw.config.maxDailyTrades) > 0) config.maxDailyTrades = clamp(Math.round(Number(raw.config.maxDailyTrades)), 1, 20);
    }
    if (Array.isArray(raw?.tradeHistory)) state.tradeHistory = raw.tradeHistory.slice(0, 200);
    if (Array.isArray(raw?.alerts)) state.alerts = raw.alerts.slice(0, 25);
    if (raw?.activeTrade && raw.activeTrade.symbol) state.activeTrade = raw.activeTrade;
    if (raw?.lockedSideAfterExit) lockedSideAfterExit = raw.lockedSideAfterExit;
    if (Number(raw?.lastTradeExitTimestamp) > 0) lastTradeExitTimestamp = Number(raw.lastTradeExitTimestamp);
    if (Number(raw?.journalClearedAt) > 0) state.journalClearedAt = Number(raw.journalClearedAt);
    if (Number(raw?.alertsClearedAt) > 0) state.alertsClearedAt = Number(raw.alertsClearedAt);
    recomputePaperWallet();
  } catch (_) {}
}

function savePersistedJournal() {
  try {
    const tmpPath = `${JOURNAL_FILE_PATH}.tmp`;
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({
        updatedAt: new Date().toISOString(),
        config: {
          mode: config.mode,
          autoTrading: config.autoTrading,
          manualEventBlock: config.manualEventBlock,
          capital: config.capital,
          maxAllocationPct: config.maxAllocationPct,
          reinvestPct: config.reinvestPct,
          cooldownMinutes: config.cooldownMinutes,
          maxDailyTrades: config.maxDailyTrades
        },
        activeTrade: state.activeTrade,
        lockedSideAfterExit,
        lastTradeExitTimestamp,
        journalClearedAt: state.journalClearedAt,
        alertsClearedAt: state.alertsClearedAt,
        alerts: state.alerts.slice(0, 25),
        tradeHistory: state.tradeHistory.slice(0, 200)
      }, null, 2),
      "utf8"
    );
    fs.renameSync(tmpPath, JOURNAL_FILE_PATH);
  } catch (_) {}
}

function getTodayTradesCount() {
  const today = getTodayIstKey();
  return state.tradeHistory.filter(t => t && t.date === today && /CE|PE/i.test(String(t.symbol || ""))).length;
}
function getTodaySlHitsCount() {
  const today = getTodayIstKey();
  return state.tradeHistory.filter(t => t && t.date === today && /sl/i.test(String(t.reason || "")) && Number(t.netPnl || 0) < 0).length;
}

function initKiteClient() {
  if (!config.apiKey || !config.accessToken) { kc = null; state.connected = false; return; }
  kc = new KiteConnect({ api_key: config.apiKey });
  kc.setAccessToken(config.accessToken);
}

function evaluateNewsAndTimeGuard() {
  if (config.manualEventBlock) { state.newsGuard = { status: "EVENT PAUSED", safe: false, reason: "Manual Event Pause ON by user" }; return; }
  if (!state.connected) { state.newsGuard = { status: "FEED OFFLINE", safe: false, reason: "Kite session not active" }; return; }
  const win = getModeTimeWindows();
  const hhmm = getCurrentIstHhmm();
  if (hhmm < win.entryStart || hhmm > win.entryCutoff) {
    state.newsGuard = { status: "TIME LOCK", safe: false, reason: `Outside ${win.label}` };
    return;
  }
  state.newsGuard = { status: "SAFE", safe: true, reason: `Clear (${win.label})` };
}

function calcEma(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) ema = values[i] * k + ema * (1 - k);
  return ema;
}

function calcAdx(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period * 2) return null;
  const slice = candles.slice(-Math.max(period * 4, 60));
  const trs = [], plusDms = [], minusDms = [];
  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i], prev = slice[i - 1];
    const high = Number(cur.high), low = Number(cur.low), prevHigh = Number(prev.high), prevLow = Number(prev.low), prevClose = Number(prev.close);
    const upMove = high - prevHigh, downMove = prevLow - low;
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
    const pDi = atr > 0 ? (pDm / atr) * 100 : 0, mDi = atr > 0 ? (mDm / atr) * 100 : 0, sum = pDi + mDi;
    dxs.push(sum > 0 ? (Math.abs(pDi - mDi) / sum) * 100 : 0);
  }
  if (!dxs.length) return null;
  if (dxs.length < period) return Number((dxs.reduce((a, b) => a + b, 0) / dxs.length).toFixed(1));
  let adx = dxs.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxs.length; i++) adx = (adx * (period - 1) + dxs[i]) / period;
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
  const bars = todayBars.length ? todayBars : candles.slice(-12);
  let pvSum = 0, volSum = 0, typicalSum = 0;
  for (const b of bars) {
    const typ = (Number(b.high) + Number(b.low) + Number(b.close)) / 3;
    const vol = Number(b.volume || 0);
    typicalSum += typ;
    if (vol > 0) { pvSum += typ * vol; volSum += vol; }
  }
  return volSum > 0 ? pvSum / volSum : typicalSum / Math.max(1, bars.length);
}

function classifyTfEmaTrend(candles, liveSpot = null, minSpread = 2.5) {
  if (!Array.isArray(candles) || candles.length < 22) return { trend: "NO DATA", spread: null, ema9: null };
  const closes = candles.map(c => Number(c.close));
  const currentPx = Number(liveSpot) > 0 ? Number(liveSpot) : closes[closes.length - 1];
  const liveSeries = [...closes.slice(0, -1), currentPx];
  const e9 = calcEma(liveSeries, 9), e21 = calcEma(liveSeries, 21);
  if (e9 === null || e21 === null) return { trend: "NO DATA", spread: null, ema9: null };
  const spread = Number((e9 - e21).toFixed(1));
  const vwap = calcSessionVwap(candles);
  const recent3 = candles.slice(-3);
  let greenCandles = 0, redCandles = 0;
  for (let i = 0; i < recent3.length; i++) {
    const c = recent3[i], o = Number(c.open || c.close), cl = i === recent3.length - 1 ? currentPx : Number(c.close || 0);
    if (cl > o) greenCandles++; else if (cl < o) redCandles++;
  }
  const aboveVwapStrict = vwap === null ? spread > 0 : currentPx > vwap;
  const belowVwapStrict = vwap === null ? spread < 0 : currentPx < vwap;
  let trend = "SIDEWAYS";
  if (spread >= minSpread && aboveVwapStrict && greenCandles >= 1) trend = "BULLISH";
  else if (spread <= -minSpread && belowVwapStrict && redCandles >= 1) trend = "BEARISH";
  return { trend, spread, ema9: e9 };
}

function getEffective5mFlow(candles, liveSpot) {
  if (!Array.isArray(candles) || candles.length < 2) return "NEUTRAL";
  const lastBar = candles[candles.length - 1], prevBar = candles[candles.length - 2];
  const curOpen = Number(lastBar.open || lastBar.close || 0), curPx = Number(liveSpot) > 0 ? Number(liveSpot) : Number(lastBar.close || 0);
  if (curOpen > 0 && curPx > 0) { if (curPx < curOpen) return "BEARISH"; if (curPx > curOpen) return "BULLISH"; }
  const pOpen = Number(prevBar.open || prevBar.close || 0), pClose = Number(prevBar.close || 0);
  if (pClose > pOpen) return "BULLISH"; if (pClose < pOpen) return "BEARISH";
  return "NEUTRAL";
}

function computeIndicatorsFromCandles(c5m, c3m = null) {
  if (!Array.isArray(c5m) || c5m.length < 25) {
    state.indicators = { hasRealCandles: false, source: "NO_CANDLES", emaSpreadPts: null, ema3mSpreadPts: null, vwapDiffPts: null, adx14: null, orbPts: null, lastClosedCandleDir: "NEUTRAL", spotOverExtensionPts: 0, trends: { tf5m: "NO DATA", tf3m: "NO DATA" }, error: "Insufficient 5m historical candles" };
    return;
  }
  const liveSpot = Number(state.niftySpot) > 0 ? Number(state.niftySpot) : Number(c5m[c5m.length - 1].close);
  const tf5mRes = classifyTfEmaTrend(c5m, liveSpot, 2.5);
  const hasReal3m = Array.isArray(c3m) && c3m.length >= 22;
  const tf3mRes = hasReal3m ? classifyTfEmaTrend(c3m, liveSpot, MIN_3M_EMA_SPREAD) : { trend: "NO DATA", spread: null, ema9: null };
  const emaSpreadPts = tf5mRes.spread, ema3mSpreadPts = tf3mRes.spread;
  const anchorEma9 = tf3mRes.ema9 !== null ? tf3mRes.ema9 : tf5mRes.ema9;
  const spotOverExtensionPts = anchorEma9 !== null ? Number((liveSpot - anchorEma9).toFixed(1)) : 0;
  const lastClosedCandleDir = getEffective5mFlow(c5m, liveSpot);
  const todayKey = getTodayIstKey();
  const todayBars = c5m.filter(c => getTodayIstKeyFromDate(c.date) === todayKey);
  const sessionBars = todayBars.length >= 3 ? todayBars : c5m.slice(-24);
  const sessionVwap = calcSessionVwap(c5m);
  const vwapDiffPts = sessionVwap !== null ? Number((liveSpot - sessionVwap).toFixed(1)) : null;
  const orbBars = sessionBars.slice(0, 3);
  const orbHigh = Math.max(...orbBars.map(b => Number(b.high))), orbLow = Math.min(...orbBars.map(b => Number(b.low)));
  let orbPts = 0;
  if (liveSpot > orbHigh) orbPts = Number((liveSpot - orbHigh).toFixed(1));
  else if (liveSpot < orbLow) orbPts = Number((liveSpot - orbLow).toFixed(1));
  const adx14 = calcAdx(c5m.map((b, idx) => idx !== c5m.length - 1 ? b : { ...b, high: Math.max(Number(b.high), liveSpot), low: Math.min(Number(b.low), liveSpot), close: liveSpot }), 14);
  state.indicators = {
    hasRealCandles: true, source: "KITE_HISTORICAL", emaSpreadPts, ema3mSpreadPts, vwapDiffPts, adx14, orbPts,
    lastClosedCandleDir, spotOverExtensionPts, trends: { tf5m: tf5mRes.trend, tf3m: tf3mRes.trend },
    error: hasReal3m ? null : "3m candles unavailable"
  };
}

async function refreshCandlesIfNeeded() {
  if (!kc) return;
  if (Date.now() - candleCache.fetchedAt < 2500 && candleCache.data) { computeIndicatorsFromCandles(candleCache.data.c5m, candleCache.data.c3m); return; }
  try {
    const to = new Date(), from5m = new Date(to.getTime() - 6 * 86400000), from3m = new Date(to.getTime() - 4 * 86400000);
    const [c5m, c3mFresh] = await Promise.all([
      kc.getHistoricalData(NIFTY_INDEX_TOKEN, "5minute", from5m, to),
      kc.getHistoricalData(NIFTY_INDEX_TOKEN, "3minute", from3m, to).catch(() => null)
    ]);
    const c3m = Array.isArray(c3mFresh) && c3mFresh.length >= 22 ? c3mFresh : (candleCache.data?.c3m || null);
    candleCache = { fetchedAt: Date.now(), data: { c5m, c3m } };
    computeIndicatorsFromCandles(c5m, c3m);
  } catch (err) { state.indicators.error = err?.message || "Historical candle permission error"; }
}

async function getNfoNiftyInstruments() {
  if (!kc) return [];
  if (Date.now() - nfoCache.fetchedAt < 6 * 3600000 && nfoCache.instruments.length) return nfoCache.instruments;
  const allNfo = await kc.getInstruments("NFO");
  nfoCache = { fetchedAt: Date.now(), instruments: allNfo.filter(i => i.name === "NIFTY" && (i.instrument_type === "CE" || i.instrument_type === "PE")) };
  return nfoCache.instruments;
}

async function refreshMarginsIfNeeded(force = false) {
  if (!kc || (!force && Date.now() - marginCache.fetchedAt < 30000)) return;
  try {
    const m = await kc.getMargins("equity");
    const avail = Number(m?.available?.cash || 0), net = Number(m?.net ?? avail);
    state.kiteMargin = { availableCash: avail, netMargin: net, usableMargin: Math.max(0, net), fetchedAt: new Date().toISOString() };
    marginCache.fetchedAt = Date.now();
  } catch (_) {}
}

function getSizingPoolBudget() {
  if (config.mode === "LIVE") return Math.max(0, Number(state.kiteMargin.usableMargin || 0));
  recomputePaperWallet();
  return Math.max(0, Number(state.paperWallet.compoundingBudget || state.paperWallet.currentBalance || config.capital || 20000));
}

function getPerTradeBudgetCap() {
  return Math.max(0, Math.round(getSizingPoolBudget() * (clamp(Number(config.maxAllocationPct) || 80, 5, 95) / 100)));
}

function getMoneynessTag(direction, strike, atm) {
  const k = Number(strike);
  if (k === atm) return "ATM";
  return direction === "CE" ? (k < atm ? "ITM" : "OTM") : (k > atm ? "ITM" : "OTM");
}

function selectBestStrikeFromChain(direction, requestedStrike = null, poolBudget = 0, capBudget = 0) {
  const atm = Math.round(state.niftySpot / 50) * 50, baseLotSize = Number(state.lotSize) || DEFAULT_LOT_SIZE, chain = state.optionChain || [];
  const basePriority = direction === "PE" ? [atm + 50, atm, atm + 100, atm - 50] : [atm - 50, atm, atm - 100, atm + 50];
  const ordered = requestedStrike ? Array.from(new Set([Number(requestedStrike), ...basePriority])) : basePriority;
  const isLive = config.mode === "LIVE", liveHardMax = isLive ? poolBudget * 0.95 : Infinity;
  const inspectRow = (strikeVal) => {
    const row = chain.find(r => Number(r.strike) === Number(strikeVal));
    if (!row) return null;
    const ltp = direction === "PE" ? Number(row.peLtp || 0) : Number(row.ceLtp || 0);
    const sym = direction === "PE" ? row.peSymbol : row.ceSymbol;
    const lotSz = Number(direction === "PE" ? row.peLotSize : row.ceLotSize) || baseLotSize;
    const spread = direction === "PE" ? Number(row.peSpread || 0) : Number(row.ceSpread || 0);
    if (!sym || ltp <= 0 || (isLive && spread > Math.max(5, ltp * 0.03))) return null;
    return { strike: Number(strikeVal), symbol: sym, ltp, lotSize: lotSz, oneLotCost: ltp * lotSz, moneyness: getMoneynessTag(direction, strikeVal, atm) };
  };
  for (const k of ordered) { const item = inspectRow(k); if (item && item.oneLotCost <= capBudget && item.oneLotCost <= liveHardMax) return item; }
  for (const k of Array.from(new Set([atm, direction === "PE" ? atm - 50 : atm + 50, ...ordered]))) { const item = inspectRow(k); if (item && (!isLive || item.oneLotCost <= liveHardMax)) return item; }
  return null;
}

function resolveAutoTrailing(adx14, tf5m) {
  const trending5m = tf5m === "BULLISH" || tf5m === "BEARISH";
  if (typeof adx14 === "number" && adx14 >= 26 && trending5m) return { mode: "AGGRESSIVE", gap: 18 };
  if (typeof adx14 === "number" && adx14 < 18) return { mode: "CONSERVATIVE", gap: 25 };
  return { mode: "NORMAL", gap: 22 };
}

function computeSmartLotsForStrike(ltp, lotSize) {
  const ls = Math.max(1, Number(lotSize) || Number(state.lotSize) || DEFAULT_LOT_SIZE), px = Number(ltp || 0), capRupees = getPerTradeBudgetCap();
  if (px <= 0) return { lots: 1, qty: ls, cost: 0 };
  const lots = Math.max(1, Math.floor(capRupees / (px * ls)));
  return { lots, qty: lots * ls, cost: Math.round(px * lots * ls) };
}

function updateOptionPremiumMomentum(symbol, strike, ltp, avgPrice, volume) {
  const px = Number(ltp || 0), vol = Number(volume || 0), vwap = Number(avgPrice) > 0 ? Number(avgPrice) : px;
  if (!symbol || px <= 0) return { symbol: symbol || "", strike: Number(strike || 0), ltp: px, vwap, volume: vol, higherHigh: false, aboveVwap: false, volRising: false, weakening: false, strong: false, summary: "NO DATA" };
  const prev = premiumTracker.get(symbol) || { lastLtp: px, peakLtp: px, prevPeakLtp: px, lastVol: vol };
  let prevPeak = prev.prevPeakLtp, peak = prev.peakLtp, higherHigh = false;
  if (px > peak) { prevPeak = peak; peak = px; higherHigh = true; } else if (px >= prev.lastLtp || px >= peak * 0.96) { higherHigh = true; }
  const aboveVwap = px >= vwap * 0.99, volRising = vol === 0 || vol >= prev.lastVol * 0.95;
  premiumTracker.set(symbol, { lastLtp: px, peakLtp: peak, prevPeakLtp: prevPeak, lastVol: Math.max(prev.lastVol, vol) });
  return { symbol, strike: Number(strike || 0), ltp: px, vwap: Number(vwap.toFixed(2)), volume: vol, higherHigh, aboveVwap, volRising, weakening: px < peak - 15 || (px < vwap - 6 && px < prev.lastLtp), strong: higherHigh && aboveVwap && volRising, summary: `HH:${higherHigh ? "✓" : "•"} · VWAP:${aboveVwap ? "✓" : "•"} · Vol:${volRising ? "↑" : "•"}` };
}

function evaluateServerSetups() {
  const ind = state.indicators, trends = ind.trends || {}, hasReal = Boolean(state.connected && ind.hasRealCandles);
  const emaSpread3m = hasReal && typeof ind.ema3mSpreadPts === "number" ? ind.ema3mSpreadPts : null;
  const vwapDiff = hasReal && typeof ind.vwapDiffPts === "number" ? ind.vwapDiffPts : null;
  const adx14 = hasReal && typeof ind.adx14 === "number" ? ind.adx14 : null;
  const orbPts = hasReal && typeof ind.orbPts === "number" ? ind.orbPts : null;
  const closedDir = ind.lastClosedCandleDir || "NEUTRAL", overExt = Number(ind.spotOverExtensionPts || 0);
  const pcr = state.connected && typeof state.bigPlayer.pcr === "number" ? state.bigPlayer.pcr : null;
  const guardSafe = Boolean(state.newsGuard?.safe) && !config.manualEventBlock;
  const marketActive = state.connected && (Date.now() - lastTickChangeAt <= 30000);
  const ceMom = state.premiumMomentum?.ce || { strong: false, ltp: 0 }, peMom = state.premiumMomentum?.pe || { strong: false, ltp: 0 };

  const tf5m = trends.tf5m || "NO DATA", tf3m = trends.tf3m || "NO DATA";
  const bothBull = tf3m === "BULLISH" && tf5m === "BULLISH", bothBear = tf3m === "BEARISH" && tf5m === "BEARISH";
  const ceNotStretched = overExt <= MAX_SPOT_OVEREXT && (vwapDiff === null || vwapDiff <= MAX_VWAP_STRETCH);
  const peNotStretched = overExt >= -MAX_SPOT_OVEREXT && (vwapDiff === null || vwapDiff >= -MAX_VWAP_STRETCH);

  const ceMet = [
    emaSpread3m !== null && emaSpread3m >= MIN_3M_EMA_SPREAD && bothBull && ceNotStretched,
    orbPts !== null && orbPts >= MIN_ORB_BREAKOUT && orbPts <= MAX_ORB_STRETCH && ceNotStretched,
    adx14 !== null && adx14 >= MIN_ADX_STRENGTH,
    vwapDiff !== null && vwapDiff >= MIN_VWAP_DIFF && vwapDiff <= MAX_VWAP_STRETCH && closedDir === "BULLISH",
    pcr !== null && pcr >= CE_MIN_PCR, guardSafe, marketActive, state.connected && Number(ceMom.ltp || 0) > 0 && Boolean(ceMom.strong)
  ].filter(Boolean).length;

  const peMet = [
    emaSpread3m !== null && emaSpread3m <= -MIN_3M_EMA_SPREAD && bothBear && peNotStretched,
    orbPts !== null && orbPts <= -MIN_ORB_BREAKOUT && orbPts >= -MAX_ORB_STRETCH && peNotStretched,
    adx14 !== null && adx14 >= MIN_ADX_STRENGTH,
    vwapDiff !== null && vwapDiff <= -MIN_VWAP_DIFF && vwapDiff >= -MAX_VWAP_STRETCH && closedDir === "BEARISH",
    pcr !== null && pcr <= PE_MAX_PCR, guardSafe, marketActive, state.connected && Number(peMom.ltp || 0) > 0 && Boolean(peMom.strong)
  ].filter(Boolean).length;

  const totalSteps = 8;
  let lockChanged = false;
  if (lockedSideAfterExit === "CE" && ceMet <= 6) { lockedSideAfterExit = null; lockChanged = true; }
  else if (lockedSideAfterExit === "PE" && peMet <= 6) { lockedSideAfterExit = null; lockChanged = true; }
  if (lockChanged) savePersistedJournal();

  return { totalSteps, marketActive, ceMet, peMet, isChoppy: tf5m === "SIDEWAYS" || tf3m === "SIDEWAYS" || (!bothBull && !bothBear) || (typeof adx14 === "number" && adx14 < 15 && closedDir === "NEUTRAL"), adx14, tf5m, tf3m };
}

function isSuperStrongSide(direction, ev) {
  const ind = state.indicators || {};
  const vwapDiff = typeof ind.vwapDiffPts === "number" ? ind.vwapDiffPts : null;
  const orbPts = typeof ind.orbPts === "number" ? ind.orbPts : null;
  const overExt = Number(ind.spotOverExtensionPts || 0);
  const adxOk = typeof ev.adx14 === "number" && ev.adx14 >= 26;

  if (direction === "CE") {
    const momOk = Boolean(state.premiumMomentum?.ce?.strong) && Number(state.premiumMomentum?.ce?.ltp || 0) > 0;
    const stretchOk = overExt <= MAX_SPOT_OVEREXT
      && (vwapDiff === null || (vwapDiff >= MIN_VWAP_DIFF && vwapDiff <= MAX_VWAP_STRETCH))
      && (orbPts === null || (orbPts >= MIN_ORB_BREAKOUT && orbPts <= MAX_ORB_STRETCH));
    return ev.tf3m === "BULLISH" && ev.tf5m === "BULLISH" && adxOk && momOk && stretchOk;
  }

  const momOk = Boolean(state.premiumMomentum?.pe?.strong) && Number(state.premiumMomentum?.pe?.ltp || 0) > 0;
  const stretchOk = overExt >= -MAX_SPOT_OVEREXT
    && (vwapDiff === null || (vwapDiff <= -MIN_VWAP_DIFF && vwapDiff >= -MAX_VWAP_STRETCH))
    && (orbPts === null || (orbPts <= -MIN_ORB_BREAKOUT && orbPts >= -MAX_ORB_STRETCH));
  return ev.tf3m === "BEARISH" && ev.tf5m === "BEARISH" && adxOk && momOk && stretchOk;
}

function computeEntryBlockReason(ev, cooldownActive, cooldownMs, dailyCapHit, ceLockActive, peLockActive) {
  if (state.activeTrade) return `Position Open (${state.activeTrade.symbol})`;
  if (!config.autoTrading) return "Auto Trade OFF";
  if (config.manualEventBlock) return "Manual Event Pause ON";
  if (!state.connected) return "Kite Token Pending / Offline";
  if (!state.newsGuard?.safe) return state.newsGuard?.status || "Time Lock";
  if (!ev.marketActive) return "Feed Idle (No New Tick)";
  if (getTodaySlHitsCount() >= MAX_DAILY_SL_HITS) return `Daily SL Cap Hit (${MAX_DAILY_SL_HITS}/${MAX_DAILY_SL_HITS})`;
  if (getTodayTradesCount() >= clamp(Number(config.maxDailyTrades) || 5, 1, 20)) return `Max Daily Trades Reached`;
  if (cooldownActive) {
    const remSec = Math.max(1, Math.ceil(((lastTradeExitTimestamp + cooldownMs) - Date.now()) / 1000));
    return `Cooldown Active (${Math.floor(remSec / 60)}m ${remSec % 60}s)`;
  }
  if (ev.ceMet === 8 && ceLockActive) return "8/8 CE Locked — Wait ≤6/8 Reset or Super-Strong";
  if (ev.peMet === 8 && peLockActive) return "8/8 PE Locked — Wait ≤6/8 Reset or Super-Strong";
  if (ev.ceMet === 8 || ev.peMet === 8) {
    if (ev.isChoppy) return "8/8 Hit but Choppy / 3m-5m Mismatch";
    if (confirmSide && confirmTickCount < REQUIRED_CONFIRM_TICKS) return `Confirming ${confirmSide} (${confirmTickCount}/${REQUIRED_CONFIRM_TICKS} ticks)`;
    return "Ready for Next Tick";
  }
  if (lockedSideAfterExit) return `Lock Active on ${lockedSideAfterExit} (Reset at ≤6/8)`;
  return `Waiting for 8/8 (CE ${ev.ceMet}/8 · PE ${ev.peMet}/8)`;
}

async function verifyKiteOrderFill(orderId, fallbackPrice) {
  if (!kc || !orderId) return { status: "UNKNOWN", avgPrice: fallbackPrice, filledQty: 0, charges: null, reason: "" };
  for (let i = 0; i < 6; i++) {
    await sleep(400);
    try {
      const history = await kc.getOrderHistory(orderId);
      if (Array.isArray(history) && history.length) {
        const latest = history[history.length - 1], status = String(latest.status || "").toUpperCase();
        if (status === "COMPLETE") {
          const explicitCharges = typeof latest.charges === "number" ? latest.charges : null;
          return {
            status: "COMPLETE",
            avgPrice: Number(latest.average_price) > 0 ? Number(latest.average_price) : fallbackPrice,
            filledQty: Number(latest.filled_quantity || 0),
            charges: explicitCharges,
            reason: ""
          };
        }
        if (status === "REJECTED" || status === "CANCELLED") return { status, avgPrice: fallbackPrice, filledQty: Number(latest.filled_quantity || 0), charges: null, reason: latest.status_message || `Order ${status}` };
      }
    } catch (_) {}
  }
  return { status: "PENDING", avgPrice: fallbackPrice, filledQty: 0, charges: null, reason: "" };
}

async function getLiveKitePositionQty(tradingsymbol, product = KITE_ORDER_PRODUCT) {
  if (!kc) return null;
  try {
    const pos = await kc.getPositions();
    const match = (Array.isArray(pos?.net) ? pos.net : []).find(p => p.tradingsymbol === tradingsymbol && p.product === product);
    return match ? Number(match.quantity || 0) : 0;
  } catch (_) { return null; }
}

async function placeKiteSellWithRetry(symbol, qty, product = KITE_ORDER_PRODUCT, maxRetries = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try { return await kc.placeOrder("regular", { exchange: "NFO", tradingsymbol: symbol, transaction_type: "SELL", quantity: qty, product, validity: "DAY", order_type: "MARKET" }); }
    catch (err) { lastErr = err; if (attempt < maxRetries) await sleep(400 * attempt); }
  }
  throw lastErr || new Error("Kite SELL failed");
}

async function openTradePosition(direction, requestedStrike = null, customReason = "Sniper Entry", preferredLots = null) {
  if (config.manualEventBlock) throw new Error("Manual Event Pause is active");
  if (isPositionActionBusy) throw new Error("Order execution already in progress");
  if (state.activeTrade) throw new Error("Active position already open");
  if (getTodaySlHitsCount() >= MAX_DAILY_SL_HITS) throw new Error(`Daily limit reached: ${MAX_DAILY_SL_HITS} loss hits today`);

  isPositionActionBusy = true;
  try {
    if (config.mode === "LIVE") {
      if (!kc || !state.connected) throw new Error("Kite session inactive");
      await refreshMarginsIfNeeded(true);
    }
    const poolBudget = getSizingPoolBudget(), capBudget = getPerTradeBudgetCap();
    if (config.mode === "LIVE" && poolBudget <= 0) throw new Error("Insufficient usable margin in Kite account");
    const picked = selectBestStrikeFromChain(direction, requestedStrike, poolBudget, capBudget);
    if (!picked) throw new Error(config.mode === "LIVE" ? "Insufficient Kite margin or wide spread on ITM/ATM" : "No live option strike available");
    const ev = evaluateServerSetups(), autoTm = resolveAutoTrailing(ev.adx14, ev.tf5m), smart = computeSmartLotsForStrike(picked.ltp, picked.lotSize);
    const maxMarginLots = Math.max(1, Math.floor((config.mode === "LIVE" ? poolBudget * 0.95 : poolBudget) / (picked.ltp * picked.lotSize)));
    const lots = Math.max(1, Math.min(smart.lots, Number(preferredLots) > 0 ? Math.round(Number(preferredLots)) : smart.lots, maxMarginLots));
    let qty = Math.max(picked.lotSize, lots * picked.lotSize);
    let isRealOrder = false, orderId = null, actualEntryPrice = picked.ltp, entryCharges = null;

    if (config.mode === "LIVE") {
      const orderResp = await kc.placeOrder("regular", { exchange: "NFO", tradingsymbol: picked.symbol, transaction_type: "BUY", quantity: qty, product: KITE_ORDER_PRODUCT, validity: "DAY", order_type: "MARKET" });
      orderId = orderResp?.order_id ? String(orderResp.order_id) : "";
      const fill = await verifyKiteOrderFill(orderId, picked.ltp);
      if (fill.status === "REJECTED" || fill.status === "CANCELLED") {
        pushAlert("EXIT", `REAL BUY REJECTED (${picked.symbol}): ${fill.reason}`);
        throw new Error(`Kite BUY rejected: ${fill.reason}`);
      }
      isRealOrder = true; actualEntryPrice = fill.avgPrice;
      if (fill.filledQty > 0) qty = fill.filledQty;
      if (typeof fill.charges === "number") entryCharges = fill.charges;
      await refreshMarginsIfNeeded(true);
    }

    const actualLots = Math.max(1, Math.round(qty / picked.lotSize));
    const totalEntryAmount = Number((actualEntryPrice * qty).toFixed(2));
    const targetProfitRs = Number((totalEntryAmount * (LOT_PROFIT_TARGET_PCT / 100)).toFixed(2));
    const nowObj = new Date();
    state.activeTrade = {
      symbol: picked.symbol, direction, strike: picked.strike, moneyness: picked.moneyness, product: KITE_ORDER_PRODUCT,
      lotSize: picked.lotSize, lots: actualLots, qty, entryPrice: actualEntryPrice, ltp: actualEntryPrice, peakLtp: actualEntryPrice,
      totalEntryAmount, targetProfitRs, profitPctOnAmt: 0, target15Hit: false, holdMode: false, partialBooked15: false, wideSpreadWarning: false,
      sl: Number(Math.max(1, actualEntryPrice - autoTm.gap).toFixed(2)), costLocked: false,
      trailingMode: `AUTO (${autoTm.mode})`, trailingGap: autoTm.gap, unrealizedPnl: 0, isRealOrder, orderId, entryCharges, exitRetryNeeded: false,
      entryDate: getTodayIstKey(), entryTime: formatIstTime(nowObj), openedAt: nowObj.toISOString(), reason: customReason
    };
    confirmSide = null; confirmTickCount = 0;
    savePersistedJournal();
    pushAlert("BUY", `${isRealOrder ? "REAL NRML" : "PAPER"} BUY ${picked.symbol} (${actualLots}L/${qty}Q) @ ₹${actualEntryPrice}`);
    return state.activeTrade;
  } finally { isPositionActionBusy = false; }
}

async function partialCloseActiveTrade(bookQty, reason = "15% Partial Book") {
  const t = state.activeTrade;
  if (!t || isPositionActionBusy || bookQty <= 0 || bookQty >= t.qty) return null;
  isPositionActionBusy = true;
  try {
    let actualExitPrice = Number(t.ltp || t.entryPrice), exitCharges = null;
    const tradeProduct = t.product || KITE_ORDER_PRODUCT;
    if (t.isRealOrder) {
      if (!kc || !state.connected) throw new Error("Kite offline");
      const sellResp = await placeKiteSellWithRetry(t.symbol, bookQty, tradeProduct, 3);
      const fill = await verifyKiteOrderFill(sellResp?.order_id ? String(sellResp.order_id) : "", actualExitPrice);
      if (fill.status === "REJECTED" || fill.status === "CANCELLED") throw new Error(`Kite partial SELL rejected: ${fill.reason}`);
      actualExitPrice = fill.avgPrice;
      if (typeof fill.charges === "number") exitCharges = fill.charges;
      await refreshMarginsIfNeeded(true);
    }
    const calc = calcCharges(t.entryPrice, actualExitPrice, bookQty, exitCharges);
    const now = new Date(), closeDateStr = getTodayIstKey();
    state.tradeHistory.unshift({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, time: formatIstTime(now),
      entryDate: t.entryDate || closeDateStr, entryTime: t.entryTime || "", date: closeDateStr, closedAt: now.toISOString(),
      reason, symbol: t.symbol, moneyness: t.moneyness || "", product: tradeProduct,
      mode: t.isRealOrder ? "LIVE" : "PAPER", isRealOrder: Boolean(t.isRealOrder), qty: bookQty,
      entryPrice: t.entryPrice, exitPrice: actualExitPrice, points: calc.points,
      grossPnl: calc.grossPnl, charges: calc.charges, chargeSource: calc.chargeSource, netPnl: calc.netPnl
    });
    if (state.tradeHistory.length > 200) state.tradeHistory.length = 200;
    const ls = Number(t.lotSize || state.lotSize || DEFAULT_LOT_SIZE);
    t.qty = Math.max(ls, t.qty - bookQty);
    t.lots = Math.max(1, Math.round(t.qty / ls));
    t.partialBooked15 = true;
    t.totalEntryAmount = Number((t.entryPrice * t.qty).toFixed(2));
    t.targetProfitRs = Number((t.totalEntryAmount * (LOT_PROFIT_TARGET_PCT / 100)).toFixed(2));
    recomputePaperWallet();
    savePersistedJournal();
    pushAlert("EXIT", `PARTIAL EXIT ${t.symbol} (${bookQty}Q) · Net ${calc.netPnl >= 0 ? "+" : ""}₹${calc.netPnl} · Runner ${t.qty}Q active`);
    return t;
  } finally { isPositionActionBusy = false; }
}

async function closeActiveTradePosition(reason = "Manual Exit", skipBrokerSell = false) {
  const t = state.activeTrade;
  if (!t || isPositionActionBusy) return null;
  isPositionActionBusy = true;
  try {
    let actualExitPrice = Number(t.ltp || t.entryPrice), finalReason = reason, exitCharges = null;
    const tradeProduct = t.product || KITE_ORDER_PRODUCT;
    if (t.isRealOrder && !skipBrokerSell) {
      if (!kc || !state.connected) { t.exitRetryNeeded = true; savePersistedJournal(); throw new Error("Kite offline"); }
      const liveQty = await getLiveKitePositionQty(t.symbol, tradeProduct);
      if (liveQty === 0) { t.exitRetryNeeded = false; finalReason = `${reason} (Synced: Closed on Kite)`; }
      else {
        try {
          const sellResp = await placeKiteSellWithRetry(t.symbol, liveQty > 0 ? Math.min(t.qty, liveQty) : t.qty, tradeProduct, 3);
          const fill = await verifyKiteOrderFill(sellResp?.order_id ? String(sellResp.order_id) : "", actualExitPrice);
          if (fill.status === "REJECTED" || fill.status === "CANCELLED") { t.exitRetryNeeded = true; savePersistedJournal(); throw new Error(`Kite SELL rejected: ${fill.reason}`); }
          actualExitPrice = fill.avgPrice; t.exitRetryNeeded = false;
          if (typeof fill.charges === "number") exitCharges = fill.charges;
          await refreshMarginsIfNeeded(true);
        } catch (err) {
          t.exitRetryNeeded = true; savePersistedJournal();
          pushAlert("EXIT", `URGENT EXIT FAILED (${t.symbol}): ${err.message}`);
          throw err;
        }
      }
    }
    const actualCharges = (t.isRealOrder && taxConfig.useActualKiteCharges && (typeof t.entryCharges === "number" || typeof exitCharges === "number"))
      ? Number(((t.entryCharges || 0) + (exitCharges || 0)).toFixed(2))
      : null;
    const calc = calcCharges(t.entryPrice, actualExitPrice, t.qty, actualCharges), now = new Date(), closeDateStr = getTodayIstKey();
    const closed = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, time: formatIstTime(now),
      entryDate: t.entryDate || closeDateStr, entryTime: t.entryTime || "", date: closeDateStr, closedAt: now.toISOString(),
      reason: finalReason, symbol: t.symbol, moneyness: t.moneyness || "", product: tradeProduct,
      mode: t.isRealOrder ? "LIVE" : "PAPER", isRealOrder: Boolean(t.isRealOrder), qty: t.qty,
      entryPrice: t.entryPrice, exitPrice: actualExitPrice, points: calc.points,
      grossPnl: calc.grossPnl, charges: calc.charges, chargeSource: calc.chargeSource, netPnl: calc.netPnl
    };
    state.tradeHistory.unshift(closed);
    if (state.tradeHistory.length > 200) state.tradeHistory.length = 200;
    state.activeTrade = null;
    lockedSideAfterExit = t.direction === "PE" ? "PE" : "CE";
    lastTradeExitTimestamp = Date.now();
    recomputePaperWallet();
    savePersistedJournal();
    pushAlert("EXIT", `EXIT ${closed.symbol} (${calc.points >= 0 ? "+" : ""}${calc.points} pts) · Net ${closed.netPnl >= 0 ? "+" : ""}₹${closed.netPnl}`);
    return closed;
  } finally { isPositionActionBusy = false; }
}

async function manageOpenPosition() {
  const t = state.activeTrade;
  if (!t || isPositionActionBusy) return;

  const row = (state.optionChain || []).find(r => r.ceSymbol === t.symbol || r.peSymbol === t.symbol);
  const liveLtp = row ? Number(t.direction === "PE" ? row.peLtp : row.ceLtp) : Number(t.ltp);
  const liveSpread = row ? Number(t.direction === "PE" ? row.peSpread : row.ceSpread) : 0;

  if (liveLtp > 0) {
    t.ltp = liveLtp;
    if (liveLtp > Number(t.peakLtp || t.entryPrice)) t.peakLtp = liveLtp;
  }

  const ls = Number(t.lotSize || state.lotSize || DEFAULT_LOT_SIZE);
  const qty = Math.max(1, Number(t.qty || ls));
  const gainPts = Number((t.ltp - t.entryPrice).toFixed(2));
  t.unrealizedPnl = Number((gainPts * qty).toFixed(2));

  // Slippage / spread check + auto retry for failed LIVE exits
  const spreadLimit = Math.max(5, Number(t.ltp || 0) * 0.03);
  t.wideSpreadWarning = Boolean(t.isRealOrder && liveSpread > spreadLimit);

  if (t.isRealOrder && t.exitRetryNeeded && state.connected && (Date.now() - lastAutoExitRetryAt >= 5000)) {
    lastAutoExitRetryAt = Date.now();
    try { await closeActiveTradePosition("Auto Retry Exit (Previous SELL Failed)"); } catch (_) {}
    return;
  }

  if (t.isRealOrder && state.connected && (Date.now() - lastKitePosSyncAt >= 15000)) {
    lastKitePosSyncAt = Date.now();
    const liveQty = await getLiveKitePositionQty(t.symbol, t.product || KITE_ORDER_PRODUCT);
    if (liveQty === 0) { try { await closeActiveTradePosition("Synced: Closed on Kite App", true); } catch (_) {} return; }
    else if (liveQty > 0 && liveQty < t.qty) { t.qty = liveQty; savePersistedJournal(); }
  }

  const hhmm = getCurrentIstHhmm();
  const win = getModeTimeWindows();
  if (hhmm >= win.squareOff && Date.now() - lastAutoExitRetryAt >= 5000) {
    lastAutoExitRetryAt = Date.now();
    try { await closeActiveTradePosition("Auto Square-Off (15:25 IST)"); } catch (_) {}
    return;
  }

  // Time-based stagnation exit
  const openedMs = t.openedAt ? new Date(t.openedAt).getTime() : 0;
  const ageMin = openedMs > 0 ? (Date.now() - openedMs) / 60000 : 0;
  const ind = state.indicators || {};
  const adx14 = typeof ind.adx14 === "number" ? ind.adx14 : null;
  const tf5m = ind.trends?.tf5m || "NO DATA";
  const tf3m = ind.trends?.tf3m || "NO DATA";
  const ema3m = typeof ind.ema3mSpreadPts === "number" ? ind.ema3mSpreadPts : ind.emaSpreadPts;
  const vwapDiff = typeof ind.vwapDiffPts === "number" ? ind.vwapDiffPts : null;
  const sideMom = t.direction === "PE" ? state.premiumMomentum?.pe : state.premiumMomentum?.ce;

  const isStrongMove = adx14 !== null && adx14 >= 24 && (
    (t.direction === "CE" && tf5m === "BULLISH" && tf3m === "BULLISH" && (typeof ema3m !== "number" || ema3m >= 6) && (vwapDiff === null || vwapDiff >= 10)) ||
    (t.direction === "PE" && tf5m === "BEARISH" && tf3m === "BEARISH" && (typeof ema3m !== "number" || ema3m <= -6) && (vwapDiff === null || vwapDiff <= -10))
  ) && Boolean(sideMom?.strong);

  const entryPctMove = Number(t.entryPrice) > 0 ? (gainPts / Number(t.entryPrice)) * 100 : 0;
  if (ageMin >= STAGNATION_EXIT_MINUTES && Math.abs(entryPctMove) < 6 && (adx14 === null || adx14 < 18) && !isStrongMove) {
    try { await closeActiveTradePosition(`Stagnation Exit (${Math.round(ageMin)}m flat · weak ADX)`); } catch (_) {}
    return;
  }

  // Total entry amount ka 15% target (multi-lot partial book vs 1-lot movement HOLD/EXIT)
  const totalEntryAmount = Number(t.entryPrice || 0) * qty;
  const targetProfitRs = Number((totalEntryAmount * (LOT_PROFIT_TARGET_PCT / 100)).toFixed(2));
  const currentProfitRs = Number((gainPts * qty).toFixed(2));
  const profitPctOnAmt = totalEntryAmount > 0 ? Number(((currentProfitRs / totalEntryAmount) * 100).toFixed(2)) : 0;
  const lots = Math.max(1, Number(t.lots || Math.round(qty / ls)));
  const lock15Price = Number((t.entryPrice * (1 + LOT_PROFIT_TARGET_PCT / 100)).toFixed(2));

  t.totalEntryAmount = Number(totalEntryAmount.toFixed(2));
  t.targetProfitRs = targetProfitRs;
  t.profitPctOnAmt = profitPctOnAmt;
  t.target15Hit = currentProfitRs >= targetProfitRs;
  t.holdMode = false;

  if (currentProfitRs >= targetProfitRs) {
    if (lots > 1 && !t.partialBooked15) {
      const bookLots = Math.max(1, Math.floor(lots / 2));
      const bookQty = Math.min(qty - ls, bookLots * ls);
      if (bookQty > 0) {
        try {
          await partialCloseActiveTrade(bookQty, `15% Multi-Lot Partial Book (${profitPctOnAmt}%)`);
          if (state.activeTrade && Number(state.activeTrade.sl) < lock15Price) {
            state.activeTrade.sl = lock15Price;
            savePersistedJournal();
          }
          return;
        } catch (err) {
          pushAlert("EXIT", `Partial book failed (${t.symbol}): ${err.message}`);
        }
      }
    } else if (isStrongMove) {
      t.holdMode = true;
      if (Number(t.sl) < lock15Price) {
        t.sl = lock15Price;
        savePersistedJournal();
        pushAlert("TRAIL_SL", `🔒 ${t.symbol} 15% Hit (Strong Move) — HOLDING, SL ≥ ₹${t.sl}`);
      }
    } else {
      try { await closeActiveTradePosition(`Target 15% Hit (${profitPctOnAmt}% · Weak Move Exit)`); } catch (_) {}
      return;
    }
  }

  // Expiry / afternoon decay guard
  const isExpiryDay = Boolean(state.activeExpiry && state.activeExpiry === getTodayIstKey());
  const decayFactor = (hhmm >= EXPIRY_TIGHT_TIME_HHMM || isExpiryDay) ? 0.72 : 1.0;
  const baseGap = Number(t.trailingGap || 22) * decayFactor;
  const runnerGap = t.target15Hit
    ? (isStrongMove ? Math.max(10, baseGap * 0.75) : Math.max(8, baseGap * 0.55))
    : baseGap;

  // Normal cost lock (NO breakeven charges buffer)
  if (!t.costLocked && gainPts >= 12) {
    t.costLocked = true;
    t.sl = Math.max(Number(t.sl), Number((t.entryPrice + 3).toFixed(2)));
    savePersistedJournal();
    pushAlert("TRAIL_SL", `Cost Locked ${t.symbol} · SL ₹${t.sl}`);
  }

  if (t.peakLtp > t.entryPrice + 10) {
    const trailed = Number((t.peakLtp - runnerGap).toFixed(2));
    if (trailed > Number(t.sl)) {
      t.sl = trailed;
      savePersistedJournal();
    }
  }

  if (t.ltp <= Number(t.sl)) {
    try { await closeActiveTradePosition(Number(t.sl) >= Number(t.entryPrice) ? "Runner Trail / Profit Lock Hit" : "SL Hit"); } catch (_) {}
  }
}

async function runMarketTickLoop() {
  if (!kc) { state.connected = false; evaluateNewsAndTimeGuard(); return; }
  if (isTickLoopRunning) return;
  isTickLoopRunning = true;
  try {
    const instruments = await getNfoNiftyInstruments(), todayStr = getTodayIstKey();
    const activeExpiry = Array.from(new Set(instruments.map(i => i.expiry instanceof Date ? i.expiry.toISOString().slice(0, 10) : String(i.expiry || "").slice(0, 10)).filter(e => e && e >= todayStr))).sort()[0] || null;
    state.activeExpiry = activeExpiry;
    const spotQuote = await kc.getQuote([NIFTY_INDEX_SYMBOL]), qSpot = spotQuote?.[NIFTY_INDEX_SYMBOL] || {}, spotVal = Number(qSpot.last_price || 0), prevClose = Number(qSpot.ohlc?.close || 0);
    if (spotVal > 0) {
      state.prevSpot = state.niftySpot; state.niftySpot = spotVal;
      if (prevClose > 0) { state.spotDayChangePts = Number((spotVal - prevClose).toFixed(2)); state.spotDayChangePct = Number(((state.spotDayChangePts / prevClose) * 100).toFixed(2)); }
    }
    const atm = Math.round(state.niftySpot / 50) * 50, strikes = [];
    for (let s = atm - 200; s <= atm + 200; s += 50) strikes.push(s);
    const expInstruments = instruments.filter(i => (i.expiry instanceof Date ? i.expiry.toISOString().slice(0, 10) : String(i.expiry || "").slice(0, 10)) === activeExpiry && strikes.includes(Number(i.strike)));
    const latestNiftyInst = expInstruments.find(i => Number(i.lot_size) > 0) || instruments.find(i => i.name === "NIFTY" && Number(i.lot_size) > 0);
    if (latestNiftyInst && Number(latestNiftyInst.lot_size) > 0) state.lotSize = Number(latestNiftyInst.lot_size);
    const quoteKeys = expInstruments.map(i => `NFO:${i.tradingsymbol}`), optQuotes = quoteKeys.length ? await kc.getQuote(quoteKeys) : {};
    let totalCallOi = 0, totalPutOi = 0;
    const rows = strikes.map(k => {
      const ceInst = expInstruments.find(i => Number(i.strike) === k && i.instrument_type === "CE"), peInst = expInstruments.find(i => Number(i.strike) === k && i.instrument_type === "PE");
      const ceQ = ceInst ? optQuotes[`NFO:${ceInst.tradingsymbol}`] : null, peQ = peInst ? optQuotes[`NFO:${peInst.tradingsymbol}`] : null;
      const ceOi = Number(ceQ?.oi || 0), peOi = Number(peQ?.oi || 0);
      totalCallOi += ceOi; totalPutOi += peOi;
      const ceBid = Number(ceQ?.depth?.buy?.[0]?.price || 0), ceAsk = Number(ceQ?.depth?.sell?.[0]?.price || 0), peBid = Number(peQ?.depth?.buy?.[0]?.price || 0), peAsk = Number(peQ?.depth?.sell?.[0]?.price || 0);
      return { strike: k, ceSymbol: ceInst?.tradingsymbol || "", peSymbol: peInst?.tradingsymbol || "", ceLotSize: Number(ceInst?.lot_size || state.lotSize), peLotSize: Number(peInst?.lot_size || state.lotSize), ceLtp: Number(ceQ?.last_price || 0), peLtp: Number(peQ?.last_price || 0), ceSpread: ceBid > 0 && ceAsk > 0 ? Number(Math.max(0, ceAsk - ceBid).toFixed(2)) : 0, peSpread: peBid > 0 && peAsk > 0 ? Number(Math.max(0, peAsk - peBid).toFixed(2)) : 0, ceAvgPrice: Number(ceQ?.average_price || 0), peAvgPrice: Number(peQ?.average_price || 0), ceVolume: Number(ceQ?.volume || 0), peVolume: Number(peQ?.volume || 0), callOiLakhs: Number((ceOi / 100000).toFixed(2)), putOiLakhs: Number((peOi / 100000).toFixed(2)), pcr: ceOi > 0 ? Number((peOi / ceOi).toFixed(2)) : 0 };
    });
    state.optionChain = rows;
    const atmRow = rows.find(r => Number(r.strike) === atm) || null;
    const ceTrackRow = rows.find(r => Number(r.strike) === atm - 50 && Number(r.ceLtp) > 0) || atmRow;
    const peTrackRow = rows.find(r => Number(r.strike) === atm + 50 && Number(r.peLtp) > 0) || atmRow;
    state.premiumMomentum = {
      ce: updateOptionPremiumMomentum(ceTrackRow?.ceSymbol || "", ceTrackRow?.strike || 0, ceTrackRow?.ceLtp || 0, ceTrackRow?.ceAvgPrice || 0, ceTrackRow?.ceVolume || 0),
      pe: updateOptionPremiumMomentum(peTrackRow?.peSymbol || "", peTrackRow?.strike || 0, peTrackRow?.peLtp || 0, peTrackRow?.peAvgPrice || 0, peTrackRow?.peVolume || 0)
    };
    const pcr = totalCallOi > 0 ? Number((totalPutOi / totalCallOi).toFixed(2)) : null;
    state.bigPlayer = { totalCallOiLakhs: Number((totalCallOi / 100000).toFixed(2)), totalPutOiLakhs: Number((totalPutOi / 100000).toFixed(2)), pcr, smartMoneyBias: pcr === null ? "NEUTRAL" : pcr >= 1.05 ? "BULLISH" : pcr <= 0.95 ? "BEARISH" : "NEUTRAL" };
    const sig = `${state.niftySpot}|${rows.map(r => `${r.ceLtp}:${r.peLtp}`).join(",")}`;
    if (sig !== prevChainSig) { lastTickChangeAt = Date.now(); prevChainSig = sig; }
    state.connected = true; state.lastQuoteError = ""; state.lastUpdatedAt = new Date().toISOString();
    await refreshCandlesIfNeeded(); await refreshMarginsIfNeeded(); evaluateNewsAndTimeGuard(); await manageOpenPosition();

    const ev = evaluateServerSetups();
    const cooldownMs = clamp(Number(config.cooldownMinutes) || 15, 1, 120) * 60 * 1000;
    const maxTradesDay = clamp(Number(config.maxDailyTrades) || 5, 1, 20);
    const cooldownActive = lastTradeExitTimestamp > 0 && (Date.now() - lastTradeExitTimestamp) < cooldownMs;
    const dailyCapHit = getTodayTradesCount() >= maxTradesDay || getTodaySlHitsCount() >= MAX_DAILY_SL_HITS;

    const ceOverrideReady = lockedSideAfterExit === "CE" && isSuperStrongSide("CE", ev);
    const peOverrideReady = lockedSideAfterExit === "PE" && isSuperStrongSide("PE", ev);
    const ceLockActive = lockedSideAfterExit === "CE" && !ceOverrideReady;
    const peLockActive = lockedSideAfterExit === "PE" && !peOverrideReady;

    const ceSignalReady = ev.ceMet === ev.totalSteps && ev.peMet < ev.totalSteps && !ceLockActive;
    const peSignalReady = ev.peMet === ev.totalSteps && ev.ceMet < ev.totalSteps && !peLockActive;
    if (ceSignalReady && !peSignalReady) { confirmTickCount = confirmSide === "CE" ? confirmTickCount + 1 : 1; confirmSide = "CE"; }
    else if (peSignalReady && !ceSignalReady) { confirmTickCount = confirmSide === "PE" ? confirmTickCount + 1 : 1; confirmSide = "PE"; }
    else { confirmSide = null; confirmTickCount = 0; }

    lastEntryBlockReason = computeEntryBlockReason(ev, cooldownActive, cooldownMs, dailyCapHit, ceLockActive, peLockActive);

    if (config.autoTrading && !config.manualEventBlock && ev.marketActive && !state.activeTrade && !isServerAutoOrderBusy && !isPositionActionBusy && !cooldownActive && !dailyCapHit && !ev.isChoppy && confirmSide && confirmTickCount >= REQUIRED_CONFIRM_TICKS) {
      const sideToBuy = confirmSide;
      const bypassedLock = lockedSideAfterExit === sideToBuy && isSuperStrongSide(sideToBuy, ev);
      confirmSide = null; confirmTickCount = 0; isServerAutoOrderBusy = true;
      try {
        await openTradePosition(sideToBuy, null, bypassedLock ? `Server Super-Strong Override ${sideToBuy} (Bypass 6/8 Lock)` : `Server Strong Auto ${sideToBuy} (3m+5m 2-Tick)`);
      } catch (err) { pushAlert("EXIT", `Auto ${sideToBuy} skipped: ${err.message}`); }
      finally { isServerAutoOrderBusy = false; }
    }
  } catch (err) {
    const msg = err?.message || "Quote fetch failed";
    if (/token|session|api_key|invalid/i.test(msg)) state.connected = false;
    state.lastQuoteError = msg; evaluateNewsAndTimeGuard();
  } finally { isTickLoopRunning = false; }
}

function pingSelfDuringMarketHours() {
  const hhmm = getCurrentIstHhmm();
  if (hhmm < 910 || hhmm > 1535) return;
  const client = config.publicUrl.startsWith("https://") ? https : http;
  client.get(`${config.publicUrl}/ping`, res => res.resume()).on("error", () => {});
}

async function handleKiteCallback(req, res) {
  const requestToken = String(req.query.request_token || "").trim();
  if (!requestToken) return res.json({ ok: true, service: "Ritesh Patidar Pro Fintech Sniper Server", product: KITE_ORDER_PRODUCT, autoTrading: config.autoTrading, mode: config.mode, connected: state.connected, time: new Date().toISOString() });
  try {
    const tempKc = new KiteConnect({ api_key: config.apiKey });
    const session = await tempKc.generateSession(requestToken, config.apiSecret);
    config.accessToken = session.access_token; initKiteClient(); await runMarketTickLoop();
    res.send(`<!DOCTYPE html><html><body style="font-family:sans-serif;background:#0e1222;color:#f3f5ff;padding:24px;"><h3 style="color:#38d9a9;">Kite Session Connected!</h3></body></html>`);
  } catch (err) { res.status(500).send(`Kite Session Error: ${err.message}`); }
}

app.get(["/", "/health", "/ping"], handleKiteCallback);
app.get("/api/kite/callback", handleKiteCallback);

app.get("/api/status", (_req, res) => {
  recomputePaperWallet(); evaluateNewsAndTimeGuard();
  const ev = evaluateServerSetups();
  const cooldownMs = clamp(Number(config.cooldownMinutes) || 15, 1, 120) * 60 * 1000;
  const cooldownActive = lastTradeExitTimestamp > 0 && (Date.now() - lastTradeExitTimestamp) < cooldownMs;
  const dailyCapHit = getTodayTradesCount() >= clamp(Number(config.maxDailyTrades) || 5, 1, 20) || getTodaySlHitsCount() >= MAX_DAILY_SL_HITS;
  const ceLockActive = lockedSideAfterExit === "CE" && !isSuperStrongSide("CE", ev);
  const peLockActive = lockedSideAfterExit === "PE" && !isSuperStrongSide("PE", ev);
  const entryBlockReason = computeEntryBlockReason(ev, cooldownActive, cooldownMs, dailyCapHit, ceLockActive, peLockActive);

  res.json({
    ok: true,
    config: { mode: config.mode, product: KITE_ORDER_PRODUCT, autoTrading: config.autoTrading, manualEventBlock: config.manualEventBlock, trailingMode: config.trailingMode, maxAllocationPct: config.maxAllocationPct, reinvestPct: config.reinvestPct, cooldownMinutes: config.cooldownMinutes, maxDailyTrades: config.maxDailyTrades, capital: config.capital },
    taxConfig,
    guards: {
      lockedSideAfterExit,
      overrideReadySide: lockedSideAfterExit && isSuperStrongSide(lockedSideAfterExit, ev) ? lockedSideAfterExit : null,
      entryBlockReason: entryBlockReason || lastEntryBlockReason,
      cooldownRemainingMs: lastTradeExitTimestamp > 0 ? Math.max(0, (lastTradeExitTimestamp + cooldownMs) - Date.now()) : 0,
      todayTradesCount: getTodayTradesCount(), todaySlHitsCount: getTodaySlHitsCount(),
      confirmSide, confirmTickCount, requiredConfirmTicks: REQUIRED_CONFIRM_TICKS
    },
    ledgerSummary: { paper: summarizeLedgerByMode(false), live: summarizeLedgerByMode(true) },
    s: state
  });
});

app.post("/api/config", (req, res) => {
  const b = req.body || {};
  if (b.mode === "PAPER" || b.mode === "LIVE") config.mode = b.mode;
  if (typeof b.autoTrading === "boolean") config.autoTrading = b.autoTrading;
  if (typeof b.manualEventBlock === "boolean") config.manualEventBlock = b.manualEventBlock;
  if (typeof b.trailingMode === "string") config.trailingMode = b.trailingMode;
  if (Number(b.maxAllocationPct) > 0) config.maxAllocationPct = clamp(Number(b.maxAllocationPct), 5, 95);
  if (typeof b.reinvestPct === "number") config.reinvestPct = clamp(b.reinvestPct, 0, 100);
  if (Number(b.cooldownMinutes) > 0) config.cooldownMinutes = clamp(Math.round(Number(b.cooldownMinutes)), 1, 120);
  if (Number(b.maxDailyTrades) > 0) config.maxDailyTrades = clamp(Math.round(Number(b.maxDailyTrades)), 1, 20);
  if (Number(b.capital) >= 15000) config.capital = Number(b.capital);
  if (typeof b.apiKey === "string" && b.apiKey.trim()) config.apiKey = b.apiKey.trim();
  if (typeof b.apiSecret === "string" && b.apiSecret.trim()) config.apiSecret = b.apiSecret.trim();
  if (typeof b.accessToken === "string" && b.accessToken.trim()) { config.accessToken = b.accessToken.trim(); initKiteClient(); }

  if (b.taxConfig && typeof b.taxConfig === "object") {
    const tc = b.taxConfig;
    if (Number.isFinite(Number(tc.brokeragePerOrder)) && Number(tc.brokeragePerOrder) >= 0) taxConfig.brokeragePerOrder = Number(tc.brokeragePerOrder);
    if (Number.isFinite(Number(tc.sttSellRate)) && Number(tc.sttSellRate) >= 0) taxConfig.sttSellRate = Number(tc.sttSellRate);
    if (Number.isFinite(Number(tc.txnRate)) && Number(tc.txnRate) >= 0) taxConfig.txnRate = Number(tc.txnRate);
    if (Number.isFinite(Number(tc.stampBuyRate)) && Number(tc.stampBuyRate) >= 0) taxConfig.stampBuyRate = Number(tc.stampBuyRate);
    if (Number.isFinite(Number(tc.sebiRate)) && Number(tc.sebiRate) >= 0) taxConfig.sebiRate = Number(tc.sebiRate);
    if (Number.isFinite(Number(tc.gstRate)) && Number(tc.gstRate) >= 0) taxConfig.gstRate = Number(tc.gstRate);
    if (typeof tc.useActualKiteCharges === "boolean") taxConfig.useActualKiteCharges = tc.useActualKiteCharges;
  }

  recomputePaperWallet(); evaluateNewsAndTimeGuard(); savePersistedJournal();
  res.json({ ok: true, config, taxConfig });
});

app.post("/api/kite/session", async (req, res) => {
  const { apiKey, apiSecret, requestToken } = req.body || {};
  if (apiKey) config.apiKey = String(apiKey).trim();
  if (apiSecret) config.apiSecret = String(apiSecret).trim();
  if (!requestToken) return res.status(400).json({ ok: false, error: "requestToken required" });
  try {
    const tempKc = new KiteConnect({ api_key: config.apiKey });
    const session = await tempKc.generateSession(String(requestToken).trim(), config.apiSecret);
    config.accessToken = session.access_token; initKiteClient(); await runMarketTickLoop();
    res.json({ ok: true, connected: state.connected, accessToken: config.accessToken });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

app.post("/api/trigger-sniper", async (req, res) => {
  const { direction, strike, reason, smartLots, maxAllocationPct, reinvestPct } = req.body || {};
  if (direction !== "CE" && direction !== "PE") return res.status(400).json({ ok: false, error: "Invalid direction" });
  if (Number(maxAllocationPct) > 0) config.maxAllocationPct = clamp(Number(maxAllocationPct), 5, 95);
  if (typeof reinvestPct === "number") config.reinvestPct = clamp(reinvestPct, 0, 100);
  try {
    const trade = await openTradePosition(direction, strike, reason || `Fast Buy ${direction}`, smartLots);
    res.json({ ok: true, isRealOrder: trade.isRealOrder, orderId: trade.orderId, trade });
  } catch (err) { res.status(400).json({ ok: false, error: err.message }); }
});

app.post("/api/manual-exit", async (_req, res) => {
  try {
    const closedTrade = await closeActiveTradePosition("Manual Exit");
    if (!closedTrade) return res.status(400).json({ ok: false, error: "No open position" });
    res.json({ ok: true, closedTrade });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

app.post("/api/kill-switch", async (_req, res) => {
  config.autoTrading = false;
  let closedTrade = null;
  try {
    if (state.activeTrade) closedTrade = await closeActiveTradePosition("KILL SWITCH Exit");
    pushAlert("EXIT", "🚨 KILL SWITCH TRIGGERED — Auto Trade OFF");
    savePersistedJournal();
    res.json({ ok: true, autoTrading: false, closedTrade });
  } catch (err) {
    savePersistedJournal();
    res.status(500).json({ ok: false, autoTrading: false, error: err.message });
  }
});

app.post("/api/journal/clear", (_req, res) => {
  state.tradeHistory = []; lockedSideAfterExit = null; lastTradeExitTimestamp = 0; state.journalClearedAt = Date.now();
  recomputePaperWallet(); savePersistedJournal();
  res.json({ ok: true, journalClearedAt: state.journalClearedAt, paperWallet: state.paperWallet, tradeHistory: state.tradeHistory, hasActiveTrade: Boolean(state.activeTrade) });
});

app.post("/api/alerts/clear", (_req, res) => {
  state.alerts = []; state.alertsClearedAt = Date.now(); savePersistedJournal();
  res.json({ ok: true, alertsClearedAt: state.alertsClearedAt, alerts: [] });
});

app.post("/api/journal/sync", (req, res) => {
  const incoming = Array.isArray(req.body?.tradeHistory) ? req.body.tradeHistory : [];
  const map = new Map();
  for (const t of [...incoming, ...(state.tradeHistory || [])]) {
    if (!t) continue;
    const k = t.id || `${t.date || ""}|${t.time || ""}|${t.symbol || ""}|${t.entryPrice}|${t.exitPrice}|${t.netPnl}`;
    if (!map.has(k)) map.set(k, t);
  }
  state.tradeHistory = Array.from(map.values())
    .sort((a, b) => String(b.closedAt || b.date || "").localeCompare(String(a.closedAt || a.date || "")))
    .slice(0, 200);
  recomputePaperWallet(); savePersistedJournal();
  res.json({ ok: true, count: state.tradeHistory.length, tradeHistory: state.tradeHistory, paperWallet: state.paperWallet });
});

app.get("/api/multibaggers", async (req, res) => {
  if (!kc || !state.connected) return res.status(400).json({ ok: false, error: "Kite session active karein" });
  try {
    const customSymRaw = String(req.query.symbol || "").trim().toUpperCase().replace(/^NSE:/, "");
    const targets = customSymRaw ? [{ name: customSymRaw, symbol: `NSE:${customSymRaw}`, sector: "Custom NSE Search" }] : WATCHLIST_STOCKS;
    const quotes = await kc.getQuote(targets.map(s => s.symbol));
    const ranked = targets.map(item => {
      const q = quotes[item.symbol] || {}, ltp = Number(q.last_price || 0), prevClose = Number(q.ohlc?.close || ltp);
      const chgPct = prevClose > 0 ? ((ltp - prevClose) / prevClose) * 100 : 0;
      return { name: item.name, sector: item.sector, price: ltp, chgPct: Number(chgPct.toFixed(2)), abilityScore: clamp(Math.round(55 + chgPct * 12), 10, 99), driver: `Day Chg ${chgPct >= 0 ? "+" : ""}${chgPct.toFixed(2)}%` };
    }).filter(s => s.price > 0).sort((a, b) => b.abilityScore - a.abilityScore);
    if (!ranked.length && customSymRaw) return res.status(404).json({ ok: false, error: `NSE symbol "${customSymRaw}" not found` });
    res.json({ ok: true, scannedAt: formatIstTime(new Date()), stocks: ranked });
  } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
});

loadPersistedJournal();
initKiteClient();
setInterval(runMarketTickLoop, 2000);
setInterval(pingSelfDuringMarketHours, 4 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Ritesh Patidar Sniper Server (${KITE_ORDER_PRODUCT}) running on port ${PORT}`);
});
