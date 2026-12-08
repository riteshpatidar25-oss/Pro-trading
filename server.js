const express = require("express");
const cors = require("cors");

let KiteConnect = null;
try {
  ({ KiteConnect } = require("kiteconnect"));
} catch (_) {
  KiteConnect = null;
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const DEFAULT_LOT_SIZE = 75;
const PER_LOT_BUDGET_STEP = 15000;
const NIFTY_SPOT_TOKEN = 256265;
const MAX_DAILY_SL_HITS = 2;

const TRAILING_GAPS = {
  CONSERVATIVE: 20,
  NORMAL: 15,
  AGGRESSIVE: 10
};

const HIGH_IMPACT_WINDOWS = [
  { label: "RBI Policy / MPC Window", start: "09:55", end: "10:15" },
  { label: "US Fed / Macro Volatility Guard", start: "19:00", end: "19:15" }
];

const WATCHLIST_EQUITIES = [
  { sym: "HAL", name: "HAL", sector: "Defence" },
  { sym: "BEL", name: "BEL", sector: "Defence Electronics" },
  { sym: "CGPOWER", name: "CG Power", sector: "Power & Grid" },
  { sym: "GVT&D", name: "GE Vernova T&D", sector: "HV Transmission" },
  { sym: "ACE", name: "Action Construction", sector: "Infra & Cranes" },
  { sym: "MCX", name: "MCX India", sector: "Exchange & Commodities" },
  { sym: "CUMMINSIND", name: "Cummins India", sector: "Power & Engines" },
  { sym: "POLYCAB", name: "Polycab India", sector: "Cables & Wires" },
  { sym: "HINDALCO", name: "Hindalco Inds", sector: "Metals & Aluminium" },
  { sym: "TATASTEEL", name: "Tata Steel", sector: "Steel & Metals" },
  { sym: "WABAG", name: "VA Tech Wabag", sector: "Water Infra" },
  { sym: "IONEXCHANG", name: "Ion Exchange", sector: "Water & Specialty" }
];

const state = {
  config: {
    mode: "PAPER",
    autoTrading: false,
    trailingMode: "AUTO",
    capital: 15000,
    apiKey: process.env.KITE_API_KEY || "gekz5nwnv4yy6a3w",
    apiSecret: process.env.KITE_API_SECRET || "996e3uxtwakk563ds298prbzswug90w9",
    accessToken: process.env.KITE_ACCESS_TOKEN || ""
  },
  s: {
    connected: false,
    lastQuoteError: null,
    lastUpdatedAt: null,
    niftySpot: 25921.2,
    lotSize: DEFAULT_LOT_SIZE,
    signalStatus: "WAIT",
    activeExpiry: null,
    optionChain: [],
    indicators: {
      hasRealCandles: false,
      source: "NO_CANDLES",
      emaSpreadPts: null,
      vwapDiffPts: null,
      adx14: null,
      orbPts: null,
      trends: {
        tf5m: "NO DATA",
        tf15m: "NO DATA",
        tf1h: "NO DATA"
      },
      error: null
    },
    newsGuard: {
      status: "LOCKED",
      safe: false,
      reason: "Awaiting live feed & market schedule check"
    },
    kiteMargin: {
      availableCash: 0,
      netMargin: 0,
      usableMargin: 0,
      fetchedAt: null
    },
    paperWallet: {
      startingCapital: 15000,
      currentBalance: 15000,
      totalChargesPaid: 0
    },
    bigPlayer: {
      buildupType: "Long Buildup + Short Covering",
      pcr: 1.28,
      smartMoneyBias: "BULLISH",
      callOiChange: "-9.4L",
      putOiChange: "+24.1L"
    },
    activeTrade: null,
    tradeHistory: [],
    alerts: []
  }
};

let nfoInstrumentsCache = {
  items: [],
  fetchedAt: 0
};
let multiTfCache = {
  c5m: [],
  c15m: [],
  c1h: [],
  fetchedAt: 0
};
let isTradeStepRunning = false;

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const CANDLE_CACHE_MS = 10000;

function resolveAutoTrailingMode() {
  const ind = state.s.indicators || {};
  const trends = ind.trends || {};
  const adx = typeof ind.adx14 === "number" ? ind.adx14 : null;
  const alignedTrend =
    (trends.tf5m === "BULLISH" && trends.tf15m === "BULLISH") ||
    (trends.tf5m === "BEARISH" && trends.tf15m === "BEARISH");

  if (adx !== null && adx >= 30 && alignedTrend) {
    return { mode: "AGGRESSIVE", gap: TRAILING_GAPS.AGGRESSIVE };
  }
  if (adx !== null && adx < 22) {
    return { mode: "CONSERVATIVE", gap: TRAILING_GAPS.CONSERVATIVE };
  }
  return { mode: "NORMAL", gap: TRAILING_GAPS.NORMAL };
}

function calcOptionsCharges(entryPrice, exitPrice, qty, isSellLeg = true) {
  const q = Math.max(1, Number(qty) || DEFAULT_LOT_SIZE);
  const buyVal = Math.max(0, Number(entryPrice) || 0) * q;
  const sellVal = isSellLeg ? Math.max(0, Number(exitPrice) || 0) * q : 0;
  const turnover = buyVal + sellVal;

  const brokerage = isSellLeg ? 40 : 20;
  const stt = isSellLeg ? sellVal * 0.0015 : 0;
  const exchTxn = turnover * 0.0003553;
  const stampDuty = buyVal * 0.00003;
  const sebi = turnover * 0.000001;
  const gst = 0.18 * (brokerage + exchTxn + sebi);

  const totalCharges = Number((brokerage + stt + exchTxn + stampDuty + sebi + gst).toFixed(2));
  const grossPnl = isSellLeg ? Number((sellVal - buyVal).toFixed(2)) : 0;
  const netPnl = Number((grossPnl - totalCharges).toFixed(2));

  return {
    grossPnl,
    charges: totalCharges,
    netPnl
  };
}

function recalculatePaperWallet() {
  const startCap = Math.max(15000, Number(state.config.capital || state.s.paperWallet.startingCapital || 15000));
  const paperTrades = (state.s.tradeHistory || []).filter(t => t && !t.isRealOrder && (t.mode || "PAPER") === "PAPER");
  const totalCharges = Number(paperTrades.reduce((s, t) => s + Number(t.charges || 0), 0).toFixed(2));
  const totalNetPnl = Number(paperTrades.reduce((s, t) => s + Number(t.netPnl || 0), 0).toFixed(2));
  const currentBalance = Number((startCap + totalNetPnl).toFixed(2));

  state.s.paperWallet = {
    startingCapital: startCap,
    currentBalance,
    totalChargesPaid: totalCharges
  };
  return state.s.paperWallet;
}

function getIstParts(dateObj = new Date()) {
  const d = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(d);

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hhmm: `${map.hour}:${map.minute}`
  };
}

function formatIstReadable(dateObj) {
  const d = dateObj instanceof Date && !Number.isNaN(dateObj.getTime()) ? dateObj : new Date();
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  }).format(d);
}

function pushAlert(type, message) {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type,
    message,
    at: new Date().toISOString()
  };
  state.s.alerts.unshift(item);
  if (state.s.alerts.length > 25) state.s.alerts.length = 25;
}

function getTodayTradesCount() {
  const { dateStr } = getIstParts();
  const closedToday = state.s.tradeHistory.filter(t => t && t.date === dateStr).length;
  const openToday = state.s.activeTrade && state.s.activeTrade.openedDate === dateStr ? 1 : 0;
  return closedToday + openToday;
}

function getTodaySlHitsCount() {
  const { dateStr } = getIstParts();
  return state.s.tradeHistory.filter(t => {
    if (!t || t.date !== dateStr) return false;
    return /sl/i.test(String(t.reason || "")) && Number(t.netPnl || 0) < 0;
  }).length;
}

