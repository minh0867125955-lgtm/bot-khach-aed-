const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ==========================================
// 1. CẤU HÌNH HỆ THỐNG (PHÍ GD 0.1% + QUÉT GIÁ GỐC CHUẨN)
// ==========================================
const CONFIG = {
  BOT_ME_TOKEN: (process.env.TELEGRAM_BOT_TOKEN_ME || process.env.BOT_ME_TOKEN || '').trim(),
  BOT_CON_TOKEN: (process.env.TELEGRAM_BOT_TOKEN_CON || process.env.BOT_CON_TOKEN || '').trim(),
  ADMIN_CHAT_ID: Number(process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_CHAT_ID || 7466244815),
  WHATSAPP_NUMBER: process.env.WHATSAPP_NUMBER || '971500000000',
  TIMEZONE: process.env.TIMEZONE || 'Asia/Dubai',
  PRIME_HOUR: Number.isFinite(Number(process.env.PRIME_HOUR)) ? Number(process.env.PRIME_HOUR) : 21,
  PRIME_MINUTE: Number.isFinite(Number(process.env.PRIME_MINUTE)) ? Number(process.env.PRIME_MINUTE) : 0,
  QUOTE_TTL_MS: 30 * 60 * 1000, // 30 phút
  RATE_ROUND_STEP_VND: 10, // Làm tròn tỷ giá VNĐ bước 10 VNĐ
  PRICE_CACHE_TTL_MS: 15 * 1000, // Cache tỷ giá P2P 15 giây

  // 3 cột mốc hạn mức quét giá gốc cho từng loại tiền
  BASE_RATE_TIERS: {
    VND: [1_000_000, 10_000_000, 100_000_000], // 1tr, 10tr, 100tr
    AED: [1_000, 5_000, 10_000] // 1k, 5k, 10k
  },

  // Điều kiện bắt buộc của thương nhân lấy Giá gốc (chưa cộng/trừ phí hay lãi)
  MERCHANT_FILTER: {
    requireVerifiedMerchant: true, // Bắt buộc thương nhân xác minh
    minFinishRateStrict: 0.90, // Tỷ lệ hoàn thành >= 90%
    minFinishRateRelaxed: 0.85, // Tỷ lệ hoàn thành tối thiểu >= 85%
    minMonthOrderCount: 20, // Tối thiểu số lệnh hoàn thành/tháng để tránh tài khoản mới
    requireBankPayment: true, // Bắt buộc có lựa chọn giao dịch ngân hàng
    skipTopAds: 1, // Bỏ qua 1 quảng cáo đầu dễ là tin mồi
    sampleCountForMedian: 5 // Lấy tối đa 5 tin đạt chuẩn kế tiếp để tính trung vị (Median)
  },

  // Phí giao dịch cố định: 0.1%
  TX_FEE_PCT: {
    AED_VND: 0.10,
    BUY_USDT: 0.10
  },

  // 5 cột mốc quy mô AED: giá lãi cố định (VNĐ / 1 đơn vị)
  PROFIT_TIERS: [
    { label: '≤ 1.000 AED', maxAed: 1000, profitVnd: 230 },
    { label: '1.001 - 5.000 AED', maxAed: 5000, profitVnd: 180 },
    { label: '5.001 - 10.000 AED', maxAed: 10000, profitVnd: 120 },
    { label: '10.001 - 50.000 AED', maxAed: 50000, profitVnd: 80 },
    { label: '≥ 50.001 AED', maxAed: Infinity, profitVnd: 60 }
  ],

  // Tỷ giá dự phòng khi không lấy được giá sàn
  FALLBACK_RATES: {
    usdtToVndBuy: 25950,
    usdtToVndSell: 25750,
    usdtToAedBuy: 3.685,
    usdtToAedSell: 3.665
  },

  DATA_FILE: path.join(__dirname, 'data_v3_9.json')
};

if (!CONFIG.BOT_ME_TOKEN || !CONFIG.BOT_CON_TOKEN) {
  console.error('❌ Thiếu TELEGRAM_BOT_TOKEN_ME hoặc TELEGRAM_BOT_TOKEN_CON trong biến môi trường!');
  process.exit(1);
}

const botMe = new TelegramBot(CONFIG.BOT_ME_TOKEN, { polling: true });
const botCon = new TelegramBot(CONFIG.BOT_CON_TOKEN, { polling: true });

botMe.on('polling_error', (err) => {
  console.error('❌ [Bot Mẹ] polling_error:', err && err.message ? err.message : err);
});

botCon.on('polling_error', (err) => {
  console.error('❌ [Bot Con] polling_error:', err && err.message ? err.message : err);
});

process.on('unhandledRejection', (reason) => {
  console.error('❌ unhandledRejection:', reason && reason.message ? reason.message : reason);
});

process.on('uncaughtException', (err) => {
  console.error('❌ uncaughtException:', err && err.message ? err.message : err);
});

const pendingQuotes = new Map();
const bankPayTypeCache = new Map();
const priceCache = new Map();

const P2P_HEADERS = {
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9,vi;q=0.8',
  'Content-Type': 'application/json',
  'Origin': 'https://p2p.binance.com',
  'Referer': 'https://p2p.binance.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
};

// ==========================================
// 2. HÀM GỬI TELEGRAM AN TOÀN & LƯU TRỮ DỮ LIỆU
// ==========================================
async function safeSendMessage(botInstance, chatId, text, options = {}) {
  try {
    if (!chatId || !text) return null;
    return await botInstance.sendMessage(chatId, text, options);
  } catch (err) {
    console.error('❌ Lỗi gửi tin nhắn Telegram:', err && err.message ? err.message : err);
    return null;
  }
}

async function safeEditMessageText(botInstance, text, options = {}) {
  try {
    return await botInstance.editMessageText(text, options);
  } catch (err) {
    console.error('❌ Lỗi sửa tin nhắn Telegram:', err && err.message ? err.message : err);
    return null;
  }
}

async function safeAnswerCallback(botInstance, callbackQueryId, options = {}) {
  try {
    if (!callbackQueryId) return null;
    return await botInstance.answerCallbackQuery(callbackQueryId, options);
  } catch (err) {
    console.error('❌ Lỗi answerCallbackQuery:', err && err.message ? err.message : err);
    return null;
  }
}

function loadStore() {
  try {
    if (!fs.existsSync(CONFIG.DATA_FILE)) {
      const initial = { transactions: [], users: [] };
      fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
      return initial;
    }
    const raw = JSON.parse(fs.readFileSync(CONFIG.DATA_FILE, 'utf8'));
    return {
      transactions: Array.isArray(raw.transactions) ? raw.transactions : [],
      users: Array.isArray(raw.users) ? raw.users : []
    };
  } catch (e) {
    console.error('❌ Lỗi đọc file dữ liệu:', e && e.message ? e.message : e);
    return { transactions: [], users: [] };
  }
}

function saveStore(data) {
  try {
    fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
  } catch (e) {
    console.error('❌ Lỗi ghi file dữ liệu:', e && e.message ? e.message : e);
  }
}

async function getStoredTransactions() {
  return loadStore().transactions;
}

async function saveTransaction(tx) {
  const store = loadStore();
  store.transactions.push(tx);
  saveStore(store);
}

async function updateTransactionStatus(txId, status) {
  const store = loadStore();
  const idx = store.transactions.findIndex(t => t.id === txId);
  if (idx === -1) return null;
  store.transactions[idx].status = status;
  store.transactions[idx].updatedAt = new Date().toISOString();
  saveStore(store);
  return store.transactions[idx];
}

function trackUser(msg) {
  if (!msg || !msg.from || !msg.from.id) return;
  const store = loadStore();
  const exists = store.users.some(u => u.id === msg.from.id);
  if (!exists) {
    store.users.push({
      id: msg.from.id,
      name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || 'Khách',
      username: msg.from.username || '',
      firstSeen: new Date().toISOString()
    });
    saveStore(store);
  }
}

// ==========================================
// 3. QUÉT GIÁ GỐC CHUẨN (LỌC TIN MỒI + HẠN MỨC + MEDIAN + TB 3 MỐC)
// ==========================================
function isBankText(str) {
  const s = String(str || '').toLowerCase();
  return (
    s.includes('bank') ||
    s.includes('transfer') ||
    s.includes('chuyển khoản') ||
    s.includes('ngân hàng') ||
    s.includes('vietcombank') ||
    s.includes('techcombank') ||
    s.includes('mbbank') ||
    s.includes('emirates') ||
    s.includes('mashreq') ||
    s.includes('fab') ||
    s.includes('adcb')
  );
}

