const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ==========================================
// 1. CẤU HÌNH HỆ THỐNG (V3.9)
// ==========================================
const CONFIG = {
  BOT_ME_TOKEN: (process.env.TELEGRAM_BOT_TOKEN_ME || process.env.BOT_ME_TOKEN || '').trim(),
  BOT_CON_TOKEN: (process.env.TELEGRAM_BOT_TOKEN_CON || process.env.BOT_CON_TOKEN || '').trim(),
  ADMIN_CHAT_ID: Number(process.env.ADMIN_TELEGRAM_ID || process.env.ADMIN_CHAT_ID || 7466244815),
  WHATSAPP_NUMBER: process.env.WHATSAPP_NUMBER || '971500000000',
  TIMEZONE: 'Asia/Ho_Chi_Minh',
  QUOTE_TTL_MS: 30 * 60 * 1000, // 30 phút
  RATE_ROUND_STEP_VND: 10, // Làm tròn tỷ giá VNĐ bước 10 VNĐ

  // Tỷ giá quầy exchange USD tại Dubai (bản thử)
  USD_SHOP_AED_PER_USD: Number(process.env.USD_SHOP_AED_PER_USD || 3.66),

  // Phí giao dịch (lớp 1 - giống thuế/phí xử lý) theo luồng (%)
  TX_FEE_PCT: {
    AED_VND: 0.20,
    BUY_USDT: 0.20,
    SELL_USD_TEST: 0.60 // Cao hơn ở bản thử để trừ hao chênh lệch quầy & đi lại
  },

  // Bảng % lãi suất (lớp 2) theo bậc quy mô quy đổi AED (hoặc tương đương)
  PROFIT_TIERS: [
    { maxAed: 1000, profitPct: 2.30 },
    { maxAed: 3000, profitPct: 2.00 },
    { maxAed: 10000, profitPct: 1.85 },
    { maxAed: 25000, profitPct: 1.70 },
    { maxAed: Infinity, profitPct: 1.40 }
  ],

  // Tỷ giá dự phòng khi test nhanh không có kết nối sàn
  FALLBACK_RATES: {
    usdtToVndBuy: 25950,   // Giá thương nhân bán USDT (khách mua USDT bằng VNĐ)
    usdtToVndSell: 25750,  // Giá thương nhân mua USDT
    usdtToAedBuy: 3.685,   // Giá thương nhân bán USDT (khách mua USDT bằng AED)
    usdtToAedSell: 3.665   // Giá thương nhân mua USDT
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
  console.error('❌ [Bot Mẹ] polling_error:', err.message);
});
botCon.on('polling_error', (err) => {
  console.error('❌ [Bot Con] polling_error:', err.message);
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
    tradeType, // 'BUY' = người dùng mua asset trên P2P (lấy giá bên bán rao); 'SELL' = người dùng bán asset (lấy giá bên mua rao)
    page: 1,
    rows,
    payTypes: []
  };

  const res = await axios.post(url, payload, { timeout: 6000 });
  const advList = res.data?.data || [];
  if (!advList.length) throw new Error(`Không có quảng cáo P2P cho ${asset}/${fiat} (${tradeType})`);

  // Lấy giá thứ 2-3 để tránh quảng cáo ảo/min quá thấp
  const prices = advList
    .map(item => Number(item.adv?.price))
    .filter(n => Number.isFinite(n) && n > 0);

  if (!prices.length) throw new Error('Giá P2P không hợp lệ');
  const pickedIndex = Math.min(2, prices.length - 1);
  return prices[pickedIndex];
}

async function getMarketBaseRates() {
  try {
    // Khách mua AED: cần giá mua VND -> USDT và giá bán USDT -> AED
    // Khách bán AED: cần giá mua AED -> USDT và giá bán USDT -> VND
    const [usdtVndBuy, usdtVndSell, usdtAedBuy, usdtAedSell] = await Promise.all([
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'VND', tradeType: 'BUY' }),
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'VND', tradeType: 'SELL' }),
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'AED', tradeType: 'BUY' }),
      queryBinanceP2PPrice({ asset: 'USDT', fiat: 'AED', tradeType: 'SELL' })
    ]);

    return {
      source: 'BINANCE_P2P',
      usdtToVndBuy: usdtVndBuy,
      usdtToVndSell: usdtVndSell,
      usdtToAedBuy: usdtAedBuy,
      usdtToAedSell: usdtAedSell
    };
  } catch (err) {
    console.warn('⚠️ Dùng tỷ giá dự phòng:', err.message);
    return {
      source: 'FALLBACK',
      ...CONFIG.FALLBACK_RATES
    };
  }
}

