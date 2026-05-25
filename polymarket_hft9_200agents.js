#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════════════════
// OpenClaw Polymarket HFT v5.0 — 500 AI Agents
// ★ NEW: Price-To-Beat engine for 5-min BTC Up/Down markets
//        Tracks entry price, momentum, velocity, and beat probability
// ═══════════════════════════════════════════════════════════════════════════

const express    = require('express');
const http       = require('http');
const https      = require('https');
const { Server } = require('socket.io');
const { ethers } = require('ethers');
const { EventEmitter } = require('events');

// ═══════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════
const CONFIG = {
  polymarketBase   : 'https://clob.polymarket.com',
  gammaBase        : 'https://gamma-api.polymarket.com',
  chainId          : 137,

  polyEnabled      : true,
  polyMaxBetUSDC   : 2,
  polyStopLossUSDC : 50,
  polyDailyLimit   : 20,
  polyMaxOpen      : 5,
  polyIntervalSec  : 15,      // 15s cycles for 5-min markets
  polyMinConfidence: 0.65,

  numAgents        : 500,

  coingeckoBase    : 'https://api.coingecko.com/api/v3',
  fearGreedUrl     : 'https://api.alternative.me/fng/?limit=3',
  cryptoPanicUrl   : 'https://cryptopanic.com/api/v1/posts/?auth_token=free&currencies=BTC&kind=news&public=true',

  // ── Market slugs — supports both 5-min and 15-min windows ─────────────
  btc5minSlug      : 'btc-updown-5m',
  btc5minTag       : 'bitcoin-5m',
  btc15minSlug     : 'btc-updown-15m',
  btc15minTag      : 'bitcoin-15m',
  btc1daySlug      : 'btc-updown-1day',
  btc1dayTag       : 'bitcoin-daily',
  // Set preferred window: 5, 15, or 1440 (1-day)
  preferredWindow  : 15,

  wallets          : [
    { id: 1, key: '' },
  ],

  // ── Polymarket CLOB API credentials (get from polymarket.com/profile) ──
  // Leave empty strings to run in simulation mode without API access
  polyApiKey       : '', // your Polymarket API key
  polyApiSecret    : '', // your Polymarket API secret
  polyPassphrase   : '',          // your Polymarket API passphrase

  dashPort         : 5000,
};


// ═══════════════════════════════════════════════════════════════════════════
// ★ INSIDER INTELLIGENCE ENGINE — Real-Time Trackers & Whale Watchers
// ═══════════════════════════════════════════════════════════════════════════

const INSIDER = {
  whaleAlerts    : [],   // large BTC transactions
  exchangeFlows  : {},   // exchange inflow/outflow
  mempoolData    : {},   // mempool congestion = urgency
  orderBookDelta : {},   // bid/ask imbalance
  fundingRates   : {},   // futures funding (bearish/bullish)
  openInterest   : {},   // OI change = new money entering
  liquidations   : [],   // recent liquidations cascade risk
  dominance      : {},   // BTC dominance shift
  fearGreedDelta : 0,    // F&G change since last cycle
  twitterScore   : 0,    // social velocity
  googleTrends   : 0,    // search interest spike
  lastUpdate     : null,
  signal         : 'NEUTRAL',  // BULLISH / BEARISH / NEUTRAL / URGENT_BULL / URGENT_BEAR
  score          : 0,          // -100 to +100
  alerts         : [],         // human-readable alerts
  predictions    : [],         // AI-generated 5/15 min predictions
};

// ── Whale Transaction Tracker (via Whale Alert API free tier) ─────────────
async function fetchWhaleAlerts() {
  const alerts = [];
  try {
    // Blockchain.info large TX tracker (free, no key)
    const d = await safeGet('https://blockchain.info/unconfirmed-transactions?format=json&limit=20');
    if (d?.txs) {
      const largeTxs = d.txs.filter(tx => {
        const totalOut = tx.out?.reduce((s, o) => s + (o.value || 0), 0) || 0;
        return totalOut > 100 * 1e8; // >100 BTC
      });
      for (const tx of largeTxs.slice(0, 5)) {
        const btc = (tx.out.reduce((s, o) => s + (o.value || 0), 0) / 1e8).toFixed(1);
        alerts.push({
          type    : 'WHALE_TX',
          amount  : parseFloat(btc),
          usd     : parseFloat(btc) * (STATE.ptb.currentPrice || 83000),
          hash    : tx.hash?.slice(0, 12) + '...',
          time    : new Date().toISOString(),
          signal  : parseFloat(btc) > 500 ? 'LARGE' : 'MEDIUM',
        });
      }
    }
  } catch {}

  // Binance large trade tracker (order book imbalance)
  try {
    const depth = await safeGet('https://api.binance.com/api/v3/depth?symbol=BTCUSDT&limit=20');
    if (depth?.bids && depth?.asks) {
      const bidVol = depth.bids.slice(0, 5).reduce((s, b) => s + parseFloat(b[1]), 0);
      const askVol = depth.asks.slice(0, 5).reduce((s, a) => s + parseFloat(a[1]), 0);
      const imbalance = ((bidVol - askVol) / (bidVol + askVol)) * 100;
      INSIDER.orderBookDelta = {
        bidVol: +bidVol.toFixed(2),
        askVol: +askVol.toFixed(2),
        imbalance: +imbalance.toFixed(2),
        signal: imbalance > 15 ? 'BID_PRESSURE' : imbalance < -15 ? 'ASK_PRESSURE' : 'BALANCED',
      };
    }
  } catch {}

  return alerts;
}

// ── Exchange Flow Tracker (net inflow = selling pressure) ─────────────────
async function fetchExchangeFlows() {
  const flows = {};
  try {
    // Binance 24h stats for flow approximation
    const ticker = await safeGet('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT');
    if (ticker) {
      const vol = parseFloat(ticker.volume);
      const quoteVol = parseFloat(ticker.quoteVolume);
      const priceChange = parseFloat(ticker.priceChangePercent);
      flows.binance = {
        volume24h    : +vol.toFixed(2),
        quoteVol24h  : +(quoteVol / 1e6).toFixed(1) + 'M',
        priceChange  : +priceChange.toFixed(2),
        trades24h    : ticker.count,
        // High volume + negative price = selling pressure (exchange inflow)
        netFlow      : priceChange < -1 && vol > 50000 ? 'INFLOW' : priceChange > 1 && vol > 50000 ? 'OUTFLOW' : 'NEUTRAL',
      };
    }
  } catch {}

  try {
    // Kraken flow comparison
    const kt = await safeGet('https://api.kraken.com/0/public/Ticker?pair=XBTUSD');
    if (kt?.result?.XXBTZUSD) {
      const r = kt.result.XXBTZUSD;
      flows.kraken = {
        vol24h  : parseFloat(r.v[1]).toFixed(2),
        high24h : parseFloat(r.h[1]).toFixed(0),
        low24h  : parseFloat(r.l[1]).toFixed(0),
        spread  : +(parseFloat(r.a[0]) - parseFloat(r.b[0])).toFixed(2),
      };
    }
  } catch {}

  return flows;
}

// ── Futures Funding Rate Tracker (key insider signal) ────────────────────
// Positive funding = longs paying shorts = overheated bulls (bearish signal)
// Negative funding = shorts paying longs = fear dominates (bullish signal)
async function fetchFundingRates() {
  const rates = {};
  try {
    const d = await safeGet('https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&limit=3');
    if (Array.isArray(d) && d.length) {
      const latest = d[d.length - 1];
      const rate = parseFloat(latest.fundingRate) * 100;
      rates.binance = {
        rate       : +rate.toFixed(4),
        annualized : +(rate * 3 * 365).toFixed(1),
        signal     : rate > 0.05 ? 'OVERLEVERAGED_LONGS' : rate < -0.01 ? 'OVERLEVERAGED_SHORTS' : 'NEUTRAL',
        time       : new Date(parseInt(latest.fundingTime)).toISOString(),
      };
    }
  } catch {}

  try {
    // Open Interest change (new money = conviction)
    const oi = await safeGet('https://fapi.binance.com/fapi/v1/openInterest?symbol=BTCUSDT');
    if (oi?.openInterest) {
      rates.openInterest = {
        value  : +(parseFloat(oi.openInterest) / 1000).toFixed(1) + 'K BTC',
        raw    : parseFloat(oi.openInterest),
      };
    }
  } catch {}

  try {
    // Long/Short ratio (insider signal: when >70% long → likely reversal)
    const ls = await safeGet('https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=5m&limit=3');
    if (Array.isArray(ls) && ls.length) {
      const latest = ls[ls.length - 1];
      const longPct = parseFloat(latest.longAccount) * 100;
      rates.longShortRatio = {
        longPct  : +longPct.toFixed(1),
        shortPct : +(100 - longPct).toFixed(1),
        // Contrarian: when >65% long, smart money fades bulls
        signal   : longPct > 65 ? 'FADE_LONGS' : longPct < 40 ? 'FADE_SHORTS' : 'NEUTRAL',
      };
    }
  } catch {}

  try {
    // Liquidations from Binance futures (cascade risk)
    const liq = await safeGet('https://fapi.binance.com/fapi/v1/allForceOrders?symbol=BTCUSDT&limit=10');
    if (Array.isArray(liq) && liq.length) {
      const totalLiqUSD = liq.reduce((s, l) => s + parseFloat(l.origQty) * parseFloat(l.price), 0);
      const longLiq = liq.filter(l => l.side === 'SELL'); // long liquidations
      const shortLiq = liq.filter(l => l.side === 'BUY'); // short liquidations
      rates.liquidations = {
        total   : liq.length,
        longLiq : longLiq.length,
        shortLiq: shortLiq.length,
        totalUSD: +(totalLiqUSD / 1000).toFixed(0) + 'K',
        // Cascade risk: many longs being liquidated → more downward pressure
        signal  : longLiq.length > shortLiq.length * 2 ? 'LONG_CASCADE' :
                  shortLiq.length > longLiq.length * 2 ? 'SHORT_SQUEEZE' : 'NORMAL',
      };
    }
  } catch {}

  return rates;
}

// ── Mempool Tracker (urgency = institutional moving money) ────────────────
async function fetchMempoolData() {
  try {
    const d = await safeGet('https://mempool.space/api/v1/fees/recommended');
    if (d) {
      const urgency = d.fastestFee > 100 ? 'HIGH' : d.fastestFee > 30 ? 'MEDIUM' : 'LOW';
      return {
        fastFee    : d.fastestFee,
        medFee     : d.halfHourFee,
        slowFee    : d.minimumFee,
        urgency,
        // High fees = institutions moving BTC urgently = price movement incoming
        signal     : urgency === 'HIGH' ? 'INSTITUTIONAL_MOVEMENT' : 'NORMAL',
      };
    }
  } catch {}
  return null;
}

// ── Social Velocity Tracker ───────────────────────────────────────────────
async function fetchSocialVelocity() {
  let score = 0;
  const signals = [];

  try {
    // CryptoCompare social stats (free)
    const d = await safeGet('https://min-api.cryptocompare.com/data/social/coin/latest?coinId=1182');
    if (d?.Data) {
      const reddit = d.Data.Reddit;
      const twitter = d.Data.Twitter;
      if (reddit?.posts_per_day > 100) { score += 20; signals.push('Reddit hot: ' + reddit.posts_per_day + '/day'); }
      if (twitter?.statuses_count > 500) { score += 15; signals.push('Twitter active'); }
    }
  } catch {}

  try {
    // News sentiment from multiple sources
    const newsD = await safeGet('https://min-api.cryptocompare.com/data/v2/news/?lang=EN&categories=BTC&sortOrder=latest&limit=10');
    if (newsD?.Data?.length) {
      let posNews = 0, negNews = 0;
      for (const n of newsD.Data) {
        const title = (n.title || '').toLowerCase();
        if (title.includes('surge') || title.includes('rally') || title.includes('bull') || title.includes('high') || title.includes('breakout')) posNews++;
        if (title.includes('crash') || title.includes('drop') || title.includes('bear') || title.includes('low') || title.includes('sell')) negNews++;
      }
      const sentiment = posNews - negNews;
      score += sentiment * 10;
      if (Math.abs(sentiment) > 2) signals.push('News bias: ' + (sentiment > 0 ? '+' + posNews + ' bullish' : negNews + ' bearish'));
    }
  } catch {}

  return { score: Math.max(-100, Math.min(100, score)), signals };
}

// ── BTC Dominance Tracker ─────────────────────────────────────────────────
async function fetchDominance() {
  try {
    const d = await safeGet('https://api.coingecko.com/api/v3/global');
    if (d?.data?.market_cap_percentage?.btc) {
      const dom = d.data.market_cap_percentage.btc;
      return {
        btcDominance : +dom.toFixed(1),
        // Rising dominance = BTC strength vs altcoins = bullish BTC
        signal       : dom > 55 ? 'BTC_DOMINANT' : dom < 45 ? 'ALT_SEASON' : 'NEUTRAL',
      };
    }
  } catch {}
  return null;
}

// ── AI Prediction Engine ──────────────────────────────────────────────────
function generateAIPredictions(insider, ptb, sentiment, ohlc) {
  const predictions = [];
  const now = Date.now();
  let bull5Score = 0, bear5Score = 0;
  let bull15Score = 0, bear15Score = 0;

  // ── 5-min prediction signals ──────────────────────────────────────────
  // 1. Order book pressure (immediate effect)
  const obImbalance = insider.orderBookDelta?.imbalance || 0;
  if (obImbalance > 15) { bull5Score += 25; bull15Score += 10; }
  if (obImbalance < -15) { bear5Score += 25; bear15Score += 10; }

  // 2. Funding rate (5-min has less effect, 15-min more)
  const funding = insider.fundingRates?.binance?.rate || 0;
  if (funding > 0.05) { bear5Score += 15; bear15Score += 25; }  // overleveraged longs
  if (funding < -0.01) { bull5Score += 15; bull15Score += 25; } // overleveraged shorts

  // 3. Long/short ratio
  const longPct = insider.fundingRates?.longShortRatio?.longPct || 50;
  if (longPct > 65) { bear5Score += 20; bear15Score += 20; }   // crowd too long → fade
  if (longPct < 40) { bull5Score += 20; bull15Score += 20; }   // crowd too short → fade

  // 4. Liquidation cascade risk
  const liqSignal = insider.fundingRates?.liquidations?.signal;
  if (liqSignal === 'LONG_CASCADE') { bear5Score += 30; bear15Score += 15; }
  if (liqSignal === 'SHORT_SQUEEZE') { bull5Score += 30; bull15Score += 15; }

  // 5. Whale transactions
  const whaleCount = insider.whaleAlerts?.length || 0;
  if (whaleCount >= 3) { bull5Score += 10; bull15Score += 20; } // institutional activity

  // 6. Mempool urgency
  if (insider.mempoolData?.signal === 'INSTITUTIONAL_MOVEMENT') {
    bull5Score += 15; bull15Score += 25;
  }

  // 7. PTB momentum
  if (ptb.velocity > 0.5) { bull5Score += 20; bull15Score += 10; }
  if (ptb.velocity < -0.5) { bear5Score += 20; bear15Score += 10; }
  if (ptb.beatProbability > 70) { bull5Score += 15; }
  if (ptb.beatProbability < 30) { bear5Score += 15; }

  // 8. Social velocity
  if (insider.twitterScore > 30) { bull5Score += 10; bull15Score += 15; }
  if (insider.twitterScore < -30) { bear5Score += 10; bear15Score += 15; }

  // 9. BTC dominance
  const domSignal = insider.dominance?.signal;
  if (domSignal === 'BTC_DOMINANT') { bull15Score += 20; }

  // ── Build predictions ──────────────────────────────────────────────────
  const total5 = bull5Score + bear5Score || 1;
  const total15 = bull15Score + bear15Score || 1;
  const bull5Pct = Math.round((bull5Score / total5) * 100);
  const bull15Pct = Math.round((bull15Score / total15) * 100);

  const dir5 = bull5Score > bear5Score ? 'UP' : bear5Score > bull5Score ? 'DOWN' : 'NEUTRAL';
  const dir15 = bull15Score > bear15Score ? 'UP' : bear15Score > bull15Score ? 'DOWN' : 'NEUTRAL';
  const conf5 = Math.abs(bull5Score - bear5Score) / total5;
  const conf15 = Math.abs(bull15Score - bear15Score) / total15;

  predictions.push({
    window     : '5-min',
    direction  : dir5,
    bullPct    : bull5Pct,
    bearPct    : 100 - bull5Pct,
    confidence : +(conf5 * 100).toFixed(0),
    keySignal  : obImbalance > 15 ? 'Order book buying pressure' :
                 liqSignal === 'SHORT_SQUEEZE' ? 'Short squeeze cascade' :
                 liqSignal === 'LONG_CASCADE' ? 'Long liquidation cascade' :
                 funding > 0.05 ? 'Overheated longs — reversal risk' :
                 'Momentum continuation',
    time       : new Date(now + 5*60*1000).toLocaleTimeString(),
  });

  predictions.push({
    window     : '15-min',
    direction  : dir15,
    bullPct    : bull15Pct,
    bearPct    : 100 - bull15Pct,
    confidence : +(conf15 * 100).toFixed(0),
    keySignal  : funding < -0.01 ? 'Funding flip — shorts exhausted' :
                 domSignal === 'BTC_DOMINANT' ? 'BTC dominance rising' :
                 insider.mempoolData?.signal === 'INSTITUTIONAL_MOVEMENT' ? 'Institutional BTC movement detected' :
                 longPct > 65 ? 'Crowd too long — smart money fading' :
                 'Trend continuation expected',
    time       : new Date(now + 15*60*1000).toLocaleTimeString(),
  });

  return predictions;
}