async function getBankPayTypesForFiat(fiat) {
  const key = String(fiat || '').toUpperCase();
  if (bankPayTypeCache.has(key)) {
    return bankPayTypeCache.get(key);
  }

  try {
    const url = `https://p2p.binance.com/bapi/c2c/v2/public/c2c/adv/filter-conditions?fiat=${encodeURIComponent(key)}`;
    const res = await axios.get(url, { headers: P2P_HEADERS, timeout: 8000 });
    const methods = (res.data && res.data.data && Array.isArray(res.data.data.tradeMethods))
      ? res.data.data.tradeMethods
      : [];

    const bankCodes = methods
      .filter(m => isBankText(`${m.tradeMethodName || ''} ${m.tradeMethodShortName || ''} ${m.identifier || ''}`))
      .map(m => m.identifier)
      .filter(Boolean);

    bankPayTypeCache.set(key, bankCodes);
    return bankCodes;
  } catch (err) {
    console.warn(`⚠️ Không lấy được danh sách bank payTypes cho ${key}:`, err && err.message ? err.message : err);
    return [];
  }
}

function adHasBankMethod(adv, bankCodesSet) {
  const methods = Array.isArray(adv && adv.tradeMethods) ? adv.tradeMethods : [];
  if (!methods.length) return false;
  return methods.some(m => {
    const id = String(m.identifier || '');
    if (bankCodesSet && bankCodesSet.size > 0 && bankCodesSet.has(id)) return true;
    return isBankText(`${m.tradeMethodName || ''} ${m.tradeMethodShortName || ''} ${id}`);
  });
}

function isVerifiedMerchant(advertiser) {
  if (!advertiser) return false;
  const pubType = String(advertiser.publisherType || '').toLowerCase();
  const userType = String(advertiser.userType || '').toLowerCase();
  const proMerchant = Boolean(advertiser.proMerchant);
  const isMerchantFlag = Boolean(advertiser.isMerchant);
  return (
    pubType === 'merchant' ||
    userType === 'merchant' ||
    pubType === 'promerchant' ||
    userType === 'promerchant' ||
    proMerchant ||
    isMerchantFlag
  );
}

function hasHighFinishRate(advertiser, minFinishRate) {
  if (minFinishRate <= 0) return true;
  if (!advertiser || advertiser.monthFinishRate === undefined || advertiser.monthFinishRate === null) {
    return false;
  }
  const rateVal = Number(advertiser.monthFinishRate);
  return Number.isFinite(rateVal) && rateVal >= minFinishRate;
}

function hasEnoughMonthlyOrders(advertiser, minOrders = CONFIG.MERCHANT_FILTER.minMonthOrderCount) {
  if (!minOrders || minOrders <= 0) return true;
  const orderCount = Number(advertiser && advertiser.monthOrderCount);
  if (!Number.isFinite(orderCount)) return true;
  return orderCount >= minOrders;
}

function matchesTargetAmount(adv, price, targetAmount) {
  if (!targetAmount || targetAmount <= 0) return true;
  const minAmt = Number(adv.minSingleTransAmount);
  const maxAmt = Number(adv.maxSingleTransAmount);
  const surplusUsdt = Number(adv.surplusAmount);

  if (Number.isFinite(minAmt) && minAmt > 0 && minAmt > targetAmount * 1.05) {
    return false;
  }
  if (Number.isFinite(maxAmt) && maxAmt > 0 && maxAmt < targetAmount * 0.95) {
    return false;
  }
  if (Number.isFinite(surplusUsdt) && surplusUsdt > 0 && price > 0) {
    const availFiat = surplusUsdt * price;
    if (availFiat < targetAmount * 0.8) {
      return false;
    }
  }
  return true;
}