function getTodayRealizedPnl() {
  const { dateStr } = getIstParts();
  return state.s.tradeHistory
    .filter(t => t && t.date === dateStr)
    .reduce((sum, t) => sum + Number(t.netPnl || 0), 0);
}

function evaluateNewsAndEventGuard(connected) {
  const ist = getIstParts();

  for (const win of HIGH_IMPACT_WINDOWS) {
    if (Array.isArray(win.dates) && win.dates.length > 0 && !win.dates.includes(ist.dateStr)) {
      continue;
    }
    if (ist.hhmm >= win.start && ist.hhmm <= win.end) {
      return {
        status: "EVENT LOCK",
        safe: false,
        reason: `${win.label} (${win.start}–${win.end} IST)`
      };
    }
  }

  if (ist.hhmm >= "09:15" && ist.hhmm < "09:18") {
    return {
      status: "OPENING GUARD",
      safe: false,
      reason: "Early opening volatility guard (09:15–09:18 IST)"
    };
  }

  if (ist.hhmm > "15:45" || ist.hhmm < "09:15") {
    return {
      status: "OFF-HOURS",
      safe: false,
      reason: "Outside regular NSE trading window"
    };
  }

  if (!connected) {
    return {
      status: "FEED OFFLINE",
      safe: false,
      reason: "Kite live feed disconnected"
    };
  }

  return {
    status: "SAFE",
    safe: true,
    reason: "No active event restriction"
  };
}

function calcEMA(values, period) {
  if (!Array.isArray(values) || values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function getCandleTrendLabel(candles) {
  if (!Array.isArray(candles) || candles.length < 10) return "NO DATA";
  const closes = candles.map(c => Number(c.close)).filter(n => Number.isFinite(n));
  const fast = calcEMA(closes, 5);
  const slow = calcEMA(closes, 13);
  if (fast === null || slow === null) return "NO DATA";
  const diff = fast - slow;
  if (diff > 3) return "BULLISH";
  if (diff < -3) return "BEARISH";
  return "SIDEWAYS";
}

function calcSessionVWAP(candles, todayDateStr) {
  const dayCandles = (candles || []).filter(c => {
    const d = getIstParts(new Date(c.date));
    return d.dateStr === todayDateStr && Number.isFinite(Number(c.close));
  });

  if (dayCandles.length > 0) {
    let cumPV = 0;
    let cumVol = 0;
    let typicalSum = 0;

    for (const c of dayCandles) {
      const typical = (Number(c.high) + Number(c.low) + Number(c.close)) / 3;
      const vol = Number(c.volume || 0);
      typicalSum += typical;
      if (vol > 0) {
        cumPV += typical * vol;
        cumVol += vol;
      }
    }

    if (cumVol > 0) return cumPV / cumVol;
    return typicalSum / dayCandles.length;
  }

  const recent = (candles || []).slice(-20).filter(c => Number.isFinite(Number(c.close)));
  if (!recent.length) return null;
  const sum = recent.reduce((acc, c) => acc + ((Number(c.high) + Number(c.low) + Number(c.close)) / 3), 0);
  return sum / recent.length;
}

function calcADX14(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 2) return null;

  const trList = [];
  const plusDmList = [];
  const minusDmList = [];

  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const high = Number(curr.high);
    const low = Number(curr.low);
    const prevHigh = Number(prev.high);
    const prevLow = Number(prev.low);
    const prevClose = Number(prev.close);

    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );
    const upMove = high - prevHigh;
    const downMove = prevLow - low;

    const plusDm = (upMove > downMove && upMove > 0) ? upMove : 0;
    const minusDm = (downMove > upMove && downMove > 0) ? downMove : 0;

    trList.push(tr);
    plusDmList.push(plusDm);
    minusDmList.push(minusDm);
  }

  if (trList.length < period) return null;

  let smoothTR = trList.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlusDM = plusDmList.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinusDM = minusDmList.slice(0, period).reduce((a, b) => a + b, 0);

  const dxList = [];
  for (let i = period; i < trList.length; i++) {
    if (i > period) {
      smoothTR = smoothTR - (smoothTR / period) + trList[i];
      smoothPlusDM = smoothPlusDM - (smoothPlusDM / period) + plusDmList[i];
      smoothMinusDM = smoothMinusDM - (smoothMinusDM / period) + minusDmList[i];
    }
    if (smoothTR > 0) {
      const plusDI = (smoothPlusDM / smoothTR) * 100;
      const minusDI = (smoothMinusDM / smoothTR) * 100;
      const diSum = plusDI + minusDI;
      if (diSum > 0) {
        dxList.push((Math.abs(plusDI - minusDI) / diSum) * 100);
      }
    }
  }

  if (dxList.length < period) return null;
  let adx = dxList.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < dxList.length; i++) {
    adx = ((adx * (period - 1)) + dxList[i]) / period;
  }
  return Number(adx.toFixed(1));
}

async function fetchMultiTfCandlesIfNeeded(kc, force = false) {
  const now = Date.now();
  if (!force && multiTfCache.c5m.length > 0 && (now - multiTfCache.fetchedAt) < CANDLE_CACHE_MS) {
    return multiTfCache;
  }
  if (!kc || !state.config.accessToken) return multiTfCache;

  const from5m = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const from15m = new Date(now - 14 * 24 * 60 * 60 * 1000);
  const from1h = new Date(now - 30 * 24 * 60 * 60 * 1000);
  const toDate = new Date(now);

  const [h5, h15, h60] = await Promise.all([
    kc.getHistoricalData(NIFTY_SPOT_TOKEN, "5minute", from5m, toDate, false),
    kc.getHistoricalData(NIFTY_SPOT_TOKEN, "15minute", from15m, toDate, false),
    kc.getHistoricalData(NIFTY_SPOT_TOKEN, "60minute", from1h, toDate, false)
  ]);

  multiTfCache = {
    c5m: Array.isArray(h5) ? h5 : [],
    c15m: Array.isArray(h15) ? h15 : [],
    c1h: Array.isArray(h60) ? h60 : [],
    fetchedAt: now
  };
  return multiTfCache;
}

async function computeRealIndicators(kc, spot) {
  const ist = getIstParts();
  try {
    await fetchMultiTfCandlesIfNeeded(kc, false);
  } catch (err) {
    state.s.indicators = {
      hasRealCandles: false,
      source: "CANDLE_ERROR",
      emaSpreadPts: null,
      vwapDiffPts: null,
      adx14: null,
      orbPts: null,
      trends: { tf5m: "NO DATA", tf15m: "NO DATA", tf1h: "NO DATA" },
      error: (err && err.message) || "Historical candles fetch failed"
    };
    return;
  }

  const c5m = multiTfCache.c5m;
  if (!c5m.length) {
    state.s.indicators = {
      hasRealCandles: false,
      source: "NO_CANDLES",
      emaSpreadPts: null,
      vwapDiffPts: null,
      adx14: null,
      orbPts: null,
      trends: { tf5m: "NO DATA", tf15m: "NO DATA", tf1h: "NO DATA" },
      error: "No candle bars returned"
    };
    return;
  }

  const closes5m = c5m.map(c => Number(c.close)).filter(n => Number.isFinite(n));
  const ema9 = calcEMA(closes5m, 9);
  const ema21 = calcEMA(closes5m, 21);
  const emaSpreadPts = (ema9 !== null && ema21 !== null) ? Number((ema9 - ema21).toFixed(1)) : null;

  const vwap = calcSessionVWAP(c5m, ist.dateStr);
  const vwapDiffPts = (vwap !== null && Number.isFinite(spot)) ? Number((spot - vwap).toFixed(1)) : null;

  const adx14 = calcADX14(c5m, 14);

  const todayCandles = c5m.filter(c => getIstParts(new Date(c.date)).dateStr === ist.dateStr);
  let orbPts = null;
  if (todayCandles.length >= 1) {
    const openingSlice = todayCandles.slice(0, Math.min(3, todayCandles.length));
    const orbHigh = Math.max(...openingSlice.map(c => Number(c.high)));
    const orbLow = Math.min(...openingSlice.map(c => Number(c.low)));
    if (spot > orbHigh) orbPts = Number((spot - orbHigh).toFixed(1));
    else if (spot < orbLow) orbPts = Number((spot - orbLow).toFixed(1));
    else orbPts = Number((spot - ((orbHigh + orbLow) / 2)).toFixed(1));
  } else if (c5m.length >= 3) {
    const last3 = c5m.slice(-3);
    const rHigh = Math.max(...last3.map(c => Number(c.high)));
    const rLow = Math.min(...last3.map(c => Number(c.low)));
    orbPts = Number((spot - ((rHigh + rLow) / 2)).toFixed(1));
  }

  state.s.indicators = {
    hasRealCandles: emaSpreadPts !== null && adx14 !== null,
    source: "KITE_MULTI_TF_CANDLES",
    emaSpreadPts,
    vwapDiffPts,
    adx14,
    orbPts,
    trends: {
      tf5m: getCandleTrendLabel(c5m),
      tf15m: getCandleTrendLabel(multiTfCache.c15m),
      tf1h: getCandleTrendLabel(multiTfCache.c1h)
    },
    error: null
  };
}

