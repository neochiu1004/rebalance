// ==========================================
// 共用交易核心：費用、持股、現金與交易紀錄
// ==========================================


// App 版本（與 sw.js CACHE_NAME 後綴同步維護，測試會比對兩邊一致）。
const APP_VERSION = 'v39';

// ---------- 新版提示 ----------
// SW 有新版 waiting 時顯示提示條；使用者點更新才 skipWaiting + reload，不自動打斷操作。
let updateBannerShownFor = '';
function showUpdateBanner(worker, version) {
    if (typeof document === 'undefined' || !worker) return;
    const label = version || '新版';
    if (updateBannerShownFor === label) return;
    try { if (sessionStorage.getItem('mce_update_dismissed') === label) return; } catch (e) {}
    updateBannerShownFor = label;
    let bar = document.getElementById('app-update-banner');
    if (!bar) {
        bar = document.createElement('div');
        bar.id = 'app-update-banner';
        bar.className = 'fixed top-3 left-1/2 -translate-x-1/2 z-[120] bg-slate-900 text-white text-sm font-bold rounded-full shadow-lg px-4 py-2.5 flex items-center gap-3';
        document.body.appendChild(bar);
    }
    bar.innerHTML = '';
    const btn = document.createElement('button');
    btn.textContent = `有新版 ${label}，點此更新`;
    btn.onclick = () => {
        let reloaded = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!reloaded) { reloaded = true; location.reload(); }
        });
        worker.postMessage({ type: 'SKIP_WAITING' });
    };
    const close = document.createElement('button');
    close.textContent = '✕';
    close.setAttribute('aria-label', '關閉更新提示');
    close.onclick = () => {
        try { sessionStorage.setItem('mce_update_dismissed', label); } catch (e) {}
        bar.remove();
    };
    bar.appendChild(btn);
    bar.appendChild(close);
}
function watchServiceWorkerUpdates(registration) {
    if (!registration) return;
    const promptIfWaiting = () => {
        const worker = registration.waiting;
        if (!worker || !navigator.serviceWorker.controller) return;
        // 向 waiting 的 SW 問版號再顯示；問不到就顯示通用文字。
        let answered = false;
        const onMsg = (event) => {
            if (event.data && event.data.type === 'SW_VERSION') {
                answered = true;
                navigator.serviceWorker.removeEventListener('message', onMsg);
                showUpdateBanner(worker, event.data.version);
            }
        };
        navigator.serviceWorker.addEventListener('message', onMsg);
        worker.postMessage({ type: 'GET_VERSION' });
        setTimeout(() => { if (!answered) showUpdateBanner(worker, ''); }, 800);
    };
    registration.addEventListener('updatefound', () => {
        const installing = registration.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
            if (installing.state === 'installed') promptIfWaiting();
        });
    });
    promptIfWaiting();
    const check = () => registration.update().catch(() => {});
    setInterval(check, 60 * 60 * 1000);
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    }
}
function initVersionCheck() {
    const el = typeof document !== 'undefined' && document.getElementById('app-version');
    if (el) el.textContent = `目前版本 ${APP_VERSION}`;
    if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
    navigator.serviceWorker.register('sw.js')
        .then(watchServiceWorkerUpdates)
        .catch(() => {});
}