function computeMedian(values) {
  if (!Array.isArray(values) || !values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

async function fetchP2PAdsWithPayload(payload) {
  const url = 'https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/search';
  const res = await axios.post(url, payload, { headers: P2P_HEADERS, timeout: 8000 });
  return res.data && Array.isArray(res.data.data) ? res.data.data : [];
}

function extractQualifiedCandidates(adsList, {
  minFinishRate,
  minMonthOrders,
  requireBankOnAd,
  bankCodesSet,
  targetAmount
}) {
  const candidates = [];

  for (const item of adsList) {
    const adv = item && item.adv ? item.adv : null;
    const advertiser = item && item.advertiser ? item.advertiser : null;
    if (!adv || !advertiser) continue;

    const price = Number(adv.price);
    if (!Number.isFinite(price) || price <= 0) continue;

    if (CONFIG.MERCHANT_FILTER.requireVerifiedMerchant && !isVerifiedMerchant(advertiser)) {
      continue;
    }

    if (!hasHighFinishRate(advertiser, minFinishRate)) {
      continue;
    }

    if (!hasEnoughMonthlyOrders(advertiser, minMonthOrders)) {
      continue;
    }

    if (requireBankOnAd && !adHasBankMethod(adv, bankCodesSet)) {
      continue;
    }

    if (!matchesTargetAmount(adv, price, targetAmount)) {
      continue;
    }

    candidates.push({
      price,
      nickName: advertiser.nickName || 'Merchant',
      monthFinishRate: Number(advertiser.monthFinishRate || 0),
      monthOrderCount: Number(advertiser.monthOrderCount || 0),
      minAmt: Number(adv.minSingleTransAmount || 0),
      maxAmt: Number(adv.maxSingleTransAmount || 0)
    });
  }

  return candidates;
}

function pickMedianFromCandidates(candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;

  const skipCount = Math.min(
    CONFIG.MERCHANT_FILTER.skipTopAds,
    Math.max(0, candidates.length - 1)
  );
  const afterSkip = candidates.slice(skipCount);
  const sampleSlice = afterSkip.slice(0, CONFIG.MERCHANT_FILTER.sampleCountForMedian);
  const samplePrices = sampleSlice.map(c => c.price);
  const medianPrice = computeMedian(samplePrices);

  return {
    price: medianPrice,
    selectedAds: sampleSlice
  };
}

async function querySingleTierPrice({
  asset,
  fiat,
  tradeType,
  transAmount = null,
  bankOnly = true,
  rows = 25
}) {
  const cacheKey = `${asset}:${fiat}:${tradeType}:${transAmount || 'ALL'}:${bankOnly ? 'BANK' : 'ANY'}`;
  const cached = priceCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  const bankCodes = bankOnly ? await getBankPayTypesForFiat(fiat) : [];
  const bankCodesSet = new Set(bankCodes);

  const buildPayload = (useBank, amountFilter) => ({
    asset,
    fiat,
    tradeType,
    page: 1,
    rows,
    payTypes: useBank ? bankCodes : [],
    ...(amountFilter ? { transAmount: amountFilter } : {})
  });

  let rawAds = [];
  const primaryPayload = buildPayload(bankOnly, transAmount);
  try {
    rawAds = await fetchP2PAdsWithPayload(primaryPayload);
  } catch (err) {
    rawAds = await fetchP2PAdsWithPayload(primaryPayload);
  }

  // Tầng 1: Thương nhân xác minh + Tỷ lệ hoàn thành >= 90% + Số lệnh tháng đạt chuẩn + Ngân hàng + Khớp hạn mức
  let candidates = extractQualifiedCandidates(rawAds, {
    minFinishRate: CONFIG.MERCHANT_FILTER.minFinishRateStrict,
    minMonthOrders: CONFIG.MERCHANT_FILTER.minMonthOrderCount,
    requireBankOnAd: bankOnly,
    bankCodesSet,
    targetAmount: transAmount
  });

  // Tầng 2: Nới nhẹ số lệnh tháng (không ép minMonthOrders) nhưng vẫn giữ xác minh + >= 90% + ngân hàng + khớp hạn mức
  if (!candidates.length) {
    candidates = extractQualifiedCandidates(rawAds, {
      minFinishRate: CONFIG.MERCHANT_FILTER.minFinishRateStrict,
      minMonthOrders: 0,
      requireBankOnAd: bankOnly,
      bankCodesSet,
      targetAmount: transAmount
    });
  }

  // Tầng 3: Nới tỷ lệ hoàn thành >= 85%, vẫn giữ xác minh + ngân hàng
  if (!candidates.length) {
    candidates = extractQualifiedCandidates(rawAds, {
      minFinishRate: CONFIG.MERCHANT_FILTER.minFinishRateRelaxed,
      minMonthOrders: 0,
      requireBankOnAd: bankOnly,
      bankCodesSet,
      targetAmount: transAmount
    });
  }

  // Tầng 4: Lấy danh sách không lọc payTypes ở payload, vẫn bắt buộc xác minh + ngân hàng
  if (!candidates.length && bankOnly) {
    const adsNoPayFilter = await fetchP2PAdsWithPayload(buildPayload(false, transAmount));
    candidates = extractQualifiedCandidates(adsNoPayFilter, {
      minFinishRate: CONFIG.MERCHANT_FILTER.minFinishRateRelaxed,
      minMonthOrders: 0,
      requireBankOnAd: true,
      bankCodesSet,
      targetAmount: transAmount
    });
  }

  const picked = pickMedianFromCandidates(candidates);
  if (!picked || !Number.isFinite(picked.price) || picked.price <= 0) {
    throw new Error(`Không có thương nhân đạt điều kiện cho ${asset}/${fiat} (${tradeType}) mốc ${transAmount || 'ALL'}`);
  }

  const resultObj = {
    price: picked.price,
    selectedAds: picked.selectedAds
  };

  priceCache.set(cacheKey, {
    data: resultObj,
    expiresAt: Date.now() + CONFIG.PRICE_CACHE_TTL_MS
  });

  return resultObj;
}

// Quét đủ 3 cột mốc hạn mức (Median từng mốc) và lấy trung bình cộng 3 mốc làm giá gốc
async function queryBinanceP2PPrice({
  asset,
  fiat,
  tradeType,
  tiers = null,
  bankOnly = true,
  rows = 25
}) {
  const activeTiers = Array.isArray(tiers) && tiers.length
    ? tiers
    : (CONFIG.BASE_RATE_TIERS[String(fiat || '').toUpperCase()] || [null]);

  const tierResults = await Promise.all(
    activeTiers.map(tierAmount =>
      querySingleTierPrice({
        asset,
        fiat,
        tradeType,
        transAmount: tierAmount,
        bankOnly,
        rows
      })
    )
  );

  const tierPrices = tierResults.map(r => r.price);
  const avgPrice = tierPrices.reduce((sum, v) => sum + v, 0) / tierPrices.length;

  return {
    avgPrice,
    tierPrices,
    tierDetails: tierResults,
    tiers: activeTiers
  };
}

async function getMarketBaseRates() {
  const bankFlag = CONFIG.MERCHANT_FILTER.requireBankPayment;
  try {
    const [vndBuyRes, vndSellRes, aedBuyRes, aedSellRes] = await Promise.all([
      queryBinanceP2PPrice({
        asset: 'USDT',
        fiat: 'VND',
        tradeType: 'BUY',
        tiers: CONFIG.BASE_RATE_TIERS.VND,
        bankOnly: bankFlag
      }),
      queryBinanceP2PPrice({
        asset: 'USDT',
        fiat: 'VND',
        tradeType: 'SELL',
        tiers: CONFIG.BASE_RATE_TIERS.VND,
        bankOnly: bankFlag
      }),
      queryBinanceP2PPrice({
        asset: 'USDT',
        fiat: 'AED',
        tradeType: 'BUY',
        tiers: CONFIG.BASE_RATE_TIERS.AED,
        bankOnly: bankFlag
      }),
      queryBinanceP2PPrice({
        asset: 'USDT',
        fiat: 'AED',
        tradeType: 'SELL',
        tiers: CONFIG.BASE_RATE_TIERS.AED,
        bankOnly: bankFlag
      })
    ]);

    return {
      source: 'BINANCE_P2P_3TIERS_MEDIAN',
      usdtToVndBuy: vndBuyRes.avgPrice,
      usdtToVndSell: vndSellRes.avgPrice,
      usdtToAedBuy: aedBuyRes.avgPrice,
      usdtToAedSell: aedSellRes.avgPrice,
      details: {
        vndBuyRes,
        vndSellRes,
        aedBuyRes,
        aedSellRes
      }
    };
  } catch (err) {
    console.error('❌ Lỗi lấy giá BINANCE_P2P 3 mốc (chuyển sang FALLBACK):', err && err.message ? err.message : err);
    return {
      source: 'FALLBACK',
      ...CONFIG.FALLBACK_RATES,
      details: null
    };
  }
}

function getProfitTierByEquivalentAed(equivAed) {
  const absVal = Math.abs(Number(equivAed) || 0);
  for (const tier of CONFIG.PROFIT_TIERS) {
    if (absVal <= tier.maxAed) return tier;
  }
  return CONFIG.PROFIT_TIERS[CONFIG.PROFIT_TIERS.length - 1];
}

function getFixedProfitVndByEquivalentAed(equivAed) {
  return getProfitTierByEquivalentAed(equivAed).profitVnd;
}

function roundVndRate(rawRate, side, step = CONFIG.RATE_ROUND_STEP_VND) {
  if (side === 'CUSTOMER_BUY') {
    return Math.ceil(rawRate / step) * step;
  }
  return Math.floor(rawRate / step) * step;
}

function calcFixedPlusFeeVndRate({ baseVndRate, txFeePct, profitVndPerUnit, side }) {
  const feeFactor = side === 'CUSTOMER_BUY'
    ? (1 + txFeePct / 100)
    : Math.max(0, 1 - txFeePct / 100);

  const rawRate = side === 'CUSTOMER_BUY'
    ? (baseVndRate * feeFactor + profitVndPerUnit)
    : Math.max(0, baseVndRate * feeFactor - profitVndPerUnit);

  const quotedRate = roundVndRate(rawRate, side);
  const feePerUnitVnd = baseVndRate * (txFeePct / 100);

  return {
    quotedRate,
    txFeePct,
    profitVndPerUnit,
    feePerUnitVnd
  };
}

// ==========================================
// 4. TÍNH BÁO GIÁ (LÃI CỐ ĐỊNH + PHÍ 0.1%, CHUẨN SỐ TIỀN KHÁCH NHẬP)
// ==========================================
async function buildQuote({ flow, amount, inputMode = 'UNIT', targetCurrency = 'VND' }) {
  const rates = await getMarketBaseRates();

  if (flow === 'BUY_AED') {
    const baseVndPerAed = rates.usdtToVndBuy / Math.max(rates.usdtToAedSell, 0.01);
    const txFeePct = CONFIG.TX_FEE_PCT.AED_VND;

    if (inputMode === 'FIAT_VND') {
      const totalVnd = Math.round(Number(amount));
      const estAed = totalVnd / Math.max(baseVndPerAed, 1);
      const profitVndPerUnit = getFixedProfitVndByEquivalentAed(estAed);
      const calc = calcFixedPlusFeeVndRate({
        baseVndRate: baseVndPerAed,
        txFeePct,
        profitVndPerUnit,
        side: 'CUSTOMER_BUY'
      });

      const aedQty = Number((totalVnd / Math.max(calc.quotedRate, 1)).toFixed(2));
      const estProfitVnd = Math.round(aedQty * profitVndPerUnit);
      const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

      return {
        flow: 'BUY_AED',
        txTypeLabel: 'MUA',
        unitLabel: 'AED',
        amount: aedQty,
        rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
        totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        actionSummary: `Khách chuyển đúng: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${aedQty.toLocaleString('vi-VN')} AED`,
        profitVndPerUnit,
        txFeePct,
        estProfitVnd,
        estFeeVnd,
        customerText:
          `🟢 MUA ${aedQty.toLocaleString('vi-VN')} AED\n\n` +
          `Tỷ giá: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED\n` +
          `👉 Tổng thanh toán: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
          `⚠️ Báo giá tự động hủy sau 30 phút!`
      };
    }

    const aedQty = Number(Number(amount).toFixed(2));
    const profitVndPerUnit = getFixedProfitVndByEquivalentAed(aedQty);
    const calc = calcFixedPlusFeeVndRate({
      baseVndRate: baseVndPerAed,
      txFeePct,
      profitVndPerUnit,
      side: 'CUSTOMER_BUY'
    });

    const totalVnd = Math.round(aedQty * calc.quotedRate);
    const estProfitVnd = Math.round(aedQty * profitVndPerUnit);
    const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

    return {
      flow: 'BUY_AED',
      txTypeLabel: 'MUA',
      unitLabel: 'AED',
      amount: aedQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `Khách chuyển vào: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${aedQty.toLocaleString('vi-VN')} AED`,
      profitVndPerUnit,
      txFeePct,
      estProfitVnd,
      estFeeVnd,
      customerText:
        `🟢 MUA ${aedQty.toLocaleString('vi-VN')} AED\n\n` +
        `Tỷ giá: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED\n` +
        `👉 Tổng thanh toán: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
        `⚠️ Báo giá tự động hủy sau 30 phút!`
    };
  }

  if (flow === 'SELL_AED') {
    const baseVndPerAed = rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01);
    const txFeePct = CONFIG.TX_FEE_PCT.AED_VND;

    if (inputMode === 'FIAT_VND') {
      const totalVnd = Math.round(Number(amount));
      const estAed = totalVnd / Math.max(baseVndPerAed, 1);
      const profitVndPerUnit = getFixedProfitVndByEquivalentAed(estAed);
      const calc = calcFixedPlusFeeVndRate({
        baseVndRate: baseVndPerAed,
        txFeePct,
        profitVndPerUnit,
        side: 'CUSTOMER_SELL'
      });

      const aedQty = Number((totalVnd / Math.max(calc.quotedRate, 1)).toFixed(2));
      const estProfitVnd = Math.round(aedQty * profitVndPerUnit);
      const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

      return {
        flow: 'SELL_AED',
        txTypeLabel: 'BAN',
        unitLabel: 'AED',
        amount: aedQty,
        rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
        totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        actionSummary: `Nhận ${aedQty.toLocaleString('vi-VN')} AED → Chuyển trả khách đúng: ${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        profitVndPerUnit,
        txFeePct,
        estProfitVnd,
        estFeeVnd,
        customerText:
          `🔴 BÁN ${aedQty.toLocaleString('vi-VN')} AED\n\n` +
          `Tỷ giá: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED\n` +
          `👉 Tổng nhận về: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
          `⚠️ Báo giá tự động hủy sau 30 phút!`
      };
    }

    const aedQty = Number(Number(amount).toFixed(2));
    const profitVndPerUnit = getFixedProfitVndByEquivalentAed(aedQty);
    const calc = calcFixedPlusFeeVndRate({
      baseVndRate: baseVndPerAed,
      txFeePct,
      profitVndPerUnit,
      side: 'CUSTOMER_SELL'
    });

    const totalVnd = Math.round(aedQty * calc.quotedRate);
    const estProfitVnd = Math.round(aedQty * profitVndPerUnit);
    const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

    return {
      flow: 'SELL_AED',
      txTypeLabel: 'BAN',
      unitLabel: 'AED',
      amount: aedQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `Cần chuyển trả khách: ${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      profitVndPerUnit,
      txFeePct,
      estProfitVnd,
      estFeeVnd,
      customerText:
        `🔴 BÁN ${aedQty.toLocaleString('vi-VN')} AED\n\n` +
        `Tỷ giá: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED\n` +
        `👉 Tổng nhận về: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
        `⚠️ Báo giá tự động hủy sau 30 phút!`
    };
  }

  if (flow === 'BUY_USDT') {
    const txFeePct = CONFIG.TX_FEE_PCT.BUY_USDT;
    const vndPerAedApprox = rates.usdtToVndBuy / Math.max(rates.usdtToAedSell, 0.01);

    if (inputMode === 'FIAT_AED') {
      const totalAed = Number(Number(amount).toFixed(2));
      const profitVndPerUnit = getFixedProfitVndByEquivalentAed(totalAed);
      const profitAedPerUsdt = profitVndPerUnit / Math.max(vndPerAedApprox, 1);
      const rawAedRate = rates.usdtToAedBuy * (1 + txFeePct / 100) + profitAedPerUsdt;
      const quotedAedRate = Math.ceil(rawAedRate * 100) / 100;

      const usdtQty = Number((totalAed / Math.max(quotedAedRate, 0.01)).toFixed(2));
      const estProfitVnd = Math.round(usdtQty * profitVndPerUnit);
      const feeAed = usdtQty * rates.usdtToAedBuy * (txFeePct / 100);
      const estFeeVnd = Math.round(
        feeAed * (rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01))
      );

      return {
        flow: 'BUY_USDT',
        txTypeLabel: 'MUA_USDT',
        unitLabel: 'USDT',
        amount: usdtQty,
        rateDisplay: `${quotedAedRate.toFixed(2)} AED/USDT`,
        totalDisplay: `${totalAed.toLocaleString('vi-VN')} AED`,
        actionSummary: `Khách chuyển đúng: ${totalAed.toLocaleString('vi-VN')} AED → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
        profitVndPerUnit,
        txFeePct,
        estProfitVnd,
        estFeeVnd,
        customerText:
          `🪙 MUA ${usdtQty.toLocaleString('vi-VN')} USDT\n\n` +
          `Tỷ giá: ${quotedAedRate.toFixed(2)} AED/USDT\n` +
          `👉 Tổng thanh toán: ${totalAed.toLocaleString('vi-VN')} AED\n\n` +
          `⚠️ Báo giá tự động hủy sau 30 phút!`
      };
    }

    if (inputMode === 'FIAT_VND') {
      const totalVnd = Math.round(Number(amount));
      const estAed = (totalVnd / Math.max(rates.usdtToVndBuy, 1)) * rates.usdtToAedBuy;
      const profitVndPerUnit = getFixedProfitVndByEquivalentAed(estAed);
      const calc = calcFixedPlusFeeVndRate({
        baseVndRate: rates.usdtToVndBuy,
        txFeePct,
        profitVndPerUnit,
        side: 'CUSTOMER_BUY'
      });

      const usdtQty = Number((totalVnd / Math.max(calc.quotedRate, 1)).toFixed(2));
      const estProfitVnd = Math.round(usdtQty * profitVndPerUnit);
      const estFeeVnd = Math.round(usdtQty * calc.feePerUnitVnd);

      return {
        flow: 'BUY_USDT',
        txTypeLabel: 'MUA_USDT',
        unitLabel: 'USDT',
        amount: usdtQty,
        rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USDT`,
        totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        actionSummary: `Khách chuyển đúng: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
        profitVndPerUnit,
        txFeePct,
        estProfitVnd,
        estFeeVnd,
        customerText:
          `🪙 MUA ${usdtQty.toLocaleString('vi-VN')} USDT\n\n` +
          `Tỷ giá: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USDT\n` +
          `👉 Tổng thanh toán: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
          `⚠️ Báo giá tự động hủy sau 30 phút!`
      };
    }

    const usdtQty = Number(Number(amount).toFixed(2));
    const equivAed = usdtQty * rates.usdtToAedBuy;
    const profitVndPerUnit = getFixedProfitVndByEquivalentAed(equivAed);

    if (targetCurrency === 'AED') {
      const profitAedPerUsdt = profitVndPerUnit / Math.max(vndPerAedApprox, 1);
      const rawAedRate = rates.usdtToAedBuy * (1 + txFeePct / 100) + profitAedPerUsdt;
      const quotedAedRate = Math.ceil(rawAedRate * 100) / 100;
      const totalAed = Number((usdtQty * quotedAedRate).toFixed(2));
      const estProfitVnd = Math.round(usdtQty * profitVndPerUnit);
      const feeAed = usdtQty * rates.usdtToAedBuy * (txFeePct / 100);
      const estFeeVnd = Math.round(
        feeAed * (rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01))
      );

      return {
        flow: 'BUY_USDT',
        txTypeLabel: 'MUA_USDT',
        unitLabel: 'USDT',
        amount: usdtQty,
        rateDisplay: `${quotedAedRate.toFixed(2)} AED/USDT`,
        totalDisplay: `${totalAed.toLocaleString('vi-VN')} AED`,
        actionSummary: `Khách chuyển: ${totalAed.toLocaleString('vi-VN')} AED → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
        profitVndPerUnit,
        txFeePct,
        estProfitVnd,
        estFeeVnd,
        customerText:
          `🪙 MUA ${usdtQty.toLocaleString('vi-VN')} USDT\n\n` +
          `Tỷ giá: ${quotedAedRate.toFixed(2)} AED/USDT\n` +
          `👉 Tổng thanh toán: ${totalAed.toLocaleString('vi-VN')} AED\n\n` +
          `⚠️ Báo giá tự động hủy sau 30 phút!`
      };
    }

    const calc = calcFixedPlusFeeVndRate({
      baseVndRate: rates.usdtToVndBuy,
      txFeePct,
      profitVndPerUnit,
      side: 'CUSTOMER_BUY'
    });
    const totalVnd = Math.round(usdtQty * calc.quotedRate);
    const estProfitVnd = Math.round(usdtQty * profitVndPerUnit);
    const estFeeVnd = Math.round(usdtQty * calc.feePerUnitVnd);

    return {
      flow: 'BUY_USDT',
      txTypeLabel: 'MUA_USDT',
      unitLabel: 'USDT',
      amount: usdtQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USDT`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `Khách chuyển: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
      profitVndPerUnit,
      txFeePct,
      estProfitVnd,
      estFeeVnd,
      customerText:
        `🪙 MUA ${usdtQty.toLocaleString('vi-VN')} USDT\n\n` +
        `Tỷ giá: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USDT\n` +
        `👉 Tổng thanh toán: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
        `⚠️ Báo giá tự động hủy sau 30 phút!`
    };
  }

  return null;
}

// ==========================================
// 5. PHÂN TÍCH LỆNH KHÁCH NHẮN TRÊN BOT CON
// ==========================================
function parseAmountToken(rawStr, options = {}) {
  if (!rawStr) return null;
  const allowK = options.allowK !== false;
  const s = rawStr.toLowerCase().replace(/\s+/g, '').replace(/,/g, '.').trim();

  const dMatch = s.match(/^(\d+(?:\.\d+)?)(?:d|aed)$/);
  if (dMatch) {
    const val = Number(dMatch[1]);
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'AED', hasMultiplier: false } : null;
  }

  const trMatch = s.match(/^(\d+(?:\.\d+)?)(?:tr|trieu|triệu)$/);
  if (trMatch) {
    const val = Number(trMatch[1]) * 1_000_000;
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'VND', hasMultiplier: true } : null;
  }

  const kMatch = s.match(/^(\d+(?:\.\d+)?)k$/);
  if (kMatch) {
    if (!allowK) {
      return { invalidKForVnd: true };
    }
    const val = Number(kMatch[1]) * 1_000;
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'NON_VND', hasMultiplier: true } : null;
  }

  const vndMatch = s.match(/^(\d+(?:\.\d+)?)(?:vnd|vnđ)$/);
  if (vndMatch) {
    const val = Number(vndMatch[1]);
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'VND', hasMultiplier: true } : null;
  }

  const num = Number(s);
  return Number.isFinite(num) && num > 0 ? { value: num, currencyHint: null, hasMultiplier: false } : null;
}