function runRealCandleBacktest(candles, qtyPerTrade) {
  const valid = (Array.isArray(candles) ? candles : []).filter(
    c => c && Number.isFinite(Number(c.open)) && Number.isFinite(Number(c.high)) && Number.isFinite(Number(c.low)) && Number.isFinite(Number(c.close)) && c.date
  );

  if (valid.length < 30) {
    return {
      ok: false,
      error: "Real 5m historical candles available nahi hain (kam se kam 30 bars chahiye). Pehle Kite session generate/sync karein."
    };
  }

  const fromStamp = formatIstReadable(new Date(valid[0].date));
  const toStamp = formatIstReadable(new Date(valid[valid.length - 1].date));

  const targetPts = 35;
  const slPts = 15;
  const holdBars = 12;

  const trades = [];
  let wins = 0;
  let losses = 0;
  let grossWinPts = 0;
  let grossLossPts = 0;
  let netPts = 0;
  let peakPts = 0;
  let maxDdPts = 0;
  let lastTradeExitIdx = -1;

  for (let i = 22; i < valid.length - 1; i++) {
    if (i <= lastTradeExitIdx) continue;

    const sliceUpToNow = valid.slice(0, i + 1);
    const closes = sliceUpToNow.map(b => Number(b.close));
    const ema9 = calcEMA(closes, 9);
    const ema21 = calcEMA(closes, 21);
    const adx = calcADX14(sliceUpToNow, 14);
    const barDateIst = getIstParts(new Date(valid[i].date));
    const vwap = calcSessionVWAP(sliceUpToNow, barDateIst.dateStr);

    if (ema9 === null || ema21 === null || adx === null) continue;

    const closeNow = Number(valid[i].close);
    const emaSpread = ema9 - ema21;
    const vwapDiff = vwap !== null ? (closeNow - vwap) : 0;

    let side = null;
    if (emaSpread >= 8 && adx >= 20 && (vwap === null || vwapDiff >= 5)) {
      side = "CE";
    } else if (emaSpread <= -8 && adx >= 20 && (vwap === null || vwapDiff <= -5)) {
      side = "PE";
    }

    if (!side) continue;

    const entrySpot = closeNow;
    let exitSpot = closeNow;
    let exitIdx = Math.min(valid.length - 1, i + holdBars);
    let exitReason = "Time Exit";

    for (let j = i + 1; j <= exitIdx; j++) {
      const bar = valid[j];
      const h = Number(bar.high);
      const l = Number(bar.low);
      const c = Number(bar.close);

      if (side === "CE") {
        const favMove = h - entrySpot;
        const advMove = entrySpot - l;
        if (favMove >= targetPts) {
          exitSpot = +(entrySpot + targetPts).toFixed(2);
          exitReason = "Target (+35 pts)";
          exitIdx = j;
          break;
        }
        if (advMove >= slPts) {
          exitSpot = +(entrySpot - slPts).toFixed(2);
          exitReason = "SL (-15 pts)";
          exitIdx = j;
          break;
        }
        exitSpot = c;
      } else {
        const favMove = entrySpot - l;
        const advMove = h - entrySpot;
        if (favMove >= targetPts) {
          exitSpot = +(entrySpot - targetPts).toFixed(2);
          exitReason = "Target (+35 pts)";
          exitIdx = j;
          break;
        }
        if (advMove >= slPts) {
          exitSpot = +(entrySpot + slPts).toFixed(2);
          exitReason = "SL (-15 pts)";
          exitIdx = j;
          break;
        }
        exitSpot = c;
      }
    }

    const ptsEarned = side === "CE"
      ? Number((exitSpot - entrySpot).toFixed(1))
      : Number((entrySpot - exitSpot).toFixed(1));

    if (ptsEarned >= 0) {
      wins += 1;
      grossWinPts += ptsEarned;
    } else {
      losses += 1;
      grossLossPts += Math.abs(ptsEarned);
    }

    netPts = Number((netPts + ptsEarned).toFixed(1));
    if (netPts > peakPts) peakPts = netPts;
    const dd = Number((peakPts - netPts).toFixed(1));
    if (dd > maxDdPts) maxDdPts = dd;

    lastTradeExitIdx = exitIdx;
    trades.push({
      side,
      entrySpot: entrySpot.toFixed(1),
      exitSpot: Number(exitSpot).toFixed(1),
      pts: ptsEarned,
      reason: exitReason,
      time: formatIstReadable(new Date(valid[i].date))
    });
  }

  const totalTrades = trades.length;
  const winRate = totalTrades > 0 ? Math.round((wins / totalTrades) * 100) : 0;
  const profitFactor = grossLossPts > 0
    ? (grossWinPts / grossLossPts).toFixed(2)
    : (grossWinPts > 0 ? "MAX" : "0.00");
  const estRupees = Math.round(netPts * (Number(qtyPerTrade) || DEFAULT_LOT_SIZE));

  return {
    ok: true,
    data: {
      source: "KITE_5M_HISTORICAL",
      fromStamp,
      toStamp,
      barsAnalyzed: valid.length,
      trades: totalTrades,
      wins,
      losses,
      winRate,
      profitFactor,
      maxDdPts: maxDdPts.toFixed(1),
      netPoints: `${netPts >= 0 ? "+" : ""}${netPts.toFixed(1)} pts`,
      estRupees: `${estRupees >= 0 ? "+" : ""}₹${estRupees.toLocaleString("en-IN")}`,
      qtyUsed: Number(qtyPerTrade) || DEFAULT_LOT_SIZE,
      legs: trades.slice(-8).reverse()
    }
  };
}

function getCurrentLotSize() {
  const ls = Number(state.s.lotSize);
  return Number.isFinite(ls) && ls > 0 ? ls : DEFAULT_LOT_SIZE;
}

function getLotPlanFromBudget(budget, lotSize = getCurrentLotSize()) {
  const amt = Math.max(0, Number(budget) || 0);
  const ls = Math.max(1, Number(lotSize) || DEFAULT_LOT_SIZE);
  const lots = Math.max(1, Math.floor(Math.max(PER_LOT_BUDGET_STEP, amt) / PER_LOT_BUDGET_STEP));
  return {
    finalLots: lots,
    lotSize: ls,
    qty: lots * ls,
    nextLotTarget: (lots + 1) * PER_LOT_BUDGET_STEP,
    effectiveBudget: Number(amt.toFixed(2))
  };
}

