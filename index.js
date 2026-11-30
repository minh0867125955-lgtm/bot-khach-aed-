const TelegramBot = require('node-telegram-bot-api');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ==========================================
// 1. CẤU HÌNH HỆ THỐNG (V3.9)
// ==========================================
const CONFIG = {
  BOT_ME_TOKEN: process.env.BOT_ME_TOKEN || 'YOUR_BOT_ME_TOKEN',
  BOT_CON_TOKEN: process.env.BOT_CON_TOKEN || 'YOUR_BOT_CON_TOKEN',
  ADMIN_CHAT_ID: Number(process.env.ADMIN_CHAT_ID || 7466244815),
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

const botMe = new TelegramBot(CONFIG.BOT_ME_TOKEN, { polling: true });
const botCon = new TelegramBot(CONFIG.BOT_CON_TOKEN, { polling: true });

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

  // Lấy giá trung vị hoặc giá thứ 2-3 để tránh quảng cáo ảo/min quá thấp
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
    return Number(trMatch[1]) * 1_000_000;
  }
  const num = Number(s);
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function parseCustomerCommand(rawText) {
  const text = (rawText || '').toLowerCase().trim();
  const rates = await getMarketBaseRates();
  const approxVndPerAed = rates.usdtToVndBuy / rates.usdtToAedSell;

  // Chặn rõ luồng mua USD vì chỉ nhận bán USD
  if (/^(mua)\s+(usd|đô|do)\b/.test(text)) {
    return {
      unsupportedMessage:
        `ℹ️ Hiện bên mình chỉ nhận **BÁN USD** (khách đưa USD nhận AED hoặc VNĐ), không bán USD ra.\n` +
        `Ví dụ: \`ban usd 1000 aed\` hoặc \`ban usd 1000 vnd\`.`
    };
  }

  // Bán USD (bản thử): "ban usd 1000 aed" / "bán đô 500 vnd"
  const sellUsdMatch = text.match(/^(?:ban|bán)\s+(?:usd|đô|do)\s+([0-9.,]+)(?:\s+(aed|vnd|vnđ))?$/);
  if (sellUsdMatch) {
    const qty = parseAmountToken(sellUsdMatch[1]);
    if (!qty) return null;
    const targetCurrency = (sellUsdMatch[2] || 'aed').startsWith('vn') ? 'VND' : 'AED';
    return { flow: 'SELL_USD_TEST', amount: qty, targetCurrency };
  }

  // Mua USDT: "mua usdt 500", "mua usdt 2000 aed", "mua usdt 50tr"
  const buyUsdtMatch = text.match(/^mua\s+usdt\s+([0-9.,]+(?:tr|trieu|triệu)?)(?:\s+(aed|vnd|vnđ))?$/);
  if (buyUsdtMatch) {
    const rawNum = parseAmountToken(buyUsdtMatch[1]);
    if (!rawNum) return null;
    const unitHint = buyUsdtMatch[2] || '';

    if (unitHint.startsWith('aed')) {
      const usdtQty = rawNum / rates.usdtToAedBuy;
      return { flow: 'BUY_USDT', amount: usdtQty, targetCurrency: 'AED' };
    }
    if (rawNum >= 1_000_000 || unitHint.startsWith('vn')) {
      const usdtQty = rawNum / rates.usdtToVndBuy;
      return { flow: 'BUY_USDT', amount: usdtQty, targetCurrency: 'VND' };
    }
    return { flow: 'BUY_USDT', amount: rawNum, targetCurrency: 'VND' };
  }

  // Mua AED: "mua 1000" hoặc "mua 40tr"
  const buyAedMatch = text.match(/^mua\s+([0-9.,]+(?:tr|trieu|triệu)?)$/);
  if (buyAedMatch) {
    const parsed = parseAmountToken(buyAedMatch[1]);
    if (!parsed) return null;
    const aedAmount = parsed >= 1_000_000 ? (parsed / approxVndPerAed) : parsed;
    return { flow: 'BUY_AED', amount: aedAmount, targetCurrency: 'VND' };
  }

  // Bán AED: "ban 500" / "bán 5tr"
  const sellAedMatch = text.match(/^(?:ban|bán)\s+([0-9.,]+(?:tr|trieu|triệu)?)$/);
  if (sellAedMatch) {
    const parsed = parseAmountToken(sellAedMatch[1]);
    if (!parsed) return null;
    const sellRateApprox = rates.usdtToVndSell / rates.usdtToAedBuy;
    const aedAmount = parsed >= 1_000_000 ? (parsed / sellRateApprox) : parsed;
    return { flow: 'SELL_AED', amount: aedAmount, targetCurrency: 'VND' };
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

  let targetYear = nowParts.find(p => p.type === 'year')?.value || '2026';
  let targetMonth = nowParts.find(p => p.type === 'month')?.value || '11';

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
      const m = parts.find(p => p.type === 'month')?.value || '';
      const y = parts.find(p => p.type === 'year')?.value || '';
      txMonthKey = `${m}/${y}`;
    } else if (tx.date) {
      const parts = tx.date.split('/');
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
      `-----------------------------------\n`;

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
  if (!msg.text || msg.text.startsWith('/start')) return;
  trackUser(msg);

  const chatId = msg.chat.id;
  const customerName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || 'Khách';

  try {
    const parsed = await parseCustomerCommand(msg.text);
    if (parsed?.unsupportedMessage) {
      return botCon.sendMessage(chatId, parsed.unsupportedMessage, { parse_mode: 'Markdown' });
    }
    if (!parsed) {
      return botCon.sendMessage(
        chatId,
        `💡 Gõ lệnh báo giá nhanh:\n` +
        `• \`mua 1000\` hoặc \`mua 40tr\`\n` +
        `• \`bán 500\` hoặc \`bán 5tr\`\n` +
        `• \`mua usdt 500\` hoặc \`mua usdt 2000 aed\`\n` +
        `• \`ban usd 1000 aed\` (Bản thử)`,
        { parse_mode: 'Markdown' }
      );
    }

    const quote = await buildQuote(parsed);
    if (!quote) return;

    await sendQuoteToCustomer(chatId, quote, {
      id: msg.from.id,
      name: customerName,
      username: msg.from.username || ''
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
    `🌟 DỊCH VỤ QUY ĐỔI TIỀN TỆ (V3.9) 🌟\n\n` +
    `💡 Lệnh báo giá nhanh:\n` +
    `• mua 1000 hoặc mua 40tr (Mua AED)\n` +
    `• bán 500 hoặc bán 5tr (Bán AED)\n` +
    `• mua usdt 1000, mua usdt 50tr, mua usdt 2000 aed\n` +
    `• ban usd 1000 aed hoặc ban usd 1000 vnd (Bản thử)`,
    {
      reply_markup: {
        inline_keyboard: [
          [
            { text: '🟢 Mua 1.000 AED', callback_data: 'QUICK_BUY_AED_1000' },
            { text: '🔴 Bán 1.000 AED', callback_data: 'QUICK_SELL_AED_1000' }
          ],
          [
            { text: '🪙 Mua 1.000 USDT', callback_data: 'QUICK_BUY_USDT_1000' },
            { text: '🧪 Bán 1.000 USD (Thử)', callback_data: 'QUICK_SELL_USD_1000' }
          ],
          [
            { text: '💬 Tư Vấn WhatsApp', url: `https://wa.me/${CONFIG.WHATSAPP_NUMBER}` }
          ]
        ]
      }
    }
  );
});

botCon.on('callback_query', async (query) => {
  const data = query.data || '';
  const chatId = query.message?.chat?.id;
  const customerName = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ') || 'Khách';

  try {
    if (data === 'QUICK_BUY_AED_1000') {
      const q = await buildQuote({ flow: 'BUY_AED', amount: 1000, targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: query.from.id, name: customerName, username: query.from.username || '' });
      return botCon.answerCallbackQuery(query.id);
    }

    if (data === 'QUICK_SELL_AED_1000') {
      const q = await buildQuote({ flow: 'SELL_AED', amount: 1000, targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: query.from.id, name: customerName, username: query.from.username || '' });
      return botCon.answerCallbackQuery(query.id);
    }

    if (data === 'QUICK_BUY_USDT_1000') {
      const q = await buildQuote({ flow: 'BUY_USDT', amount: 1000, targetCurrency: 'VND' });
      await sendQuoteToCustomer(chatId, q, { id: query.from.id, name: customerName, username: query.from.username || '' });
      return botCon.answerCallbackQuery(query.id);
    }

    if (data === 'QUICK_SELL_USD_1000') {
      const q = await buildQuote({ flow: 'SELL_USD_TEST', amount: 1000, targetCurrency: 'AED' });
      await sendQuoteToCustomer(chatId, q, { id: query.from.id, name: customerName, username: query.from.username || '' });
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
        mode: quote.mode,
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

      const testBadge = quote.mode === 'TEST' ? '🧪 [BẢN THỬ USD] ' : '';
      const adminAlert =
        `${testBadge}🔔 ĐƠN MỚI [${txId}] (V3.9)\n` +
        `👤 Khách: ${quote.customer.name} (ID: ${quote.customer.id})\n` +
        `📌 ${quote.txTypeLabel} ${quote.amount.toLocaleString('vi-VN')} ${quote.unitLabel} (Giá: ${quote.rateDisplay} | Lãi: ${quote.profitPct.toFixed(2)}% | Phí: ${quote.txFeePct.toFixed(2)}%)\n` +
        `• ${quote.actionSummary}\n` +
        `• Lãi ước tính: +${Math.round(quote.estProfitVnd).toLocaleString('vi-VN')} VNĐ`;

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
  if (!msg.text) return;
  if (msg.chat.id !== CONFIG.ADMIN_CHAT_ID) return;

  const text = msg.text.trim().toLowerCase();

  if (text === '/start' || text === 'menu') {
    return botMe.sendMessage(
      msg.chat.id,
      `👑 BOT MẸ QUẢN LÝ (V3.9)\n` +
      `Admin ID: ${CONFIG.ADMIN_CHAT_ID}\n\n` +
      `• gia — Xem tỷ giá hiện tại\n` +
      `• thongke — Tổng số khách tương tác\n` +
      `• tongket — Tổng kết trong ngày\n` +
      `• tongketthang — Tổng kết lãi theo tháng (vd: tongketthang 11/2026)\n` +
      `• lichsu — Lịch sử 7 ngày chia theo từng ngày`
    );
  }

  if (text === 'gia') {
    const r = await getMarketBaseRates();
    const buyAedBase = Math.ceil((r.usdtToVndBuy / r.usdtToAedSell) / 10) * 10;
    const sellAedBase = Math.floor((r.usdtToVndSell / r.usdtToAedBuy) / 10) * 10;
    return botMe.sendMessage(
      msg.chat.id,
      `📈 TỶ GIÁ THAM CHIẾU (${r.source})\n` +
      `• Gốc khách mua AED: ~${buyAedBase.toLocaleString('vi-VN')} VNĐ/AED\n` +
      `• Gốc khách bán AED: ~${sellAedBase.toLocaleString('vi-VN')} VNĐ/AED\n` +
      `• USDT/VNĐ (Mua/Bán): ${r.usdtToVndBuy.toLocaleString('vi-VN')} / ${r.usdtToVndSell.toLocaleString('vi-VN')}\n` +
      `• USD quầy Dubai (Thử): ${CONFIG.USD_SHOP_AED_PER_USD} AED/USD`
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
      `• 💰 Lãi trong ngày: +${Math.round(dayProfit).toLocaleString('vi-VN')} VNĐ`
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
      `• 💰 Tổng lãi tháng: +${Math.round(m.totalProfit).toLocaleString('vi-VN')} VNĐ`;
    return botMe.sendMessage(msg.chat.id, msgMonth);
  }

  if (text === 'lichsu' || text === '/lichsu') {
    return handleAdminHistory(msg.chat.id);
  }
});

botMe.on('callback_query', async (query) => {
  if (query.message?.chat?.id !== CONFIG.ADMIN_CHAT_ID) return;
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

console.log('🚀 Bot V3.9 đang chạy (Bot Con + Bot Mẹ)...');