function buildInvalidKForVndMessage() {
  return '⚠️ Ký hiệu "k" chỉ áp dụng cho dòng tiền không phải VNĐ (AED/USDT). Với VNĐ hãy dùng "tr" (vd: 5tr) hoặc nhập số VNĐ.';
}

async function parseCustomerCommand(rawText) {
  const text = (rawText || '').toLowerCase().trim();

  const buyUsdtMatch = text.match(/^(?:mua\s+)?(?:u|usdt)\s+(.+)$/);
  if (buyUsdtMatch) {
    const rawRest = buyUsdtMatch[1].trim();
    const parts = rawRest.split(/\s+/);
    const firstToken = parts[0];
    const extraUnit = (parts[1] || '').toLowerCase();
    const isExplicitVnd = extraUnit.startsWith('vn');

    const parsed =
      parseAmountToken(rawRest, { allowK: !isExplicitVnd }) ||
      parseAmountToken(firstToken, { allowK: !isExplicitVnd });
    if (!parsed) return null;
    if (parsed.invalidKForVnd) return { unsupportedMessage: buildInvalidKForVndMessage() };

    if (parsed.currencyHint === 'AED' || extraUnit === 'd' || extraUnit === 'aed') {
      return { flow: 'BUY_USDT', amount: parsed.value, inputMode: 'FIAT_AED', targetCurrency: 'AED' };
    }
    if (parsed.currencyHint === 'VND' || isExplicitVnd || parsed.value >= 1_000_000) {
      return { flow: 'BUY_USDT', amount: parsed.value, inputMode: 'FIAT_VND', targetCurrency: 'VND' };
    }
    return { flow: 'BUY_USDT', amount: parsed.value, inputMode: 'UNIT', targetCurrency: 'VND' };
  }

  const buyAedMatch = text.match(/^(?:mua|a)\s+(.+)$/);
  if (buyAedMatch) {
    const parsed = parseAmountToken(buyAedMatch[1], { allowK: true });
    if (!parsed) return null;
    if (parsed.invalidKForVnd) return { unsupportedMessage: buildInvalidKForVndMessage() };
    if (parsed.currencyHint === 'VND' || parsed.value >= 1_000_000) {
      return { flow: 'BUY_AED', amount: parsed.value, inputMode: 'FIAT_VND', targetCurrency: 'VND' };
    }
    return { flow: 'BUY_AED', amount: parsed.value, inputMode: 'UNIT', targetCurrency: 'VND' };
  }

  const sellAedMatch = text.match(/^(?:ban|bán|b)\s+(.+)$/);
  if (sellAedMatch) {
    const parsed = parseAmountToken(sellAedMatch[1], { allowK: true });
    if (!parsed) return null;
    if (parsed.invalidKForVnd) return { unsupportedMessage: buildInvalidKForVndMessage() };
    if (parsed.currencyHint === 'VND' || parsed.value >= 1_000_000) {
      return { flow: 'SELL_AED', amount: parsed.value, inputMode: 'FIAT_VND', targetCurrency: 'VND' };
    }
    return { flow: 'SELL_AED', amount: parsed.value, inputMode: 'UNIT', targetCurrency: 'VND' };
  }

  return null;
}