function pickBestAffordableStrike(dir, spot, availableBudget, fallbackLotSize) {
  const atm = Math.round(spot / 50) * 50;
  const preferredOrder = [atm, atm - 50, atm + 50, atm - 100, atm + 100, atm - 150, atm + 150];
  const chain = Array.isArray(state.s.optionChain) ? state.s.optionChain : [];

  for (const k of preferredOrder) {
    const row = chain.find(r => Number(r.strike) === Number(k));
    if (!row) continue;
    const ltp = dir === "PE" ? Number(row.peLtp || 0) : Number(row.ceLtp || 0);
    const sym = dir === "PE" ? row.peSymbol : row.ceSymbol;
    const ls = Number(dir === "PE" ? row.peLotSize : row.ceLotSize) || fallbackLotSize;
    if (sym && ltp > 0 && (ltp * ls) <= availableBudget) {
      return {
        strike: Number(k),
        symbol: sym,
        entryPrice: Number(ltp.toFixed(2)),
        lotSize: ls
      };
    }
  }

  const atmRow = chain.find(r => Number(r.strike) === Number(atm));
  const atmLtp = atmRow ? (dir === "PE" ? Number(atmRow.peLtp || 0) : Number(atmRow.ceLtp || 0)) : 0;
  const atmSym = atmRow && (dir === "PE" ? atmRow.peSymbol : atmRow.ceSymbol)
    ? (dir === "PE" ? atmRow.peSymbol : atmRow.ceSymbol)
    : `NIFTY ${atm} ${dir}`;
  const atmLotSize = Number(atmRow && (dir === "PE" ? atmRow.peLotSize : atmRow.ceLotSize)) || fallbackLotSize;

  return {
    strike: atm,
    symbol: atmSym,
    entryPrice: atmLtp > 0 ? Number(atmLtp.toFixed(2)) : 120.0,
    lotSize: atmLotSize
  };
}

function createKcClient() {
  if (!KiteConnect || !state.config.apiKey) return null;
  const kc = new KiteConnect({ api_key: state.config.apiKey });
  if (state.config.accessToken) {
    kc.setAccessToken(state.config.accessToken);
  }
  return kc;
}

async function fetchKiteWalletMargin(kc) {
  if (!kc || !state.config.accessToken) return state.s.kiteMargin;
  try {
    const margins = await kc.getMargins("equity");
    const eq = margins && (margins.equity || margins);
    const avail = eq && eq.available ? eq.available : {};
    const liveBal = Number(avail.live_balance ?? avail.cash ?? 0);
    const netBal = Number(eq && eq.net ? eq.net : liveBal);
    const usable = Math.max(0, liveBal > 0 ? liveBal : netBal);

    state.s.kiteMargin = {
      availableCash: Number(liveBal.toFixed(2)),
      netMargin: Number(netBal.toFixed(2)),
      usableMargin: Number(usable.toFixed(2)),
      fetchedAt: new Date().toISOString()
    };
  } catch (_) {}
  return state.s.kiteMargin;
}

async function getCachedNiftyNfoInstruments(kc) {
  const now = Date.now();
  if (nfoInstrumentsCache.items.length > 0 && (now - nfoInstrumentsCache.fetchedAt) < SIX_HOURS_MS) {
    return nfoInstrumentsCache.items;
  }
  const allNfo = await kc.getInstruments("NFO");
  const niftyOpts = (Array.isArray(allNfo) ? allNfo : []).filter(
    inst => inst && inst.name === "NIFTY" && (inst.instrument_type === "CE" || inst.instrument_type === "PE") && inst.expiry
  );
  nfoInstrumentsCache = {
    items: niftyOpts,
    fetchedAt: now
  };
  return niftyOpts;
}

function selectNearestExpiryContracts(instruments, spot) {
  if (!instruments.length) return { expiryStr: null, byStrike: {}, detectedLotSize: null };
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const uniqueExpiries = Array.from(
    new Set(
      instruments
        .map(i => new Date(i.expiry))
        .filter(d => !Number.isNaN(d.getTime()) && d >= todayStart)
        .map(d => d.toISOString().slice(0, 10))
    )
  ).sort();

  const chosenExpiry = uniqueExpiries[0] || null;
  if (!chosenExpiry) return { expiryStr: null, byStrike: {}, detectedLotSize: null };

  const atm = Math.round(spot / 50) * 50;
  const minStrike = atm - 150;
  const maxStrike = atm + 150;

  const filtered = instruments.filter(i => {
    const expStr = new Date(i.expiry).toISOString().slice(0, 10);
    const strike = Number(i.strike);
    return expStr === chosenExpiry && strike >= minStrike && strike <= maxStrike && strike % 50 === 0;
  });

  let detectedLotSize = null;
  const byStrike = {};
  for (const inst of filtered) {
    if (!detectedLotSize && Number(inst.lot_size) > 0) {
      detectedLotSize = Number(inst.lot_size);
    }
    const k = Number(inst.strike);
    if (!byStrike[k]) byStrike[k] = { strike: k, CE: null, PE: null };
    if (inst.instrument_type === "CE") byStrike[k].CE = inst;
    if (inst.instrument_type === "PE") byStrike[k].PE = inst;
  }

  return { expiryStr: chosenExpiry, byStrike, detectedLotSize };
}

function getPartialBookLotsForMilestone(t, milestonePts) {
  const ls = Number(t.lotSize || getCurrentLotSize()) || DEFAULT_LOT_SIZE;
  const remainingLots = Math.max(0, Math.floor(Number(t.qty || 0) / ls));
  const initialLots = Math.max(remainingLots, Number(t.initialLots || t.lots || 1));

  if (remainingLots <= 0) return 0;

  if (initialLots === 1) {
    return milestonePts >= 300 ? 1 : 0;
  }

  if (initialLots === 2) {
    if (milestonePts >= 200) return remainingLots;
    if (milestonePts >= 100 && remainingLots > 1) return 1;
    return 0;
  }

  if (milestonePts >= 300) return remainingLots;
  if (milestonePts >= 200 && remainingLots > 1) return 1;
  if (milestonePts >= 100 && remainingLots > 1) return 1;
  return 0;
}

