const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ==========================================
// 1. CẤU HÌNH HỆ THỐNG (CHÍNH THỨC - 2 LUỒNG)
// ==========================================
const CONFIG = {
  BOT_ME_TOKEN: (process.env.TELEGRAM_BOT_TOKEN_ME || process.env.BOT_ME_TOKEN || '').trim(),
  BOT_CON_TOKEN: (process.env.TELEGRAM_BOT_TOKEN_CON || process.env.BOT_CON_TOKEN || '').trim(),
  ADMIN_CHAT_ID: Number(process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_CHAT_ID || 7466244815),
  WHATSAPP_NUMBER: process.env.WHATSAPP_NUMBER || '971500000000',
  TIMEZONE: 'Asia/Ho_Chi_Minh',
  QUOTE_TTL_MS: 30 * 60 * 1000, // 30 phút
  RATE_ROUND_STEP_VND: 10, // Làm tròn tỷ giá VNĐ bước 10 VNĐ

  // Phí giao dịch cố định (lớp 1): 1%
  TX_FEE_PCT: {
    AED_VND: 1.00,
    BUY_USDT: 1.00
  },

  // 5 cột mốc quy mô AED: phí lời giảm dần theo quy mô
  PROFIT_TIERS: [
    { label: '≤ 1.000 AED', maxAed: 1000, profitPct: 3.00 },
    { label: '1.001 - 5.000 AED', maxAed: 5000, profitPct: 2.50 },
    { label: '5.001 - 10.000 AED', maxAed: 10000, profitPct: 1.50 },
    { label: '10.001 - 50.000 AED', maxAed: 50000, profitPct: 1.00 },
    { label: '≥ 50.001 AED', maxAed: Infinity, profitPct: 0.50 }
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

// Lưu tạm các báo giá chờ chốt (hết hạn sau 30 phút)
const pendingQuotes = new Map();

// ==========================================
// 2. LƯU TRỮ DỮ LIỆU (TRANSACTIONS & USERS)
// ==========================================
function loadStore() {
  if (!fs.existsSync(CONFIG.DATA_FILE)) {
    const initial = { transactions: [], users: [] };
    fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG.DATA_FILE, 'utf8'));
    return {
      transactions: Array.isArray(raw.transactions) ? raw.transactions : [],
      users: Array.isArray(raw.users) ? raw.users : []
    };
  } catch (e) {
    console.error('❌ Lỗi đọc file dữ liệu:', e.message);
    return { transactions: [], users: [] };
  }
}