// ==========================================
// 6. BÁO CÁO NGÀY, THÁNG & TỰ ĐỘNG KHUNG GIỜ VÀNG
// ==========================================
async function buildDailySummaryText(targetDateObj = new Date()) {
  const txs = await getStoredTransactions();
  const targetStr = targetDateObj.toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE });
  const dayTxs = txs.filter(t => {
    const d = t.createdAt
      ? new Date(t.createdAt).toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE })
      : t.date;
    return d === targetStr;
  });

  const successTxs = dayTxs.filter(t => t.status === 'SUCCESS');
  const pendingTxs = dayTxs.filter(t => t.status === 'PENDING');
  const cancelledTxs = dayTxs.filter(t => t.status === 'CANCELLED');
  const dayProfit = successTxs.reduce((acc, cur) => acc + Number(cur.profit || 0), 0);
  const dayFee = successTxs.reduce((acc, cur) => acc + Number(cur.feeVnd || 0), 0);

  return (
    `📌 TỔNG KẾT NGÀY ${targetStr}\n` +
    `• ✅ Thành công: ${successTxs.length} đơn\n` +
    `• ⏳ Đang chờ: ${pendingTxs.length} | ❌ Đã hủy: ${cancelledTxs.length}\n` +
    `• 💰 Lời trong ngày: +${Math.round(dayProfit).toLocaleString('vi-VN')} VNĐ\n` +
    `• 🧾 Phí GD (${CONFIG.TX_FEE_PCT.AED_VND}%) thành công: ${Math.round(dayFee).toLocaleString('vi-VN')} VNĐ`
  );
}

async function getMonthlySummary(monthQuery = null) {
  const txs = await getStoredTransactions();
  const tz = CONFIG.TIMEZONE;

  const nowParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date());

  let targetYear = (nowParts.find(p => p.type === 'year') || {}).value || '2026';
  let targetMonth = (nowParts.find(p => p.type === 'month') || {}).value || '12';

  if (monthQuery) {
    const clean = String(monthQuery).trim();
    const fullMatch = clean.match(/^(\d{1,2})[\/\-](\d{4})$/);
    const monthOnlyMatch = clean.match(/^(\d{1,2})$/);
    if (fullMatch) {
      targetMonth = fullMatch[1].padStart(2, '0');
      targetYear = fullMatch[2];
    } else if (monthOnlyMatch) {
      targetMonth = monthOnlyMatch[1].padStart(2, '0');
    }
  }

  const monthKey = `${targetMonth}/${targetYear}`;
  let successCount = 0;
  let pendingCount = 0;
  let cancelledCount = 0;
  let totalProfit = 0;
  let totalFee = 0;
  let totalBuyAed = 0;
  let totalSellAed = 0;

  for (const tx of txs) {
    if (!tx) continue;
    const dObj = tx.createdAt ? new Date(tx.createdAt) : null;
    let txMonthKey = '';
    if (dObj && !Number.isNaN(dObj.getTime())) {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit'
      }).formatToParts(dObj);
      const m = (parts.find(p => p.type === 'month') || {}).value || '';
      const y = (parts.find(p => p.type === 'year') || {}).value || '';
      txMonthKey = `${m}/${y}`;
    } else if (tx.date) {
      const parts = String(tx.date).split('/');
      if (parts.length === 3) txMonthKey = `${parts[1].padStart(2, '0')}/${parts[2]}`;
    }

    if (txMonthKey !== monthKey) continue;

    if (tx.status === 'SUCCESS') {
      successCount++;
      totalProfit += Number(tx.profit || 0);
      totalFee += Number(tx.feeVnd || 0);
      if (tx.type === 'MUA' || tx.type === 'MUA_AED') totalBuyAed += Number(tx.amount || 0);
      else if (tx.type === 'BAN' || tx.type === 'BAN_AED') totalSellAed += Number(tx.amount || 0);
    } else if (tx.status === 'PENDING') {
      pendingCount++;
    } else if (tx.status === 'CANCELLED') {
      cancelledCount++;
    }
  }

  return {
    monthKey,
    successCount,
    pendingCount,
    cancelledCount,
    totalProfit,
    totalFee,
    totalBuyAed,
    totalSellAed
  };
}