async function bookPartialLotsInternal(bookLots, reasonText) {
  const t = state.s.activeTrade;
  if (!t || bookLots <= 0) return null;

  const ls = Number(t.lotSize || getCurrentLotSize()) || DEFAULT_LOT_SIZE;
  const currentLots = Math.max(0, Math.floor(Number(t.qty || 0) / ls));
  const actualLots = Math.min(currentLots, Number(bookLots));
  const actualCloseQty = actualLots * ls;
  if (actualCloseQty <= 0) return null;

  let exitOrderId = null;
  if (t.isRealOrder && state.config.mode === "LIVE") {
    const kc = createKcClient();
    if (kc && state.config.accessToken) {
      const exitResp = await kc.placeOrder("regular", {
        exchange: "NFO",
        tradingsymbol: t.symbol,
        transaction_type: "SELL",
        quantity: actualCloseQty,
        product: "MIS",
        order_type: "MARKET"
      });
      exitOrderId = (exitResp && exitResp.order_id) || `PART-${Date.now()}`;
    }
  }

  const now = new Date();
  const ist = getIstParts(now);
  const chargeCalc = (!t.isRealOrder && (t.mode || "PAPER") === "PAPER")
    ? calcOptionsCharges(t.entryPrice, t.ltp, actualCloseQty, true)
    : {
        grossPnl: Math.round(Number((t.ltp - t.entryPrice).toFixed(2)) * actualCloseQty),
        charges: 0,
        netPnl: Math.round(Number((t.ltp - t.entryPrice).toFixed(2)) * actualCloseQty)
      };

  const remainingQty = Math.max(0, Number(t.qty || 0) - actualCloseQty);
  const remainingLots = Math.max(0, Math.floor(remainingQty / ls));

  const partialRow = {
    id: Date.now() + Math.floor(Math.random() * 1000),
    timestamp: now.toISOString(),
    date: ist.dateStr,
    time: ist.hhmm,
    symbol: t.symbol,
    reason: reasonText,
    mode: t.mode || "PAPER",
    isRealOrder: Boolean(t.isRealOrder),
    orderId: exitOrderId || t.orderId || null,
    lotSize: ls,
    lots: actualLots,
    qty: actualCloseQty,
    entryPrice: t.entryPrice,
    exitPrice: t.ltp,
    grossPnl: chargeCalc.grossPnl,
    charges: chargeCalc.charges,
    netPnl: chargeCalc.netPnl
  };

  state.s.tradeHistory.unshift(partialRow);
  recalculatePaperWallet();

  if (remainingQty <= 0) {
    state.s.activeTrade = null;
    state.s.signalStatus = "WAIT";
  } else {
    t.qty = remainingQty;
    t.lots = remainingLots;
    const ptsMove = Number((t.ltp - t.entryPrice).toFixed(2));
    t.unrealizedPnl = Math.round(ptsMove * remainingQty);
  }

  pushAlert("EXIT", `${reasonText}: ${t.symbol} (${actualLots} Lot @ ₹${t.ltp}, Net ${chargeCalc.netPnl >= 0 ? "+" : ""}₹${chargeCalc.netPnl} after ₹${chargeCalc.charges} tax/brk)`);
  return partialRow;
}

async function closeActiveTradeInternal(reasonOverride = null) {
  const t = state.s.activeTrade;
  if (!t) return null;

  let exitOrderId = null;
  if (t.isRealOrder && state.config.mode === "LIVE") {
    const kc = createKcClient();
    if (kc && state.config.accessToken) {
      const exitResp = await kc.placeOrder("regular", {
        exchange: "NFO",
        tradingsymbol: t.symbol,
        transaction_type: "SELL",
        quantity: t.qty,
        product: "MIS",
        order_type: "MARKET"
      });
      exitOrderId = (exitResp && exitResp.order_id) || `EXIT-${Date.now()}`;
    }
  }

  const now = new Date();
  const ist = getIstParts(now);
  const finalReason = reasonOverride || t.reason || (t.isRealOrder ? "Real Kite Square-Off" : "Paper Square-Off");
  const chargeCalc = (!t.isRealOrder && (t.mode || "PAPER") === "PAPER")
    ? calcOptionsCharges(t.entryPrice, t.ltp, t.qty, true)
    : {
        grossPnl: Number(t.unrealizedPnl || 0),
        charges: 0,
        netPnl: Number(t.unrealizedPnl || 0)
      };

  const closedRow = {
    id: Date.now(),
    timestamp: now.toISOString(),
    date: ist.dateStr,
    time: ist.hhmm,
    symbol: t.symbol,
    reason: finalReason,
    mode: t.mode || "PAPER",
    isRealOrder: Boolean(t.isRealOrder),
    orderId: exitOrderId || t.orderId || null,
    lotSize: t.lotSize || getCurrentLotSize(),
    lots: t.lots,
    qty: t.qty,
    entryPrice: t.entryPrice,
    exitPrice: t.ltp,
    grossPnl: chargeCalc.grossPnl,
    charges: chargeCalc.charges,
    netPnl: chargeCalc.netPnl
  };

  state.s.tradeHistory.unshift(closedRow);
  state.s.activeTrade = null;
  state.s.signalStatus = "WAIT";
  recalculatePaperWallet();
  pushAlert("EXIT", `Exited ${closedRow.symbol} @ ₹${closedRow.exitPrice} (Net ${chargeCalc.netPnl >= 0 ? "+" : ""}₹${chargeCalc.netPnl}, Tax/Brk ₹${chargeCalc.charges}) · ${finalReason}`);
  return closedRow;
}

async function updateActiveTradePnl() {
  const t = state.s.activeTrade;
  if (!t) return;
  const row = state.s.optionChain.find(r => Number(r.strike) === Number(t.strike));
  const liveLegLtp = row ? (t.side === "PE" ? row.peLtp : row.ceLtp) : null;

  if (typeof liveLegLtp === "number" && liveLegLtp > 0) {
    t.ltp = Number(liveLegLtp.toFixed(2));
  } else {
    const spot = Number(state.s.niftySpot || 25921.2);
    const strikeDiff = t.side === "PE" ? (t.strike - spot) : (spot - t.strike);
    t.ltp = Math.max(5, +(t.entryPrice + strikeDiff * 0.45).toFixed(2));
  }

  const autoTm = resolveAutoTrailingMode();
  t.trailingMode = `AUTO (${autoTm.mode})`;
  t.trailingGap = autoTm.gap;

  const entryPx = Number(t.entryPrice);
  const prevPeak = Number(t.peakLtp || entryPx);
  if (t.ltp > prevPeak) {
    t.peakLtp = Number(t.ltp.toFixed(2));
  }

  const pointsMove = Number((t.ltp - entryPx).toFixed(2));
  const peakMove = Number((t.peakLtp - entryPx).toFixed(2));
  const initialRiskPts = Number(t.initialRiskPts || 15);
  const baseSl = Number((entryPx - initialRiskPts).toFixed(2));
  const gapPts = Number(t.trailingGap || 15);

  let trailedSl = baseSl;
  if (peakMove >= 200) {
    trailedSl = Math.max(entryPx + 115, Number((t.peakLtp - gapPts).toFixed(2)));
  } else if (peakMove >= 130) {
    trailedSl = Math.max(entryPx + 65, Number((t.peakLtp - gapPts).toFixed(2)));
  } else if (peakMove >= 30) {
    trailedSl = Math.max(entryPx + 15, Number((t.peakLtp - gapPts).toFixed(2)));
  } else if (peakMove >= 10) {
    trailedSl = Math.max(entryPx - 5, Number((t.peakLtp - gapPts).toFixed(2)));
  }

  const prevSl = Number(t.sl || baseSl);
  if (trailedSl > prevSl) {
    t.sl = trailedSl;
    pushAlert("TRAIL_SL", `Auto Trail SL shifted to ₹${t.sl} on ${t.symbol} (High ₹${t.peakLtp}, ${t.trailingMode} -${gapPts} gap)`);
  }

  t.unrealizedPnl = Math.round(pointsMove * t.qty);

  if (isTradeStepRunning) return;
  isTradeStepRunning = true;

  try {
    if (Number(t.ltp) <= Number(t.sl)) {
      await closeActiveTradeInternal(t.sl >= entryPx ? "Trail SL Profit Lock Hit" : "SL Hit");
      return;
    }

    if (!t.booked300 && pointsMove >= 300) {
      t.booked300 = true;
      const bookL = getPartialBookLotsForMilestone(t, 300);
      if (bookL > 0) {
        await bookPartialLotsInternal(bookL, "Target +300 pts Full Book");
        return;
      }
    }

    if (!t.booked200 && pointsMove >= 200) {
      t.booked200 = true;
      const bookL = getPartialBookLotsForMilestone(t, 200);
      if (bookL > 0) {
        await bookPartialLotsInternal(bookL, `Target +200 pts (${bookL} Lot Book)`);
        if (!state.s.activeTrade) return;
      }
    }

    if (!t.booked100 && pointsMove >= 100) {
      t.booked100 = true;
      const bookL = getPartialBookLotsForMilestone(t, 100);
      if (bookL > 0) {
        await bookPartialLotsInternal(bookL, `Target +100 pts (${bookL} Lot Book)`);
        if (!state.s.activeTrade) return;
      }
    }

    if (state.s.activeTrade) {
      const curPts = Number((state.s.activeTrade.ltp - state.s.activeTrade.entryPrice).toFixed(2));
      state.s.activeTrade.unrealizedPnl = Math.round(curPts * state.s.activeTrade.qty);
    }
  } catch (_) {
    // Keep active trade open if order call fails
  } finally {
    isTradeStepRunning = false;
  }
}