// 本地日期字串（YYYY-MM-DD）。不可用 toISOString()：那是 UTC 日期，
// 台灣時間凌晨 00:00–08:00 會得到昨天的日期，交易與抓取日期都會錯位一天。
function localDateStr(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 記錄一筆非交易現金進出（入金／出金／手動調整現金）。
// 每日盈虧計算會把這類現金流排除，避免把入金誤算成獲利、出金誤算成虧損。
function recordCashFlow(amount, date = localDateStr(), note = '現金調整', type = 'manual') {
    const value = roundMoney(amount);
    if (!value || typeof state === 'undefined') return null;
    if (!Array.isArray(state.cashFlows)) state.cashFlows = [];
    const flow = {
        id: Date.now().toString() + Math.floor(Math.random() * 1000).toString(),
        amount: value,
        date: date || localDateStr(),
        note,
        type: CASH_FLOW_TYPES.includes(type) ? type : 'manual'
    };
    state.cashFlows.push(flow);
    return flow;
}

// 登錄一筆現金股利：入帳到交割戶現金並留下股利紀錄（不影響持股與成本）。
// 股利屬投資收益，不記錄為外部現金流，每日盈虧會在入帳日認列。
function applyDividend({ stock, amount, date, note = '' }) {
    const value = Math.round(Number(amount) || 0);
    if (!stock || value <= 0) throw new Error('股利金額無效');
    if (typeof state === 'undefined') throw new Error('狀態未初始化');
    if (!Array.isArray(state.dividends)) state.dividends = [];
    const record = {
        id: Date.now().toString() + Math.floor(Math.random() * 1000).toString(),
        symbol: stock.symbol || '',
        name: stock.name || stock.symbol || '',
        amount: value,
        date: date || localDateStr(),
        note
    };
    state.dividends.push(record);
    state.cash = (Number(state.cash) || 0) + value;
    return record;
}

function sumDividends(symbol = null) {
    if (typeof state === 'undefined' || !Array.isArray(state.dividends)) return 0;
    return state.dividends
        .filter(d => symbol === null || (d.symbol || '') === symbol)
        .reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
}

function sumRealizedPnl() {
    if (typeof state === 'undefined' || !Array.isArray(state.stocks)) return 0;
    return state.stocks.reduce((sum, s) => sum + (Number(s.realizedPnl) || 0), 0);
}

function isETF(symbol = '', name = '') {
    const normalizedSymbol = String(symbol).toUpperCase();
    const normalizedName = String(name);
    return normalizedSymbol.startsWith('00') ||
        normalizedName.includes('ETF') ||
        normalizedSymbol.endsWith('L') ||
        normalizedSymbol.endsWith('D');
}

function calculateBrokerageFee(amount) {
    const tradeAmount = Number(amount) || 0;
    if (tradeAmount <= 0) return 0;
    // 0.1425% × 28 折後，最後以元為單位無條件捨去，最低 1 元。
    return Math.max(1, Math.floor(tradeAmount * 0.001425 * 0.28));
}

function calculateTradingCost({ type, price, shares, stock = {}, feeOverride = null }) {
    const amount = Number(price) * Number(shares);
    if (!Number.isFinite(amount) || amount < 0) throw new Error('交易金額無效');

    const automaticFee = calculateBrokerageFee(amount);
    const fee = feeOverride === null || feeOverride === undefined
        ? automaticFee
        : Math.max(0, Math.round(Number(feeOverride) || 0));
    const tax = type === 'sell'
        ? Math.round(amount * (isETF(stock.symbol, stock.name) ? 0.001 : 0.003))
        : 0;
    // 淨收付到元（價金 .5 時四捨五入）；匯入時若券商 netAmount 不同，匯入流程會以來源值回調。
    const netAmount = roundMoney(type === 'buy' ? amount + fee : amount - fee - tax);

    return { amount, fee, tax, netAmount };
}

// 顯示用成本：買入實付成本，加上以現價賣出時預估的手續費與交易稅。
// 不改寫 stock.paidCost，避免每次報價更新都把預估賣出費用重複累加。
function calculateAllInCost(stock = {}, currentPrice = null) {
    const shares = Number(stock.shares) || 0;
    // 邊界防護：庫存為 0 時強制所有成本與均價歸零，避免殘留歷史付費
    if (shares <= 0) {
        return {
            buyCost: 0,
            sellFee: 0,
            sellTax: 0,
            totalCost: 0,
            averageCost: 0
        };
    }

    const buyPrice = Number(stock.costPrice) || Number(stock.price) || 0;
    const buyAmount = shares * buyPrice;
    const fallbackBuyCost = buyAmount > 0
        ? buyAmount + calculateBrokerageFee(buyAmount)
        : 0;
    const buyCost = Number.isFinite(Number(stock.paidCost))
        ? Number(stock.paidCost)
        : fallbackBuyCost;
    return {
        buyCost,
        // 未實現盈虧只用買入成本基礎計算；賣出費用只在已實現交易發生時認列。
        sellFee: 0,
        sellTax: 0,
        totalCost: buyCost,
        averageCost: buyCost / shares
    };
}

function applyTransaction({
    stock,
    type,
    price,
    shares,
    feeOverride = null,
    date,
    note = '',
    syncCash = true,
    isImported = false,
    id = Date.now().toString()
}) {
    if (!stock || !['buy', 'sell'].includes(type)) throw new Error('交易資料無效');
    if (!Number.isFinite(Number(price)) || Number(price) <= 0 || !Number.isInteger(Number(shares)) || Number(shares) <= 0) {
        throw new Error('請輸入有效的單價與股數');
    }

    const quantity = Number(shares);
    let realizedPnl = null;
    const cost = calculateTradingCost({ type, price, shares: quantity, stock, feeOverride });
    if (type === 'sell' && quantity > (Number(stock.shares) || 0)) {
        throw new Error('賣出股數不可大於現有持股');
    }
    if (type === 'buy' && syncCash && cost.netAmount > (Number(state.cash) || 0)) {
        throw new Error('現金不足，無法完成買進');
    }

    if (type === 'buy') {
        const previousShares = Number(stock.shares) || 0;
        const previousCost = Number.isFinite(Number(stock.paidCost))
            ? Number(stock.paidCost)
            : (Number(stock.costPrice) || Number(stock.price) || 0) * previousShares;
        stock.shares = previousShares + quantity;
        stock.paidCost = previousCost + cost.netAmount;
        stock.costPrice = stock.shares > 0 ? stock.paidCost / stock.shares : 0;
    } else {
        const previousShares = Number(stock.shares) || 0;
        const previousCost = Number.isFinite(Number(stock.paidCost))
            ? Number(stock.paidCost)
            : (Number(stock.costPrice) || Number(stock.price) || 0) * previousShares;
        const averageBuyCost = previousShares > 0 ? previousCost / previousShares : 0;
        stock.shares = previousShares - quantity;
        // 賣出只移除售出股數對應的歷史買入成本，避免剩餘持股仍帶著已賣出的成本。
        stock.paidCost = Math.max(0, previousCost - averageBuyCost * quantity);
        if (stock.shares === 0) stock.costPrice = 0;
        // 已實現損益：賣出淨收入（扣手續費與交易稅）減去售出股數的平均買入成本。
        realizedPnl = cost.netAmount - averageBuyCost * quantity;
        stock.realizedPnl = (Number(stock.realizedPnl) || 0) + realizedPnl;
    }

    if (syncCash) state.cash = (Number(state.cash) || 0) + (type === 'buy' ? -cost.netAmount : cost.netAmount);
    if (!stock.transactions) stock.transactions = [];
    const transaction = {
        id,
        type,
        price: Number(price),
        shares: quantity,
        fee: cost.fee,
        tax: cost.tax,
        netAmount: cost.netAmount,
        date: date || localDateStr(),
        note,
        isImported,
        // 匯入歷史成交時通常不重建目前現金；刪除時依此欄位決定是否回滾現金。
        cashSynced: syncCash,
        realizedPnl
    };
    stock.transactions.unshift(transaction);
    return { ...cost, transaction };
}

function movingAverage(values, period) {
    if (!Array.isArray(values) || values.length < period) return null;
    const window = values.slice(-period).map(Number);
    if (window.some(value => !Number.isFinite(value))) return null;
    return window.reduce((sum, value) => sum + value, 0) / period;
}

function calculateTrendSignal(historyData = []) {
    const prices = historyData.map(item => Number(item.c)).filter(Number.isFinite);
    const current = prices.at(-1) || null;
    const ma20 = movingAverage(prices, 20);
    const ma60 = movingAverage(prices, 60);
    let signal = '資料不足';
    if (current !== null && ma20 !== null && ma60 !== null) {
        signal = current >= ma20 && ma20 >= ma60
            ? '多頭'
            : current < ma20 && ma20 < ma60
                ? '空頭'
                : '中性';
    }
    return { current, ma20, ma60, signal };
}

// 依歷史交易明細重推單檔持股股數、付出成本與均價（含除零防呆與精度防護）
function recalculateStockFromTransactions(stock) {
    if (!stock) return;
    const transactions = Array.isArray(stock.transactions) ? [...stock.transactions] : [];
    // 依日期升冪重演帳本
    transactions.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));

    let currentShares = 0;
    let currentPaidCost = 0;
    let currentRealizedPnl = 0;

    transactions.forEach(t => {
        const type = (t.type === 'buy' || t.type === '買進') ? 'buy' : 'sell';
        const shares = Math.max(0, parseInt(t.shares, 10) || 0);
        const price = Math.max(0, parseFloat(t.price) || 0);
        const calculatedCost = calculateTradingCost({
            type,
            price,
            shares,
            stock,
            feeOverride: Number.isFinite(Number(t.fee)) ? Number(t.fee) : null
        });
        const cost = Number.isFinite(Number(t.netAmount))
            ? { ...calculatedCost, netAmount: Number(t.netAmount), tax: Number.isFinite(Number(t.tax)) ? Number(t.tax) : calculatedCost.tax }
            : calculatedCost;

        if (type === 'buy') {
            currentShares += shares;
            currentPaidCost += cost.netAmount;
        } else {
            const avgBuyCost = currentShares > 0 ? currentPaidCost / currentShares : 0;
            currentRealizedPnl += cost.netAmount - avgBuyCost * shares;
            currentShares = Math.max(0, currentShares - shares);
            currentPaidCost = Math.max(0, currentPaidCost - (avgBuyCost * shares));
        }
    });

    stock.shares = currentShares;
    stock.paidCost = Math.round(currentPaidCost);
    stock.costPrice = currentShares > 0 ? (currentPaidCost / currentShares) : 0;
    stock.realizedPnl = Math.round(currentRealizedPnl);
}