function buildMonthlySummaryText(m) {
  return (
    `🗓 TỔNG KẾT THÁNG ${m.monthKey}\n` +
    `• ✅ Đơn thành công: ${m.successCount} đơn\n` +
    `• ⏳ Đang chờ: ${m.pendingCount} | ❌ Đã hủy: ${m.cancelledCount}\n` +
    `• 🟢 Khách mua AED: ${m.totalBuyAed.toLocaleString('vi-VN')} AED\n` +
    `• 🔴 Khách bán AED: ${m.totalSellAed.toLocaleString('vi-VN')} AED\n` +
    `• 💰 Tổng lời tháng: +${Math.round(m.totalProfit).toLocaleString('vi-VN')} VNĐ\n` +
    `• 🧾 Tổng phí GD (${CONFIG.TX_FEE_PCT.AED_VND}%) tháng: ${Math.round(m.totalFee).toLocaleString('vi-VN')} VNĐ`
  );
}

function getLastDayOfMonth(yearNum, monthNum) {
  return new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
}

function startPrimeTimeAutoReports() {
  let lastSentDayKey = '';
  let lastSentMonthKey = '';

  setInterval(async () => {
    try {
      const now = new Date();
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: CONFIG.TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).formatToParts(now);

      const getPart = (type) => (parts.find(p => p.type === type) || {}).value || '';
      const dayStr = getPart('day');
      const monthStr = getPart('month');
      const yearStr = getPart('year');
      const hour = Number(getPart('hour'));
      const minute = Number(getPart('minute'));

      if (hour !== CONFIG.PRIME_HOUR || minute !== CONFIG.PRIME_MINUTE) return;

      const hhmm = `${String(CONFIG.PRIME_HOUR).padStart(2, '0')}:${String(CONFIG.PRIME_MINUTE).padStart(2, '0')}`;
      const dayKey = `${dayStr}/${monthStr}/${yearStr}`;

      if (lastSentDayKey !== dayKey) {
        lastSentDayKey = dayKey;
        const dailyText = await buildDailySummaryText(now);
        await safeSendMessage(
          botMe,
          CONFIG.ADMIN_CHAT_ID,
          `🌟 TỰ ĐỘNG KHUNG GIỜ VÀNG (${hhmm})\n\n${dailyText}`
        );
      }

      const yearNum = Number(yearStr);
      const monthNum = Number(monthStr);
      const dayNum = Number(dayStr);
      const lastDay = getLastDayOfMonth(yearNum, monthNum);
      const monthKey = `${monthStr}/${yearStr}`;

      if (dayNum === lastDay && lastSentMonthKey !== monthKey) {
        lastSentMonthKey = monthKey;
        const mSummary = await getMonthlySummary(monthKey);
        const monthlyText = buildMonthlySummaryText(mSummary);
        await safeSendMessage(
          botMe,
          CONFIG.ADMIN_CHAT_ID,
          `🏆 TỰ ĐỘNG TỔNG KẾT CUỐI THÁNG (${hhmm})\n\n${monthlyText}`
        );
      }
    } catch (err) {
      console.error('❌ Lỗi tự động gửi báo cáo khung giờ vàng:', err && err.message ? err.message : err);
    }
  }, 20 * 1000);
}

async function sendLongText(botInstance, chatId, fullText, extraOptions = {}) {
  const limit = 3900;
  if (fullText.length <= limit) {
    return safeSendMessage(botInstance, chatId, fullText, extraOptions);
  }

  const lines = fullText.split('\n');
  let chunk = '';
  for (const line of lines) {
    if ((chunk + line + '\n').length > limit) {
      if (chunk.trim()) await safeSendMessage(botInstance, chatId, chunk.trim(), extraOptions);
      chunk = line + '\n';
    } else {
      chunk += line + '\n';
    }
  }
  if (chunk.trim()) {
    await safeSendMessage(botInstance, chatId, chunk.trim(), extraOptions);
  }
}

async function handleAdminHistory(chatId) {
  try {
    const txs = await getStoredTransactions();
    const tz = CONFIG.TIMEZONE;
    const now = Date.now();
    const sevenDaysAgo = now - (7 * 24 * 60 * 60 * 1000);

    const recentTxs = txs
      .filter(tx => {
        if (!tx) return false;
        const txTime = tx.createdAt ? new Date(tx.createdAt).getTime() : now;
        return txTime >= sevenDaysAgo;
      })
      .sort((a, b) => {
        const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return tb - ta;
      });

    if (recentTxs.length === 0) {
      return safeSendMessage(botMe, chatId, '📜 Không có lịch sử giao dịch nào trong 7 ngày qua.');
    }

    const groupedByDay = new Map();

    for (const tx of recentTxs) {
      const dateObj = tx.createdAt ? new Date(tx.createdAt) : new Date();
      const dayStr = dateObj.toLocaleDateString('vi-VN', { timeZone: tz });
      const timeStr = dateObj.toLocaleTimeString('vi-VN', { timeZone: tz, hour12: false });

      if (!groupedByDay.has(dayStr)) {
        groupedByDay.set(dayStr, {
          dayStr,
          successCount: 0,
          pendingCount: 0,
          cancelledCount: 0,
          dayProfit: 0,
          items: []
        });
      }

      const group = groupedByDay.get(dayStr);
      if (tx.status === 'SUCCESS') {
        group.successCount++;
        group.dayProfit += Number(tx.profit || 0);
      } else if (tx.status === 'PENDING') {
        group.pendingCount++;
      } else if (tx.status === 'CANCELLED') {
        group.cancelledCount++;
      }

      let statusLabel = '⏳ Đang chờ';
      if (tx.status === 'SUCCESS') statusLabel = '✅ Thành công';
      else if (tx.status === 'CANCELLED') statusLabel = '❌ Đã hủy';

      const unit = tx.unitLabel || 'AED';
      group.items.push(
        `  • Mã: ${tx.id} | ${tx.type} ${(Number(tx.amount) || 0).toLocaleString('vi-VN')} ${unit} | ${statusLabel}\n` +
        `    🕒 ${timeStr} (${dayStr})`
      );
    }

    let totalSuccess7d = 0;
    let totalProfit7d = 0;
    let body = '📜 LỊCH SỬ GIAO DỊCH THEO NGÀY (7 NGÀY QUA)\n';

    for (const group of groupedByDay.values()) {
      totalSuccess7d += group.successCount;
      totalProfit7d += group.dayProfit;

      body +=
        `\n📅 Ngày ${group.dayStr}\n` +
        `   • Đơn thành công: ${group.successCount} | Chờ: ${group.pendingCount} | Hủy: ${group.cancelledCount}\n` +
        `   • Lãi thành công trong ngày: +${Math.round(group.dayProfit).toLocaleString('vi-VN')} VNĐ\n` +
        `${group.items.join('\n')}\n`;
    }

    const header =
      `📊 TỔNG QUAN 7 NGÀY:\n` +
      `• Tổng đơn thành công: ${totalSuccess7d}\n` +
      `• Tổng lãi 7 ngày: +${Math.round(totalProfit7d).toLocaleString('vi-VN')} VNĐ\n` +
      '-----------------------------------\n';

    return sendLongText(botMe, chatId, header + body);
  } catch (err) {
    console.error('❌ Lỗi tải lịch sử:', err && err.message ? err.message : err);
    return safeSendMessage(botMe, chatId, '⚠️ Lỗi khi tải lịch sử giao dịch.');
  }
}

// ==========================================
// 7. SỰ KIỆN BOT CON & BOT MẸ
// ==========================================
async function sendQuoteToCustomer(chatId, quote, customerInfo) {
  const quoteId = 'Q-' + Math.random().toString(36).substring(2, 8).toUpperCase();
  pendingQuotes.set(quoteId, {
    ...quote,
    customer: customerInfo,
    expiresAt: Date.now() + CONFIG.QUOTE_TTL_MS
  });

  return safeSendMessage(botCon, chatId, quote.customerText, {
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Chốt Đơn Ngay', callback_data: `CONFIRM_${quoteId}` }],
        [{ text: '💬 Tư Vấn WhatsApp', url: `https://wa.me/${CONFIG.WHATSAPP_NUMBER}` }]
      ]
    }
  });
}