async function refreshLiveMarketData() {
  recalculatePaperWallet();
  state.s.newsGuard = evaluateNewsAndEventGuard(state.s.connected);

  const kc = createKcClient();
  if (!kc) {
    state.s.connected = false;
    state.s.lastQuoteError = !KiteConnect ? "kiteconnect package missing" : "Kite API key missing";
    state.s.newsGuard = evaluateNewsAndEventGuard(false);
    return;
  }
  if (!state.config.accessToken) {
    state.s.connected = false;
    state.s.lastQuoteError = "Access token not set on server";
    state.s.newsGuard = evaluateNewsAndEventGuard(false);
    return;
  }

  try {
    const spotResp = await kc.getQuote(["NSE:NIFTY 50"]);
    const spotQuote = spotResp && spotResp["NSE:NIFTY 50"];
    if (!spotQuote || typeof spotQuote.last_price !== "number" || spotQuote.last_price <= 0) {
      state.s.connected = false;
      state.s.lastQuoteError = "Empty quote returned for NSE:NIFTY 50";
      state.s.newsGuard = evaluateNewsAndEventGuard(false);
      return;
    }

    state.s.niftySpot = Number(spotQuote.last_price.toFixed(2));
    state.s.connected = true;
    state.s.lastQuoteError = null;
    state.s.lastUpdatedAt = new Date().toISOString();
    state.s.newsGuard = evaluateNewsAndEventGuard(true);

    await fetchKiteWalletMargin(kc);
    await computeRealIndicators(kc, state.s.niftySpot);

    const instruments = await getCachedNiftyNfoInstruments(kc);
    const { expiryStr, byStrike, detectedLotSize } = selectNearestExpiryContracts(instruments, state.s.niftySpot);
    state.s.activeExpiry = expiryStr;
    if (detectedLotSize && detectedLotSize > 0) {
      state.s.lotSize = detectedLotSize;
    }

    const symbolsToQuote = [];
    const strikesSorted = Object.keys(byStrike).map(Number).sort((a, b) => a - b);
    for (const k of strikesSorted) {
      if (byStrike[k].CE && byStrike[k].CE.tradingsymbol) {
        symbolsToQuote.push(`NFO:${byStrike[k].CE.tradingsymbol}`);
      }
      if (byStrike[k].PE && byStrike[k].PE.tradingsymbol) {
        symbolsToQuote.push(`NFO:${byStrike[k].PE.tradingsymbol}`);
      }
    }

    if (symbolsToQuote.length > 0) {
      const optQuotes = await kc.getQuote(symbolsToQuote);
      let totalCallOiQty = 0;
      let totalPutOiQty = 0;

      const chain = strikesSorted.map(k => {
        const ceInst = byStrike[k].CE;
        const peInst = byStrike[k].PE;
        const ceQ = ceInst && optQuotes ? optQuotes[`NFO:${ceInst.tradingsymbol}`] : null;
        const peQ = peInst && optQuotes ? optQuotes[`NFO:${peInst.tradingsymbol}`] : null;

        const ceLtp = ceQ && typeof ceQ.last_price === "number" ? Number(ceQ.last_price.toFixed(2)) : 0;
        const peLtp = peQ && typeof peQ.last_price === "number" ? Number(peQ.last_price.toFixed(2)) : 0;
        const ceOiQty = ceQ && typeof ceQ.oi === "number" ? ceQ.oi : 0;
        const peOiQty = peQ && typeof peQ.oi === "number" ? peQ.oi : 0;

        totalCallOiQty += ceOiQty;
        totalPutOiQty += peOiQty;

        const callOiLakhs = +(ceOiQty / 100000).toFixed(2);
        const putOiLakhs = +(peOiQty / 100000).toFixed(2);
        const rowPcr = ceOiQty > 0 ? +(peOiQty / ceOiQty).toFixed(2) : 0;

        return {
          strike: k,
          ceSymbol: ceInst ? ceInst.tradingsymbol : null,
          peSymbol: peInst ? peInst.tradingsymbol : null,
          ceLotSize: ceInst && Number(ceInst.lot_size) > 0 ? Number(ceInst.lot_size) : getCurrentLotSize(),
          peLotSize: peInst && Number(peInst.lot_size) > 0 ? Number(peInst.lot_size) : getCurrentLotSize(),
          ceLtp,
          peLtp,
          callOiLakhs,
          putOiLakhs,
          pcr: rowPcr
        };
      });

      state.s.optionChain = chain;
      const overallPcr = totalCallOiQty > 0 ? +(totalPutOiQty / totalCallOiQty).toFixed(2) : state.s.bigPlayer.pcr;
      state.s.bigPlayer = {
        ...state.s.bigPlayer,
        totalCallOiLakhs: +(totalCallOiQty / 100000).toFixed(1),
        totalPutOiLakhs: +(totalPutOiQty / 100000).toFixed(1),
        pcr: overallPcr,
        smartMoneyBias: overallPcr >= 1.05 ? "BULLISH" : overallPcr <= 0.95 ? "BEARISH" : "NEUTRAL"
      };
    }

    await updateActiveTradePnl();
  } catch (err) {
    state.s.connected = false;
    state.s.lastQuoteError = (err && (err.message || JSON.stringify(err))) || "Quote fetch failed";
    state.s.newsGuard = evaluateNewsAndEventGuard(false);
  }
}

setInterval(() => {
  refreshLiveMarketData().catch(() => {});
}, 2000);