// ---------- 共用交易彙整／刪除（trade.js 與 transactions.js 統一走這裡） ----------
// 彙整全部持股的交易紀錄，附股票名稱與持股索引，依日期新→舊排序。
function collectAllTransactions(stocks) {
    const all = [];
    (stocks || []).forEach((s, sIdx) => {
        (Array.isArray(s.transactions) ? s.transactions : []).forEach(tx => {
            all.push({ ...tx, stockName: s.name || s.symbol, stockSymbol: s.symbol || '', sIdx });
        });
    });
    return all.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}

// 刪除單筆交易並回滾現金、以交易簿重算持股成本與已實現損益。
// 成功回傳被刪除的交易，找不到回傳 null。UI 刷新由呼叫端各自負責。
function deleteTransactionWithRollback(stock, transId) {
    if (!stock || !Array.isArray(stock.transactions)) return null;
    const targetIndex = stock.transactions.findIndex(t => t.id === transId);
    if (targetIndex === -1) return null;
    const targetTrans = stock.transactions[targetIndex];
    const type = (targetTrans.type === 'buy' || targetTrans.type === '買進') ? 'buy' : 'sell';
    const calculatedCost = calculateTradingCost({
        type,
        price: Math.max(0, parseFloat(targetTrans.price) || 0),
        shares: Math.max(0, parseInt(targetTrans.shares, 10) || 0),
        stock,
        feeOverride: Number.isFinite(Number(targetTrans.fee)) ? Number(targetTrans.fee) : null
    });
    const cost = Number.isFinite(Number(targetTrans.netAmount))
        ? { ...calculatedCost, netAmount: Number(targetTrans.netAmount) }
        : calculatedCost;
    const isImportedTransaction = targetTrans.cashSynced === false
        || targetTrans.isImported === true
        || String(targetTrans.id || '').startsWith('csv_');
    if (typeof state !== 'undefined' && !isImportedTransaction) {
        if (type === 'buy') state.cash = (Number(state.cash) || 0) + cost.netAmount;
        else state.cash = Math.max(0, (Number(state.cash) || 0) - cost.netAmount);
    }
    stock.transactions.splice(targetIndex, 1);
    recalculateStockFromTransactions(stock);
    return targetTrans;
}