botCon.on('message', async (msg) => {
  if (!msg || !msg.text || !msg.chat || msg.text.startsWith('/start')) return;
  trackUser(msg);

  const chatId = msg.chat.id;
  const fromObj = msg.from || {};
  const customerName = [fromObj.first_name, fromObj.last_name].filter(Boolean).join(' ') || 'Khách';

  try {
    const parsed = await parseCustomerCommand(msg.text);
    if (parsed && parsed.unsupportedMessage) {
      return safeSendMessage(botCon, chatId, parsed.unsupportedMessage);
    }
    if (!parsed) {
      return safeSendMessage(
        botCon,
        chatId,
        '💡 Gõ lệnh báo giá nhanh:\n' +
        '• a 1000 / a 1k / a 5tr (Mua AED)\n' +
        '• b 500 / b 1k / b 5tr (Bán AED)\n' +
        '• u 500 / u 1k / u 1460d / u 50tr (Mua USDT)'
      );
    }

    const quote = await buildQuote(parsed);
    if (!quote) return;

    await sendQuoteToCustomer(chatId, quote, {
      id: fromObj.id,
      name: customerName,
      username: fromObj.username || ''
    });
  } catch (err) {
    console.error('❌ Lỗi xử lý tin nhắn Bot Con:', err && err.message ? err.message : err);
    await safeSendMessage(botCon, chatId, '⚠️ Hệ thống đang cập nhật tỷ giá, vui lòng thử lại sau ít giây.');
  }
});

botCon.onText(/\/start/, async (msg) => {
  if (!msg || !msg.chat) return;
  trackUser(msg);
  await safeSendMessage(
    botCon,
    msg.chat.id,
    '🌟 DỊCH VỤ QUY ĐỔI TIỀN TỆ (CHÍNH THỨC) 🌟\n\n' +
    '💡 Lệnh báo giá nhanh:\n' +
    '• a 1000 / a 1k / a 5tr (Mua AED)\n' +
    '• b 500 / b 1k / b 5tr (Bán AED)\n' +
    '• u 500 / u 1k / u 1460d / u 50tr (Mua USDT)',
    {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🟢 Mua 1.000 AED', callback_data: 'QUICK_BUY_AED_1000' },
            { text: '🔴 Bán 1.000 AED', callback_data: 'QUICK_SELL_AED_1000' }
          ],
          [
            { text: '🪙 Mua 1.000 USDT', callback_data: 'QUICK_BUY_USDT_1000' },
            { text: '💬 Tư Vấn WhatsApp', url: `https://wa.me/${CONFIG.WHATSAPP_NUMBER}` }
          ]
        ]
      }
    }
  );
});

botCon.on('callback_query', async (query) => {
  if (!query || !query.message || !query.message.chat) return;
  const data = query.data || '';
  const chatId = query.message.chat.id;
  const fromObj = query.from || {};
  const customerName = [fromObj.first_name, fromObj.last_name].filter(Boolean).join(' ') || 'Khách';

  try {
    if (data === 'QUICK_BUY_AED_1000') {
      const q = await buildQuote({ flow: 'BUY_AED', amount: 1000, inputMode: 'UNIT', targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: fromObj.id, name: customerName, username: fromObj.username || '' });
      return safeAnswerCallback(botCon, query.id);
    }

    if (data === 'QUICK_SELL_AED_1000') {
      const q = await buildQuote({ flow: 'SELL_AED', amount: 1000, inputMode: 'UNIT', targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: fromObj.id, name: customerName, username: fromObj.username || '' });
      return safeAnswerCallback(botCon, query.id);
    }

    if (data === 'QUICK_BUY_USDT_1000') {
      const q = await buildQuote({ flow: 'BUY_USDT', amount: 1000, inputMode: 'UNIT', targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: fromObj.id, name: customerName, username: fromObj.username || '' });
      return safeAnswerCallback(botCon, query.id);
    }

    if (data.startsWith('CONFIRM_')) {
      const quoteId = data.replace('CONFIRM_', '');
      const quote = pendingQuotes.get(quoteId);

      if (!quote || Date.now() > quote.expiresAt) {
        pendingQuotes.delete(quoteId);
        return safeAnswerCallback(botCon, query.id, {
          text: '⚠️ Báo giá đã hết hạn (30 phút), vui lòng nhắn lại để lấy giá mới.',
          show_alert: true
        });
      }

      pendingQuotes.delete(quoteId);
      const txId = 'TX-' + Math.random().toString(16).substring(2, 10).toUpperCase();
      const nowIso = new Date().toISOString();

      const txRecord = {
        id: txId,
        type: quote.txTypeLabel,
        unitLabel: quote.unitLabel,
        amount: quote.amount,
        rateDisplay: quote.rateDisplay,
        totalDisplay: quote.totalDisplay,
        profit: quote.estProfitVnd,
        feeVnd: quote.estFeeVnd,
        profitVndPerUnit: quote.profitVndPerUnit,
        txFeePct: quote.txFeePct,
        status: 'PENDING',
        createdAt: nowIso,
        date: new Date().toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE }),
        customer: quote.customer
      };

      await saveTransaction(txRecord);

      const waText = encodeURIComponent(
        `Chào anh, em muốn chốt đơn ${txId}: ${quote.txTypeLabel} ${quote.amount.toLocaleString('vi-VN')} ${quote.unitLabel} (${quote.totalDisplay})`
      );

      await safeSendMessage(botCon, chatId, `✅ Mã đơn: ${txId}\nĐơn hàng đã được gửi tới hệ thống xử lý.`, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '💬 Chốt Trên WhatsApp', url: `https://wa.me/${CONFIG.WHATSAPP_NUMBER}?text=${waText}` }]
          ]
        }
      });

      const adminAlert =
        `🔔 ĐƠN MỚI [${txId}]\n` +
        `👤 Khách: ${quote.customer.name} (ID: ${quote.customer.id})\n` +
        `📌 ${quote.txTypeLabel} ${quote.amount.toLocaleString('vi-VN')} ${quote.unitLabel} (Giá: ${quote.rateDisplay} | Lãi: ${quote.profitVndPerUnit}đ/đv | Phí GD: ${quote.txFeePct.toFixed(2)}%)\n` +
        `• ${quote.actionSummary}\n` +
        `• Lời ước tính: +${Math.round(quote.estProfitVnd).toLocaleString('vi-VN')} VNĐ | Phí GD: ${Math.round(quote.estFeeVnd).toLocaleString('vi-VN')} VNĐ`;

      await safeSendMessage(botMe, CONFIG.ADMIN_CHAT_ID, adminAlert, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Hoàn Thành', callback_data: `DONE_${txId}` },
              { text: '❌ Hủy', callback_data: `CANCEL_${txId}` }
            ]
          ]
        }
      });

      return safeAnswerCallback(botCon, query.id, { text: `Đã tạo mã đơn ${txId}` });
    }
  } catch (err) {
    console.error('❌ Lỗi callback Bot Con:', err && err.message ? err.message : err);
    await safeAnswerCallback(botCon, query.id, { text: 'Có lỗi xảy ra, vui lòng thử lại.' });
  }
});