function getProfitPctByEquivalentAed(equivAed) {
  const absVal = Math.abs(Number(equivAed) || 0);
  for (const tier of CONFIG.PROFIT_TIERS) {
    if (absVal < tier.maxAed) return tier.profitPct;
  }
  return CONFIG.PROFIT_TIERS[CONFIG.PROFIT_TIERS.length - 1].profitPct;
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
  const grossSpreadVnd = side === 'CUSTOMER_BUY'
    ? (quotedRate - baseVndRate)
    : (baseVndRate - quotedRate);

  const feeShareRatio = totalPct > 0 ? (txFeePct / totalPct) : 0;
  const profitShareRatio = totalPct > 0 ? (profitPct / totalPct) : 1;

  return {
    quotedRate,
    txFeePct,
    profitPct,
    totalPct,
    feePerUnitVnd: grossSpreadVnd * feeShareRatio,
    profitPerUnitVnd: grossSpreadVnd * profitShareRatio
  };
}

// ==========================================
// 4. TÍNH BÁO GIÁ CHO TỪNG LUỒNG
// ==========================================
async function buildQuote({ flow, amount, targetCurrency = 'VND' }) {
  const rates = await getMarketBaseRates();

  // LUỒNG 1A: Khách mua AED (đưa VNĐ nhận AED) — CHẠY THẬT
  if (flow === 'BUY_AED') {
    const baseVndPerAed = rates.usdtToVndBuy / rates.usdtToAedSell;
    const equivAed = amount;
    const txFeePct = CONFIG.TX_FEE_PCT.AED_VND;
    const profitPct = getProfitPctByEquivalentAed(equivAed);
    const calc = calcTwoLayerVndRate({
      baseVndRate: baseVndPerAed,
      txFeePct,
      profitPct,
      side: 'CUSTOMER_BUY'
    });

    const aedQty = Number(amount.toFixed(2));
    const totalVnd = Math.round(aedQty * calc.quotedRate);
    const estProfitVnd = Math.round(aedQty * calc.profitPerUnitVnd);
    const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

    return {
      flow: 'BUY_AED',
      mode: 'LIVE',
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

  // LUỒNG 1B: Khách bán AED (đưa AED nhận VNĐ) — CHẠY THẬT
  if (flow === 'SELL_AED') {
    const baseVndPerAed = rates.usdtToVndSell / rates.usdtToAedBuy;
    const equivAed = amount;
    const txFeePct = CONFIG.TX_FEE_PCT.AED_VND;
    const profitPct = getProfitPctByEquivalentAed(equivAed);
    const calc = calcTwoLayerVndRate({
      baseVndRate: baseVndPerAed,
      txFeePct,
      profitPct,
      side: 'CUSTOMER_SELL'
    });

    const aedQty = Number(amount.toFixed(2));
    const totalVnd = Math.round(aedQty * calc.quotedRate);
    const estProfitVnd = Math.round(aedQty * calc.profitPerUnitVnd);
    const estFeeVnd = Math.round(aedQty * calc.feePerUnitVnd);

    return {
      flow: 'SELL_AED',
      mode: 'LIVE',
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

  // LUỒNG 2: Khách mua USDT bằng VNĐ hoặc AED — CHẠY THẬT
  if (flow === 'BUY_USDT') {
    const usdtQty = Number(amount.toFixed(2));
    const equivAed = usdtQty * rates.usdtToAedBuy;
    const txFeePct = CONFIG.TX_FEE_PCT.BUY_USDT;
    const profitPct = getProfitPctByEquivalentAed(equivAed);

    if (targetCurrency === 'AED') {
      const totalPct = txFeePct + profitPct;
      const rawAedRate = rates.usdtToAedBuy * (1 + totalPct / 100);
      const quotedAedRate = Math.ceil(rawAedRate * 100) / 100;
      const totalAed = Number((usdtQty * quotedAedRate).toFixed(2));
      const profitAed = Math.max(0, (quotedAedRate - rates.usdtToAedBuy) * (profitPct / Math.max(totalPct, 0.01)) * usdtQty);
      const estProfitVnd = Math.round(profitAed * (rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01)));

      return {
        flow: 'BUY_USDT',
        mode: 'LIVE',
        txTypeLabel: 'MUA_USDT',
        unitLabel: 'USDT',
        amount: usdtQty,
        rateDisplay: `${quotedAedRate.toFixed(2)} AED/USDT`,
        totalDisplay: `${totalAed.toLocaleString('vi-VN')} AED`,
        actionSummary: `Khách chuyển: ${totalAed.toLocaleString('vi-VN')} AED → Trả ${usdtQty.toLocaleString('vi-VN')} USDT`,
        profitPct,
        txFeePct,
        estProfitVnd,
        estFeeVnd: 0,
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
      mode: 'LIVE',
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

  // LUỒNG 3: Khách bán USD (đưa USD nhận AED hoặc VNĐ) — BẢN THỬ (ĐỔI TẠI TIỆM DUBAI)
  if (flow === 'SELL_USD_TEST') {
    const usdQty = Number(amount.toFixed(2));
    const equivAed = usdQty * CONFIG.USD_SHOP_AED_PER_USD;
    const txFeePct = CONFIG.TX_FEE_PCT.SELL_USD_TEST;
    const profitPct = getProfitPctByEquivalentAed(equivAed);
    const totalPct = txFeePct + profitPct;

    if (targetCurrency === 'AED') {
      const rawAedRate = CONFIG.USD_SHOP_AED_PER_USD * (1 - totalPct / 100);
      const quotedAedRate = Math.floor(rawAedRate * 100) / 100;
      const totalAed = Number((usdQty * quotedAedRate).toFixed(2));
      const profitAed = Math.max(0, (CONFIG.USD_SHOP_AED_PER_USD - quotedAedRate) * (profitPct / Math.max(totalPct, 0.01)) * usdQty);
      const estProfitVnd = Math.round(profitAed * (rates.usdtToVndSell / Math.max(rates.usdtToAedBuy, 0.01)));

      return {
        flow: 'SELL_USD_TEST',
        mode: 'TEST',
        txTypeLabel: 'BAN_USD_TEST',
        unitLabel: 'USD',
        amount: usdQty,
        rateDisplay: `${quotedAedRate.toFixed(2)} AED/USD (quầy ~${CONFIG.USD_SHOP_AED_PER_USD})`,
        totalDisplay: `${totalAed.toLocaleString('vi-VN')} AED`,
        actionSummary: `[BẢN THỬ] Nhận ${usdQty.toLocaleString('vi-VN')} USD → Trả ${totalAed.toLocaleString('vi-VN')} AED`,
        profitPct,
        txFeePct,
        estProfitVnd,
        estFeeVnd: 0,
        customerText:
          `🧪 [BẢN THỬ] BÁN ${usdQty.toLocaleString('vi-VN')} USD → AED\n\n` +
          `Tỷ giá quy đổi: ${quotedAedRate.toFixed(2)} AED/USD\n` +
          `👉 Tổng nhận về: ${totalAed.toLocaleString('vi-VN')} AED\n\n` +
          `⚠️ Báo giá thử nghiệm — tự động hủy sau 30 phút!`
      };
    }

    const baseVndPerUsd = CONFIG.USD_SHOP_AED_PER_USD * (rates.usdtToVndSell / rates.usdtToAedBuy);
    const calc = calcTwoLayerVndRate({
      baseVndRate: baseVndPerUsd,
      txFeePct,
      profitPct,
      side: 'CUSTOMER_SELL'
    });
    const totalVnd = Math.round(usdQty * calc.quotedRate);
    const estProfitVnd = Math.round(usdQty * calc.profitPerUnitVnd);
    const estFeeVnd = Math.round(usdQty * calc.feePerUnitVnd);

    return {
      flow: 'SELL_USD_TEST',
      mode: 'TEST',
      txTypeLabel: 'BAN_USD_TEST',
      unitLabel: 'USD',
      amount: usdQty,
      rateDisplay: `${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USD`,
      totalDisplay: `${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      actionSummary: `[BẢN THỬ] Nhận ${usdQty.toLocaleString('vi-VN')} USD → Trả ${totalVnd.toLocaleString('vi-VN')} VNĐ`,
      profitPct,
      txFeePct,
      estProfitVnd,
      estFeeVnd,
      customerText:
        `🧪 [BẢN THỬ] BÁN ${usdQty.toLocaleString('vi-VN')} USD → VNĐ\n\n` +
        `Tỷ giá quy đổi: ${calc.quotedRate.toLocaleString('vi-VN')} VNĐ/USD\n` +
        `👉 Tổng nhận về: ${totalVnd.toLocaleString('vi-VN')} VNĐ\n\n` +
        `⚠️ Báo giá thử nghiệm — tự động hủy sau 30 phút!`
    };
  }

  return null;
}

// ==========================================
// 5. PHÂN TÍCH LỆNH KHÁCH NHẮN TRÊN BOT CON
// ==========================================
function parseAmountToken(rawStr) {
  if (!rawStr) return null;
  const s = rawStr.toLowerCase().replace(/,/g, '.').trim();
  const trMatch = s.match(/^(\d+(?:\.\d+)?)\s*(tr|trieu|triệu)$/);
  if (trMatch) {
    return Number(trMatch[1]) * 1_000_00