// ── Master Insider Update ─────────────────────────────────────────────────
async function updateInsiderIntelligence(ohlc, sentiment) {
  const startTime = Date.now();
  INSIDER.alerts = [];

  try {
    // Run all trackers in parallel
    const [whales, flows, funding, mempool, social, dominance] = await Promise.all([
      fetchWhaleAlerts(),
      fetchExchangeFlows(),
      fetchFundingRates(),
      fetchMempoolData(),
      fetchSocialVelocity(),
      fetchDominance(),
    ]);

    INSIDER.whaleAlerts   = whales || [];
    INSIDER.exchangeFlows = flows  || {};
    INSIDER.fundingRates  = funding || {};
    INSIDER.mempoolData   = mempool || {};
    INSIDER.twitterScore  = social?.score || 0;
    INSIDER.dominance     = dominance || {};

    // ── Compute master insider score (-100 to +100) ───────────────────
    let score = 0;
    const alerts = [];

    // Order book pressure (most immediate signal)
    const obImb = INSIDER.orderBookDelta?.imbalance || 0;
    score += obImb * 0.5;
    if (Math.abs(obImb) > 20) {
      alerts.push({
        icon  : obImb > 0 ? '📗' : '📕',
        level : 'HIGH',
        msg   : 'Order book ' + (obImb > 0 ? 'BID' : 'ASK') + ' pressure: ' + Math.abs(obImb).toFixed(1) + '%',
        time  : new Date().toLocaleTimeString(),
      });
    }

    // Funding rate signal
    const fundRate = INSIDER.fundingRates?.binance?.rate || 0;
    if (fundRate > 0.05) {
      score -= 25;
      alerts.push({ icon: '⚠️', level: 'HIGH', msg: 'Funding +' + fundRate.toFixed(3) + '% — longs overheated, reversal risk', time: new Date().toLocaleTimeString() });
    } else if (fundRate < -0.01) {
      score += 20;
      alerts.push({ icon: '🚀', level: 'HIGH', msg: 'Funding ' + fundRate.toFixed(3) + '% — shorts squeezable, rally risk', time: new Date().toLocaleTimeString() });
    }

    // Long/short ratio
    const lsPct = INSIDER.fundingRates?.longShortRatio?.longPct || 50;
    if (lsPct > 65) {
      score -= 20;
      alerts.push({ icon: '🐻', level: 'MED', msg: lsPct + '% of accounts long — crowd overleveraged, smart money fading', time: new Date().toLocaleTimeString() });
    } else if (lsPct < 40) {
      score += 20;
      alerts.push({ icon: '🐂', level: 'MED', msg: lsPct + '% long (very low) — short squeeze setup building', time: new Date().toLocaleTimeString() });
    }

    // Liquidations
    const liqSig = INSIDER.fundingRates?.liquidations?.signal;
    if (liqSig === 'LONG_CASCADE') {
      score -= 30;
      alerts.push({ icon: '💥', level: 'URGENT', msg: 'LONG CASCADE — ' + INSIDER.fundingRates.liquidations.longLiq + ' long liquidations! Downward pressure', time: new Date().toLocaleTimeString() });
    } else if (liqSig === 'SHORT_SQUEEZE') {
      score += 30;
      alerts.push({ icon: '🔥', level: 'URGENT', msg: 'SHORT SQUEEZE — ' + INSIDER.fundingRates.liquidations.shortLiq + ' short liq! Upward pressure', time: new Date().toLocaleTimeString() });
    }

    // Whale activity
    if (INSIDER.whaleAlerts.length >= 3) {
      score += 15;
      const biggestWhale = INSIDER.whaleAlerts.reduce((max, w) => w.amount > max.amount ? w : max, INSIDER.whaleAlerts[0]);
      alerts.push({ icon: '🐋', level: 'HIGH', msg: INSIDER.whaleAlerts.length + ' whale txns detected. Largest: ' + biggestWhale.amount + ' BTC ($' + (biggestWhale.usd / 1e6).toFixed(1) + 'M)', time: new Date().toLocaleTimeString() });
    }

    // Mempool urgency
    if (INSIDER.mempoolData?.signal === 'INSTITUTIONAL_MOVEMENT') {
      score += 20;
      alerts.push({ icon: '🏦', level: 'HIGH', msg: 'Mempool HIGH — institutions moving BTC urgently. Fee: ' + INSIDER.mempoolData.fastFee + ' sat/vB', time: new Date().toLocaleTimeString() });
    }

    // Social velocity
    if (INSIDER.twitterScore > 30) {
      score += 10;
      alerts.push({ icon: '📢', level: 'MED', msg: 'Social velocity BULLISH: ' + INSIDER.twitterScore + '/100', time: new Date().toLocaleTimeString() });
    } else if (INSIDER.twitterScore < -30) {
      score -= 10;
      alerts.push({ icon: '📉', level: 'MED', msg: 'Social velocity BEARISH: ' + INSIDER.twitterScore + '/100', time: new Date().toLocaleTimeString() });
    }

    // BTC dominance
    if (INSIDER.dominance?.signal === 'BTC_DOMINANT') {
      score += 15;
      alerts.push({ icon: '👑', level: 'MED', msg: 'BTC dominance ' + INSIDER.dominance.btcDominance + '% — BTC strength vs alts', time: new Date().toLocaleTimeString() });
    }

    // Exchange net flow
    const netFlow = INSIDER.exchangeFlows?.binance?.netFlow;
    if (netFlow === 'OUTFLOW') {
      score += 20;
      alerts.push({ icon: '📤', level: 'HIGH', msg: 'BTC LEAVING exchanges — accumulation signal (bullish)', time: new Date().toLocaleTimeString() });
    } else if (netFlow === 'INFLOW') {
      score -= 20;
      alerts.push({ icon: '📥', level: 'HIGH', msg: 'BTC ENTERING exchanges — distribution signal (bearish)', time: new Date().toLocaleTimeString() });
    }

    INSIDER.score     = Math.max(-100, Math.min(100, Math.round(score)));
    INSIDER.alerts    = alerts.sort((a, b) => (b.level === 'URGENT' ? 2 : b.level === 'HIGH' ? 1 : 0) - (a.level === 'URGENT' ? 2 : a.level === 'HIGH' ? 1 : 0));
    INSIDER.signal    = score > 40 ? 'URGENT_BULL' : score > 15 ? 'BULLISH' : score < -40 ? 'URGENT_BEAR' : score < -15 ? 'BEARISH' : 'NEUTRAL';
    INSIDER.lastUpdate = new Date().toISOString();

    // ── Generate AI predictions ─────────────────────────────────────────
    INSIDER.predictions = generateAIPredictions(INSIDER, STATE.ptb, sentiment, ohlc);

    const elapsed = Date.now() - startTime;
    const icon = INSIDER.score > 0 ? '🟢' : INSIDER.score < 0 ? '🔴' : '⚪';
    console.log(`🔍 Insider: ${icon} ${INSIDER.signal} | Score: ${INSIDER.score > 0 ? '+' : ''}${INSIDER.score} | Alerts: ${alerts.length} | ${elapsed}ms`);
    if (alerts.length > 0) console.log('   ⚡ TOP ALERT:', alerts[0].icon, alerts[0].msg);

    broadcast('insider', INSIDER);
  } catch(e) {
    console.warn('Insider update error:', e.message);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 30 STRATEGIES
// ═══════════════════════════════════════════════════════════════════════════
const STRATEGIES = [
  'PRICE_TO_BEAT_BULL','PRICE_TO_BEAT_BEAR','MOMENTUM_5M','VELOCITY_SCORE',
  'BEAT_PROBABILITY','MEAN_REVERSION','BOLLINGER_BOUNCE','RSI_OVERSOLD',
  'RSI_OVERBOUGHT','MACD_CROSS','EMA_CROSS_9_21','EMA_CROSS_12_26',
  'BREAKOUT_HIGH','BREAKOUT_LOW','TREND_FOLLOWING','CONTRARIAN',
  'SENTIMENT_BULL','SENTIMENT_BEAR','FEAR_GREED_LOW','FEAR_GREED_HIGH',
  'NEWS_SPIKE_POS','NEWS_SPIKE_NEG','VOLUME_SURGE','PRICE_ACTION',
  'FIBONACCI_BOUNCE','CHANNEL_BOTTOM','CHANNEL_TOP','STOCH_RSI_OB',
  'STOCH_RSI_OS','ENSEMBLE',
];

// ═══════════════════════════════════════════════════════════════════════════
// STATE
// ═══════════════════════════════════════════════════════════════════════════
const STATE = {
  running       : false,
  cycle         : 0,
  openTrades    : [],
  tradeHistory  : [],
  agentVotes    : [],
  lastSignal    : null,
  lastMarket    : null,
  totalPnl      : 0,
  dailyPnl      : 0,
  dailyReset    : new Date().toDateString(),
  wins          : 0,
  losses        : 0,
  trades        : 0,
  stopped       : false,
  stopReason    : '',
  sentiment     : { score: 0, label: 'NEUTRAL', sources: [] },
  arbitrage     : [],
  bestOdds      : null,
  lastSignal    : null,
  whenUp        : null,
  whenDown      : null,
  errors        : [],
  startTime     : Date.now(),

  // ── Price-To-Beat state ─────────────────────────────────────────────
  ptb: {
    priceToBeat    : null,    // starting price of the current 5-min window
    currentPrice   : null,    // live BTC price
    gap            : null,    // currentPrice - priceToBeat
    gapPct         : null,    // gap as percentage
    velocity       : null,    // price change per second (last 30s)
    acceleration   : null,    // change in velocity
    timeRemaining  : null,    // seconds left in 5-min window
    windowStart    : null,    // timestamp when window opened
    windowEnd      : null,    // timestamp when window closes
    beatProbability: null,    // 0-100% chance BTC beats the price
    priceHistory   : [],      // rolling 60-entry price history (1 per cycle)
    recommendation : 'WAIT',  // UP / DOWN / WAIT
    upOdds         : null,    // current UP market price (e.g. 0.23 = 23¢)
    downOdds       : null,    // current DOWN market price (e.g. 0.78)
    toWinUp        : null,    // $X to win if $2 bet UP
    toWinDown      : null,    // $X to win if $2 bet DOWN
    expectedValue  : null,    // EV of recommended trade
    market         : null,    // full market object
    marketId       : null,
    lastUpdate     : null,
  },
};

// ═══════════════════════════════════════════════════════════════════════════
// UTILITIES
// ═══════════════════════════════════════════════════════════════════════════
const sleep = ms => new Promise(r => setTimeout(r, ms));

function logErr(msg) {
  const e = { msg, time: new Date().toISOString() };
  STATE.errors.unshift(e);
  if (STATE.errors.length > 30) STATE.errors.pop();
  broadcast('error', e);
  console.error('[ERR]', msg);
}

function safeGet(url, headers = {}) {
  return new Promise(resolve => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.request(url, {
      headers: { 'User-Agent': 'OpenClawHFT/4.0', ...headers },
      timeout: 10000,
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); } catch { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

function postJSON(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const parsed = new URL(url);
    const req = https.request({
      hostname: parsed.hostname,
      path    : parsed.pathname + parsed.search,
      method  : 'POST',
      headers : {
        'Content-Type'  : 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'User-Agent'    : 'OpenClawHFT/4.0',
        ...headers,
      },
      timeout: 15000,
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: res.statusCode, body: null, raw: d }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(data);
    req.end();
  });
}

// ═══════════════════════════════════════════════════════════════════════════
// TECHNICAL INDICATORS
// ═══════════════════════════════════════════════════════════════════════════
function calcRSI(closes, period = 14) {
  if (closes.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses -= d;
  }
  return 100 - 100 / (1 + gains / (losses || 0.0001));
}

function calcEMA(prices, p) {
  if (prices.length < p) return prices[prices.length - 1] || 0;
  const k = 2 / (p + 1);
  let ema = prices.slice(0, p).reduce((a, b) => a + b, 0) / p;
  for (let i = p; i < prices.length; i++) ema = prices[i] * k + ema * (1 - k);
  return ema;
}

function calcMACD(closes) {
  if (closes.length < 26) return { macd: 0, signal: 0, hist: 0 };
  const macd = calcEMA(closes, 12) - calcEMA(closes, 26);
  const signal = calcEMA(closes.slice(-9).map(() => macd), 9);
  return { macd, signal, hist: macd - signal };
}

function calcBollinger(closes, p = 20) {
  if (closes.length < p) return { upper: 0, middle: 0, lower: 0, bw: 0, price: closes[closes.length - 1] || 0 };
  const sl = closes.slice(-p), mean = sl.reduce((a, b) => a + b, 0) / p;
  const std = Math.sqrt(sl.reduce((a, b) => a + (b - mean) ** 2, 0) / p);
  return { upper: mean + 2 * std, middle: mean, lower: mean - 2 * std, bw: (4 * std) / mean, price: closes[closes.length - 1] };
}

function calcStochRSI(closes, p = 14) {
  if (closes.length < p * 2) return 50;
  const rsis = [];
  for (let i = p; i <= closes.length; i++) rsis.push(calcRSI(closes.slice(0, i), p));
  const sl = rsis.slice(-p), mn = Math.min(...sl), mx = Math.max(...sl);
  return mx === mn ? 50 : ((rsis[rsis.length - 1] - mn) / (mx - mn)) * 100;
}

function calcFibonacci(highs, lows) {
  const high = Math.max(...highs), low = Math.min(...lows), range = high - low;
  return {
    r1: high - range * 0.236, r2: high - range * 0.382,
    r3: high - range * 0.500, r4: high - range * 0.618,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// ★ PRICE-TO-BEAT ENGINE
// ═══════════════════════════════════════════════════════════════════════════

// Parse the 5-min window from Polymarket market title
// e.g. "April 5, 8:25-8:30PM ET" → {start, end, remaining}
function parseMarketWindow(market) {
  try {
    const title = market?.question || market?.description || '';
    // Match patterns like "8:25-8:30PM ET" or "8:25-8:30 PM"
    const m = title.match(/(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})\s*(AM|PM)/i);
    if (!m) return null;

    const now    = new Date();
    const dateStr = now.toDateString();
    const ampm   = m[3].toUpperCase();

    const parseTime = (t, ap) => {
      let [h, min] = t.split(':').map(Number);
      if (ap === 'PM' && h !== 12) h += 12;
      if (ap === 'AM' && h === 12) h = 0;
      const d = new Date(dateStr);
      d.setHours(h, min, 0, 0);
      // Convert ET to local (ET = UTC-4 in EDT)
      // Simple: add 4h offset to convert ET→UTC, then subtract local offset
      return d;
    };

    const start = parseTime(m[1], ampm);
    const end   = parseTime(m[2], ampm);
    const remaining = Math.max(0, Math.floor((end - now) / 1000));
    const elapsed   = Math.max(0, Math.floor((now - start) / 1000));

    return { start, end, remaining, elapsed, totalSecs: 300 };
  } catch { return null; }
}

// Core beat-probability calculator
function calcBeatProbability(ptb) {
  const { gap, gapPct, velocity, acceleration, timeRemaining } = ptb;
  if (gap === null || timeRemaining === null) return 50;

  // Base: are we above or below the target?
  let prob = gap >= 0 ? 65 : 35;   // if above target, start at 65%

  // Velocity contribution: how fast is price moving per second?
  // Project where price will be at window end
  if (velocity !== null && timeRemaining > 0) {
    const projectedMove = velocity * timeRemaining;
    const projectedGap  = gap + projectedMove;
    // If projection is positive, bullish bias
    if (projectedGap > 50)  prob = Math.min(95, prob + 20);
    else if (projectedGap > 10) prob = Math.min(90, prob + 10);
    else if (projectedGap < -50) prob = Math.max(5, prob - 20);
    else if (projectedGap < -10) prob = Math.max(10, prob - 10);
  }

  // Acceleration: is velocity increasing or decreasing?
  if (acceleration !== null) {
    if (acceleration > 0 && gap >= 0)  prob = Math.min(95, prob + 5);
    if (acceleration < 0 && gap < 0)   prob = Math.max(5,  prob - 5);
  }

  // Time pressure: very little time left → harder to reverse
  if (timeRemaining < 30) {
    // With <30s left, current gap matters more
    if (gap >= 0) prob = Math.min(97, prob + 15);
    else          prob = Math.max(3,  prob - 15);
  }
  if (timeRemaining < 60) {
    if (gap >= 10) prob = Math.min(95, prob + 8);
    else if (gap < -10) prob = Math.max(5, prob - 8);
  }

  // Gap magnitude: big gap = harder to reverse
  if (Math.abs(gapPct) > 0.1) {
    const extra = Math.min(20, Math.abs(gapPct) * 100);
    if (gap > 0) prob = Math.min(97, prob + extra);
    else          prob = Math.max(3,  prob - extra);
  }

  return Math.round(Math.min(97, Math.max(3, prob)));
}

// Expected Value calculation
function calcEV(beatProb, upOdds, downOdds, betSize = 2) {
  const pUp   = beatProb / 100;
  const pDown = 1 - pUp;

  // Polymarket pays 1/price per share, so payout = betSize / upOdds
  const upPayout   = upOdds   > 0 ? betSize / upOdds   : 0;
  const downPayout = downOdds > 0 ? betSize / downOdds : 0;

  const evUp   = pUp   * upPayout   - (1 - pUp)   * betSize;
  const evDown = pDown * downPayout - (1 - pDown) * betSize;

  return { evUp: +evUp.toFixed(3), evDown: +evDown.toFixed(3) };
}

// Update the PTB state object
async function updatePriceToBeat(market, currentBTC) {
  const ptb = STATE.ptb;
  const now  = Date.now();

  ptb.currentPrice = currentBTC?.price || null;
  ptb.lastUpdate   = new Date().toISOString();

  if (!market) { ptb.market = null; return; }

  ptb.market   = market;
  ptb.marketId = market.condition_id || market.id;
  ptb.upOdds   = Number(market.outcomePrices?.[0] || 0.5);
  ptb.downOdds = Number(market.outcomePrices?.[1] || 0.5);
  ptb.toWinUp   = ptb.upOdds   > 0 ? +(CONFIG.polyMaxBetUSDC / ptb.upOdds).toFixed(2)   : 0;
  ptb.toWinDown = ptb.downOdds > 0 ? +(CONFIG.polyMaxBetUSDC / ptb.downOdds).toFixed(2) : 0;

  // Parse window timing — handle both real and synthetic markets
  const win = parseMarketWindow(market);
  if (win) {
    ptb.windowStart   = win.start.toISOString();
    ptb.windowEnd     = win.end.toISOString();
    ptb.timeRemaining = win.remaining;
  } else if (market.timeRemaining !== undefined) {
    // Synthetic market already has timing pre-computed
    ptb.timeRemaining = market.timeRemaining;
    ptb.windowStart   = market.startDate || new Date().toISOString();
    ptb.windowEnd     = market.endDate   || new Date(Date.now() + market.timeRemaining * 1000).toISOString();
  }

  // Set Price To Beat = BTC price at the START of the 5-min window
  if (!ptb.priceToBeat && ptb.currentPrice) {
    ptb.priceToBeat = ptb.currentPrice;
    console.log('📍 Price to Beat set: $' + ptb.priceToBeat.toLocaleString());
  }

  // Detect new window: reset PTB when market condition_id changes
  // For synthetic markets the ID is stable within a 5-min window
  const newMarketId = market.condition_id || market.id;
  if (ptb.marketId && ptb.marketId !== newMarketId && ptb.currentPrice) {
    console.log('🔄 New 5-min window detected — resetting PTB to $' + ptb.currentPrice.toLocaleString());
    ptb.priceToBeat  = ptb.currentPrice;
    ptb.priceHistory = [];
  }

  // Also reset if market is very fresh (< 20s old)
  const marketAge = market.startDate ? (now - new Date(market.startDate).getTime()) / 1000 : null;
  if (marketAge !== null && marketAge < 20 && ptb.currentPrice) {
    ptb.priceToBeat  = ptb.currentPrice;
    ptb.priceHistory = [];
    console.log('🔄 Fresh market — PTB baseline: $' + ptb.priceToBeat.toLocaleString());
  }

  // Price history (rolling)
  if (ptb.currentPrice) {
    ptb.priceHistory.push({ price: ptb.currentPrice, time: now });
    if (ptb.priceHistory.length > 120) ptb.priceHistory.shift();
  }

  // Gap from price to beat
  if (ptb.priceToBeat && ptb.currentPrice) {
    ptb.gap    = +(ptb.currentPrice - ptb.priceToBeat).toFixed(2);
    ptb.gapPct = +((ptb.gap / ptb.priceToBeat) * 100).toFixed(4);
  }

  // Velocity (price change per second over last 30s)
  const hist30 = ptb.priceHistory.filter(h => now - h.time <= 30000);
  if (hist30.length >= 2) {
    const first = hist30[0], last = hist30[hist30.length - 1];
    const dt = (last.time - first.time) / 1000 || 1;
    const newVel = (last.price - first.price) / dt;
    ptb.acceleration = ptb.velocity !== null ? +(newVel - ptb.velocity).toFixed(4) : 0;
    ptb.velocity = +newVel.toFixed(4);
  }

  // Beat probability
  ptb.beatProbability = calcBeatProbability(ptb);

  // EV
  const { evUp, evDown } = calcEV(ptb.beatProbability, ptb.upOdds, ptb.downOdds, CONFIG.polyMaxBetUSDC);
  ptb.expectedValue = { evUp, evDown };

  // Recommendation — fire on beat probability alone if strong enough
  // OR if EV is positive (expected to profit)
  const upEdge   = evUp   > 0.02;   // lowered threshold
  const downEdge = evDown > 0.02;

  if (ptb.beatProbability >= 70) {
    ptb.recommendation = 'UP';   // strong beat probability → always UP
  } else if (ptb.beatProbability <= 30) {
    ptb.recommendation = 'DOWN'; // strong miss probability → always DOWN
  } else if (upEdge && ptb.beatProbability >= 60) {
    ptb.recommendation = 'UP';
  } else if (downEdge && ptb.beatProbability <= 40) {
    ptb.recommendation = 'DOWN';
  } else {
    ptb.recommendation = 'WAIT';
  }

  broadcast('ptb', ptb);
  const gapSign = ptb.gap >= 0 ? '+' : '';
  const recIcon = ptb.recommendation === 'UP' ? '🟢' : ptb.recommendation === 'DOWN' ? '🔴' : '⚪';
  console.log(`⚡ PTB: $${ptb.priceToBeat?.toLocaleString()} → $${ptb.currentPrice?.toLocaleString()} | Gap: ${gapSign}${ptb.gap} | Beat: ${ptb.beatProbability}% | ${recIcon} ${ptb.recommendation} | ⏱ ${ptb.timeRemaining}s`);
}

// ═══════════════════════════════════════════════════════════════════════════
// MARKET DATA FETCHERS
// ═══════════════════════════════════════════════════════════════════════════
async function fetchBTC() {
  // Try multiple free sources — no API key needed
  // Source 1: Binance (most reliable, real-time)
  try {
    const ticker = await safeGet('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT');
    if (ticker?.lastPrice) {
      const price = parseFloat(ticker.lastPrice);
      const change24h = parseFloat(ticker.priceChangePercent);
      // Binance doesn't give 1h directly — use price change from open
      const change1h = parseFloat(ticker.priceChangePercent) / 4; // approx
      console.log('💰 BTC price from Binance: $' + price.toLocaleString());
      return { price, change1h, change24h, source: 'Binance' };
    }
  } catch {}

  // Source 2: Kraken
  try {
    const d = await safeGet('https://api.kraken.com/0/public/Ticker?pair=XBTUSD');
    if (d?.result?.XXBTZUSD) {
      const r = d.result.XXBTZUSD;
      const price = parseFloat(r.c[0]);
      const open24 = parseFloat(r.o);
      const change24h = ((price - open24) / open24) * 100;
      console.log('💰 BTC price from Kraken: $' + price.toLocaleString());
      return { price, change1h: change24h / 4, change24h, source: 'Kraken' };
    }
  } catch {}

  // Source 3: CoinGecko (may be rate-limited)
  try {
    const d = await safeGet(CONFIG.coingeckoBase + '/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true&include_1hr_change=true');
    if (d?.bitcoin) {
      console.log('💰 BTC price from CoinGecko: $' + d.bitcoin.usd.toLocaleString());
      return { price: d.bitcoin.usd, change1h: d.bitcoin.usd_1h_change || 0, change24h: d.bitcoin.usd_24h_change || 0, source: 'CoinGecko' };
    }
  } catch {}

  // Source 4: Coinbase
  try {
    const d = await safeGet('https://api.coinbase.com/v2/prices/BTC-USD/spot');
    if (d?.data?.amount) {
      const price = parseFloat(d.data.amount);
      console.log('💰 BTC price from Coinbase: $' + price.toLocaleString());
      return { price, change1h: 0, change24h: 0, source: 'Coinbase' };
    }
  } catch {}

  console.warn('⚠️ All BTC price sources failed');
  return null;
}

async function fetchOHLC() {
  // Try Binance klines first (much more reliable, 1h candles, last 50)
  try {
    const d = await safeGet('https://api.binance.com/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=50');
    if (Array.isArray(d) && d.length > 0) {
      // Binance format: [openTime, open, high, low, close, volume, ...]
      return d.map(c => [c[0], parseFloat(c[1]), parseFloat(c[2]), parseFloat(c[3]), parseFloat(c[4]), parseFloat(c[5])]);
    }
  } catch {}

  // Fallback: Kraken OHLC
  try {
    const d = await safeGet('https://api.kraken.com/0/public/OHLC?pair=XBTUSD&interval=60');
    if (d?.result?.XXBTZUSD) {
      return d.result.XXBTZUSD.map(c => [c[0]*1000, parseFloat(c[1]), parseFloat(c[2]), parseFloat(c[3]), parseFloat(c[4]), parseFloat(c[6])]);
    }
  } catch {}

  // Fallback: CoinGecko
  const cg = await safeGet(CONFIG.coingeckoBase + '/coins/bitcoin/ohlc?vs_currency=usd&days=1');
  return Array.isArray(cg) ? cg : [];
}

async function fetchFearGreed() {
  // Try primary source
  const d = await safeGet(CONFIG.fearGreedUrl);
  if (d?.data?.length) {
    return { value: parseInt(d.data[0].value), label: d.data[0].value_classification, yesterday: parseInt(d.data[1]?.value || 50) };
  }
  // Try backup source
  const d2 = await safeGet('https://api.alternative.me/fng/');
  if (d2?.data?.length) {
    return { value: parseInt(d2.data[0].value), label: d2.data[0].value_classification, yesterday: 50 };
  }
  // Derive from BTC momentum as last resort
  const btcChange = STATE.ptb.currentPrice ? 0 : null;
  if (btcChange !== null) {
    const syntheticFG = 50; // neutral fallback
    return { value: syntheticFG, label: 'Neutral', yesterday: 50, synthetic: true };
  }
  return null;
}

async function fetchNews() {
  const d = await safeGet(CONFIG.cryptoPanicUrl);
  if (!d?.results?.length) return [];
  return d.results.slice(0, 10).map(n => ({ title: n.title, pos: n.votes?.positive || 0, neg: n.votes?.negative || 0 }));
}

// Fetch the active BTC Up/Down market from Polymarket (5-min or 15-min)
async function fetch5MinMarket() {
  // ── Strategy 1: Gamma API with correct search ──────────────────────────
  // The Gamma API is Polymarket's primary market listing API
  // Build auth headers if API key is configured
  const authHeaders = CONFIG.polyApiKey ? {
    'Authorization' : 'Bearer ' + CONFIG.polyApiKey,
    'POLY_API_KEY'  : CONFIG.polyApiKey,
  } : {};

  const gammaUrls = [
    CONFIG.gammaBase + '/markets?active=true&closed=false&limit=100&tag=crypto&_p=1',
    CONFIG.gammaBase + '/markets?active=true&closed=false&limit=100',
    CONFIG.gammaBase + '/markets?active=true&closed=false&limit=50&tag=bitcoin',
    CONFIG.gammaBase + '/events?active=true&closed=false&limit=50',
  ];

  for (const url of gammaUrls) {
    try {
      const d = await safeGet(url, authHeaders);
      // Gamma returns array directly or {markets:[...]} or {data:[...]}
      const arr = Array.isArray(d) ? d :
                  Array.isArray(d?.markets) ? d.markets :
                  Array.isArray(d?.data) ? d.data :
                  Array.isArray(d?.results) ? d.results : [];

      // Score each market — prefer the configured window size
      const scored = arr.map(m => {
        const q = (m.question || m.title || m.groupItemTitle || m.slug || '').toLowerCase();
        const isBTC = q.includes('bitcoin') || q.includes('btc');
        const isUpDown = q.includes('up') || q.includes('down') || q.includes('higher') || q.includes('lower');
        const is1day  = q.includes('end of day') || q.includes('daily') || q.includes('24h') || q.includes('today') || q.includes('1 day') || q.includes('1day') || q.includes('april') || q.includes('eod');
        const is15min = (q.includes('15') || q.includes('fifteen') || q.includes('15-min') || q.includes('15min')) && !is1day;
        const is5min  = (q.includes('5-min') || q.includes('5min') || (q.includes(' 5 ') && q.includes('min'))) && !is15min && !is1day;
        const wantedWindow = CONFIG.preferredWindow === 1440 ? is1day : CONFIG.preferredWindow === 15 ? is15min : is5min;
        const score = (isBTC ? 10 : 0) + (isUpDown ? 5 : 0) + (wantedWindow ? 8 : (is1day || is15min || is5min ? 2 : 0));
        return { m, score };
      }).filter(x => x.score >= 15).sort((a,b) => b.score - a.score);

      if (scored.length > 0) {
        const m = scored[0].m;
        const prices = m.outcomePrices || m.outcomes?.map(o => o.price) || ['0.5', '0.5'];
        const winLabel = CONFIG.preferredWindow + '-min';
        console.log('✅ Found BTC ' + winLabel + ' market via Gamma:', m.question || m.slug || m.title);
        return { ...m, outcomePrices: prices };
      }
    } catch(e) { /* try next */ }
  }

  // ── Strategy 2: CLOB API ───────────────────────────────────────────────
  const clobUrls = [
    CONFIG.polymarketBase + '/markets?active=true&closed=false&limit=30&tag=bitcoin',
    CONFIG.polymarketBase + '/markets?active=true&closed=false&limit=50',
  ];

  for (const url of clobUrls) {
    try {
      const d = await safeGet(url, authHeaders);
      const arr = Array.isArray(d) ? d :
                  Array.isArray(d?.data) ? d.data :
                  Array.isArray(d?.results) ? d.results : [];

      const scored2 = arr.map(m => {
        const q = (m.question || m.slug || '').toLowerCase();
        const isBTC = q.includes('bitcoin') || q.includes('btc');
        const isUpDown = q.includes('up') || q.includes('down') || q.includes('higher') || q.includes('lower');
        const is1day  = q.includes('end of day') || q.includes('daily') || q.includes('24h') || q.includes('today') || q.includes('1 day') || q.includes('1day') || q.includes('april') || q.includes('eod');
        const is15min = (q.includes('15') || q.includes('fifteen') || q.includes('15-min') || q.includes('15min')) && !is1day;
        const is5min  = (q.includes('5-min') || q.includes('5min') || q.includes(' 5 ')) && !is15min && !is1day;
        const wantedWindow = CONFIG.preferredWindow === 1440 ? is1day : CONFIG.preferredWindow === 15 ? is15min : is5min;
        const score = (isBTC ? 10 : 0) + (isUpDown ? 5 : 0) + (wantedWindow ? 8 : (is1day || is15min || is5min ? 2 : 0));
        return { m, score };
      }).filter(x => x.score >= 15).sort((a,b) => b.score - a.score);

      if (scored2.length > 0) {
        const m = scored2[0].m;
        console.log('✅ Found BTC market via CLOB:', m.question || m.slug);
        return m;
      }
    } catch(e) { /* try next */ }
  }

  // ── Strategy 3: Build synthetic market from real BTC price ────────────
  // Even without the Polymarket market, we can still run the PTB engine
  // using real BTC data and synthetic market odds derived from sentiment
  console.warn('⚠️ Polymarket 5-min market not reachable — using live BTC synthetic market');

  const btcNow = STATE.ptb.currentPrice;
  const sentiment = STATE.sentiment?.score || 0;

  // Derive odds from sentiment: bullish = UP more likely
  const upOdds  = Math.max(0.10, Math.min(0.90, 0.50 + sentiment * 0.20));
  const downOdds = +(1 - upOdds).toFixed(2);

  // Build a synthetic window aligned to current real clock
  const winMins = CONFIG.preferredWindow || 5;
  const now = new Date();
  let windowStart, windowEnd, remaining, questionStr, slugStr;

  if (winMins >= 1440) {
    // 1-day window: start = midnight UTC today, end = midnight UTC tomorrow
    windowStart = new Date(now);
    windowStart.setUTCHours(0, 0, 0, 0);
    windowEnd = new Date(windowStart.getTime() + 24 * 60 * 60 * 1000);
    remaining  = Math.max(0, Math.floor((windowEnd - now) / 1000));
    const dateStr = windowStart.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });
    questionStr = 'Bitcoin price on ' + dateStr + '? (End-of-Day)';
    slugStr     = 'btc-updown-1day-synthetic';
  } else {
    const minStart = now.getMinutes() - (now.getMinutes() % winMins);
    windowStart = new Date(now);
    windowStart.setMinutes(minStart, 0, 0);
    windowEnd = new Date(windowStart.getTime() + winMins * 60 * 1000);
    remaining = Math.max(0, Math.floor((windowEnd - now) / 1000));
    const startHr  = windowStart.getHours();
    const startMin = windowStart.getMinutes().toString().padStart(2, '0');
    const endHr    = windowEnd.getHours();
    const endMin   = windowEnd.getMinutes().toString().padStart(2, '0');
    const ampm     = startHr >= 12 ? 'PM' : 'AM';
    const fmtHr    = h => (h > 12 ? h - 12 : h || 12);
    questionStr = 'Bitcoin Up or Down - ' + fmtHr(startHr) + ':' + startMin + '-' + fmtHr(endHr) + ':' + endMin + ampm + ' ET (' + winMins + 'min)';
    slugStr     = 'btc-updown-' + winMins + 'm-synthetic';
  }

  return {
    question      : questionStr,
    slug          : slugStr,
    outcomePrices : [upOdds.toFixed(2), downOdds.toFixed(2)],
    condition_id  : 'synthetic-' + winMins + 'm-' + windowStart.getTime().toString().slice(0,-4) + '0000',
    startDate     : windowStart.toISOString(),
    endDate       : windowEnd.toISOString(),
    synthetic     : true,
    timeRemaining : remaining,
    windowMins    : winMins,
  };
}

async function fetchAllMarkets() {
  const markets = [];
  for (const slug of ['will-btc-price-be-higher-at-end-of-day','btc-usd-end-of-day','bitcoin-price-up-or-down']) {
    try {
      const d = await safeGet(`${CONFIG.polymarketBase}/markets?slug=${slug}`);
      const r = d?.data || d?.results || [];
      if (r.length) markets.push(...r.slice(0, 2));
    } catch {}
  }
  return markets;
}

function findArbitrage(markets) {
  const opps = [];
  for (let i = 0; i < markets.length; i++) {
    for (let j = i + 1; j < markets.length; j++) {
      try {
        const m1 = markets[i], m2 = markets[j];
        const yes1 = Number(m1.outcomePrices?.[0] || 0.5);
        const yes2 = Number(m2.outcomePrices?.[0] || 0.5);
        const spread = Math.abs(yes1 - yes2);
        if (spread > 0.02) opps.push({
          market1: m1.question || m1.slug || 'M1', market2: m2.question || m2.slug || 'M2',
          yes1: (yes1*100).toFixed(1), yes2: (yes2*100).toFixed(1),
          spread: (spread*100).toFixed(2), edge: spread > 0.05 ? 'STRONG' : 'WEAK',
        });
      } catch {}
    }
  }
  return opps.sort((a,b) => parseFloat(b.spread)-parseFloat(a.spread));
}

// ═══════════════════════════════════════════════════════════════════════════
// SENTIMENT ENGINE
// ═══════════════════════════════════════════════════════════════════════════
async function buildSentiment(btc, ohlc, fg, news) {
  const sources = []; let score = 0, weight = 0;
  if (fg) { const s=(fg.value-50)/50; score+=s*0.30; weight+=0.30; sources.push({name:'Fear & Greed',value:fg.value,label:fg.label,signal:s>0.1?'BULLISH':s<-0.1?'BEARISH':'NEUTRAL',weight:30}); }
  if (news.length) { let ns=0; for(const n of news){const t=n.pos+n.neg||1;ns+=(n.pos-n.neg)/t;} ns/=news.length; score+=ns*0.20; weight+=0.20; sources.push({name:'Crypto News',value:Math.round(ns*100),label:`${news.length} articles`,signal:ns>0.1?'BULLISH':ns<-0.1?'BEARISH':'NEUTRAL',weight:20}); }
  if (btc) { const ms=Math.max(-1,Math.min(1,btc.change1h/3)); score+=ms*0.25; weight+=0.25; sources.push({name:'Price Momentum',value:btc.change1h.toFixed(2),label:`1h: ${btc.change1h>0?'+':''}${btc.change1h.toFixed(2)}%`,signal:ms>0.1?'BULLISH':ms<-0.1?'BEARISH':'NEUTRAL',weight:25}); }
  if (ohlc.length>=20) {
    const closes=ohlc.map(c=>c[4]),rsi=calcRSI(closes),macd=calcMACD(closes),bb=calcBollinger(closes),stoch=calcStochRSI(closes);
    let ts=0;
    if(rsi<30)ts+=0.9;else if(rsi>70)ts-=0.9;else ts+=(50-rsi)/50*0.3;
    ts+=macd.hist>0?0.3:-0.3; ts+=bb.price<bb.lower?0.4:bb.price>bb.upper?-0.4:0; ts+=stoch<20?0.3:stoch>80?-0.3:0;
    ts=Math.max(-1,Math.min(1,ts)); score+=ts*0.25; weight+=0.25;
    sources.push({name:'Technical',value:Math.round(ts*100),label:`RSI:${rsi.toFixed(0)} MACD:${macd.hist>0?'+':'-'} Stoch:${stoch.toFixed(0)}`,signal:ts>0.15?'BULLISH':ts<-0.15?'BEARISH':'NEUTRAL',weight:25});
  }
  const final=weight>0?score/weight:0;
  const label=final>0.3?'STRONG_BULL':final>0.08?'BULLISH':final<-0.3?'STRONG_BEAR':final<-0.08?'BEARISH':'NEUTRAL';
  return {score:final,label,sources,time:new Date().toISOString()};
}

// ═══════════════════════════════════════════════════════════════════════════
// 500 AI TRADING AGENTS — with PTB-aware strategies
// ═══════════════════════════════════════════════════════════════════════════
class TradingAgent extends EventEmitter {
  constructor(id, strategy) {
    super();
    this.id=id; this.strategy=strategy; this.accuracy=0.5; this.weight=1.0; this.votes=[];
  }

  async vote(mkt) {
    const { btc, ohlc, sentiment, fg, news, ptb } = mkt;
    let dir='ABSTAIN', conf=0.5, reason='';

    try {
      const closes=ohlc.map(c=>c[4]); const highs=ohlc.map(c=>c[2]); const lows=ohlc.map(c=>c[3]);
      const rsi=calcRSI(closes); const macd=calcMACD(closes); const bb=calcBollinger(closes);
      const stoch=calcStochRSI(closes); const ema9=calcEMA(closes,9); const ema21=calcEMA(closes,21);
      const ema12=calcEMA(closes,12); const ema26=calcEMA(closes,26);
      const fib=calcFibonacci(highs.slice(-30),lows.slice(-30));
      const cur=closes[closes.length-1]||0;
      const mom5=closes.length>5?(cur-closes[closes.length-6]):0;

      switch (this.strategy) {

        // ★ PTB-SPECIFIC STRATEGIES ★
        case 'PRICE_TO_BEAT_BULL':
          // Primary: if gap is positive AND velocity is positive → strong UP
          if (ptb.gap !== null && ptb.gap >= 0 && (ptb.velocity || 0) >= 0) {
            dir='UP'; conf=0.65 + Math.min(0.30, ptb.beatProbability/200);
          } else if (ptb.gap !== null && ptb.gap < -10 && ptb.timeRemaining > 120) {
            dir='ABSTAIN'; // too far below with time to recover — abstain
          }
          reason=`PTB:+${ptb.gap?.toFixed(0)} vel:${ptb.velocity?.toFixed(2)}`; break;

        case 'PRICE_TO_BEAT_BEAR':
          // If gap is negative AND velocity is negative → strong DOWN
          if (ptb.gap !== null && ptb.gap < 0 && (ptb.velocity || 0) <= 0) {
            dir='DOWN'; conf=0.65 + Math.min(0.30, (100-ptb.beatProbability)/200);
          }
          reason=`PTB:${ptb.gap?.toFixed(0)} vel:${ptb.velocity?.toFixed(2)}`; break;

        case 'MOMENTUM_5M':
          // 5-min specific momentum: use last 4 price samples
          if (ptb.priceHistory.length >= 4) {
            const ph=ptb.priceHistory;
            const m1=(ph[ph.length-1].price-ph[ph.length-4].price);
            if(m1>5&&rsi<65){dir='UP';conf=0.68+Math.min(0.25,m1/200);}
            else if(m1<-5&&rsi>35){dir='DOWN';conf=0.68+Math.min(0.25,Math.abs(m1)/200);}
            reason=`5mMom:${m1.toFixed(1)}`;
          } break;

        case 'VELOCITY_SCORE':
          // Pure velocity play: direction of price movement in this window
          if (ptb.velocity !== null) {
            const velScore = ptb.velocity * (ptb.timeRemaining || 60);
            if(velScore>20){dir='UP';conf=0.70+Math.min(0.25,velScore/500);}
            else if(velScore<-20){dir='DOWN';conf=0.70+Math.min(0.25,Math.abs(velScore)/500);}
            reason=`Vel:${ptb.velocity?.toFixed(3)}/s proj:${(ptb.velocity*(ptb.timeRemaining||60)).toFixed(0)}`;
          } break;

        case 'BEAT_PROBABILITY':
          // Direct translation of beat probability to vote
          if (ptb.beatProbability !== null) {
            if(ptb.beatProbability>=68){dir='UP';conf=ptb.beatProbability/100;}
            else if(ptb.beatProbability<=32){dir='DOWN';conf=(100-ptb.beatProbability)/100;}
            reason=`BeatProb:${ptb.beatProbability}%`;
          } break;

        // ★ STANDARD STRATEGIES ★
        case 'MEAN_REVERSION':
          if(closes.length>=20){const mean=closes.slice(-20).reduce((a,b)=>a+b,0)/20;const dev=((cur-mean)/mean)*100;if(dev<-1.5){dir='UP';conf=0.65+Math.min(0.3,Math.abs(dev)*0.05);}else if(dev>1.5){dir='DOWN';conf=0.65+Math.min(0.3,Math.abs(dev)*0.05);}reason=`Dev:${dev.toFixed(2)}%`;} break;
        case 'BOLLINGER_BOUNCE':
          if(bb.price<bb.lower*1.001){dir='UP';conf=0.75;}else if(bb.price>bb.upper*0.999){dir='DOWN';conf=0.75;}reason=`BB:${bb.price<bb.middle?'low':'high'}`; break;
        case 'RSI_OVERSOLD':
          if(rsi<25){dir='UP';conf=0.78+(30-rsi)*0.005;}else if(rsi<35){dir='UP';conf=0.65;}reason=`RSI:${rsi.toFixed(0)}`; break;
        case 'RSI_OVERBOUGHT':
          if(rsi>75){dir='DOWN';conf=0.78+(rsi-70)*0.005;}else if(rsi>65){dir='DOWN';conf=0.65;}reason=`RSI:${rsi.toFixed(0)}`; break;
        case 'MACD_CROSS':
          if(macd.hist>0&&macd.macd>macd.signal){dir='UP';conf=0.68+Math.min(0.25,Math.abs(macd.hist)/500);}else if(macd.hist<0&&macd.macd<macd.signal){dir='DOWN';conf=0.68+Math.min(0.25,Math.abs(macd.hist)/500);}reason=`MACD:${macd.hist.toFixed(1)}`; break;
        case 'EMA_CROSS_9_21':
          if(ema9>ema21){dir='UP';conf=0.67;}else if(ema9<ema21){dir='DOWN';conf=0.67;}reason=`EMA9:${ema9.toFixed(0)}`; break;
        case 'EMA_CROSS_12_26':
          if(ema12>ema26){dir='UP';conf=0.66;}else if(ema12<ema26){dir='DOWN';conf=0.66;}reason=`EMA12:${ema12.toFixed(0)}`; break;
        case 'BREAKOUT_HIGH':{const h20=Math.max(...highs.slice(-20,-1));if(cur>h20*1.0005){dir='UP';conf=0.78;}reason=`Break:${h20.toFixed(0)}`;break;}
        case 'BREAKOUT_LOW':{const l20=Math.min(...lows.slice(-20,-1));if(cur<l20*0.9995){dir='DOWN';conf=0.78;}reason=`Break:${l20.toFixed(0)}`;break;}
        case 'TREND_FOLLOWING':
          if(ema12>ema26&&ema9>ema21&&sentiment.score>0){dir='UP';conf=0.70;}else if(ema12<ema26&&ema9<ema21&&sentiment.score<0){dir='DOWN';conf=0.70;}reason=`Trend:${ema12>ema26?'UP':'DOWN'}`; break;
        case 'CONTRARIAN':
          if(sentiment.score>0.55){dir='DOWN';conf=0.60+(sentiment.score-0.5)*0.6;}else if(sentiment.score<-0.55){dir='UP';conf=0.60+(Math.abs(sentiment.score)-0.5)*0.6;}reason=`Contra:${(sentiment.score*100).toFixed(0)}%`; break;
        case 'SENTIMENT_BULL':
          if(sentiment.score>0.2){dir='UP';conf=0.55+Math.min(0.4,sentiment.score);}reason=`Sent:${(sentiment.score*100).toFixed(0)}%`; break;
        case 'SENTIMENT_BEAR':
          if(sentiment.score<-0.2){dir='DOWN';conf=0.55+Math.min(0.4,Math.abs(sentiment.score));}reason=`Sent:${(sentiment.score*100).toFixed(0)}%`; break;
        case 'FEAR_GREED_LOW':
          if(fg&&fg.value<25){dir='UP';conf=0.78;}else if(fg&&fg.value<35){dir='UP';conf=0.65;}reason=`F&G:${fg?.value||'?'}`; break;
        case 'FEAR_GREED_HIGH':
          if(fg&&fg.value>75){dir='DOWN';conf=0.78;}else if(fg&&fg.value>65){dir='DOWN';conf=0.65;}reason=`F&G:${fg?.value||'?'}`; break;
        case 'NEWS_SPIKE_POS':{const ns=news.reduce((s,n)=>{const t=n.pos+n.neg||1;return s+(n.pos-n.neg)/t;},0)/Math.max(1,news.length);if(ns>0.4){dir='UP';conf=0.65+ns*0.25;}reason=`News:${(ns*100).toFixed(0)}%`;break;}
        case 'NEWS_SPIKE_NEG':{const ns=news.reduce((s,n)=>{const t=n.pos+n.neg||1;return s+(n.pos-n.neg)/t;},0)/Math.max(1,news.length);if(ns<-0.4){dir='DOWN';conf=0.65+Math.abs(ns)*0.25;}reason=`News:${(ns*100).toFixed(0)}%`;break;}
        case 'VOLUME_SURGE':{const vols=ohlc.slice(-10).map(c=>c[5]||1);const avgV=vols.slice(0,-1).reduce((a,b)=>a+b,0)/vols.length;const curV=vols[vols.length-1];if(curV>avgV*1.5&&sentiment.score>0){dir='UP';conf=0.68;}else if(curV>avgV*1.5&&sentiment.score<0){dir='DOWN';conf=0.68;}reason=`VolRatio:${(curV/avgV).toFixed(1)}x`;break;}
        case 'PRICE_ACTION':{const l3=closes.slice(-3);const allUp=l3[0]<l3[1]&&l3[1]<l3[2];const allDn=l3[0]>l3[1]&&l3[1]>l3[2];if(allUp&&rsi<65){dir='UP';conf=0.66;}else if(allDn&&rsi>35){dir='DOWN';conf=0.66;}reason=`PA:${allUp?'UP':allDn?'DOWN':'FLAT'}`;break;}
        case 'FIBONACCI_BOUNCE':
          if(Math.abs(cur-fib.r4)/fib.r4<0.002){dir='UP';conf=0.72;}else if(Math.abs(cur-fib.r2)/fib.r2<0.002){dir='DOWN';conf=0.68;}reason=`Fib:${fib.r4.toFixed(0)}`; break;
        case 'CHANNEL_BOTTOM':{const chL=Math.min(...lows.slice(-20));const chH=Math.max(...highs.slice(-20));const pos=(cur-chL)/(chH-chL||1);if(pos<0.1){dir='UP';conf=0.74;}reason=`Chan:${(pos*100).toFixed(0)}%`;break;}
        case 'CHANNEL_TOP':{const chL=Math.min(...lows.slice(-20));const chH=Math.max(...highs.slice(-20));const pos=(cur-chL)/(chH-chL||1);if(pos>0.9){dir='DOWN';conf=0.74;}reason=`Chan:${(pos*100).toFixed(0)}%`;break;}
        case 'STOCH_RSI_OB':
          if(stoch>80){dir='DOWN';conf=0.70+(stoch-80)*0.005;}reason=`Stoch:${stoch.toFixed(0)}`; break;
        case 'STOCH_RSI_OS':
          if(stoch<20){dir='UP';conf=0.70+(20-stoch)*0.005;}reason=`Stoch:${stoch.toFixed(0)}`; break;
        case 'ENSEMBLE':{
          let s=sentiment.score*2+(50-rsi)/100+(macd.hist>0?0.3:-0.3)+(bb.price<bb.middle?0.2:-0.2)+(stoch<50?0.2:-0.2)+(ema9>ema21?0.3:-0.3);
          // PTB bonus for ENSEMBLE
          if(ptb.beatProbability!==null) s+=(ptb.beatProbability-50)/200;
          s=Math.max(-1,Math.min(1,s));
          if(s>0.25){dir='UP';conf=0.55+s*0.4;}else if(s<-0.25){dir='DOWN';conf=0.55+Math.abs(s)*0.4;}
          reason=`Ens:${(s*100).toFixed(0)}`;break;}
        default:
          if(Math.random()>0.5){dir=sentiment.score>0?'UP':'DOWN';conf=0.55+Math.abs(sentiment.score)*0.2;reason=`Bias:${sentiment.label}`;}
      }
    } catch(e) { reason=`Err:${e.message.slice(0,30)}`; }

    const v={agentId:this.id,strategy:this.strategy,direction:dir,confidence:Math.min(0.97,Math.max(0.5,conf)),reasoning:reason,weight:this.weight,time:new Date().toISOString()};
    this.votes.push(v); if(this.votes.length>100)this.votes.shift();
    return v;
  }

  updateAccuracy(correct) {
    this.accuracy=this.accuracy*0.92+(correct?0.08:0);
    this.weight=Math.max(0.1,Math.min(2.5,0.3+this.accuracy*2));
  }
}

function createAgentPool(n) {
  return Array.from({length:n},(_,i)=>new TradingAgent(i+1,STRATEGIES[i%STRATEGIES.length]));
}
let agents = createAgentPool(CONFIG.numAgents);

// ═══════════════════════════════════════════════════════════════════════════
// CONSENSUS
// ═══════════════════════════════════════════════════════════════════════════
async function runConsensus(mkt) {
  const votes=await Promise.all(agents.map(a=>a.vote(mkt).catch(e=>({agentId:a.id,strategy:a.strategy,direction:'ABSTAIN',confidence:0,reasoning:e.message,weight:0.5}))));
  STATE.agentVotes=votes; broadcast('agent_votes',votes);
  let up=0,down=0,total=0;
  for(const v of votes){if(v.direction==='ABSTAIN')continue;const w=v.weight*v.confidence;total+=w;if(v.direction==='UP')up+=w;else down+=w;}
  if(total===0)return{direction:'HOLD',confidence:0,upPct:0,downPct:0,upVotes:0,downVotes:0,abstain:votes.length};
  const upPct=up/total,downPct=down/total,dir=upPct>downPct?'UP':'DOWN',conf=Math.max(upPct,downPct);
  return{direction:conf>=CONFIG.polyMinConfidence?dir:'HOLD',confidence:conf,upPct,downPct,upVotes:votes.filter(v=>v.direction==='UP').length,downVotes:votes.filter(v=>v.direction==='DOWN').length,abstain:votes.filter(v=>v.direction==='ABSTAIN').length,totalAgents:agents.length};
}

// WHEN UP / WHEN DOWN
function predictTiming(consensus, sentiment, btc, fg, ptb) {
  const bull=[], bear=[]; let upScore=0, downScore=0;

  // PTB signals (highest weight)
  if(ptb.gap!==null){
    if(ptb.gap>=0){bull.push(`Price $${ptb.gap.toFixed(0)} ABOVE target ✅`);upScore+=4;}
    else{bear.push(`Price $${Math.abs(ptb.gap).toFixed(0)} BELOW target ⚠️`);downScore+=4;}
  }
  if(ptb.velocity!==null){
    if(ptb.velocity>0){bull.push(`Rising at $${ptb.velocity.toFixed(2)}/sec`);upScore+=2;}
    else if(ptb.velocity<0){bear.push(`Falling at $${Math.abs(ptb.velocity).toFixed(2)}/sec`);downScore+=2;}
  }
  if(ptb.beatProbability!==null){
    if(ptb.beatProbability>=65){bull.push(`Beat probability: ${ptb.beatProbability}%`);upScore+=3;}
    else if(ptb.beatProbability<=35){bear.push(`Beat probability: ${ptb.beatProbability}%`);downScore+=3;}
  }
  if(ptb.timeRemaining!==null&&ptb.timeRemaining<60&&ptb.gap!==null){
    if(ptb.gap>=0){bull.push(`<60s left, currently winning`);upScore+=4;}
    else{bear.push(`<60s left, currently losing`);downScore+=4;}
  }

  // Standard signals
  if(sentiment.score>0.2){bull.push(`Bullish sentiment ${(sentiment.score*100).toFixed(0)}%`);upScore+=2;}
  if(sentiment.score<-0.2){bear.push(`Bearish sentiment ${(Math.abs(sentiment.score)*100).toFixed(0)}%`);downScore+=2;}
  if(fg){if(fg.value<25){bull.push(`Extreme Fear F&G:${fg.value}`);upScore+=2;}if(fg.value>75){bear.push(`Extreme Greed F&G:${fg.value}`);downScore+=2;}}
  if(btc){if(btc.change1h<-2){bull.push(`1h drop ${btc.change1h.toFixed(2)}% — oversold`);upScore+=1;}if(btc.change1h>2){bear.push(`1h spike ${btc.change1h.toFixed(2)}% — overbought`);downScore+=1;}}
  if(consensus.upVotes>consensus.downVotes*1.5){bull.push(`${consensus.upVotes}/${consensus.totalAgents} agents UP`);upScore+=2;}
  if(consensus.downVotes>consensus.upVotes*1.5){bear.push(`${consensus.downVotes}/${consensus.totalAgents} agents DOWN`);downScore+=2;}

  const tot=upScore+downScore||1;
  return {
    whenUp:{probability:Math.round((upScore/tot)*100),signals:bull,timing:upScore>6?'NOW — beat probability high':upScore>3?'Within 1-2 min':'Uncertain',confidence:upScore>6?'HIGH':upScore>3?'MEDIUM':'LOW'},
    whenDown:{probability:Math.round((downScore/tot)*100),signals:bear,timing:downScore>6?'NOW — below target & falling':downScore>3?'Within 1-2 min':'Uncertain',confidence:downScore>6?'HIGH':downScore>3?'MEDIUM':'LOW'},
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// TRADE EXECUTION
// ═══════════════════════════════════════════════════════════════════════════
async function buildL1Headers(wallet, nonce=0) {
  const timestamp=Math.floor(Date.now()/1000);
  const domain={name:'ClobAuthDomain',version:'1',chainId:CONFIG.chainId};
  const types={ClobAuth:[{name:'address',type:'address'},{name:'timestamp',type:'string'},{name:'nonce',type:'uint256'},{name:'message',type:'string'}]};
  const message={address:wallet.address,timestamp:timestamp.toString(),nonce,message:'This message attests that I control the given wallet'};
  let sig;
  if(typeof wallet.signTypedData==='function')sig=await wallet.signTypedData(domain,types,message);
  else sig=await wallet._signTypedData(domain,types,message);
  return {'POLY_ADDRESS':wallet.address,'POLY_SIGNATURE':sig,'POLY_TIMESTAMP':timestamp.toString(),'POLY_NONCE':nonce.toString()};
}

async function getPolymarketCreds(walletKey) {
  // Method 1: Use pre-configured API key directly (fastest, no signing needed)
  if (CONFIG.polyApiKey && CONFIG.polyApiSecret) {
    console.log('🔑 Using pre-configured Polymarket API key');
    return {
      apiKey     : CONFIG.polyApiKey,
      secret     : CONFIG.polyApiSecret,
      passphrase : CONFIG.polyPassphrase,
      address    : CONFIG.wallets[0]?.key ? new ethers.Wallet(CONFIG.wallets[0].key).address : 'unknown',
    };
  }

  // Method 2: Derive API key from wallet via L1 signature
  if (!walletKey || walletKey === 'WALLET_PRIVATE_KEY_1') return null;
  try {
    const wallet = new ethers.Wallet(walletKey.startsWith('0x') ? walletKey : '0x' + walletKey);
    const headers = await buildL1Headers(wallet);
    for (const ep of ['/auth/api-key', '/auth/derive-api-key']) {
      try {
        const res = await postJSON(CONFIG.polymarketBase + ep, null, headers);
        if (res.status === 200 && res.body?.apiKey) {
          console.log('🔑 Derived API key from wallet for: ' + wallet.address);
          return { ...res.body, address: wallet.address, wallet };
        }
        if (res.status !== 200) {
          console.warn('Auth attempt ' + ep + ' status: ' + res.status, JSON.stringify(res.body || res.raw || '').slice(0, 200));
        }
      } catch(e) { console.warn('Auth error:', e.message); }
    }
  } catch(e) { console.warn('Wallet error:', e.message); }

  return null;
}

async function placeTrade(direction, market) {
  const ptb=STATE.ptb;
  if(!CONFIG.polyEnabled) return {sim:true,direction,priceToBeat:ptb.priceToBeat,currentPrice:ptb.currentPrice,gap:ptb.gap,beatProb:ptb.beatProbability};
  resetDailyIfNeeded();
  if(STATE.stopped)return{error:`Stopped: ${STATE.stopReason}`};
  if(STATE.openTrades.length>=CONFIG.polyMaxOpen)return{error:'Max open trades'};
  if(STATE.dailyPnl<=-CONFIG.polyDailyLimit)return{error:'Daily limit hit'};
  if(STATE.totalPnl<=-CONFIG.polyStopLossUSDC){STATE.stopped=true;STATE.stopReason=`Stop-loss $${CONFIG.polyStopLossUSDC}`;return{error:STATE.stopReason};}
  if(!market)return{error:'No market'};
  try{
    const wk=CONFIG.wallets[0];
    if(!wk||wk.key==='WALLET_PRIVATE_KEY_1')return{sim:true,direction,reason:'No real wallet configured'};
    const creds=await getPolymarketCreds(wk.key);
    if(!creds)return{error:'Auth failed'};
    const isUp=direction==='UP';
    const tokenId=isUp?market.clob_token_ids?.[0]:market.clob_token_ids?.[1];
    const price=isUp?Number(market.outcomePrices?.[0]):Number(market.outcomePrices?.[1]);
    if(!tokenId)return{error:'No token ID'};
    const order={market:market.condition_id,outcome:isUp?'YES':'NO',side:'BUY',price:price.toFixed(4),size:CONFIG.polyMaxBetUSDC.toFixed(2),token_id:tokenId};
    const res=await postJSON(`${CONFIG.polymarketBase}/order`,order,{Authorization:`Bearer ${creds.apiKey}`});
    const id=res.body?.orderID||res.body?.id;
    if(!id)return{error:res.body?.error||'No order ID'};
    const trade={id,direction,price,size:CONFIG.polyMaxBetUSDC,openTime:new Date().toISOString(),status:'OPEN',market:market.question,priceToBeat:ptb.priceToBeat,beatProbAtOpen:ptb.beatProbability};
    STATE.openTrades.push(trade);STATE.tradeHistory.unshift(trade);STATE.trades++;
    broadcast('trade',trade);return{ok:true,trade};
  }catch(e){return{error:e.message};}
}

async function closeTrade(tradeId) {
  const trade=STATE.openTrades.find(t=>t.id===tradeId);
  if(!trade)return{error:'Not found'};
  if(!CONFIG.polyEnabled){
    const ptb=STATE.ptb;
    // Simulate result based on PTB
    const win = ptb.gap !== null ? ptb.gap >= 0 : Math.random() > 0.5;
    const pnl = win ? +(Math.random()*1.5).toFixed(2) : -(+(Math.random()*1.5).toFixed(2));
    trade.status='CLOSED';trade.pnl=pnl;trade.closeTime=new Date().toISOString();trade.finalGap=ptb.gap;
    STATE.openTrades=STATE.openTrades.filter(t=>t.id!==tradeId);
    STATE.totalPnl+=pnl;STATE.dailyPnl+=pnl;
    if(pnl>0)STATE.wins++;else STATE.losses++;
    broadcast('trade_closed',trade);return{ok:true,pnl,trade};
  }
  return{error:'Live close not implemented'};
}

function resetDailyIfNeeded(){const today=new Date().toDateString();if(STATE.dailyReset!==today){STATE.dailyPnl=0;STATE.dailyReset=today;}}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN HFT CYCLE
// ═══════════════════════════════════════════════════════════════════════════
let hftInterval=null;

async function hftCycle() {
  if(!STATE.running)return;
  STATE.cycle++;
  const cycleNum=STATE.cycle;
  console.log(`\n🤖 === CYCLE #${cycleNum} ===`);

  try {
    const [btc,ohlc,fg,news,market5m,allMarkets]=await Promise.all([
      fetchBTC(),fetchOHLC(),fetchFearGreed(),fetchNews(),fetch5MinMarket(),fetchAllMarkets(),
    ]);

    // ★ Update Price-To-Beat engine
    await updatePriceToBeat(market5m, btc);

    STATE.lastMarket={btc,fg,markets:allMarkets.slice(0,5),market5m,time:new Date().toISOString()};
    broadcast('market',STATE.lastMarket);

    const sentiment=await buildSentiment(btc,ohlc,fg,news);
    STATE.sentiment=sentiment; broadcast('sentiment',sentiment);

    // ★ Update Insider Intelligence (every cycle for real-time edge)
    await updateInsiderIntelligence(ohlc, sentiment);

    STATE.arbitrage=findArbitrage(allMarkets);
    broadcast('arbitrage',{arbitrage:STATE.arbitrage});

    const mkt={btc,ohlc:ohlc||[],sentiment,fg,news,ptb:STATE.ptb};
    const consensus=await runConsensus(mkt);
    STATE.lastSignal={...consensus,cycleNum,time:new Date().toISOString()};
    broadcast('signal',STATE.lastSignal);

    const timing=predictTiming(consensus,sentiment,btc,fg,STATE.ptb);
    STATE.whenUp=timing.whenUp; STATE.whenDown=timing.whenDown;
    broadcast('timing',timing);

    console.log(`📊 ${consensus.direction} ${(consensus.confidence*100).toFixed(0)}% | PTB rec: ${STATE.ptb.recommendation} | Beat: ${STATE.ptb.beatProbability}%`);

    // Auto-trade: only if PTB recommendation agrees with consensus AND confidence high
    const ptbRec=STATE.ptb.recommendation;
    const tradeDir=consensus.direction!=='HOLD'&&ptbRec!=='WAIT'&&consensus.direction===ptbRec ? consensus.direction : null;
    if(tradeDir){
      const result=await placeTrade(tradeDir, market5m?.simulated?null:market5m);
      if(result.sim)console.log(`💡 [SIM] ${tradeDir} | PTB:${STATE.ptb.priceToBeat} cur:${STATE.ptb.currentPrice} gap:${STATE.ptb.gap}`);
      else if(result.ok)console.log(`✅ Trade: ${tradeDir}`);
    }

    // Auto-close trades older than 5 min
    const now=Date.now();
    for(const trade of[...STATE.openTrades]){
      if(now-new Date(trade.openTime).getTime()>(CONFIG.preferredWindow>=1440?86400000:(CONFIG.preferredWindow||5)*60*1000)){
        const r=await closeTrade(trade.id);
        if(r.ok)console.log(`📊 Closed | PnL:${r.pnl>=0?'+':''}$${r.pnl?.toFixed(2)} | FinalGap:${r.trade.finalGap}`);
      }
    }

    broadcast('state',getSafeState());
  }catch(e){logErr(`Cycle #${cycleNum}: ${e.message}`);}
}

function startHFT(){if(STATE.running)return;agents=createAgentPool(CONFIG.numAgents);STATE.running=true;STATE.cycle=0;broadcast('status',{running:true});hftCycle();hftInterval=setInterval(hftCycle,CONFIG.polyIntervalSec*1000);console.log(`🚀 HFT started: ${CONFIG.numAgents} agents · window: ${CONFIG.preferredWindow >= 1440 ? '1-Day' : CONFIG.preferredWindow + 'min'}`);}
function stopHFT(){STATE.running=false;if(hftInterval){clearInterval(hftInterval);hftInterval=null;}broadcast('status',{running:false});}

function getSafeState(){
  return{running:STATE.running,cycle:STATE.cycle,trades:STATE.trades,wins:STATE.wins,losses:STATE.losses,totalPnl:STATE.totalPnl,dailyPnl:STATE.dailyPnl,openTrades:STATE.openTrades,tradeHistory:STATE.tradeHistory.slice(0,50),stopped:STATE.stopped,stopReason:STATE.stopReason,arbitrage:STATE.arbitrage,lastSignal:STATE.lastSignal,sentiment:STATE.sentiment,whenUp:STATE.whenUp,whenDown:STATE.whenDown,ptb:STATE.ptb,numAgents:agents.length,uptime:Math.floor((Date.now()-STATE.startTime)/1000)};
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPRESS + SOCKET.IO
// ═══════════════════════════════════════════════════════════════════════════
const app=express();const httpServer=http.createServer(app);const io=new Server(httpServer);
let broadcast=()=>{};
app.use(express.json());
io.on('connection',socket=>{socket.emit('init',{...getSafeState(),config:{polyEnabled:CONFIG.polyEnabled,numAgents:CONFIG.numAgents,intervalSec:CONFIG.polyIntervalSec,maxBet:CONFIG.polyMaxBetUSDC,stopLoss:CONFIG.polyStopLossUSDC,preferredWindow:CONFIG.preferredWindow}});});
broadcast=(ev,d)=>io.emit(ev,d);

app.post('/start',  (req,res)=>{startHFT();res.json({ok:true});});
app.post('/stop',   (req,res)=>{stopHFT(); res.json({ok:true});});
app.get('/state',   (req,res)=>res.json(getSafeState()));
app.get('/ptb',     (req,res)=>res.json(STATE.ptb));
app.get('/timing',  (req,res)=>res.json({whenUp:STATE.whenUp,whenDown:STATE.whenDown}));
app.get('/votes',   (req,res)=>res.json(STATE.agentVotes));
app.post('/trade',  async(req,res)=>{const{direction}=req.body;if(!['UP','DOWN'].includes(direction?.toUpperCase()))return res.status(400).json({error:'UP or DOWN'});res.json(await placeTrade(direction.toUpperCase(),STATE.ptb.market));});
app.post('/close',  async(req,res)=>{const{tradeId}=req.body;res.json(await closeTrade(tradeId));});
app.post('/set-api-key', (req,res)=>{
  const{apiKey,apiSecret,passphrase}=req.body;
  if(!apiKey)return res.status(400).json({error:'apiKey required'});
  CONFIG.polyApiKey=apiKey;
  if(apiSecret)CONFIG.polyApiSecret=apiSecret;
  if(passphrase)CONFIG.polyPassphrase=passphrase;
  console.log('🔑 Polymarket API key updated via dashboard');
  res.json({ok:true,msg:'API key set. Restart HFT to apply.'});
});
app.post('/set-window',(req,res)=>{
  const w=parseInt(req.body?.window);
  if(![5,15,1440].includes(w))return res.status(400).json({error:'window must be 5, 15, or 1440'});
  CONFIG.preferredWindow=w;
  console.log('⏱ Window changed to ' + w + ' minutes');
  // Reset PTB so it re-baselines for new window
  STATE.ptb.priceToBeat=null;STATE.ptb.priceHistory=[];STATE.ptb.marketId=null;
  broadcast('ptb',STATE.ptb);
  res.json({ok:true,window:w});
});
app.get('/api-status',(req,res)=>res.json({
  hasApiKey:!!CONFIG.polyApiKey,
  hasWallet:!!(CONFIG.wallets[0]?.key&&CONFIG.wallets[0].key!=='WALLET_PRIVATE_KEY_1'),
  polyEnabled:CONFIG.polyEnabled,
}));
app.get('/insider',  (req,res)=>res.json(INSIDER));
app.post('/reset-ptb',(req,res)=>{STATE.ptb.priceToBeat=STATE.ptb.currentPrice;STATE.ptb.priceHistory=[];broadcast('ptb',STATE.ptb);res.json({ok:true,newBaseline:STATE.ptb.priceToBeat});});

// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD
// ═══════════════════════════════════════════════════════════════════════════
const DASHBOARD=`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>OpenClaw — Polymarket — BTC/USD V5.0</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/socket.io/4.7.5/socket.io.min.js"><\/script>
<link href="https://fonts.googleapis.com/css2?family=Rajdhani:wght@400;600;700&family=JetBrains+Mono:wght@400;700&display=swap" rel="stylesheet"/>
<style>
:root{--bg:#050a0e;--s:#080f14;--c:#0b1620;--b:#0f2030;--glow:#00e5ff;--g:#00ff9d;--r:#ff3355;--y:#ffcc00;--o:#ff8c00;--pu:#cc44ff;--tx:#b8dff0;--d:#2a5070;--rr:10px;--mono:'JetBrains Mono',monospace;--sans:'Rajdhani',sans-serif}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--tx);font-family:var(--sans);min-height:100vh;overflow-x:hidden}
body::before{content:'';position:fixed;inset:0;background:radial-gradient(ellipse 90% 60% at 50% 0%,rgba(0,229,255,.05),transparent);pointer-events:none;z-index:0}
body::after{content:'';position:fixed;inset:0;background-image:linear-gradient(rgba(0,229,255,.015) 1px,transparent 1px),linear-gradient(90deg,rgba(0,229,255,.015) 1px,transparent 1px);background-size:40px 40px;pointer-events:none;z-index:0}
.wrap{position:relative;z-index:1;max-width:1900px;margin:0 auto;padding:16px}

header{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--b);padding-bottom:14px;margin-bottom:18px;flex-wrap:wrap;gap:10px}
.brand{display:flex;align-items:center;gap:12px}
.logo{width:44px;height:44px;background:linear-gradient(135deg,#00e5ff,#cc44ff);border-radius:12px;display:flex;align-items:center;justify-content:center;font-size:22px;box-shadow:0 0 28px rgba(0,229,255,.4);animation:lg 4s ease-in-out infinite}
@keyframes lg{0%,100%{box-shadow:0 0 28px rgba(0,229,255,.4)}50%{box-shadow:0 0 44px rgba(0,229,255,.7),0 0 60px rgba(204,68,255,.3)}}
.bname{font-size:22px;font-weight:700;letter-spacing:1px}.bname span{color:var(--glow)}
.bsub{font-size:9px;color:var(--d);font-family:var(--mono);letter-spacing:2.5px;margin-top:1px}
.hbadges{display:flex;gap:7px;flex-wrap:wrap;align-items:center}
.badge{display:flex;align-items:center;gap:6px;padding:4px 12px;border-radius:999px;border:1px solid var(--b);background:var(--s);font-size:10px;font-family:var(--mono)}
.dot{width:7px;height:7px;border-radius:50%;background:var(--d)}
.dot.on{background:var(--g);box-shadow:0 0 8px var(--g);animation:dp 1.5s infinite}
.dot.warn{background:var(--y);box-shadow:0 0 8px var(--y)}
@keyframes dp{0%,100%{opacity:1}50%{opacity:.3}}

/* ★ PTB PANEL ★ */
.ptb-panel{background:var(--c);border:1px solid var(--b);border-radius:14px;padding:0;overflow:hidden;margin-bottom:18px;position:relative}
.ptb-panel::before{content:'';position:absolute;top:0;left:0;right:0;height:3px;background:linear-gradient(90deg,var(--glow),var(--pu),var(--g));animation:pb 3s linear infinite;background-size:200% 100%}
@keyframes pb{0%{background-position:0% 0}100%{background-position:200% 0}}
.ptb-header{padding:12px 20px;border-bottom:1px solid var(--b);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.ptb-title{font-size:13px;font-weight:700;letter-spacing:2px;color:var(--d);text-transform:uppercase;display:flex;align-items:center;gap:8px}
.ptb-body{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:0;padding:0}
.ptb-cell{padding:16px 20px;border-right:1px solid var(--b);border-bottom:1px solid var(--b)}
.ptb-cell:last-child{border-right:none}
.ptb-label{font-size:9px;text-transform:uppercase;letter-spacing:2px;color:var(--d);margin-bottom:4px;font-family:var(--mono)}
.ptb-val{font-size:26px;font-weight:700;font-family:var(--mono);line-height:1}
.ptb-sub{font-size:10px;color:var(--d);margin-top:3px;font-family:var(--mono)}
.ptb-val.up{color:var(--g)}.ptb-val.dn{color:var(--r)}.ptb-val.gl{color:var(--glow)}.ptb-val.y{color:var(--y)}.ptb-val.p{color:var(--pu)}
.ptb-rec{display:flex;align-items:center;justify-content:center;gap:10px;padding:12px 20px;font-size:14px;font-weight:700;letter-spacing:1px;border-top:1px solid var(--b)}
.ptb-rec.UP{background:linear-gradient(90deg,rgba(0,255,157,.08),transparent);color:var(--g)}
.ptb-rec.DOWN{background:linear-gradient(90deg,rgba(255,51,85,.08),transparent);color:var(--r)}
.ptb-rec.WAIT{background:rgba(255,255,255,.02);color:var(--d)}

/* Gauge */
.ptb-gauge{position:relative;height:8px;background:var(--b);border-radius:4px;overflow:hidden;margin:6px 0}
.ptb-gauge-fill{height:100%;border-radius:4px;transition:width .5s;background:linear-gradient(90deg,var(--r),var(--y),var(--g))}
.ptb-gauge-mid{position:absolute;left:50%;top:0;bottom:0;width:2px;background:rgba(255,255,255,.3)}

/* Timer */
.timer-ring{display:inline-flex;align-items:center;gap:6px;padding:4px 12px;border-radius:20px;border:1px solid var(--b);font-family:var(--mono);font-size:11px}
.timer-ring.urgent{border-color:rgba(255,51,85,.5);background:rgba(255,51,85,.08);color:var(--r)}
.timer-ring.caution{border-color:rgba(255,204,0,.5);color:var(--y)}
.timer-ring.safe{border-color:rgba(0,255,157,.3);color:var(--g)}

/* Stats */
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin-bottom:16px}
.sc{background:var(--c);border:1px solid var(--b);border-radius:var(--rr);padding:12px 14px;position:relative;overflow:hidden;transition:transform .2s}
.sc:hover{transform:translateY(-2px)}
.sc::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,var(--glow),var(--pu))}
.sc.up::before{background:linear-gradient(90deg,var(--g),var(--glow))}
.sc.dn::before{background:linear-gradient(90deg,var(--r),var(--o))}
.sci{font-size:16px;margin-bottom:3px}.scv{font-size:20px;font-weight:700;font-family:var(--mono);color:var(--glow)}
.scv.g{color:var(--g)}.scv.r{color:var(--r)}.scv.y{color:var(--y)}.scv.p{color:var(--pu)}
.scl{font-size:8px;color:var(--d);text-transform:uppercase;letter-spacing:1.5px;margin-top:2px}

/* Controls */
.controls{display:flex;gap:8px;margin-bottom:16px;flex-wrap:wrap;align-items:center}
.btn{padding:8px 18px;border-radius:8px;border:none;font-family:var(--sans);font-weight:700;font-size:13px;cursor:pointer;transition:all .2s;letter-spacing:.5px}
.btn-go{background:linear-gradient(135deg,var(--g),#00c4d4);color:#000}
.btn-stop{background:linear-gradient(135deg,var(--r),var(--o));color:#fff}
.btn-up{background:linear-gradient(135deg,var(--g),var(--glow));color:#000}
.btn-dn{background:linear-gradient(135deg,var(--r),var(--pu));color:#fff}
.btn-sec{background:var(--c);border:1px solid var(--b);color:var(--tx)}
.btn-sec:hover{border-color:var(--glow);color:var(--glow)}
.btn:hover{opacity:.85;transform:scale(1.03)}
.mode-pill{padding:5px 14px;border-radius:6px;font-family:var(--mono);font-size:10px;font-weight:700;background:rgba(255,204,0,.1);border:1px solid rgba(255,204,0,.3);color:var(--y)}
.mode-pill.live{background:rgba(255,51,85,.1);border-color:rgba(255,51,85,.3);color:var(--r)}

/* Grid */
.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;margin-bottom:14px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px}
@media(max-width:1200px){.grid3{grid-template-columns:1fr 1fr}}
@media(max-width:700px){.grid3,.grid2{grid-template-columns:1fr}}
@media(max-width:1200px){#insider-row{grid-template-columns:1fr 1fr!important}}
@media(max-width:700px){#insider-row{grid-template-columns:1fr!important}}

/* Panels */
.panel{background:var(--c);border:1px solid var(--b);border-radius:var(--rr);overflow:hidden;display:flex;flex-direction:column}
.ph{padding:10px 14px;border-bottom:1px solid var(--b);display:flex;align-items:center;justify-content:space-between;font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:2px;color:var(--d)}
.ph-l{display:flex;align-items:center;gap:7px}
.phd{width:5px;height:5px;border-radius:50%;background:var(--glow)}
.pb{flex:1;overflow-y:auto;padding:8px;max-height:280px}
.pb::-webkit-scrollbar{width:2px}.pb::-webkit-scrollbar-thumb{background:var(--b)}

/* Rows */
.ir{display:flex;justify-content:space-between;align-items:center;padding:6px 10px;border-radius:7px;margin-bottom:3px;background:rgba(0,229,255,.02);border:1px solid rgba(255,255,255,.03);font-size:11px}
.ik{color:var(--d);font-family:var(--mono)}.iv{color:var(--tx);font-weight:700;font-family:var(--mono)}
.iv.g{color:var(--g)}.iv.r{color:var(--r)}.iv.y{color:var(--y)}.iv.p{color:var(--pu)}.iv.gl{color:var(--glow)}

/* Signal */
.sig-box{margin:8px;border-radius:10px;padding:14px;border:1px solid var(--b);text-align:center;transition:all .4s}
.sig-dir{font-size:32px;font-weight:700;font-family:var(--mono);margin-bottom:4px}
.sig-conf{font-size:12px;font-family:var(--mono);color:var(--d)}
.sig-box.UP{background:linear-gradient(135deg,rgba(0,255,157,.06),rgba(0,229,255,.03));border-color:rgba(0,255,157,.3)}
.sig-box.DOWN{background:linear-gradient(135deg,rgba(255,51,85,.06),rgba(255,140,0,.03));border-color:rgba(255,51,85,.3)}
.sig-box.HOLD{background:rgba(255,255,255,.01)}

/* Votes */
.vi{padding:4px 8px;border-radius:5px;margin-bottom:2px;font-family:var(--mono);font-size:9px;border-left:2px solid transparent;animation:fi .2s}
.vi.up{background:rgba(0,255,157,.04);border-left-color:var(--g);color:#90ffcc}
.vi.dn{background:rgba(255,51,85,.04);border-left-color:var(--r);color:#ff90a0}
.vi.ab{color:var(--d)}
.vote-bar{display:flex;height:12px;border-radius:6px;overflow:hidden;margin:6px 0;background:var(--b)}
.vb-up{background:linear-gradient(90deg,var(--g),var(--glow));transition:width .5s}
.vb-dn{background:linear-gradient(90deg,var(--r),var(--pu));transition:width .5s}

/* Timing */
.t-box{border-radius:8px;padding:12px;border:1px solid var(--b);margin:5px}
.t-box.up-b{background:linear-gradient(135deg,rgba(0,255,157,.04),transparent);border-color:rgba(0,255,157,.2)}
.t-box.dn-b{background:linear-gradient(135deg,rgba(255,51,85,.04),transparent);border-color:rgba(255,51,85,.2)}
.t-prob{font-size:26px;font-weight:700;font-family:var(--mono);margin:4px 0}
.t-when{font-size:10px;font-family:var(--mono);color:var(--d);margin-bottom:6px}
.t-sig{font-size:9px;color:var(--d);padding:2px 7px;background:rgba(255,255,255,.03);border-radius:4px;margin-bottom:2px}

/* Sentiment */
.s-bar{height:5px;border-radius:3px;background:var(--b);margin:6px 0;overflow:hidden}
.s-fill{height:100%;border-radius:3px;transition:width .5s;background:linear-gradient(90deg,var(--r),var(--y),var(--g))}

/* Errors */
.ei{padding:5px 9px;border-radius:6px;margin-bottom:3px;background:rgba(255,51,85,.05);border-left:2px solid var(--r);font-family:var(--mono);font-size:9px;color:#ff9090}
/* Arb */
.arb-i{padding:8px 10px;border-radius:7px;margin-bottom:4px;background:rgba(204,68,255,.05);border:1px solid rgba(204,68,255,.15);font-size:10px;animation:fi .3s}
.arb-s{border-color:rgba(0,255,157,.25);background:rgba(0,255,157,.04)}
/* Trade items */
.ti{padding:7px 10px;border-radius:7px;margin-bottom:3px;font-family:var(--mono);font-size:10px;border:1px solid var(--b);animation:fi .3s}
.ti.up{background:rgba(0,255,157,.04);border-color:rgba(0,255,157,.15)}
.ti.dn{background:rgba(255,51,85,.04);border-color:rgba(255,51,85,.15)}
.ti.win{border-left:2px solid var(--g)}.ti.loss{border-left:2px solid var(--r)}

/* Insider panels */
.ins-alert{padding:5px 9px;border-radius:6px;margin-bottom:3px;font-family:var(--mono);font-size:9px;border-left:3px solid var(--d);background:rgba(255,255,255,.02)}
.ins-alert.URGENT{border-left-color:var(--r);background:rgba(255,51,85,.07);color:#ffaaaa;animation:fi .2s}
.ins-alert.HIGH{border-left-color:var(--y);background:rgba(255,204,0,.05);color:#ffe080}
.ins-alert.MED{border-left-color:var(--glow);color:var(--tx)}
.pred-box{border-radius:10px;padding:12px;margin-bottom:6px;border:1px solid var(--b)}
.pred-box.UP{background:linear-gradient(135deg,rgba(0,255,157,.08),rgba(0,229,255,.03));border-color:rgba(0,255,157,.3)}
.pred-box.DOWN{background:linear-gradient(135deg,rgba(255,51,85,.08),rgba(255,140,0,.03));border-color:rgba(255,51,85,.3)}
.pred-box.NEUTRAL{background:rgba(255,255,255,.02)}
.pred-dir{font-size:18px;font-weight:700;font-family:var(--mono)}
.pred-conf{font-size:9px;color:var(--d);font-family:var(--mono);margin-top:2px}
.pred-key{font-size:8px;color:var(--d);font-family:var(--mono);margin-top:4px;font-style:italic}
footer{text-align:center;padding:16px 0 4px;font-size:9px;color:var(--d);font-family:var(--mono);border-top:1px solid var(--b);margin-top:16px}
.empty{text-align:center;padding:24px;color:var(--d);font-size:10px;font-family:var(--mono)}
@keyframes fi{from{opacity:0;transform:translateY(3px)}to{opacity:1;transform:none}}
</style>
</head>
<body>
<div class="wrap">

<header>
  <div class="brand">
    <div class="logo">🦞</div>
    <div>
      <div class="bname">Open<span>Claw</span> · Polymarket · BTC/USD</div>
      <div class="bsub">V5.0 · 500 AI AGENTS · 5/15-MIN/1-DAY MARKETS · PRICE-TO-BEAT ENGINE · INSIDER INTEL</div>
    </div>
  </div>
  <div class="hbadges">
    <div class="badge" id="run-badge" style="display:none;background:rgba(0,255,157,.08);border-color:rgba(0,255,157,.3)"><div class="dot on"></div><span style="color:var(--g)">HFT LIVE</span></div>
    <div class="badge"><div class="dot warn"></div><span id="mode-txt" style="color:var(--y)">SIMULATION</span></div>
    <div class="badge" id="api-badge" style="cursor:pointer" onclick="showApiModal()"><div class="dot" id="api-dot"></div><span id="api-txt" style="color:var(--d)">No API Key</span></div>
    <div class="badge"><div class="dot" id="cdot"></div><span id="ctxt">Connecting…</span></div>
    <div class="badge">⏱ <span id="upt" style="font-family:var(--mono)">—</span></div>
  </div>
</header>

<!-- ★ PRICE TO BEAT PANEL ★ -->
<div class="ptb-panel">
  <div class="ptb-header">
    <div class="ptb-title">⚡ Price-To-Beat Engine <span id="ptb-market-name" style="color:var(--glow);font-size:11px;font-weight:400">Bitcoin - <span id='win-label'>15</span> Minutes / 1-Day</span></div>
    <div style="display:flex;gap:8px;align-items:center">
      <div class="timer-ring safe" id="timer-ring">⏱ <span id="ptb-timer">—</span></div>
      <button class="btn btn-sec" style="padding:4px 10px;font-size:11px" onclick="resetPTB()">🔄 Reset PTB</button>
    </div>
  </div>
  <div class="ptb-body">
    <div class="ptb-cell">
      <div class="ptb-label">📍 Price To Beat</div>
      <div class="ptb-val gl" id="ptb-target">—</div>
      <div class="ptb-sub">Window baseline</div>
    </div>
    <div class="ptb-cell">
      <div class="ptb-label">⚡ Current Price</div>
      <div class="ptb-val gl" id="ptb-current">—</div>
      <div class="ptb-sub">Live BTC/USD</div>
    </div>
    <div class="ptb-cell">
      <div class="ptb-label">📐 Gap</div>
      <div class="ptb-val" id="ptb-gap">—</div>
      <div class="ptb-sub" id="ptb-gap-pct">vs target</div>
      <div class="ptb-gauge"><div class="ptb-gauge-mid"></div><div class="ptb-gauge-fill" id="ptb-gap-bar" style="width:50%"></div></div>
    </div>
    <div class="ptb-cell">
      <div class="ptb-label">🚀 Velocity</div>
      <div class="ptb-val" id="ptb-vel">—</div>
      <div class="ptb-sub">$/sec (30s avg)</div>
    </div>
    <div class="ptb-cell">
      <div class="ptb-label">🎯 Beat Probability</div>
      <div class="ptb-val" id="ptb-prob">—</div>
      <div class="ptb-sub" id="ptb-prob-sub">chance of UP win</div>
      <div class="ptb-gauge"><div class="ptb-gauge-fill" id="ptb-prob-bar" style="width:50%"></div></div>
    </div>
    <div class="ptb-cell">
      <div class="ptb-label">💰 Odds (UP / DOWN)</div>
      <div class="ptb-val" id="ptb-odds">— / —</div>
      <div class="ptb-sub" id="ptb-towin">To win: — / —</div>
    </div>
    <div class="ptb-cell">
      <div class="ptb-label">📊 Expected Value</div>
      <div class="ptb-val" id="ptb-ev">—</div>
      <div class="ptb-sub" id="ptb-ev-sub">UP EV / DOWN EV</div>
    </div>
  </div>
  <div class="ptb-rec WAIT" id="ptb-rec">⚪ WAIT — Analysing…</div>
</div>

<!-- STATS -->
<div class="stats">
  <div class="sc up"><div class="sci">📈</div><div class="scv g" id="s-price">$—</div><div class="scl">BTC Price</div></div>
  <div class="sc"><div class="sci">🤖</div><div class="scv p">500</div><div class="scl">AI Agents</div></div>
  <div class="sc"><div class="sci">🔄</div><div class="scv" id="s-cycle">0</div><div class="scl">Cycle</div></div>
  <div class="sc"><div class="sci">📊</div><div class="scv" id="s-trades">0</div><div class="scl">Trades</div></div>
  <div class="sc"><div class="sci">🏆</div><div class="scv g" id="s-wr">—</div><div class="scl">Win Rate</div></div>
  <div class="sc"><div class="sci">💰</div><div class="scv" id="s-pnl">$0</div><div class="scl">Total P&L</div></div>
  <div class="sc"><div class="sci">📅</div><div class="scv y" id="s-dpnl">$0</div><div class="scl">Daily P&L</div></div>
  <div class="sc"><div class="sci">📂</div><div class="scv" id="s-open">0</div><div class="scl">Open</div></div>
  <div class="sc"><div class="sci">💎</div><div class="scv p" id="s-arb">0</div><div class="scl">Arb Opps</div></div>
  <div class="sc"><div class="sci">🧠</div><div class="scv g" id="s-sent">—</div><div class="scl">Sentiment</div></div>
</div>

<!-- CONTROLS -->
<div class="controls">
  <button class="btn btn-go"   onclick="api('/start','POST')">🚀 Start HFT</button>
  <button class="btn btn-stop" onclick="api('/stop','POST')">🛑 Stop HFT</button>
  <button class="btn btn-up"   onclick="manualTrade('UP')">🟢 Manual UP</button>
  <button class="btn btn-dn"   onclick="manualTrade('DOWN')">🔴 Manual DOWN</button>
  <button class="btn btn-sec"  onclick="resetPTB()">🔄 Reset PTB</button>
  <button class="btn btn-sec"  onclick="showApiModal()">🔑 Set API Key</button>
  <button class="btn btn-sec"  id="win5-btn"  onclick="setWindow(5)"  style="border-color:rgba(0,229,255,.5);color:var(--glow)">⏱ 5-Min</button>
  <button class="btn btn-sec"  id="win15-btn" onclick="setWindow(15)" style="border-color:rgba(204,68,255,.5);color:var(--pu)">⏱ 15-Min</button>
  <button class="btn btn-sec"  id="win1d-btn"  onclick="setWindow(1440)" style="border-color:rgba(255,204,0,.5);color:var(--y)">📅 1-Day</button>
  <div class="mode-pill" id="mode-pill">🟡 SIMULATION</div>
</div>

<!-- API Key Modal -->
<div id="api-modal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.8);z-index:999;align-items:center;justify-content:center">
  <div style="background:var(--c);border:1px solid var(--b);border-radius:16px;padding:28px;width:480px;max-width:95vw;position:relative">
    <div style="font-size:16px;font-weight:700;margin-bottom:18px;color:var(--glow)">🔑 Polymarket API Credentials</div>
    <div style="font-size:10px;font-family:var(--mono);color:var(--d);margin-bottom:16px;line-height:1.6">
      Get your API key from: <b style="color:var(--glow)">polymarket.com → Profile → API Keys</b><br>
      Credentials are stored in memory only — not saved to disk.
    </div>
    <div style="margin-bottom:10px">
      <div style="font-size:9px;color:var(--d);font-family:var(--mono);letter-spacing:1px;margin-bottom:4px">API KEY *</div>
      <input id="inp-key" type="text" placeholder="your-api-key" style="width:100%;background:var(--b);border:1px solid var(--d);border-radius:6px;padding:8px 12px;color:var(--tx);font-family:var(--mono);font-size:12px"/>
    </div>
    <div style="margin-bottom:10px">
      <div style="font-size:9px;color:var(--d);font-family:var(--mono);letter-spacing:1px;margin-bottom:4px">API SECRET</div>
      <input id="inp-secret" type="password" placeholder="your-api-secret" style="width:100%;background:var(--b);border:1px solid var(--d);border-radius:6px;padding:8px 12px;color:var(--tx);font-family:var(--mono);font-size:12px"/>
    </div>
    <div style="margin-bottom:18px">
      <div style="font-size:9px;color:var(--d);font-family:var(--mono);letter-spacing:1px;margin-bottom:4px">PASSPHRASE</div>
      <input id="inp-pass" type="password" placeholder="your-passphrase" style="width:100%;background:var(--b);border:1px solid var(--d);border-radius:6px;padding:8px 12px;color:var(--tx);font-family:var(--mono);font-size:12px"/>
    </div>
    <div style="display:flex;gap:8px">
      <button class="btn btn-go" style="flex:1" onclick="saveApiKey()">✅ Save & Connect</button>
      <button class="btn btn-sec" onclick="closeApiModal()">Cancel</button>
    </div>
    <div id="api-msg" style="margin-top:10px;font-size:10px;font-family:var(--mono);color:var(--g);display:none"></div>
  </div>
</div>

<!-- ★ INSIDER INTELLIGENCE ROW ★ -->
<div style="display:grid;grid-template-columns:1fr 1fr 1fr 1fr;gap:12px;margin-bottom:14px" id="insider-row">
  <!-- AI Prediction Panel -->
  <div class="panel">
    <div class="ph" style="background:linear-gradient(90deg,rgba(204,68,255,.15),transparent)">
      <div class="ph-l"><div class="phd" style="background:var(--pu);box-shadow:0 0 8px var(--pu)"></div>🤖 AI Predictions</div>
      <span id="ins-signal" style="font-family:var(--mono);font-size:9px;color:var(--pu)">—</span>
    </div>
    <div class="pb" id="pred-pan" style="max-height:200px">
      <div class="empty">🔍 Analysing…</div>
    </div>
  </div>

  <!-- Whale Tracker Panel -->
  <div class="panel">
    <div class="ph" style="background:linear-gradient(90deg,rgba(0,229,255,.1),transparent)">
      <div class="ph-l"><div class="phd" style="background:var(--glow)"></div>🐋 Whale Tracker</div>
      <span id="whale-count" style="font-family:var(--mono);font-size:9px;color:var(--glow)">—</span>
    </div>
    <div class="pb" id="whale-pan" style="max-height:200px">
      <div class="empty">🐋 Watching…</div>
    </div>
  </div>

  <!-- Futures Intelligence Panel -->
  <div class="panel">
    <div class="ph" style="background:linear-gradient(90deg,rgba(255,204,0,.1),transparent)">
      <div class="ph-l"><div class="phd" style="background:var(--y)"></div>📊 Futures Intel</div>
      <span id="fund-rate" style="font-family:var(--mono);font-size:9px;color:var(--y)">—</span>
    </div>
    <div class="pb" id="futures-pan" style="max-height:200px">
      <div class="empty">⏳ Loading…</div>
    </div>
  </div>

  <!-- Insider Alerts Panel -->
  <div class="panel">
    <div class="ph" style="background:linear-gradient(90deg,rgba(255,51,85,.1),transparent)">
      <div class="ph-l"><div class="phd" style="background:var(--r);animation:dp 1s infinite"></div>⚡ Live Alerts</div>
      <span id="ins-score" style="font-family:var(--mono);font-size:9px">—</span>
    </div>
    <div class="pb" id="alert-pan" style="max-height:200px">
      <div class="empty">📡 Monitoring…</div>
    </div>
  </div>
</div>

<!-- ROW 1: Signal + Timing + Sentiment -->
<div class="grid3">
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd"></div>AI Consensus</div><span id="sig-cyc" style="font-family:var(--mono);font-size:9px">—</span></div>
    <div class="pb">
      <div class="sig-box HOLD" id="sig-box"><div class="sig-dir" id="sig-dir">—</div><div class="sig-conf" id="sig-conf">Waiting…</div></div>
      <div class="vote-bar"><div class="vb-up" id="vb-up" style="width:50%"></div><div class="vb-dn" id="vb-dn" style="width:50%"></div></div>
      <div style="display:flex;justify-content:space-between;font-size:9px;font-family:var(--mono);color:var(--d);padding:0 2px">
        <span>🟢 <span id="upv">—</span></span><span>⚪ <span id="abv">—</span></span><span>🔴 <span id="dnv">—</span></span>
      </div>
      <div id="sig-det" style="margin-top:8px"></div>
    </div>
  </div>

  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--y)"></div>When UP / When DOWN</div></div>
    <div class="pb">
      <div class="t-box up-b">
        <div style="font-size:11px;font-weight:700;color:var(--g);margin-bottom:6px">📈 WHEN UP?</div>
        <div class="t-prob" id="up-prob" style="color:var(--g)">—</div>
        <div class="t-when" id="up-time">Waiting…</div>
        <div id="up-sigs"></div>
      </div>
      <div class="t-box dn-b" style="margin-top:7px">
        <div style="font-size:11px;font-weight:700;color:var(--r);margin-bottom:6px">📉 WHEN DOWN?</div>
        <div class="t-prob" id="dn-prob" style="color:var(--r)">—</div>
        <div class="t-when" id="dn-time">Waiting…</div>
        <div id="dn-sigs"></div>
      </div>
    </div>
  </div>

  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--pu)"></div>Sentiment Engine</div></div>
    <div class="pb" id="sent-pan"><div class="empty">Loading…</div></div>
  </div>
</div>

<!-- ROW 2: Votes + Arb + Trades -->
<div class="grid3">
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--g)"></div>500 Agent Votes</div><span id="vsumm" style="font-family:var(--mono);font-size:9px;color:var(--d)">—</span></div>
    <div class="pb" id="vote-log"><div class="empty">🤖 Start HFT</div></div>
  </div>
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--pu)"></div>Polymarket Arbitrage</div></div>
    <div class="pb" id="arb-pan"><div class="empty">💎 Searching…</div></div>
  </div>
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--y)"></div>Open Trades</div><span id="open-c" style="font-family:var(--mono);font-size:9px;color:var(--d)">0</span></div>
    <div class="pb" id="open-tr"><div class="empty">No trades</div></div>
  </div>
</div>

<!-- ROW 3: History + Market + Errors -->
<div class="grid3">
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd"></div>Trade History</div></div>
    <div class="pb" id="hist-tr"><div class="empty">No history</div></div>
  </div>
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--glow)"></div>BTC Market Data</div></div>
    <div class="pb" id="mkt-pan"><div class="empty">Fetching…</div></div>
  </div>
  <div class="panel">
    <div class="ph"><div class="ph-l"><div class="phd" style="background:var(--r)"></div>Error Log</div></div>
    <div class="pb" id="err-log"><div class="empty">✅ No errors</div></div>
  </div>
</div>

<footer>
  <span style="color:var(--glow)">Price-To-Beat Engine</span> · <span style="color:var(--g)">500 AI Agents</span> · <span style="color:var(--pu)">30 Strategies</span> · <span style="color:var(--y)">5/15-Min BTC/USD</span> · <span style="color:var(--pk)">OpenClaw · Polymarket · BTC/USD V5.0</span>
</footer>
</div>

<script>
const socket=io();
let fe=true,fv=true;
const $=id=>document.getElementById(id);
const fmtP=n=>n>=0?'+$'+Math.abs(n).toFixed(2):'-$'+Math.abs(n).toFixed(2);
const fmtT=iso=>new Date(iso).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const fmtU=s=>s<60?s+'s':s<3600?Math.floor(s/60)+'m '+(s%60)+'s':Math.floor(s/3600)+'h '+Math.floor((s%3600)/60)+'m';

async function api(p,m='GET',b=null){
  const opts={method:m,headers:{'Content-Type':'application/json'}};
  if(b)opts.body=JSON.stringify(b);
  return fetch(p,opts).then(r=>r.json()).catch(e=>({error:e.message}));
}
async function manualTrade(d){const r=await api('/trade','POST',{direction:d});r?.sim?alert('SIM: '+d+' | PTB:$'+r.priceToBeat+' cur:$'+r.currentPrice+' gap:$'+r.gap+' beatProb:'+r.beatProb+'%'):r?.ok?alert('✅ Trade: '+d):alert('❌ '+(r?.error||'?'));}
async function resetPTB(){const r=await api('/reset-ptb','POST');r?.ok&&alert('PTB reset to $'+r.newBaseline?.toLocaleString());}
function showApiModal(){const m=$('api-modal');m.style.display='flex';}
function closeApiModal(){$('api-modal').style.display='none';}
async function setWindow(mins){
  const r=await api('/set-window','POST',{window:mins});
  if(r?.ok){
    $('win5-btn').style.borderColor=mins===5?'var(--g)':'rgba(0,229,255,.3)';
    $('win15-btn').style.borderColor=mins===15?'var(--pu)':'rgba(204,68,255,.3)';
    $('win1d-btn') && ($('win1d-btn').style.borderColor=mins===1440?'var(--y)':'rgba(255,204,0,.2)');
    $('win5-btn').style.color=mins===5?'var(--g)':'var(--d)';
    $('win15-btn').style.color=mins===15?'var(--pu)':'var(--d)';
    $('win1d-btn') && ($('win1d-btn').style.color=mins===1440?'var(--y)':'var(--d)');
    if($('win-label')) $('win-label').textContent=mins===1440?'1-Day':mins;
  }
}
async function saveApiKey(){
  const key=$('inp-key').value.trim();
  const secret=$('inp-secret').value.trim();
  const pass=$('inp-pass').value.trim();
  if(!key){alert('API Key is required');return;}
  const r=await api('/set-api-key','POST',{apiKey:key,apiSecret:secret,passphrase:pass});
  const msg=$('api-msg');msg.style.display='block';
  if(r?.ok){
    msg.style.color='var(--g)';msg.textContent='✅ API key saved! Stop & restart HFT to reconnect.';
    setTimeout(closeApiModal,2500);
  } else {
    msg.style.color='var(--r)';msg.textContent='❌ '+(r?.error||'Failed');
  }
}

function updatePTB(p){
  if(!p)return;
  $('ptb-target').textContent=p.priceToBeat?'$'+p.priceToBeat.toLocaleString():'—';
  $('ptb-current').textContent=p.currentPrice?'$'+p.currentPrice.toLocaleString():'—';

  // Gap
  const gap=p.gap;
  const gapEl=$('ptb-gap');
  if(gap!==null){
    gapEl.textContent=(gap>=0?'+$':'-$')+Math.abs(gap).toFixed(2);
    gapEl.className='ptb-val '+(gap>=0?'up':'dn');
    $('ptb-gap-pct').textContent=(gap>=0?'+':'')+p.gapPct?.toFixed(4)+'%';
    // Gap bar: 50% = neutral, >50 = green
    const pct=Math.min(100,Math.max(0,50+gap/100*5));
    const bar=$('ptb-gap-bar');
    bar.style.width=pct+'%';
    bar.style.background=gap>=0?'linear-gradient(90deg,#00ff9d,#00e5ff)':'linear-gradient(90deg,#ff3355,#ff8c00)';
  }else{gapEl.textContent='—';}

  // Velocity
  const vel=p.velocity;
  const velEl=$('ptb-vel');
  if(vel!==null){velEl.textContent=(vel>=0?'+':'')+vel.toFixed(3)+'/s';velEl.className='ptb-val '+(vel>=0?'up':'dn');}

  // Beat probability
  const bp=p.beatProbability;
  const probEl=$('ptb-prob');
  if(bp!==null){
    probEl.textContent=bp+'%';
    probEl.className='ptb-val '+(bp>=65?'up':bp<=35?'dn':'y');
    $('ptb-prob-sub').textContent=bp>=65?'🟢 Likely UP':bp<=35?'🔴 Likely DOWN':'⚪ Uncertain';
    $('ptb-prob-bar').style.width=bp+'%';
    $('ptb-prob-bar').style.background=bp>=65?'var(--g)':bp<=35?'var(--r)':'var(--y)';
  }

  // Odds
  if(p.upOdds&&p.downOdds){
    $('ptb-odds').textContent=(p.upOdds*100).toFixed(0)+'¢ / '+(p.downOdds*100).toFixed(0)+'¢';
    $('ptb-towin').textContent='To win: $'+p.toWinUp+' / $'+p.toWinDown;
  }

  // EV
  if(p.expectedValue){
    const ev=p.expectedValue;
    const bestEV=Math.max(ev.evUp,ev.evDown);
    $('ptb-ev').textContent=(bestEV>=0?'+':'')+bestEV.toFixed(3);
    $('ptb-ev').className='ptb-val '+(bestEV>=0?'up':'dn');
    $('ptb-ev-sub').textContent='UP: '+(ev.evUp>=0?'+':'')+ev.evUp+' | DN: '+(ev.evDown>=0?'+':'')+ev.evDown;
  }

  // Timer
  const tr=p.timeRemaining;
  const timerEl=$('ptb-timer'),ringEl=$('timer-ring');
  if(tr!==null){
    const m=Math.floor(tr/60),s=tr%60;
    timerEl.textContent=m+':'+(s<10?'0':'')+s+' remaining';
    ringEl.className='timer-ring '+(tr<60?'urgent':tr<120?'caution':'safe');
  }

  // Recommendation
  const rec=p.recommendation||'WAIT';
  const recEl=$('ptb-rec');
  recEl.className='ptb-rec '+rec;
  const icons={UP:'🟢 UP — Buy UP shares now',DOWN:'🔴 DOWN — Buy DOWN shares now',WAIT:'⚪ WAIT — No edge detected'};
  recEl.textContent=(icons[rec]||rec)+' | Beat prob: '+(bp||'?')+'%'+(p.expectedValue?' | Best EV: '+(Math.max(p.expectedValue.evUp,p.expectedValue.evDown)>=0?'+':'')+Math.max(p.expectedValue.evUp,p.expectedValue.evDown).toFixed(3):'');
}

function updateStats(d){
  if(!d)return;
  if(d.ptb?.currentPrice)$('s-price').textContent='$'+d.ptb.currentPrice.toLocaleString();
  $('s-cycle').textContent=d.cycle||0;$('s-trades').textContent=d.trades||0;
  $('s-wr').textContent=d.trades>0?((d.wins/d.trades)*100).toFixed(0)+'%':'—';
  const pe=$('s-pnl');pe.textContent=fmtP(d.totalPnl||0);pe.className='scv '+(d.totalPnl>=0?'g':'r');
  const de=$('s-dpnl');de.textContent=fmtP(d.dailyPnl||0);de.className='scv '+(d.dailyPnl>=0?'g':'y');
  $('s-open').textContent=d.openTrades?.length||0;$('s-arb').textContent=d.arbitrage?.length||0;
  if(d.sentiment)$('s-sent').textContent=d.sentiment.label||'—';
  $('run-badge').style.display=d.running?'flex':'none';
  if(d.uptime)$('upt').textContent=fmtU(d.uptime);
}

function updateSignal(sig){
  if(!sig)return;
  const box=$('sig-box');box.className='sig-box '+(sig.direction||'HOLD');
  const de=$('sig-dir');
  de.textContent=sig.direction==='UP'?'🟢 UP':sig.direction==='DOWN'?'🔴 DOWN':'⚪ HOLD';
  de.style.color=sig.direction==='UP'?'var(--g)':sig.direction==='DOWN'?'var(--r)':'var(--d)';
  $('sig-conf').textContent='Confidence: '+((sig.confidence||0)*100).toFixed(1)+'%';
  $('sig-cyc').textContent='Cycle #'+(sig.cycleNum||0);
  $('upv').textContent=sig.upVotes||0;$('dnv').textContent=sig.downVotes||0;$('abv').textContent=sig.abstain||0;
  const tot=(sig.upVotes||0)+(sig.downVotes||0)+(sig.abstain||0)||1;
  $('vb-up').style.width=((sig.upVotes||0)/tot*100)+'%';
  $('vb-dn').style.width=((sig.downVotes||0)/tot*100)+'%';
  $('sig-det').innerHTML=[['Agents',sig.totalAgents||0,''],['UP%',((sig.upPct||0)*100).toFixed(1)+'%','g'],['DN%',((sig.downPct||0)*100).toFixed(1)+'%','r']].map(([k,v,c])=>'<div class="ir"><span class="ik">'+k+'<\/span><span class="iv '+c+'">'+v+'<\/span><\/div>').join('');
}

function updateTiming(t){
  if(!t)return;
  const u=t.whenUp,d=t.whenDown;
  if(u){$('up-prob').textContent=u.probability+'%';$('up-time').textContent=u.timing;$('up-sigs').innerHTML=(u.signals||[]).map(s=>'<div class="t-sig">✅ '+s+'<\/div>').join('');}
  if(d){$('dn-prob').textContent=d.probability+'%';$('dn-time').textContent=d.timing;$('dn-sigs').innerHTML=(d.signals||[]).map(s=>'<div class="t-sig">⚠️ '+s+'<\/div>').join('');}
}

function updateVotes(vs){
  if(!vs?.length)return;
  const el=$('vote-log');if(fv){el.innerHTML='';fv=false;}
  const up=vs.filter(v=>v.direction==='UP'),dn=vs.filter(v=>v.direction==='DOWN');
  $('vsumm').textContent='🟢'+up.length+' 🔴'+dn.length+' ⚪'+(vs.length-up.length-dn.length);
  el.innerHTML='';
  [...vs].filter(v=>v.direction!=='ABSTAIN').sort((a,b)=>b.confidence-a.confidence).slice(0,60).forEach(v=>{
    const d=document.createElement('div');d.className='vi '+(v.direction==='UP'?'up':'dn');
    d.innerHTML='<b>[A'+v.agentId+'] '+v.strategy+'<\/b> → '+v.direction+' '+(v.confidence*100).toFixed(0)+'% — '+v.reasoning;
    el.appendChild(d);
  });
  const ab=vs.filter(v=>v.direction==='ABSTAIN').length;
  if(ab){const d=document.createElement('div');d.className='vi ab';d.textContent='…+'+ab+' abstaining';el.appendChild(d);}
}

function updateArb(data){
  const el=$('arb-pan');
  if(!data?.arbitrage?.length){el.innerHTML='<div class="empty">No arb found</div>';return;}
  el.innerHTML='';
  data.arbitrage.slice(0,6).forEach((a,i)=>{const d=document.createElement('div');d.className='arb-i '+(a.edge==='STRONG'?'arb-s':'');d.innerHTML=(i===0?'🥇 ':'')+' <b>+'+a.spread+'%<\/b> '+(a.edge==='STRONG'?'🔥':'')+'<br><span style="color:var(--d)">'+a.market1?.slice(0,28)+' → '+a.market2?.slice(0,28)+'<\/span><br>YES1:<span style="color:var(--g)">'+a.yes1+'%<\/span> YES2:<span style="color:var(--y)">'+a.yes2+'%<\/span>';el.appendChild(d);});
}

function updateSentiment(s){
  if(!s)return;
  const el=$('sent-pan'),pct=Math.round((s.score+1)/2*100);
  el.innerHTML='<div style="font-size:10px;font-family:var(--mono);margin-bottom:4px;color:var(--d)">Score: '+(s.score*100).toFixed(1)+' | <b style="color:var(--glow)">'+s.label+'<\/b><\/div><div class="s-bar"><div class="s-fill" style="width:'+pct+'%"><\/div><\/div>'+(s.sources||[]).map(src=>'<div class="ir"><span class="ik">'+src.name+'<\/span><span class="iv '+(src.signal==='BULLISH'?'g':src.signal==='BEARISH'?'r':'')+'">'+src.signal+'<\/span><\/div>').join('');
}

function updateMarket(m){
  if(!m)return;const el=$('mkt-pan'),b=m.btc;
  el.innerHTML=[b&&['BTC Price','$'+b.price?.toLocaleString(),'gl'],b&&['1h Change',(b.change1h>=0?'+':'')+b.change1h?.toFixed(2)+'%',b.change1h>=0?'g':'r'],b&&['24h Change',(b.change24h>=0?'+':'')+b.change24h?.toFixed(2)+'%',b.change24h>=0?'g':'r'],m.markets?.length&&['Active Markets',m.markets.length,'p']].filter(Boolean).map(([k,v,c])=>'<div class=\"ir\"><span class=\"ik\">'+k+'<\/span><span class=\"iv '+(c||'')+'\">'+v+'<\/span><\/div>').join('');
}

function renderTrades(ts,id,isOpen){
  const el=$(id);
  if(!ts?.length){el.innerHTML='<div class="empty">No '+(isOpen?'open':'closed')+' trades<\/div>';return;}
  if(isOpen)$('open-c').textContent=ts.length;
  el.innerHTML='';
  ts.slice(0,15).forEach(t=>{
    const d=document.createElement('div');
    const pnl=t.pnl!=null?' | '+(t.pnl>=0?'🟢+':'🔴-')+'$'+Math.abs(t.pnl).toFixed(2):'';
    const ptbInfo=t.priceToBeat?' PTB:$'+t.priceToBeat.toLocaleString():'';
    d.className='ti '+(t.direction==='UP'?'up':'dn')+' '+(t.pnl>0?'win':t.pnl<0?'loss':'');
    d.innerHTML='<b>'+(t.direction==='UP'?'🟢 UP':'🔴 DOWN')+'<\/b>'+pnl+ptbInfo+'<br><span style="color:var(--d)">'+fmtT(t.openTime||t.time)+'<\/span>';
    el.appendChild(d);
  });
}

function updateInsider(ins) {
  if (!ins) return;

  // ── Signal badge ──────────────────────────────────────────────────────
  const sigEl = $('ins-signal');
  const scoreEl = $('ins-score');
  const colors = {URGENT_BULL:'var(--g)',BULLISH:'var(--g)',URGENT_BEAR:'var(--r)',BEARISH:'var(--r)',NEUTRAL:'var(--d)'};
  const icons = {URGENT_BULL:'🚀 URGENT BULL',BULLISH:'🟢 BULLISH',URGENT_BEAR:'💥 URGENT BEAR',BEARISH:'🔴 BEARISH',NEUTRAL:'⚪ NEUTRAL'};
  if (sigEl) { sigEl.textContent = icons[ins.signal] || ins.signal; sigEl.style.color = colors[ins.signal] || 'var(--d)'; }
  if (scoreEl) {
    const s = ins.score || 0;
    scoreEl.textContent = (s > 0 ? '+' : '') + s + ' / 100';
    scoreEl.style.color = s > 20 ? 'var(--g)' : s < -20 ? 'var(--r)' : 'var(--y)';
  }

  // ── AI Predictions panel ──────────────────────────────────────────────
  const predEl = $('pred-pan');
  if (predEl && ins.predictions?.length) {
    predEl.innerHTML = '';
    for (const p of ins.predictions) {
      const div = document.createElement('div');
      div.className = 'pred-box ' + p.direction;
      const dirIcon = p.direction === 'UP' ? '🟢' : p.direction === 'DOWN' ? '🔴' : '⚪';
      const barW = p.direction === 'UP' ? p.bullPct : p.direction === 'DOWN' ? p.bearPct : 50;
      div.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<span style="font-size:9px;color:var(--d);font-family:var(--mono)">⏱ ' + p.window + '</span>' +
          '<span style="font-size:9px;color:var(--d);font-family:var(--mono)">by ' + p.time + '</span>' +
        '</div>' +
        '<div class="pred-dir" style="color:' + (p.direction==='UP'?'var(--g)':p.direction==='DOWN'?'var(--r)':'var(--d)') + '">' +
          dirIcon + ' ' + p.direction + ' <span style="font-size:12px">' + p.confidence + '%</span>' +
        '</div>' +
        '<div style="height:4px;background:var(--b);border-radius:2px;margin:4px 0;overflow:hidden">' +
          '<div style="height:100%;width:' + barW + '%;background:' + (p.direction==='UP'?'var(--g)':p.direction==='DOWN'?'var(--r)':'var(--d)') + ';border-radius:2px;transition:width .5s"></div>' +
        '</div>' +
        '<div class="pred-key">💡 ' + p.keySignal + '</div>';
      predEl.appendChild(div);
    }
  }

  // ── Whale Tracker panel ───────────────────────────────────────────────
  const whaleEl = $('whale-pan');
  const whaleCt = $('whale-count');
  if (whaleEl) {
    const whales = ins.whaleAlerts || [];
    const ob = ins.orderBookDelta || {};
    if (whaleCt) whaleCt.textContent = whales.length + ' txns';
    whaleEl.innerHTML = '';

    // Order book imbalance
    if (ob.imbalance !== undefined) {
      const d = document.createElement('div');
      d.className = 'ir';
      d.innerHTML = '<span class="ik">Order Book</span><span class="iv ' + (ob.imbalance > 10 ? 'g' : ob.imbalance < -10 ? 'r' : '') + '">' +
        (ob.imbalance > 0 ? '+' : '') + ob.imbalance?.toFixed(1) + '% ' + (ob.imbalance > 10 ? '📗 BUY' : ob.imbalance < -10 ? '📕 SELL' : '⚖️') + '</span>';
      whaleEl.appendChild(d);
    }

    // Exchange flows
    const flow = ins.exchangeFlows?.binance;
    if (flow) {
      const fd = document.createElement('div');
      fd.className = 'ir';
      fd.innerHTML = '<span class="ik">Exchange Flow</span><span class="iv ' + (flow.netFlow==='OUTFLOW'?'g':flow.netFlow==='INFLOW'?'r':'') + '">' +
        (flow.netFlow==='OUTFLOW'?'📤 OUTFLOW':flow.netFlow==='INFLOW'?'📥 INFLOW':'➡️ NEUTRAL') + '</span>';
      whaleEl.appendChild(fd);
    }

    // Whale transactions
    for (const w of whales.slice(0, 4)) {
      const d = document.createElement('div');
      d.className = 'ins-alert HIGH';
      d.textContent = '🐋 ' + w.amount.toFixed(0) + ' BTC ($' + (w.usd / 1e6).toFixed(1) + 'M) ' + w.hash;
      whaleEl.appendChild(d);
    }
    if (!whales.length && !ob.imbalance) whaleEl.innerHTML = '<div class="empty">🐋 No large txns</div>';
  }

  // ── Futures Intel panel ───────────────────────────────────────────────
  const futEl = $('futures-pan');
  const fundEl = $('fund-rate');
  if (futEl) {
    futEl.innerHTML = '';
    const fr = ins.fundingRates || {};

    if (fr.binance) {
      if (fundEl) { fundEl.textContent = (fr.binance.rate > 0 ? '+' : '') + fr.binance.rate + '% funding'; fundEl.style.color = fr.binance.rate > 0.05 ? 'var(--r)' : fr.binance.rate < -0.01 ? 'var(--g)' : 'var(--y)'; }
      const d = document.createElement('div'); d.className = 'ir';
      d.innerHTML = '<span class="ik">Funding Rate</span><span class="iv ' + (fr.binance.rate > 0.05 ? 'r' : fr.binance.rate < -0.01 ? 'g' : 'y') + '">' + (fr.binance.rate > 0 ? '+' : '') + fr.binance.rate + '%</span>';
      futEl.appendChild(d);
      const d2 = document.createElement('div'); d2.className = 'ir';
      d2.innerHTML = '<span class="ik">Annual Rate</span><span class="iv">' + fr.binance.annualized + '%</span>';
      futEl.appendChild(d2);
    }

    if (fr.longShortRatio) {
      const ls = fr.longShortRatio;
      const d = document.createElement('div'); d.className = 'ir';
      d.innerHTML = '<span class="ik">L/S Ratio</span><span class="iv ' + (ls.longPct > 65 ? 'r' : ls.longPct < 40 ? 'g' : 'y') + '">🟢' + ls.longPct + '% / 🔴' + ls.shortPct + '%</span>';
      futEl.appendChild(d);
    }

    if (fr.openInterest) {
      const d = document.createElement('div'); d.className = 'ir';
      d.innerHTML = '<span class="ik">Open Interest</span><span class="iv gl">' + fr.openInterest.value + '</span>';
      futEl.appendChild(d);
    }

    if (fr.liquidations) {
      const liq = fr.liquidations;
      const d = document.createElement('div'); d.className = 'ins-alert ' + (liq.signal !== 'NORMAL' ? 'HIGH' : 'MED');
      d.textContent = (liq.signal === 'LONG_CASCADE' ? '💥 LONG CASCADE' : liq.signal === 'SHORT_SQUEEZE' ? '🔥 SHORT SQUEEZE' : '✅ Normal') +
        ' — $' + liq.totalUSD + ' liq';
      futEl.appendChild(d);
    }

    if (ins.dominance?.btcDominance) {
      const d = document.createElement('div'); d.className = 'ir';
      d.innerHTML = '<span class="ik">BTC Dominance</span><span class="iv p">👑 ' + ins.dominance.btcDominance + '%</span>';
      futEl.appendChild(d);
    }

    if (ins.mempoolData?.fastFee) {
      const d = document.createElement('div'); d.className = 'ir';
      d.innerHTML = '<span class="ik">Mempool Fee</span><span class="iv ' + (ins.mempoolData.urgency === 'HIGH' ? 'r' : 'y') + '">' + ins.mempoolData.fastFee + ' sat/vB ' + (ins.mempoolData.urgency === 'HIGH' ? '⚡' : '') + '</span>';
      futEl.appendChild(d);
    }
  }

  // ── Live Alerts panel ─────────────────────────────────────────────────
  const alertEl = $('alert-pan');
  if (alertEl) {
    const alerts = ins.alerts || [];
    alertEl.innerHTML = '';
    if (!alerts.length) { alertEl.innerHTML = '<div class="empty">✅ No urgent alerts</div>'; return; }
    for (const a of alerts.slice(0, 8)) {
      const d = document.createElement('div');
      d.className = 'ins-alert ' + a.level;
      d.innerHTML = '<span>' + a.icon + ' ' + a.msg + '</span><br><span style="color:var(--d);font-size:8px">' + a.time + '</span>';
      alertEl.appendChild(d);
    }
  }
}

function addErr(e){
  const el=$('err-log');if(fe){el.innerHTML='';fe=false;}
  const d=document.createElement('div');d.className='ei';
  d.innerHTML='<span style="color:var(--d)">'+fmtT(e.time)+'<\/span> '+e.msg;
  el.prepend(d);while(el.children.length>20)el.lastChild.remove();
}

socket.on('connect',()=>{$('cdot').className='dot on';$('ctxt').textContent='Connected';});
socket.on('disconnect',()=>{$('cdot').className='dot';$('ctxt').textContent='Disconnected';});
socket.on('init',d=>{
  updateStats(d);updateSignal(d.lastSignal);updateTiming({whenUp:d.whenUp,whenDown:d.whenDown});
  updateSentiment(d.sentiment);updateMarket(d.lastMarket);updateArb({arbitrage:d.arbitrage});
  renderTrades(d.openTrades,'open-tr',true);renderTrades(d.tradeHistory,'hist-tr',false);
  updatePTB(d.ptb);
  const live=d.config?.polyEnabled;
  $('mode-txt').textContent=live?'LIVE TRADING':'SIMULATION';
  $('mode-pill').textContent=live?'🔴 LIVE':'🟡 SIMULATION';
  $('mode-pill').className='mode-pill'+(live?' live':'');
  // Set window button highlights on load
  const w=d.config?.preferredWindow||15;
  if($('win-label'))$('win-label').textContent=w===1440?'1-Day':w;
  setWindow(w);
  // Fetch initial insider state
  api('/insider').then(ins => { if(ins && !ins.error) updateInsider(ins); });
});
socket.on('state',d=>{updateStats(d);renderTrades(d.openTrades,'open-tr',true);renderTrades(d.tradeHistory,'hist-tr',false);});
socket.on('ptb',updatePTB);
socket.on('signal',updateSignal);
socket.on('timing',updateTiming);
socket.on('sentiment',updateSentiment);
socket.on('market',updateMarket);
socket.on('arbitrage',updateArb);
socket.on('agent_votes',updateVotes);
socket.on('error',addErr);
socket.on('insider',updateInsider);

setInterval(async()=>{const d=await api('/state');if(d){updateStats(d);if(d.uptime)$('upt').textContent=fmtU(d.uptime);}},5000);
setInterval(async()=>{
  const s=await api('/api-status');if(!s)return;
  const dot=$('api-dot'),txt=$('api-txt');
  if(s.hasApiKey){dot.className='dot on';txt.textContent='API Connected';txt.style.color='var(--g)';}
  else if(s.hasWallet){dot.className='dot warn';txt.textContent='Wallet Only';txt.style.color='var(--y)';}
  else{dot.className='dot';txt.textContent='No API Key';txt.style.color='var(--d)';}
},8000);
<\/script>
</body>
</html>`;

app.get('/',(req,res)=>res.send(DASHBOARD));
process.on('SIGINT',()=>{stopHFT();process.exit(0);});
process.on('unhandledRejection',r=>logErr(String(r)));

httpServer.listen(CONFIG.dashPort,()=>{
  console.log('\n🚀 OpenClaw · Polymarket · BTC/USD V5.0');
  console.log(`   📊 Dashboard → http://localhost:${CONFIG.dashPort}`);
  console.log(`   ⚡ Price-To-Beat Engine ACTIVE`);
  console.log(`   🤖 ${CONFIG.numAgents} agents · 30 strategies (5 PTB-specific)`);
  console.log(`   ⏱  Cycle: every ${CONFIG.polyIntervalSec}s`);
  console.log(`   💰 Mode: ${CONFIG.polyEnabled?'🔴 LIVE':'🟡 SIMULATION'}\n`);
});