// ---------- XIRR（資金加權年化報酬） ----------
// flows: [{date, amount}]，amount > 0 代表投資人投入組合（入金），< 0 代表取出（出金）。
// 以二分法求使 NPV = 0 的年化利率；資料不足或無解時回傳 null。
function computeXirr(flows, terminalValue, terminalDate) {
    if (!Array.isArray(flows) || flows.length === 0) return null;
    const end = terminalDate || localDateStr();
    const events = flows
        .filter(f => f && f.date && Number.isFinite(Number(f.amount)) && Number(f.amount) !== 0)
        .map(f => ({ date: String(f.date), amount: -Number(f.amount) }))
        .sort((a, b) => a.date.localeCompare(b.date));
    if (!events.length || !(Number(terminalValue) > 0)) return null;
    events.push({ date: end, amount: Number(terminalValue) });
    const t0 = new Date(events[0].date + 'T00:00:00').getTime();
    if (!Number.isFinite(t0)) return null;
    const years = (d) => (new Date(d + 'T00:00:00').getTime() - t0) / (365 * 24 * 3600 * 1000);
    if (years(end) <= 0.01) return null;
    const npv = (rate) => events.reduce((sum, e) => sum + e.amount / Math.pow(1 + rate, years(e.date)), 0);
    let lo = -0.9999, hi = 10;
    let flo = npv(lo), fhi = npv(hi);
    if (!Number.isFinite(flo) || !Number.isFinite(fhi) || flo * fhi > 0) return null;
    for (let i = 0; i < 100; i++) {
        const mid = (lo + hi) / 2;
        const fm = npv(mid);
        if (Math.abs(fm) < 0.01) return mid;
        if (flo * fm < 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
    }
    return (lo + hi) / 2;
}

// 折疊展開時重算圖表尺寸（canvas 在 details 收起時寬度為 0）
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('toggle', (e) => {
        if (!e.target || e.target.tagName !== 'DETAILS' || !e.target.open) return;
        requestAnimationFrame(() => {
            [typeof assetChart !== 'undefined' ? assetChart : null,
             typeof dailyPnlChart !== 'undefined' ? dailyPnlChart : null,
             typeof benchChart !== 'undefined' ? benchChart : null].forEach(c => {
                if (c && typeof c.resize === 'function') c.resize();
            });
        });
    }, true);
}
