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

const state = {
  config: {
    mode: "PAPER",
    autoTrading: false,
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
    kiteMargin: {
      availableCash: 0,
      netMargin: 0,
      usableMargin: 0,
      fetchedAt: null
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
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

function getCurrentLotSize() {
  const ls = Number(state.s.lotSize);
  return Number.isFinite(ls) && ls > 0 ? ls : DEFAULT_LOT_SIZE;
}

function getLotPlanFromBudget(budget, lotSize = getCurrentLotSize()) {
  const amt = Math.max(0, Number(budget) || 0);
  const ls = Math.max(1, Number(lotSize) || DEFAULT_LOT_SIZE);
  const lots = Math.max(1, Math.floor(amt / PER_LOT_BUDGET_STEP));
  return {
    finalLots: lots,
    lotSize: ls,
    qty: lots * ls,
    nextLotTarget: (lots + 1) * PER_LOT_BUDGET_STEP,
    effectiveBudget: Number(amt.toFixed(2))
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
  } catch (_) {
    // Keep last known margin snapshot on transient error
  }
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

function updateActiveTradePnl() {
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

  const pointsMove = t.ltp - t.entryPrice;
  if (pointsMove >= 25 && t.sl < t.entryPrice) {
    t.sl = t.entryPrice;
  }
  t.unrealizedPnl = Math.round(pointsMove * t.qty);
}

async function refreshLiveMarketData() {
  const kc = createKcClient();
  if (!kc) {
    state.s.connected = false;
    state.s.lastQuoteError = !KiteConnect ? "kiteconnect package missing" : "Kite API key missing";
    return;
  }
  if (!state.config.accessToken) {
    state.s.connected = false;
    state.s.lastQuoteError = "Access token not set on server";
    return;
  }

  try {
    const spotResp = await kc.getQuote(["NSE:NIFTY 50"]);
    const spotQuote = spotResp && spotResp["NSE:NIFTY 50"];
    if (!spotQuote || typeof spotQuote.last_price !== "number" || spotQuote.last_price <= 0) {
      state.s.connected = false;
      state.s.lastQuoteError = "Empty quote returned for NSE:NIFTY 50";
      return;
    }

    state.s.niftySpot = Number(spotQuote.last_price.toFixed(2));
    state.s.connected = true;
    state.s.lastQuoteError = null;
    state.s.lastUpdatedAt = new Date().toISOString();

    await fetchKiteWalletMargin(kc);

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

    updateActiveTradePnl();
  } catch (err) {
    state.s.connected = false;
    state.s.lastQuoteError = (err && (err.message || JSON.stringify(err))) || "Quote fetch failed";
  }
}

setInterval(() => {
  refreshLiveMarketData().catch(() => {});
}, 3000);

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
        body { font-family: system-ui, sans-serif; background: #06140d; color: #f3f7f4; padding: 20px; }
        .box { max-width: 520px; margin: 0 auto; background: #0c2217; border: 1px solid #1e4b34; border-radius: 16px; padding: 18px; }
        button { width: 100%; background: #22c55e; color: #05120c; border: none; border-radius: 12px; padding: 13px; font-size: 15px; font-weight: 700; cursor: pointer; margin-top: 12px; }
        .code { background: #07160f; padding: 10px; border-radius: 10px; font-family: monospace; font-size: 12px; word-break: break-all; color: #a3e635; margin-top: 8px; }
        .muted { color: #9ab8a8; font-size: 13px; margin-top: 8px; }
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
            out.innerHTML = '<span style="color:#f87171;">No request_token found in URL.</span>';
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
              out.innerHTML = '<span style="color:#f87171;">Error: ' + (data.error || "Session failed") + '</span>';
            } else {
              out.innerHTML =
                '<div style="color:#4ade80;font-weight:700;">✅ Daily Access Token Generated & Saved!</div>' +
                '<div class="code">' + data.accessToken + '</div>' +
                '<div class="muted">Kite Connected: <strong>' + data.connected + '</strong> | Nifty Spot: <strong>' + data.niftySpot + '</strong></div>' +
                '<div class="muted" style="margin-top:8px;">Ab apne HTML app mein jaakar ↻ tap karein.</div>';
            }
          } catch (e) {
            out.innerHTML = '<span style="color:#f87171;">Network error: ' + e.message + '</span>';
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
  res.json({ ok: true, service: "Ritesh Patidar Fresh Kite Bridge", statusEndpoint: "/api/status" });
});

app.get("/api/kite/callback", (req, res) => {
  const { request_token, status, action } = req.query || {};
  res.send(renderOneClickCallbackPage(request_token, status || action || "OK"));
});

app.get("/api/status", async (req, res) => {
  await refreshLiveMarketData();
  const activeBudget = state.config.mode === "LIVE"
    ? Number(state.s.kiteMargin && state.s.kiteMargin.usableMargin ? state.s.kiteMargin.usableMargin : 0)
    : Number(state.config.capital || 15000);

  res.json({
    ok: true,
    config: {
      ...state.config,
      apiSecret: state.config.apiSecret ? "********" : "",
      lotPlan: getLotPlanFromBudget(activeBudget, getCurrentLotSize())
    },
    s: state.s
  });
});

app.post("/api/config", async (req, res) => {
  const { mode, autoTrading, capital, apiKey, apiSecret, accessToken } = req.body || {};
  if (mode === "PAPER" || mode === "LIVE") state.config.mode = mode;
  if (typeof autoTrading === "boolean") state.config.autoTrading = autoTrading;
  if (capital) state.config.capital = Number(capital) || 15000;
  if (apiKey) state.config.apiKey = String(apiKey).trim();
  if (apiSecret) state.config.apiSecret = String(apiSecret).trim();
  if (accessToken) state.config.accessToken = String(accessToken).trim();

  await refreshLiveMarketData();
  res.json({
    ok: true,
    mode: state.config.mode,
    autoTrading: state.config.autoTrading,
    capital: state.config.capital,
    lotSize: getCurrentLotSize(),
    connected: state.s.connected,
    niftySpot: state.s.niftySpot,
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
  const dir = (req.body && req.body.direction) === "PE" ? "PE" : "CE";
  const spot = Number(state.s.niftySpot || 25921.2);
  const atm = Math.round(spot / 50) * 50;

  const chainRow = state.s.optionChain.find(r => Number(r.strike) === atm);
  const liveLegPrice = chainRow ? (dir === "PE" ? chainRow.peLtp : chainRow.ceLtp) : 0;
  const entryPrice = liveLegPrice > 0 ? Number(liveLegPrice.toFixed(2)) : 120.0;
  const tradingSymbol = chainRow && (dir === "PE" ? chainRow.peSymbol : chainRow.ceSymbol)
    ? (dir === "PE" ? chainRow.peSymbol : chainRow.ceSymbol)
    : `NIFTY ${atm} ${dir}`;

  const activeLotSize = Number(chainRow && (dir === "PE" ? chainRow.peLotSize : chainRow.ceLotSize)) || getCurrentLotSize();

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
        error: `Kite Wallet Margin Kam Hai: Available ₹${usableWallet.toFixed(0)} | 1 Lot (${activeLotSize} Qty @ ₹${entryPrice}) ke liye कम से कम ₹${oneLotCost.toFixed(0)} chahiye`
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
        symbol: tradingSymbol,
        strike: atm,
        mode: "LIVE",
        isRealOrder: true,
        orderId,
        walletMarginUsed: usableWallet,
        lotSize: activeLotSize,
        lots: finalLots,
        qty: finalQty,
        entryPrice,
        ltp: entryPrice,
        sl: +(entryPrice - 15).toFixed(2),
        target: +(entryPrice + 40).toFixed(2),
        unrealizedPnl: 0
      };
      state.s.signalStatus = `REAL ${dir} #${orderId}`;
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

  const paperPlan = getLotPlanFromBudget(state.config.capital, activeLotSize);
  state.s.activeTrade = {
    side: dir,
    symbol: tradingSymbol,
    strike: atm,
    mode: "PAPER",
    isRealOrder: false,
    orderId: null,
    lotSize: activeLotSize,
    lots: paperPlan.finalLots,
    qty: paperPlan.qty,
    entryPrice,
    ltp: entryPrice,
    sl: +(entryPrice - 15).toFixed(2),
    target: +(entryPrice + 40).toFixed(2),
    unrealizedPnl: 0
  };
  state.s.signalStatus = `PAPER ${dir} ACTIVE`;
  return res.json({ ok: true, isRealOrder: false, orderId: null, lotSize: activeLotSize, activeTrade: state.s.activeTrade });
});

app.post("/api/manual-exit", async (req, res) => {
  const t = state.s.activeTrade;
  if (!t) return res.status(400).json({ error: "No active trade open" });

  let exitOrderId = null;
  if (t.isRealOrder && state.config.mode === "LIVE") {
    const kc = createKcClient();
    if (!kc || !state.config.accessToken) {
      return res.status(400).json({ error: "Real exit ke liye Kite session active hona chahiye" });
    }
    try {
      const exitResp = await kc.placeOrder("regular", {
        exchange: "NFO",
        tradingsymbol: t.symbol,
        transaction_type: "SELL",
        quantity: t.qty,
        product: "MIS",
        order_type: "MARKET"
      });
      exitOrderId = (exitResp && exitResp.order_id) || `EXIT-${Date.now()}`;
    } catch (err) {
      return res.status(400).json({
        error: `Real Kite Exit Failed: ${(err && err.message) || "Broker error"}`
      });
    }
  }

  const now = new Date();
  const ist = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  const yyyy = ist.getFullYear();
  const mm = String(ist.getMonth() + 1).padStart(2, "0");
  const dd = String(ist.getDate()).padStart(2, "0");

  const closedRow = {
    id: Date.now(),
    timestamp: now.toISOString(),
    date: `${yyyy}-${mm}-${dd}`,
    time: ist.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" }),
    symbol: t.symbol,
    mode: t.mode || "PAPER",
    isRealOrder: Boolean(t.isRealOrder),
    orderId: exitOrderId || t.orderId || null,
    lotSize: t.lotSize || getCurrentLotSize(),
    lots: t.lots,
    qty: t.qty,
    entryPrice: t.entryPrice,
    exitPrice: t.ltp,
    reason: t.isRealOrder ? "Real Kite Square-Off" : "Paper Square-Off",
    netPnl: Number(t.unrealizedPnl || 0)
  };

  state.s.tradeHistory.unshift(closedRow);
  state.s.activeTrade = null;
  state.s.signalStatus = "WAIT";

  return res.json({ ok: true, closedTrade: closedRow });
});

app.get("/api/multibaggers", (req, res) => {
  res.json({
    ok: true,
    stocks: [
      { name: "HAL", sector: "Defence", price: 4480, driver: "Order book & indigenisation", tag: "STRONG BUY" },
      { name: "BEL", sector: "Defence", price: 318, driver: "Radar & defence electronics", tag: "STRONG BUY" },
      { name: "CG Power", sector: "Power & Grid", price: 742, driver: "Transformers & grid capex", tag: "STRONG BUY" },
      { name: "GE Vernova T&D", sector: "Transmission", price: 1865, driver: "HV grid expansion", tag: "MULTIBAGGER" },
      { name: "ACE", sector: "Infra & Cranes", price: 1410, driver: "Cranes & infra demand", tag: "MULTIBAGGER" }
    ]
  });
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