function saveStore(data) {
  fs.writeFileSync(CONFIG.DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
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
  if (!msg || !msg.from) return;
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
// 3. LẤY TỶ GIÁ GỐC & ĐỊNH GIÁ 2 LỚP + LÀM TRÒN
// ==========================================
async function queryBinanceP2PPrice({ asset, fiat, tradeType, rows = 5 }) {
  const url = 'https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/search';
  const payload = {
    asset,
    fiat,
    tradeType,
    page: 1,
    rows,
    payTypes: []
  };

  const res = await axios.post(url, payload, { timeout: 6000 });
  const advList = res.data && Array.isArray(res.data.data) ? res.data.data : [];
  if (!advList.length) {
    throw new Error(`Không có quảng cáo P2P cho ${asset}/${fiat} (${tradeType})`);
  }

  const prices = advList
    .map(item => Number(item && item.adv ? item.adv.price : NaN))
    .filter(n => Number.isFinite(n) && n > 0);

  if (!prices.length) {
    throw new Error('Giá P2P không hợp lệ');
  }

  const pickedIndex = Math.min(2, prices.length - 1);
  return prices[pickedIndex];
}

async function getMarketBaseRates() {
  try {
    const [usdtVndBuy, usdtVndSell, usdtAedBuy, usdtAedSell] = await Promise.all([
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'VND', tradeType: 'BUY' }),
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'VND', tradeType: 'SELL' }),
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'AED', tradeType: 'BUY' }),
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'AED', tradeType: 'SELL' })
    ]);

    return {
      source: 'BINANCE_P2P',
      usdtToVndBuy,
      usdtToVndSell,
      usdtToAedBuy,
      usdtToAedSell
    };
  } catch (err) {
    console.warn('⚠️ Dùng tỷ giá dự phòng:', err.message);
    return {
      source: 'FALLBACK',
      ...CONFIG.FALLBACK_RATES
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

function getProfitPctByEquivalentAed(equivAed) {
  return getProfitTierByEquivalentAed(equivAed).profitPct;
}

function roundVndRate(rawRate, side, step = CONFIG.RATE_ROUND_STEP_VND) {
  if (side === 'CUSTOMER_BUY') {
    return Math.ceil(rawRate / step) * step;
  }
  return Math.floor(rawRate / step) * step;
}

function calcTwoLayerVndRate({ baseVndRate, txFeePct, profitPct, side }) {
  const totalPct = txFeePct + profitPct;
  const factor = side === 'CUSTOMER_BUY'
    ? (1 + totalPct / 100)
    : Math.max(0, 1 - totalPct / 100);

  const quotedRate = roundVndRate(baseVndRate * factor, side);
  const feePerUnitVnd = baseVndRate * (txFeePct / 100);
  const profitPerUnitVnd = baseVndRate * (profitPct / 100);

  return {
    quotedRate,
    txFeePct,
    profitPct,
    totalPct,
    feePerUnitVnd,
    profitPerUnitVnd
  };
}

// ==========================================
// 4. TÍNH BÁO GIÁ (CHÍNH THỨC 2 LUỒNG, CHUẨN SỐ TIỀN KHÁCH NHẬP)
// ==========================================
async function buildQuote({ flow, amount, inputMode = 'UNIT', targetCurrency = 'VND' }) {
  const rates = await getMarketBaseRates();

  // LUỒNG 1A: Khách mua AED
  if (flow === 'BUY_AED') {
    const baseVndPerAed = rates.usdtToVndBuy / rates.usdtToAedSell;
    const txFeePct = CONFIG.TX_FEE_PCT.AED_VND;

    if (inputMode === 'FIAT_VND') {
      const totalVnd = Math.round(Number(amount));
      const estAed = totalVnd / Math.max(baseVndPerAed, 1);
      const profitPct = getProfitPctByEquivalentAed(estAed);
      const calc = calcTwoLayerVndRate({
        baseVndRate: baseVndPerAed,
        txFeePct,
        profitPct,
        side: 'CUSTOMER_BUY'
      });

      const aedQty = Number((totalVnd / Math.max(calc.quotedRate, 1)).toFixed(2));
      const estProfitVnd = Math.round(aedQty * calc.profitPerUnitVnd);
      const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

      return {
        flow: 'BUY_AED',
        txTypeLabel: 'MUA',
        unitLabel: 'AED',
        amount: aedQty,
        rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
        totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        actionSummary: `Khách chuyển đúng: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${aedQty.toLocaleString('vi-VN')} AED`,
        profitPct,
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
    const profitPct = getProfitPctByEquivalentAed(aedQty);
    const calc = calcTwoLayerVndRate({
      baseVndRate: baseVndPerAed,
      txFeePct,
      profitPct,
      side: 'CUSTOMER_BUY'
    });

    const totalVnd = Math.round(aedQty * calc.quotedRate);
    const estProfitVnd = Math.round(aedQty * calc.profitPerUnitVnd);
    const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

    return {
      flow: 'BUY_AED',
      txTypeLabel: 'MUA',
      unitLabel: 'AED',
      amount: aedQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `Khách chuyển vào: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${aedQty.toLocaleString('vi-VN')} AED`,
      profitPct,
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

  // LUỒNG 1B: Khách bán AED
  if (flow === 'SELL_AED') {
    const baseVndPerAed = rates.usdtToVndSell / rates.usdtToAedBuy;
    const txFeePct = CONFIG.TX_FEE_PCT.AED_VND;

    if (inputMode === 'FIAT_VND') {
      const totalVnd = Math.round(Number(amount));
      const estAed = totalVnd / Math.max(baseVndPerAed, 1);
      const profitPct = getProfitPctByEquivalentAed(estAed);
      const calc = calcTwoLayerVndRate({
        baseVndRate: baseVndPerAed,
        txFeePct,
        profitPct,
        side: 'CUSTOMER_SELL'
      });

      const aedQty = Number((totalVnd / Math.max(calc.quotedRate, 1)).toFixed(2));
      const estProfitVnd = Math.round(aedQty * calc.profitPerUnitVnd);
      const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

      return {
        flow: 'SELL_AED',
        txTypeLabel: 'BAN',
        unitLabel: 'AED',
        amount: aedQty,
        rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
        totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        actionSummary: `Nhận ${aedQty.toLocaleString('vi-VN')} AED → Chuyển trả khách đúng: ${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        profitPct,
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
    const profitPct = getProfitPctByEquivalentAed(aedQty);
    const calc = calcTwoLayerVndRate({
      baseVndRate: baseVndPerAed,
      txFeePct,
      profitPct,
      side: 'CUSTOMER_SELL'
    });

    const totalVnd = Math.round(aedQty * calc.quotedRate);
    const estProfitVnd = Math.round(aedQty * calc.profitPerUnitVnd);
    const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

    return {
      flow: 'SELL_AED',
      txTypeLabel: 'BAN',
      unitLabel: 'AED',
      amount: aedQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/AED`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `Cần chuyển trả khách: ${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      profitPct,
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

  // LUỒNG 2: Khách mua USDT
  if (flow === 'BUY_USDT') {
    const txFeePct = CONFIG.TX_FEE_PCT.BUY_USDT;

    // Khách nhập số AED muốn trả (vd: "u 1460d"): lấy đúng số AED làm chuẩn
    if (inputMode === 'FIAT_AED') {
      const totalAed = Number(Number(amount).toFixed(2));
      const profitPct = getProfitPctByEquivalentAed(totalAed);
      const totalPct = txFeePct + profitPct;
      const rawAedRate = rates.usdtToAedBuy * (1 + totalPct / 100);
      const quotedAedRate = Math.ceil(rawAedRate * 100) / 100;

      const usdtQty = Number((totalAed / Math.max(quotedAedRate, 0.01)).toFixed(2));
      const profitAed = usdtQty * rates.usdtToAedBuy * (profitPct / 100);
      const feeAed = usdtQty * rates.usdtToAedBuy * (txFeePct / 100);
      const estProfitVnd = Math.round(
        profitAed * (rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01))
      );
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
        profitPct,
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

    // Khách nhập số VNĐ muốn trả (vd: "u 50tr"): lấy đúng số VNĐ làm chuẩn
    if (inputMode === 'FIAT_VND') {
      const totalVnd = Math.round(Number(amount));
      const estAed = (totalVnd / Math.max(rates.usdtToVndBuy, 1)) * rates.usdtToAedBuy;
      const profitPct = getProfitPctByEquivalentAed(estAed);
      const calc = calcTwoLayerVndRate({
        baseVndRate: rates.usdtToVndBuy,
        txFeePct,
        profitPct,
        side: 'CUSTOMER_BUY'
      });

      const usdtQty = Number((totalVnd / Math.max(calc.quotedRate, 1)).toFixed(2));
      const estProfitVnd = Math.round(usdtQty * calc.profitPerUnitVnd);
      const estFeeVnd = Math.round(usdtQty * calc.feePerUnitVnd);

      return {
        flow: 'BUY_USDT',
        txTypeLabel: 'MUA_USDT',
        unitLabel: 'USDT',
        amount: usdtQty,
        rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USDT`,
        totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
        actionSummary: `Khách chuyển đúng: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
        profitPct,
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

    // Khách nhập số lượng USDT chuẩn (vd: "u 500", "u 1k")
    const usdtQty = Number(Number(amount).toFixed(2));
    const equivAed = usdtQty * rates.usdtToAedBuy;
    const profitPct = getProfitPctByEquivalentAed(equivAed);

    if (targetCurrency === 'AED') {
      const totalPct = txFeePct + profitPct;
      const rawAedRate = rates.usdtToAedBuy * (1 + totalPct / 100);
      const quotedAedRate = Math.ceil(rawAedRate * 100) / 100;
      const totalAed = Number((usdtQty * quotedAedRate).toFixed(2));
      const profitAed = usdtQty * rates.usdtToAedBuy * (profitPct / 100);
      const feeAed = usdtQty * rates.usdtToAedBuy * (txFeePct / 100);
      const estProfitVnd = Math.round(
        profitAed * (rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01))
      );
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
        profitPct,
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

    const calc = calcTwoLayerVndRate({
      baseVndRate: rates.usdtToVndBuy,
      txFeePct,
      profitPct,
      side: 'CUSTOMER_BUY'
    });
    const totalVnd = Math.round(usdtQty * calc.quotedRate);
    const estProfitVnd = Math.round(usdtQty * calc.profitPerUnitVnd);
    const estFeeVnd = Math.round(usdtQty * calc.feePerUnitVnd);

    return {
      flow: 'BUY_USDT',
      txTypeLabel: 'MUA_USDT',
      unitLabel: 'USDT',
      amount: usdtQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USDT`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `Khách chuyển: ${totalVnd.toLocaleString('vi-VN')} VNĐ → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
      profitPct,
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

  // Hậu tố 'd' (hoặc 'aed') = AED (vd: 1460d)
  const dMatch = s.match(/^(\d+(?:\.\d+)?)(?:d|aed)$/);
  if (dMatch) {
    const val = Number(dMatch[1]);
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'AED', hasMultiplier: false } : null;
  }

  // Hậu tố 'tr' / 'trieu' / 'triệu' = VNĐ
  const trMatch = s.match(/^(\d+(?:\.\d+)?)(?:tr|trieu|triệu)$/);
  if (trMatch) {
    const val = Number(trMatch[1]) * 1_000_000;
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'VND', hasMultiplier: true } : null;
  }

  // Hậu tố 'k': CHỈ ÁP DỤNG CHO DÒNG TIỀN KHÔNG PHẢI VNĐ (vd: 1k -> 1.000 AED/USDT)
  const kMatch = s.match(/^(\d+(?:\.\d+)?)k$/);
  if (kMatch) {
    if (!allowK) {
      return { invalidKForVnd: true };
    }
    const val = Number(kMatch[1]) * 1_000;
    return Number.isFinite(val) && val > 0 ? { value: val, currencyHint: 'NON_VND', hasMultiplier: true } : null;
  }

  // Hậu tố 'vnd' / 'vnđ'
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

  // Mua USDT: ưu tiên "u ...", vẫn hỗ trợ "usdt ..." / "mua usdt ..."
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

  // Mua AED: "a 1000", "a 1k", "a 5tr", "mua 1000", "mua 5tr"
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

  // Bán AED: "b 500", "b 1k", "b 5tr", "ban 500", "bán 5tr"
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
// 6. BÁO CÁO LỊCH SỬ THEO NGÀY & TỔNG KẾT THÁNG
// ==========================================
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
    const clean = monthQuery.trim();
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
  let totalBuyAed = 0;
  let totalSellAed = 0;

  for (const tx of txs) {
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
    totalBuyAed,
    totalSellAed
  };
}

async function sendLongText(botInstance, chatId, fullText, extraOptions = {}) {
  const limit = 3900;
  if (fullText.length <= limit) {
    return botInstance.sendMessage(chatId, fullText, extraOptions);
  }

  const lines = fullText.split('\n');
  let chunk = '';
  for (const line of lines) {
    if ((chunk + line + '\n').length > limit) {
      if (chunk.trim()) await botInstance.sendMessage(chatId, chunk.trim(), extraOptions);
      chunk = line + '\n';
    } else {
      chunk += line + '\n';
    }
  }
  if (chunk.trim()) {
    await botInstance.sendMessage(chatId, chunk.trim(), extraOptions);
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
        const txTime = tx.createdAt ? new Date(tx.createdAt).getTime() : now;
        return txTime >= sevenDaysAgo;
      })
      .sort((a, b) => {
        const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return tb - ta;
      });

    if (recentTxs.length === 0) {
      return botMe.sendMessage(chatId, '📜 Không có lịch sử giao dịch nào trong 7 ngày qua.');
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
    console.error('❌ Lỗi tải lịch sử:', err.message);
    return botMe.sendMessage(chatId, '⚠️ Lỗi khi tải lịch sử giao dịch.');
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

  return botCon.sendMessage(chatId, quote.customerText, {
    reply_markup: {
      inline_keyboard: [
        [{ text: '✅ Chốt Đơn Ngay', callback_data: `CONFIRM_${quoteId}` }],
        [{ text: '💬 Tư Vấn WhatsApp', url: `https://wa.me/${CONFIG.WHATSAPP_NUMBER}` }]
      ]
    }
  });
}

botCon.on('message', async (msg) => {
  if (!msg || !msg.text || msg.text.startsWith('/start')) return;
  trackUser(msg);

  const chatId = msg.chat.id;
  const fromObj = msg.from || {};
  const customerName = [fromObj.first_name, fromObj.last_name].filter(Boolean).join(' ') || 'Khách';

  try {
    const parsed = await parseCustomerCommand(msg.text);
    if (parsed && parsed.unsupportedMessage) {
      return botCon.sendMessage(chatId, parsed.unsupportedMessage);
    }
    if (!parsed) {
      return botCon.sendMessage(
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
    console.error('❌ Lỗi xử lý tin nhắn Bot Con:', err.message);
    botCon.sendMessage(chatId, '⚠️ Hệ thống đang cập nhật tỷ giá, vui lòng thử lại sau ít giây.');
  }
});

botCon.onText(/\/start/, async (msg) => {
  trackUser(msg);
  await botCon.sendMessage(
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
  const data = query.data || '';
  const chatId = query.message && query.message.chat ? query.message.chat.id : null;
  if (!chatId) return;

  const fromObj = query.from || {};
  const customerName = [fromObj.first_name, fromObj.last_name].filter(Boolean).join(' ') || 'Khách';

  try {
    if (data === 'QUICK_BUY_AED_1000') {
      const q = await buildQuote({ flow: 'BUY_AED', amount: 1000, inputMode: 'UNIT', targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: fromObj.id, name: customerName, username: fromObj.username || '' });
      return botCon.answerCallbackQuery(query.id);
    }

    if (data === 'QUICK_SELL_AED_1000') {
      const q = await buildQuote({ flow: 'SELL_AED', amount: 1000, inputMode: 'UNIT', targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: fromObj.id, name: customerName, username: fromObj.username || '' });
      return botCon.answerCallbackQuery(query.id);
    }

    if (data === 'QUICK_BUY_USDT_1000') {
      const q = await buildQuote({ flow: 'BUY_USDT', amount: 1000, inputMode: 'UNIT', targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: fromObj.id, name: customerName, username: fromObj.username || '' });
      return botCon.answerCallbackQuery(query.id);
    }

    if (data.startsWith('CONFIRM_')) {
      const quoteId = data.replace('CONFIRM_', '');
      const quote = pendingQuotes.get(quoteId);

      if (!quote || Date.now() > quote.expiresAt) {
        pendingQuotes.delete(quoteId);
        return botCon.answerCallbackQuery(query.id, {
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
        profitPct: quote.profitPct,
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

      await botCon.sendMessage(chatId, `✅ Mã đơn: ${txId}\nĐơn hàng đã được gửi tới hệ thống xử lý.`, {
        reply_markup: {
          inline_keyboard: [
            [{ text: '💬 Chốt Trên WhatsApp', url: `https://wa.me/${CONFIG.WHATSAPP_NUMBER}?text=${waText}` }]
          ]
        }
      });

      const adminAlert =
        `🔔 ĐƠN MỚI [${txId}]\n` +
        `👤 Khách: ${quote.customer.name} (ID: ${quote.customer.id})\n` +
        `📌 ${quote.txTypeLabel} ${quote.amount.toLocaleString('vi-VN')} ${quote.unitLabel} (Giá: ${quote.rateDisplay} | Lời: ${quote.profitPct.toFixed(2)}% | Phí GD: ${quote.txFeePct.toFixed(2)}%)\n` +
        `• ${quote.actionSummary}\n` +
        `• Lời ước tính: +${Math.round(quote.estProfitVnd).toLocaleString('vi-VN')} VNĐ | Phí GD: ${Math.round(quote.estFeeVnd).toLocaleString('vi-VN')} VNĐ`;

      await botMe.sendMessage(CONFIG.ADMIN_CHAT_ID, adminAlert, {
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Hoàn Thành', callback_data: `DONE_${txId}` },
              { text: '❌ Hủy', callback_data: `CANCEL_${txId}` }
            ]
          ]
        }
      });

      return botCon.answerCallbackQuery(query.id, { text: `Đã tạo mã đơn ${txId}` });
    }
  } catch (err) {
    console.error('❌ Lỗi callback Bot Con:', err.message);
    botCon.answerCallbackQuery(query.id, { text: 'Có lỗi xảy ra, vui lòng thử lại.' });
  }
});

// ==========================================
// 8. LỆNH QUẢN TRỊ BOT MẸ
// ==========================================
botMe.on('message', async (msg) => {
  if (!msg || !msg.text) return;
  if (msg.chat.id !== CONFIG.ADMIN_CHAT_ID) return;

  const text = msg.text.trim().toLowerCase();

  if (text === '/start' || text === 'menu') {
    return botMe.sendMessage(
      msg.chat.id,
      `👑 BOT MẸ QUẢN LÝ\n` +
      `Admin ID: ${CONFIG.ADMIN_CHAT_ID}\n\n` +
      '• gia — Xem tỷ giá & bảng 5 mốc\n' +
      '• thongke — Tổng số khách tương tác\n' +
      '• tongket — Tổng kết trong ngày\n' +
      '• tongketthang — Tổng kết lời theo tháng (vd: tongketthang 12/2026)\n' +
      '• lichsu — Lịch sử 7 ngày chia theo từng ngày'
    );
  }

  if (text === 'gia') {
    const r = await getMarketBaseRates();
    const buyBase = r.usdtToVndBuy / r.usdtToAedSell;
    const sellBase = r.usdtToVndSell / r.usdtToAedBuy;
    const txFee = CONFIG.TX_FEE_PCT.AED_VND;

    const tierLines = CONFIG.PROFIT_TIERS.map((tier) => {
      const buyCalc = calcTwoLayerVndRate({
        baseVndRate: buyBase,
        txFeePct: txFee,
        profitPct: tier.profitPct,
        side: 'CUSTOMER_BUY'
      });
      const sellCalc = calcTwoLayerVndRate({
        baseVndRate: sellBase,
        txFeePct: txFee,
        profitPct: tier.profitPct,
        side: 'CUSTOMER_SELL'
      });

      return (
        `🔹 ${tier.label} (Lời ${tier.profitPct.toFixed(2)}% + Phí GD ${txFee.toFixed(2)}%):\n` +
        `• Mua: ${buyCalc.quotedRate.toLocaleString('vi-VN')} | Bán: ${sellCalc.quotedRate.toLocaleString('vi-VN')}`
      );
    }).join('\n');

    const nowTime = new Date().toLocaleTimeString('vi-VN', { timeZone: CONFIG.TIMEZONE, hour12: false });
    const nowDate = new Date().toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE });

    return botMe.sendMessage(
      msg.chat.id,
      `📊 BÁO CÁO QUẢN TRỊ (BOT MẸ)\n` +
      `(${nowTime} ${nowDate}) [${r.source}]\n\n` +
      `🟢 Giá mua gốc tham chiếu: ~${Math.round(buyBase).toLocaleString('vi-VN')} VNĐ/AED\n` +
      `🔴 Giá bán gốc tham chiếu: ~${Math.round(sellBase).toLocaleString('vi-VN')} VNĐ/AED\n\n` +
      `🛠️ TỶ GIÁ THEO 5 MỐC SỐ LƯỢNG:\n` +
      `${tierLines}`
    );
  }

  if (text === 'thongke') {
    const store = loadStore();
    return botMe.sendMessage(
      msg.chat.id,
      `👥 THỐNG KÊ KHÁCH HÀNG\n` +
      `• Tổng khách đã tương tác: ${store.users.length}\n` +
      `• Tổng đơn đã ghi nhận: ${store.transactions.length}`
    );
  }

  if (text === 'tongket') {
    const txs = await getStoredTransactions();
    const todayStr = new Date().toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE });
    const todayTxs = txs.filter(t => {
      const d = t.createdAt
        ? new Date(t.createdAt).toLocaleDateString('vi-VN', { timeZone: CONFIG.TIMEZONE })
        : t.date;
      return d === todayStr;
    });

    const successTxs = todayTxs.filter(t => t.status === 'SUCCESS');
    const pendingTxs = todayTxs.filter(t => t.status === 'PENDING');
    const dayProfit = successTxs.reduce((acc, cur) => acc + Number(cur.profit || 0), 0);

    return botMe.sendMessage(
      msg.chat.id,
      `📌 TỔNG KẾT NGÀY ${todayStr}\n` +
      `• ✅ Thành công: ${successTxs.length} đơn\n` +
      `• ⏳ Đang chờ: ${pendingTxs.length} đơn\n` +
      `• 💰 Lời trong ngày: +${Math.round(dayProfit).toLocaleString('vi-VN')} VNĐ`
    );
  }

  if (text.startsWith('tongketthang') || text.startsWith('/tongketthang')) {
    const arg = msg.text.trim().split(/\s+/)[1] || null;
    const m = await getMonthlySummary(arg);
    const msgMonth =
      `🗓 TỔNG KẾT THÁNG ${m.monthKey}\n` +
      `• ✅ Đơn thành công: ${m.successCount} đơn\n` +
      `• ⏳ Đang chờ: ${m.pendingCount} | ❌ Đã hủy: ${m.cancelledCount}\n` +
      `• 🟢 Khách mua AED: ${m.totalBuyAed.toLocaleString('vi-VN')} AED\n` +
      `• 🔴 Khách bán AED: ${m.totalSellAed.toLocaleString('vi-VN')} AED\n` +
      `• 💰 Tổng lời tháng: +${Math.round(m.totalProfit).toLocaleString('vi-VN')} VNĐ`;
    return botMe.sendMessage(msg.chat.id, msgMonth);
  }

  if (text === 'lichsu' || text === '/lichsu') {
    return handleAdminHistory(msg.chat.id);
  }
});

botMe.on('callback_query', async (query) => {
  if (!query.message || !query.message.chat || query.message.chat.id !== CONFIG.ADMIN_CHAT_ID) return;
  const data = query.data || '';

  try {
    if (data.startsWith('DONE_')) {
      const txId = data.replace('DONE_', '');
      const updated = await updateTransactionStatus(txId, 'SUCCESS');
      if (!updated) {
        return botMe.answerCallbackQuery(query.id, { text: 'Không tìm thấy đơn' });
      }
      await botMe.editMessageText(
        `${query.message.text}\n\n✅ ĐÃ HOÀN THÀNH (+${Math.round(Number(updated.profit || 0)).toLocaleString('vi-VN')} VNĐ)`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id
        }
      );
      return botMe.answerCallbackQuery(query.id, { text: `Đã xác nhận hoàn thành ${txId}` });
    }

    if (data.startsWith('CANCEL_')) {
      const txId = data.replace('CANCEL_', '');
      const updated = await updateTransactionStatus(txId, 'CANCELLED');
      if (!updated) {
        return botMe.answerCallbackQuery(query.id, { text: 'Không tìm thấy đơn' });
      }
      await botMe.editMessageText(
        `${query.message.text}\n\n❌ ĐÃ HỦY ĐƠN`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id
        }
      );
      return botMe.answerCallbackQuery(query.id, { text: `Đã hủy ${txId}` });
    }
  } catch (err) {
    console.error('❌ Lỗi callback Bot Mẹ:', err.message);
    botMe.answerCallbackQuery(query.id, { text: 'Lỗi cập nhật trạng thái đơn' });
  }
});

console.log('🚀 Bot chính thức đang chạy (Bot Con + Bot Mẹ)...');