// ==========================================
// 8. LỆNH QUẢN TRỊ BOT MẸ
// ==========================================
botMe.on('message', async (msg) => {
  if (!msg || !msg.text || !msg.chat) return;
  if (msg.chat.id !== CONFIG.ADMIN_CHAT_ID) return;

  const text = msg.text.trim().toLowerCase();

  try {
    if (text === '/start' || text === 'menu') {
      const hhmm = `${String(CONFIG.PRIME_HOUR).padStart(2, '0')}:${String(CONFIG.PRIME_MINUTE).padStart(2, '0')}`;
      return await safeSendMessage(
        botMe,
        msg.chat.id,
        `👑 BOT MẸ QUẢN LÝ\n` +
        `Admin ID: ${CONFIG.ADMIN_CHAT_ID}\n` +
        `Múi giờ: ${CONFIG.TIMEZONE} | Khung giờ vàng: ${hhmm}\n\n` +
        `• gia — Xem giá gốc 3 mốc VND/AED & bảng 5 mốc lãi + phí ${CONFIG.TX_FEE_PCT.AED_VND}%\n` +
        '• debuggia — Soi chi tiết thương nhân & median từng mốc\n' +
        '• thongke — Tổng số khách tương tác\n' +
        '• tongket — Tổng kết trong ngày\n' +
        '• tongketthang — Tổng kết lời theo tháng (vd: tongketthang 12/2026)\n' +
        '• lichsu — Lịch sử 7 ngày chia theo từng ngày'
      );
    }

    if (text === 'gia') {
      const r = await getMarketBaseRates();
      const buyBase = r.usdtToVndBuy / Math.max(r.usdtToAedSell, 0.01);
      const sellBase = r.usdtToVndSell / Math.max(r.usdtToAedBuy, 0.01);
      const txFee = CONFIG.TX_FEE_PCT.AED_VND;

      const formatTierList = (resObj, decimals = 0) => {
        if (!resObj || !Array.isArray(resObj.tierPrices)) return 'N/A';
        return resObj.tiers
          .map((t, i) => {
            const val = Number(resObj.tierPrices[i]);
            const formatted = decimals > 0 ? val.toFixed(decimals) : Math.round(val).toLocaleString('vi-VN');
            return `${t.toLocaleString('vi-VN')}: ${formatted}`;
          })
          .join(' | ');
      };

      const detailBlock = r.details
        ? `• VND Mua (1tr/10tr/100tr): ${formatTierList(r.details.vndBuyRes, 0)} → TB ${Math.round(r.usdtToVndBuy).toLocaleString('vi-VN')}\n` +
          `• VND Bán (1tr/10tr/100tr): ${formatTierList(r.details.vndSellRes, 0)} → TB ${Math.round(r.usdtToVndSell).toLocaleString('vi-VN')}\n` +
          `• AED Mua (1k/5k/10k): ${formatTierList(r.details.aedBuyRes, 4)} → TB ${r.usdtToAedBuy.toFixed(4)}\n` +
          `• AED Bán (1k/5k/10k): ${formatTierList(r.details.aedSellRes, 4)} → TB ${r.usdtToAedSell.toFixed(4)}\n\n`
        : '';

      const tierLines = CONFIG.PROFIT_TIERS.map((tier) => {
        const buyCalc = calcFixedPlusFeeVndRate({
          baseVndRate: buyBase,
          txFeePct: txFee,
          profitVndPerUnit: tier.profitVnd,
          side: 'CUSTOMER_BUY'
        });
        const sellCalc = calcFixedPlusFeeVndRate({
          baseVndRate: sellBase,
          txFeePct: txFee,
          profitVndPerUnit: tier.profitVnd,
          side: 'CUSTOMER_SELL'
        });

        return (
          `🔹 ${tier.label} (Lãi ${tier.profitVnd}đ + Phí GD ${txFee.toFixed(2)}%):\n` +
          `• Mua: ${buyCalc.quotedRate.toLocaleString('vi-VN')} | Bán: ${sellCalc.quotedRate.toLocaleString('vi-VN')}`
        );
      }).join('\n');

      const nowTime = new Date().toLocaleTimeString('vi-VN', { timeZone: CONFIG.TIMEZONE, hour12: false });
      const nowDate = new Date().toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE });

      return await safeSendMessage(
        botMe,
        msg.chat.id,
        `📊 BÁO CÁO QUẢN TRỊ (BOT MẸ)\n` +
        `(${nowTime} ${nowDate}) [${r.source}]\n\n` +
        `${detailBlock}` +
        `🟢 Giá mua gốc tham chiếu: ~${Math.round(buyBase).toLocaleString('vi-VN')} VNĐ/AED\n` +
        `🔴 Giá bán gốc tham chiếu: ~${Math.round(sellBase).toLocaleString('vi-VN')} VNĐ/AED\n\n` +
        `🛠️ TỶ GIÁ THEO 5 MỐC SỐ LƯỢNG:\n` +
        `${tierLines}`
      );
    }

    if (text === 'debuggia') {
      const r = await getMarketBaseRates();
      if (!r.details) {
        return await safeSendMessage(botMe, msg.chat.id, `⚠️ Đang dùng [${r.source}], không có chi tiết từng mốc.`);
      }

      const sections = [
        { title: '🟢 VND BUY (Khách mua AED lấy VND)', data: r.details.vndBuyRes, decimals: 0 },
        { title: '🔴 VND SELL (Khách bán AED trả VND)', data: r.details.vndSellRes, decimals: 0 },
        { title: '🟢 AED BUY (Khách bán AED lấy AED)', data: r.details.aedBuyRes, decimals: 4 },
        { title: '🔴 AED SELL (Khách mua AED trả AED)', data: r.details.aedSellRes, decimals: 4 }
      ];

      let out = `🔍 DEBUG GIÁ GỐC [${r.source}]\n`;
      for (const sec of sections) {
        out += `\n${sec.title}\n`;
        sec.data.tiers.forEach((tierAmt, idx) => {
          const td = sec.data.tierDetails[idx];
          const medVal = sec.decimals > 0
            ? Number(td.price).toFixed(sec.decimals)
            : Math.round(Number(td.price)).toLocaleString('vi-VN');
          const names = (td.selectedAds || [])
            .map(a => `${a.nickName}(${Number(a.price).toLocaleString('vi-VN')}, ${(a.monthFinishRate * 100).toFixed(0)}%)`)
            .join(', ');
          out += `  • Mốc ${tierAmt.toLocaleString('vi-VN')} → Median: ${medVal} | Tin: ${names}\n`;
        });
      }

      return await sendLongText(botMe, msg.chat.id, out);
    }

    if (text === 'thongke') {
      const store = loadStore();
      return await safeSendMessage(
        botMe,
        msg.chat.id,
        `👥 THỐNG KÊ KHÁCH HÀNG\n` +
        `• Tổng khách đã tương tác: ${store.users.length}\n` +
        `• Tổng đơn đã ghi nhận: ${store.transactions.length}`
      );
    }

    if (text === 'tongket') {
      const summaryText = await buildDailySummaryText(new Date());
      return await safeSendMessage(botMe, msg.chat.id, summaryText);
    }

    if (text.startsWith('tongketthang') || text.startsWith('/tongketthang')) {
      const arg = msg.text.trim().split(/\s+/)[1] || null;
      const m = await getMonthlySummary(arg);
      return await safeSendMessage(botMe, msg.chat.id, buildMonthlySummaryText(m));
    }

    if (text === 'lichsu' || text === '/lichsu') {
      return await handleAdminHistory(msg.chat.id);
    }
  } catch (err) {
    console.error('❌ Lỗi xử lý lệnh Bot Mẹ:', err && err.message ? err.message : err);
    await safeSendMessage(botMe, msg.chat.id, '⚠️ Có lỗi xảy ra khi xử lý lệnh.');
  }
});

botMe.on('callback_query', async (query) => {
  if (!query || !query.message || !query.message.chat || query.message.chat.id !== CONFIG.ADMIN_CHAT_ID) return;
  const data = query.data || '';

  try {
    if (data.startsWith('DONE_')) {
      const txId = data.replace('DONE_', '');
      const updated = await updateTransactionStatus(txId, 'SUCCESS');
      if (!updated) {
        return safeAnswerCallback(botMe, query.id, { text: 'Không tìm thấy đơn' });
      }
      await safeEditMessageText(
        botMe,
        `${query.message.text}\n\n✅ ĐÃ HOÀN THÀNH (+${Math.round(Number(updated.profit || 0)).toLocaleString('vi-VN')} VNĐ)`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id
        }
      );
      return safeAnswerCallback(botMe, query.id, { text: `Đã xác nhận hoàn thành ${txId}` });
    }

    if (data.startsWith('CANCEL_')) {
      const txId = data.replace('CANCEL_', '');
      const updated = await updateTransactionStatus(txId, 'CANCELLED');
      if (!updated) {
        return safeAnswerCallback(botMe, query.id, { text: 'Không tìm thấy đơn' });
      }
      await safeEditMessageText(
        botMe,
        `${query.message.text}\n\n❌ ĐÃ HỦY ĐƠN`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id
        }
      );
      return safeAnswerCallback(botMe, query.id, { text: `Đã hủy ${txId}` });
    }
  } catch (err) {
    console.error('❌ Lỗi callback Bot Mẹ:', err && err.message ? err.message : err);
    await safeAnswerCallback(botMe, query.id, { text: 'Lỗi cập nhật trạng thái đơn' });
  }
});

startPrimeTimeAutoReports();
console.log('🚀 Bot chính thức đang chạy (Phí GD 0.1% + Median từng mốc + TB 3 mốc)...');