function renderOneClickCallbackPage(reqToken, statusText) {
  const safeToken = String(reqToken || "").replace(/"/g, "&quot;");
  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>1-Click Kite Token Generator</title>
      <style>
        body { font-family: system-ui, sans-serif; background: #f3f0ff; color: #1b1534; padding: 20px; }
        .box { max-width: 520px; margin: 0 auto; background: #ffffff; border: 1px solid #dfd7fa; border-radius: 20px; padding: 18px; box-shadow: 0 12px 28px rgba(92, 66, 184, 0.12); }
        button { width: 100%; background: linear-gradient(90deg, #6d4aff, #8b5cf6); color: #ffffff; border: none; border-radius: 14px; padding: 13px; font-size: 15px; font-weight: 700; cursor: pointer; margin-top: 12px; }
        .code { background: #f5f2ff; padding: 10px; border-radius: 12px; font-family: monospace; font-size: 12px; word-break: break-all; color: #5b21b6; margin-top: 8px; }
        .muted { color: #675f87; font-size: 13px; margin-top: 8px; }
        .out { margin-top: 14px; font-size: 13px; line-height: 1.5; }
      </style>
    </head>
    <body>
      <div class="box">
        <h2>Zerodha Kite 1-Click Session</h2>
        <p class="muted">Status: <strong>${statusText || "READY"}</strong></p>
        <div class="muted">Captured Request Token:</div>
        <div class="code" id="rtBox">${safeToken || "Not found in URL"}</div>
        <button id="genBtn" onclick="generateNow()">⚡ Generate Daily Access Token (1-Click)</button>
        <div class="out" id="resultBox"></div>
      </div>
      <script>
        async function generateNow() {
          const rt = document.getElementById("rtBox").textContent.trim();
          const out = document.getElementById("resultBox");
          const btn = document.getElementById("genBtn");
          if (!rt || rt === "Not found in URL") {
            out.innerHTML = '<span style="color:#dc2626;">No request_token found in URL.</span>';
            return;
          }
          btn.disabled = true;
          btn.textContent = "Generating...";
          try {
            const res = await fetch("/api/kite/session", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ requestToken: rt })
            });
            const data = await res.json();
            if (!res.ok || !data.ok) {
              out.innerHTML = '<span style="color:#dc2626;">Error: ' + (data.error || "Session failed") + '</span>';
            } else {
              out.innerHTML =
                '<div style="color:#16a34a;font-weight:700;">✅ Daily Access Token Generated & Saved!</div>' +
                '<div class="code">' + data.accessToken + '</div>' +
                '<div class="muted">Kite Connected: <strong>' + data.connected + '</strong> | Nifty Spot: <strong>' + data.niftySpot + '</strong></div>' +
                '<div class="muted" style="margin-top:8px;">Ab apne HTML app mein jaakar ↻ tap karein.</div>';
            }
          } catch (e) {
            out.innerHTML = '<span style="color:#dc2626;">Network error: ' + e.message + '</span>';
          } finally {
            btn.disabled = false;
            btn.textContent = "⚡ Generate Daily Access Token (1-Click)";
          }
        }
      </script>
    </body>
    </html>
  `;
}

app.get("/", (req, res) => {
  const { request_token, status, action } = req.query || {};
  if (request_token) {
    return res.send(renderOneClickCallbackPage(request_token, status || action || "LOGIN SUCCESS"));
  }
  res.json({ ok: true, service: "Ritesh Patidar Sniper Bridge", statusEndpoint: "/api/status" });
});

app.get("/api/kite/callback", (req, res) => {
  const { request_token, status, action } = req.query || {};
  res.send(renderOneClickCallbackPage(request_token, status || action || "OK"));
});

app.get("/api/status", async (req, res) => {
  await refreshLiveMarketData();
  const pw = recalculatePaperWallet();
  const autoTm = resolveAutoTrailingMode();
  const activeBudget = state.config.mode === "LIVE"
    ? Number(state.s.kiteMargin && state.s.kiteMargin.usableMargin ? state.s.kiteMargin.usableMargin : 0)
    : Number(pw.currentBalance || 15000);

  res.json({
    ok: true,
    config: {
      ...state.config,
      trailingMode: "AUTO",
      resolvedTrailingMode: autoTm.mode,
      resolvedTrailingGap: autoTm.gap,
      apiSecret: state.config.apiSecret ? "********" : "",
      maxDailySlHits: MAX_DAILY_SL_HITS,
      todaySlHits: getTodaySlHitsCount(),
      todayTrades: getTodayTradesCount(),
      todayRealizedPnl: getTodayRealizedPnl(),
      lotPlan: getLotPlanFromBudget(activeBudget, getCurrentLotSize())
    },
    s: state.s
  });
});

app.post("/api/backtest", async (req, res) => {
  const kc = createKcClient();
  if (!kc || !state.config.accessToken) {
    return res.status(400).json({
      ok: false,
      error: "Real 5m historical candles ke liye Kite Access Token active hona zaroori hai."
    });
  }

  try {
    await fetchMultiTfCandlesIfNeeded(kc, true);
    const qtyPerTrade = Number((req.body && req.body.qty) || getCurrentLotSize());
    const result = runRealCandleBacktest(multiTfCache.c5m, qtyPerTrade);
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (err) {
    return res.status(400).json({
      ok: false,
      error: `Kite historical data error: ${(err && err.message) || "Failed to load candles"}`
    });
  }
});

app.get("/api/multibaggers", async (req, res) => {
  const kc = createKcClient();
  if (!kc || !state.config.accessToken) {
    return res.json({
      ok: false,
      error: "Live stock ability scan ke liye Kite session active karein."
    });
  }

  try {
    const instList = WATCHLIST_EQUITIES.map(w => `NSE:${w.sym}`);
    const quotes = await kc.getQuote(instList);

    const ranked = WATCHLIST_EQUITIES.map(w => {
      const q = quotes ? quotes[`NSE:${w.sym}`] : null;
      if (!q || typeof q.last_price !== "number" || q.last_price <= 0) return null;

      const ltp = Number(q.last_price.toFixed(2));
      const prevClose = q.ohlc && typeof q.ohlc.close === "number" && q.ohlc.close > 0 ? q.ohlc.close : ltp;
      const openPx = q.ohlc && typeof q.ohlc.open === "number" && q.ohlc.open > 0 ? q.ohlc.open : ltp;
      const avgPx = typeof q.average_price === "number" && q.average_price > 0 ? q.average_price : ltp;
      const vol = typeof q.volume === "number" ? q.volume : 0;

      const chgPct = prevClose > 0 ? +(((ltp - prevClose) / prevClose) * 100).toFixed(2) : 0;
      const aboveVwap = ltp >= avgPx;
      const aboveOpen = ltp >= openPx;

      let abilityScore = 40;
      if (chgPct > 0) abilityScore += Math.min(25, Math.round(chgPct * 6));
      else abilityScore += Math.max(-20, Math.round(chgPct * 4));

      if (aboveVwap) abilityScore += 15;
      if (aboveOpen) abilityScore += 10;
      if (vol >= 2000000) abilityScore += 10;
      else if (vol >= 500000) abilityScore += 5;

      abilityScore = Math.max(5, Math.min(99, abilityScore));

      const driverParts = [];
      driverParts.push(`${chgPct >= 0 ? "+" : ""}${chgPct}% move`);
      driverParts.push(aboveVwap ? "Above Avg Price" : "Below Avg Price");
      driverParts.push(`Vol ${(vol / 100000).toFixed(1)}L`);

      return {
        symbol: w.sym,
        name: w.name,
        sector: w.sector,
        price: ltp,
        chgPct,
        abilityScore,
        tag: abilityScore >= 75 ? "HIGH ABILITY" : abilityScore >= 55 ? "MOMENTUM" : "WATCH",
        driver: driverParts.join(" · ")
      };
    })
      .filter(Boolean)
      .sort((a, b) => b.abilityScore - a.abilityScore);

    if (!ranked.length) {
      return res.json({ ok: false, error: "Live NSE quote data nahi mila." });
    }

    return res.json({
      ok: true,
      scannedAt: formatIstReadable(new Date()),
      stocks: ranked
    });
  } catch (err) {
    return res.json({
      ok: false,
      error: `Stock scanner error: ${(err && err.message) || "Quote scan failed"}`
    });
  }
});

app.post("/api/config", async (req, res) => {
  const { mode, autoTrading, capital, apiKey, apiSecret, accessToken } = req.body || {};
  if (mode === "PAPER" || mode === "LIVE") state.config.mode = mode;
  if (typeof autoTrading === "boolean") state.config.autoTrading = autoTrading;
  state.config.trailingMode = "AUTO";
  if (capital) {
    state.config.capital = Number(capital) || 15000;
    state.s.paperWallet.startingCapital = state.config.capital;
  }
  if (apiKey) state.config.apiKey = String(apiKey).trim();
  if (apiSecret) state.config.apiSecret = String(apiSecret).trim();
  if (accessToken) state.config.accessToken = String(accessToken).trim();

  recalculatePaperWallet();
  await refreshLiveMarketData();
  const autoTm = resolveAutoTrailingMode();
  res.json({
    ok: true,
    mode: state.config.mode,
    autoTrading: state.config.autoTrading,
    trailingMode: "AUTO",
    resolvedTrailingMode: autoTm.mode,
    resolvedTrailingGap: autoTm.gap,
    capital: state.config.capital,
    paperWallet: state.s.paperWallet,
    lotSize: getCurrentLotSize(),
    connected: state.s.connected,
    niftySpot: state.s.niftySpot,
    indicators: state.s.indicators,
    newsGuard: state.s.newsGuard,
    kiteMargin: state.s.kiteMargin,
    lastQuoteError: state.s.lastQuoteError
  });
});

app.post("/api/kite/session", async (req, res) => {
  const { apiKey, apiSecret, requestToken } = req.body || {};
  const kKey = (apiKey || state.config.apiKey || "").trim();
  const kSecret = (apiSecret || state.config.apiSecret || "").trim();
  const rToken = String(requestToken || "").trim();

  if (!KiteConnect) return res.status(500).json({ error: "kiteconnect package not installed" });
  if (!kKey || !kSecret || !rToken) return res.status(400).json({ error: "apiKey, apiSecret and requestToken required" });

  try {
    const kc = new KiteConnect({ api_key: kKey });
    const session = await kc.generateSession(rToken, kSecret);
    state.config.apiKey = kKey;
    state.config.apiSecret = kSecret;
    state.config.accessToken = session.access_token;
    await refreshLiveMarketData();
    res.json({
      ok: true,
      accessToken: session.access_token,
      lotSize: getCurrentLotSize(),
      connected: state.s.connected,
      niftySpot: state.s.niftySpot,
      kiteMargin: state.s.kiteMargin,
      lastQuoteError: state.s.lastQuoteError
    });
  } catch (err) {
    res.status(401).json({ error: err.message || "Failed to generate Kite session" });
  }
});

app.post("/api/trigger-sniper", async (req, res) => {
  if (state.s.activeTrade) {
    return res.status(400).json({ error: "An active trade is already open. Exit it first." });
  }

  const slHitsToday = getTodaySlHitsCount();
  if (slHitsToday >= MAX_DAILY_SL_HITS) {
    return res.status(400).json({
      error: `Aaj ${MAX_DAILY_SL_HITS} trades ke SL hit ho chuke hain — aaj ke din aur trade nahi li jayegi.`
    });
  }

  const autoTm = resolveAutoTrailingMode();
  const trailingMode = `AUTO (${autoTm.mode})`;
  const trailingGap = autoTm.gap;

  const todayRealized = getTodayRealizedPnl();
  const initialRiskPts = todayRealized >= 1500 ? 10 : 15;

  const dir = (req.body && req.body.direction) === "PE" ? "PE" : "CE";
  const reason = (req.body && req.body.reason) || `7/7 Sniper ${dir}`;
  const spot = Number(state.s.niftySpot || 25921.2);
  const pw = recalculatePaperWallet();
  const availableBudget = state.config.mode === "LIVE"
    ? Number(state.s.kiteMargin && state.s.kiteMargin.usableMargin ? state.s.kiteMargin.usableMargin : 0)
    : Number(pw.currentBalance || state.config.capital || 15000);

  const picked = pickBestAffordableStrike(dir, spot, availableBudget, getCurrentLotSize());
  const entryPrice = picked.entryPrice;
  const tradingSymbol = picked.symbol;
  const activeLotSize = picked.lotSize;
  const { dateStr: openedDate } = getIstParts();

  if (state.config.mode === "LIVE") {
    if (!state.config.accessToken) {
      return res.status(400).json({ error: "LIVE mode ke liye Access Token zaroori hai" });
    }
    const kc = createKcClient();
    if (!kc) {
      return res.status(500).json({ error: "Kite client initialize nahi hua" });
    }

    const walletInfo = await fetchKiteWalletMargin(kc);
    const usableWallet = Number(walletInfo && walletInfo.usableMargin ? walletInfo.usableMargin : 0);
    const oneLotCost = Number((entryPrice * activeLotSize).toFixed(2));

    if (usableWallet <= 0 || usableWallet < oneLotCost) {
      return res.status(400).json({
        error: `Kite Wallet Margin Kam Hai: Available ₹${usableWallet.toFixed(0)} | 1 Lot (${activeLotSize} Qty @ ₹${entryPrice}) ke liye ~₹${oneLotCost.toFixed(0)} chahiye`
      });
    }

    const budgetLots = Math.max(1, Math.floor(usableWallet / PER_LOT_BUDGET_STEP));
    const affordableLots = Math.max(1, Math.floor(usableWallet / Math.max(1, oneLotCost)));
    const finalLots = Math.max(1, Math.min(budgetLots, affordableLots));
    const finalQty = finalLots * activeLotSize;

    try {
      const liveResp = await kc.placeOrder("regular", {
        exchange: "NFO",
        tradingsymbol: tradingSymbol,
        transaction_type: "BUY",
        quantity: finalQty,
        product: "MIS",
        order_type: "MARKET"
      });
      const orderId = (liveResp && liveResp.order_id) || `KITE-${Date.now()}`;

      state.s.activeTrade = {
        side: dir,
        openedDate,
        reason,
        symbol: tradingSymbol,
        strike: picked.strike,
        mode: "LIVE",
        isRealOrder: true,
        orderId,
        walletMarginUsed: usableWallet,
        lotSize: activeLotSize,
        initialLots: finalLots,
        lots: finalLots,
        qty: finalQty,
        entryPrice,
        ltp: entryPrice,
        peakLtp: entryPrice,
        trailingMode,
        trailingGap,
        initialRiskPts,
        sl: +(entryPrice - initialRiskPts).toFixed(2),
        target: +(entryPrice + 300).toFixed(2),
        booked100: false,
        booked200: false,
        booked300: false,
        unrealizedPnl: 0
      };
      state.s.signalStatus = `REAL ${dir} #${orderId}`;
      pushAlert("BUY", `REAL BUY ${tradingSymbol} @ ₹${entryPrice} (${finalLots} Lot / ${finalQty} Qty · ${trailingMode} -${trailingGap} gap)`);
      return res.json({
        ok: true,
        isRealOrder: true,
        orderId,
        lotSize: activeLotSize,
        kiteMargin: state.s.kiteMargin,
        activeTrade: state.s.activeTrade
      });
    } catch (err) {
      return res.status(400).json({
        error: `Real Kite Order Failed: ${(err && err.message) || "Broker rejected order"}`
      });
    }
  }

  const paperPlan = getLotPlanFromBudget(availableBudget, activeLotSize);
  state.s.activeTrade = {
    side: dir,
    openedDate,
    reason,
    symbol: tradingSymbol,
    strike: picked.strike,
    mode: "PAPER",
    isRealOrder: false,
    orderId: null,
    lotSize: activeLotSize,
    initialLots: paperPlan.finalLots,
    lots: paperPlan.finalLots,
    qty: paperPlan.qty,
    entryPrice,
    ltp: entryPrice,
    peakLtp: entryPrice,
    trailingMode,
    trailingGap,
    initialRiskPts,
    sl: +(entryPrice - initialRiskPts).toFixed(2),
    target: +(entryPrice + 300).toFixed(2),
    booked100: false,
    booked200: false,
    booked300: false,
    unrealizedPnl: 0
  };
  state.s.signalStatus = `PAPER ${dir} ACTIVE`;
  pushAlert("BUY", `PAPER BUY ${tradingSymbol} @ ₹${entryPrice} (${paperPlan.finalLots} Lot / ${paperPlan.qty} Qty · ${trailingMode} -${trailingGap} gap)`);
  return res.json({ ok: true, isRealOrder: false, orderId: null, lotSize: activeLotSize, paperWallet: state.s.paperWallet, activeTrade: state.s.activeTrade });
});

app.post("/api/manual-exit", async (req, res) => {
  if (!state.s.activeTrade) return res.status(400).json({ error: "No active trade open" });
  try {
    const closedRow = await closeActiveTradeInternal(null);
    return res.json({ ok: true, closedTrade: closedRow, paperWallet: state.s.paperWallet });
  } catch (err) {
    return res.status(400).json({
      error: `Exit Failed: ${(err && err.message) || "Broker error"}`
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
