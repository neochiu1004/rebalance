// ==========================================
// MCE 模組化 - state.js (核心狀態與資料持久化)
// 版本: v14.0 (Modular Build)
// ==========================================

function readStoredJson(key, fallback) {
    try {
        const value = JSON.parse(localStorage.getItem(key));
        return value ?? fallback;
    } catch (error) {
        console.warn(`無法讀取 ${key}，將使用預設值`, error);
        return fallback;
    }
}

// 所有由使用者、CSV 或備份檔帶入的文字，在插入 innerHTML 前都必須先經過跳脫。
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// 金額一律四捨五入到元入帳，避免 1.3499999 之類浮點尾數累積進現金與備份。
// 例外：匯入成交的 netAmount 以券商來源值為準（.5 依券商捨去值），不在此改寫。
function roundMoney(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : 0;
}

const CASH_FLOW_TYPES = ['deposit', 'withdraw', 'dividend', 'manual'];
const CASH_FLOW_TYPE_LABELS = { deposit: '入金', withdraw: '出金', dividend: '配息', manual: '手動調整' };

// 正規化一筆現金流：金額到元、type 合法化（舊資料無 type → manual）。
function normalizeCashFlow(flow) {
    if (!flow || typeof flow !== 'object') return null;
    return {
        ...flow,
        amount: roundMoney(flow.amount),
        type: CASH_FLOW_TYPES.includes(flow.type) ? flow.type : 'manual'
    };
}
function normalizeCashFlows(flows) {
    return (Array.isArray(flows) ? flows : []).map(normalizeCashFlow).filter(Boolean);
}


// 歷史價格污染偵測：分割校正重複套用會把價格除到 e-36 級趨近 0。
// 任一 OHLC 非有限或 <0.01 的列視為污染列，載入/匯入/合併時清除待重抓。
function isPollutedHistoryRow(row) {
    if (!row || typeof row !== 'object') return true;
    return ['o', 'h', 'l', 'c'].some(k => {
        const v = Number(row[k]);
        return !Number.isFinite(v) || v < 0.01;
    });
}
function sanitizeHistoryRows(rows) {
    return (Array.isArray(rows) ? rows : []).filter(row => row && row.d && !isPollutedHistoryRow(row));
}
// 清除單檔的污染歷史與低點：lowPrice 異常 → 歸 null 並清 historyFetchedDate，下次抓取會重抓。
function sanitizeStockHistory(stock) {
    if (!stock || typeof stock !== 'object') return stock;
    if (Array.isArray(stock.historyData)) {
        const cleaned = sanitizeHistoryRows(stock.historyData);
        if (cleaned.length !== stock.historyData.length) {
            stock.historyData = cleaned;
            stock.historyFetchedDate = null;
        }
    }
    if (stock.lowPrice !== null && stock.lowPrice !== undefined && !(Number(stock.lowPrice) >= 0.01)) {
        stock.lowPrice = null;
        stock.lowDate = null;
        stock.historyFetchedDate = null;
    }
    return stock;
}

const storedStocks = readStoredJson('mce_stocks', []);
const storedWatchStocks = readStoredJson('mce_watch_stocks', []);
const storedCashFlows = readStoredJson('mce_cash_flows', []);
const storedDividends = readStoredJson('mce_dividends', []);


const state = {
    cash: Number.isFinite(parseFloat(localStorage.getItem('mce_cash'))) ? roundMoney(parseFloat(localStorage.getItem('mce_cash'))) : 0,
    targetStockRatio: Number.isFinite(parseFloat(localStorage.getItem('mce_target_stock'))) ? parseFloat(localStorage.getItem('mce_target_stock')) : 50,
    deviation: Number.isFinite(parseFloat(localStorage.getItem('mce_deviation'))) ? parseFloat(localStorage.getItem('mce_deviation')) : 3,
    cashFlowFirst: localStorage.getItem('mce_cash_flow_first') !== 'false',
    stocks: (Array.isArray(storedStocks) ? storedStocks : []).map(sanitizeStockHistory),
    watchStocks: (Array.isArray(storedWatchStocks) ? storedWatchStocks : []).map(sanitizeStockHistory),
    cashFlows: normalizeCashFlows(storedCashFlows),
    dividends: Array.isArray(storedDividends) ? storedDividends : [],
    gistToken: localStorage.getItem('mce_gist_token') || '',
    gistId: localStorage.getItem('mce_gist_id') || '',
    gistAutoSync: localStorage.getItem('mce_gist_auto_sync') === '1',
    gistAutoUpload: localStorage.getItem('mce_gist_auto_upload') === '1',
    gistAutoImportPending: localStorage.getItem('mce_gist_auto_import_pending') !== '0',
    gistDailyBackup: localStorage.getItem('mce_gist_daily_backup') !== '0',
    gistLastSyncAt: localStorage.getItem('mce_gist_last_sync_at') || '',
    apiKey: localStorage.getItem('mce_apikey') || '',
    geminiApiKey: localStorage.getItem('mce_gemini_apikey') || '',
    finmindToken: localStorage.getItem('mce_finmind_token') || '',
    rebalanceMode: localStorage.getItem('mce_rebalance_mode') || 'global',
    topUpWatch: readStoredJson('mce_topup_watch', {}) || {}
};

let storageSaveWarned = false;
function safeSetItem(key, value) {
    try {
        localStorage.setItem(key, value);
        return true;
    } catch (error) {
        console.warn(`儲存 ${key} 失敗（可能已超過儲存上限）`, error);
        if (!storageSaveWarned) {
            storageSaveWarned = true;
            if (typeof showToast === 'function') showToast('儲存空間不足，部分資料（歷史價格）可能未保存，請先匯出備份');
        }
        return false;
    }
}

// 存檔用的持股副本：歷史價格只保留最近 320 筆，避免 localStorage 無上限膨脹（記憶體中的完整資料不受影響）。
function slimStocksForSave(stocks) {
    if (!Array.isArray(stocks)) return stocks;
    return stocks.map(s => {
        if (!s || !Array.isArray(s.historyData) || s.historyData.length <= 320) return s;
        const sorted = [...s.historyData].sort((a, b) => String((a && a.d) || '').localeCompare(String((b && b.d) || '')));
        return { ...s, historyData: sorted.slice(-320) };
    });
}

function saveState() {
    safeSetItem('mce_cash', state.cash);
    safeSetItem('mce_target_stock', state.targetStockRatio);
    safeSetItem('mce_deviation', state.deviation);
    safeSetItem('mce_cash_flow_first', state.cashFlowFirst);
    safeSetItem('mce_rebalance_mode', state.rebalanceMode);
    safeSetItem('mce_topup_watch', JSON.stringify(state.topUpWatch || {}));
    safeSetItem('mce_apikey', state.apiKey);
    safeSetItem('mce_gemini_apikey', state.geminiApiKey);
    safeSetItem('mce_finmind_token', state.finmindToken);
    safeSetItem('mce_stocks', JSON.stringify(slimStocksForSave(state.stocks)));
    safeSetItem('mce_watch_stocks', JSON.stringify(slimStocksForSave(state.watchStocks)));
    safeSetItem('mce_cash_flows', JSON.stringify(state.cashFlows || []));
    safeSetItem('mce_dividends', JSON.stringify(state.dividends || []));
    // 防呆：記憶體 token/id 為空但本機已存有值時不覆寫（避免還原/競態把已輸入的 token 洗掉；
    // 使用者主動清除走設定頁清除流程，先清 localStorage 再存）。
    if (state.gistToken) safeSetItem('mce_gist_token', state.gistToken);
    if (state.gistId) safeSetItem('mce_gist_id', state.gistId);
    safeSetItem('mce_gist_auto_sync', state.gistAutoSync ? '1' : '0');
    safeSetItem('mce_gist_auto_upload', state.gistAutoUpload ? '1' : '0');
    safeSetItem('mce_gist_auto_import_pending', state.gistAutoImportPending === false ? '0' : '1');
    safeSetItem('mce_gist_daily_backup', state.gistDailyBackup === false ? '0' : '1');
    safeSetItem('mce_gist_last_sync_at', state.gistLastSyncAt || '');
    safeSetItem('mce_local_modified_at', String(Date.now()));
    if (typeof scheduleGistAutoUpload === 'function') scheduleGistAutoUpload();
}

// 輔助函式：判斷是否為 ETF 或槓桿型 (預設自動納入均分)
function isETFOrLeveraged(symbol, name) {
    const s = (symbol || '').toUpperCase();
    const n = name || '';
    return s.endsWith('L') || s.endsWith('D') || s.startsWith('00') || n.includes('正2') || n.includes('反1') || n.includes('ETF');
}

// 備份序列化：預設排除 historyData（可重抓、佔備份大半）；includeHistory 時保留完整歷史。
// 匯出、Gist 同步、本機快照共用此函數，瘦身一併生效；還原時 processImport 會補空陣列並觸發重抓。
function stripHistoryForBackup(stocks) {
    return (Array.isArray(stocks) ? stocks : []).map(s => {
        if (!s || typeof s !== 'object') return s;
        const { historyData, ...rest } = s;
        return { ...rest, historyFetchedDate: null };
    });
}
function buildBackupData(options = {}) {
    const includeHistory = options && options.includeHistory === true;
    return {
        version: "14.0",
        exportAt: new Date().toISOString(),
        cash: roundMoney(state.cash),
        targetStockRatio: state.targetStockRatio,
        deviation: state.deviation,
        cashFlowFirst: state.cashFlowFirst,
        rebalanceMode: state.rebalanceMode,
        topUpWatch: state.topUpWatch || {},
        cashFlows: normalizeCashFlows(state.cashFlows),
        dividends: state.dividends || [],
        stocks: includeHistory ? state.stocks : stripHistoryForBackup(state.stocks),
        watchStocks: includeHistory ? (state.watchStocks || []) : stripHistoryForBackup(state.watchStocks)
    };
}


// ---------- 備份驗證（匯入與雲端還原共用，擋下壞檔覆蓋好資料） ----------
function validateBackupData(data) {
    const errors = [];
    if (!data || typeof data !== 'object') errors.push('備份不是物件');
    else {
        if (!Array.isArray(data.stocks)) errors.push('stocks 必須是陣列');
        if (typeof data.cash !== 'number' || !Number.isFinite(data.cash)) errors.push('cash 必須是有限數字');
        if (Array.isArray(data.stocks)) {
            if (data.stocks.length > 500) errors.push('持股筆數異常（>500）');
            data.stocks.forEach((s, i) => {
                if (!s || typeof s !== 'object') { errors.push(`stocks[${i}] 不是物件`); return; }
                if (typeof s.symbol !== 'string' || !s.symbol || s.symbol.length > 16) errors.push(`stocks[${i}] 代號無效`);
                if (s.shares !== undefined && (!Number.isFinite(Number(s.shares)) || Number(s.shares) < 0)) errors.push(`stocks[${i}] 股數無效`);
                if (s.transactions !== undefined && !Array.isArray(s.transactions)) errors.push(`stocks[${i}] 交易紀錄格式錯誤`);
                if (Array.isArray(s.transactions) && s.transactions.length > 5000) errors.push(`stocks[${i}] 交易紀錄筆數異常`);
                if (Array.isArray(s.transactions)) s.transactions.forEach((t, j) => {
                    if (!t || typeof t !== 'object') { errors.push(`stocks[${i}] 交易紀錄[${j}] 不是物件`); return; }
                    // 交易 id 會被插入 inline onclick 字串、date 會被插入 innerHTML：限制格式，擋下引號/標籤注入
                    if (t.id !== undefined && (typeof t.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(t.id))) errors.push(`stocks[${i}] 交易紀錄[${j}] id 無效`);
                    if (t.date !== undefined && (typeof t.date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(t.date))) errors.push(`stocks[${i}] 交易紀錄[${j}] 日期無效`);
                    ['price', 'shares', 'fee', 'tax', 'netAmount'].forEach(k => {
                        if (t[k] !== undefined && !Number.isFinite(Number(t[k]))) errors.push(`stocks[${i}] 交易紀錄[${j}] ${k} 無效`);
                    });
                    if (t.shares !== undefined && Number(t.shares) < 0) errors.push(`stocks[${i}] 交易紀錄[${j}] 股數無效`);
                });
            });
        }
        if (data.cashFlows !== undefined && !Array.isArray(data.cashFlows)) errors.push('cashFlows 格式錯誤');
        if (data.dividends !== undefined && !Array.isArray(data.dividends)) errors.push('dividends 格式錯誤');
        if (Array.isArray(data.dividends)) data.dividends.forEach((d, i) => {
            if (!d || typeof d !== 'object') { errors.push(`dividends[${i}] 不是物件`); return; }
            if (d.id !== undefined && (typeof d.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(d.id))) errors.push(`dividends[${i}] id 無效`);
            if (d.amount !== undefined && !Number.isFinite(Number(d.amount))) errors.push(`dividends[${i}] 金額無效`);
        });
    }
    return { ok: errors.length === 0, errors };
}

// ---------- 本機自動備份快照（每日首次開啟自動一份、覆蓋匯入前、或手動建立） ----------
// 保留策略：每日自動快照最近 7 份、匯入前快照最近 3 份、手動快照不刪。
function taipeiDateStr(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
// 顯示用：ISO（UTC）轉 Asia/Taipei「YYYY-MM-DD HH:mm」；儲存格式不變，只改顯示層。
function formatTaipeiDateTime(iso) {
    const d = new Date(iso);
    if (!iso || isNaN(d.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
    const p = {}; parts.forEach(x => { p[x.type] = x.value; });
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
function listLocalSnapshots() {
    return readStoredJson('mce_snapshots', []);
}
function pruneSnapshots(snapshots) {
    const caps = { 'auto-daily': 7, 'before-import': 3 };
    const seen = {};
    return snapshots.filter(snap => {
        const cap = caps[snap && snap.reason];
        if (!cap) return true; // manual 等其他快照不刪
        seen[snap.reason] = (seen[snap.reason] || 0) + 1;
        return seen[snap.reason] <= cap;
    });
}
function createLocalSnapshot(reason = 'manual', now = new Date()) {
    try {
        const snapshots = listLocalSnapshots();
        snapshots.unshift({ at: now.toISOString(), date: taipeiDateStr(now), reason, data: buildBackupData() });
        safeSetItem('mce_snapshots', JSON.stringify(pruneSnapshots(snapshots)));
        return true;
    } catch (error) {
        console.warn('建立本機快照失敗', error);
        return false;
    }
}
// 每日第一次開啟 app 時自動備份：以 Asia/Taipei 日期判定，同日已有自動快照就不重複建。
function ensureDailySnapshot(now = new Date()) {
    const today = taipeiDateStr(now);
    const exists = listLocalSnapshots().some(snap => snap && snap.reason === 'auto-daily' &&
        (snap.date === today || (!snap.date && snap.at && taipeiDateStr(new Date(snap.at)) === today)));
    if (exists) return false;
    return createLocalSnapshot('auto-daily', now);
}
function restoreLocalSnapshot(index) {
    const snapshots = listLocalSnapshots();
    const snap = snapshots[index];
    if (!snap || !snap.data) return false;
    const check = validateBackupData(snap.data);
    if (!check.ok) return false;
    processImport(snap.data);
    return true;
}

function exportBackup(includeHistory = false) {
    const data = buildBackupData({ includeHistory });
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const dateStr = localDateStr();
    a.download = `rebalance_backup_${dateStr}${includeHistory ? '_full' : ''}.json`;
    a.click();
    URL.revokeObjectURL(url);
    if (typeof showToast === 'function') showToast('備份檔已開始下載');
}

function importBackup(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    
    reader.onload = (event) => {
        try {
            const data = JSON.parse(event.target.result);
            if (!Array.isArray(data.stocks) || typeof data.cash !== 'number' || !Number.isFinite(data.cash)) {
                throw new Error("格式不符");
            }
            
            // 安全防護：確認 UI 模組已載入
            if (typeof showConfirm === 'function') {
                showConfirm("確定要完全覆蓋當前所有資料嗎？\n此操作無法復原。", () => processImport(data));
            } else {
                if (confirm("確定要完全覆蓋當前所有資料嗎？\n此操作無法復原。")) processImport(data);
            }
            
        } catch (err) {
            if (typeof showToast === 'function') showToast('備份檔格式不符，請確認檔案內容');
        }
        e.target.value = ''; 
    };
    reader.readAsText(file);
}

function processImport(data) {
    const validation = validateBackupData(data);
    if (!validation.ok) {
        console.warn('匯入驗證失敗', validation.errors);
        if (typeof showToast === 'function') showToast('資料格式不符，已取消還原：' + validation.errors[0]);
        return;
    }
    createLocalSnapshot('before-import');
    state.cash = roundMoney(data.cash || 0);
    state.targetStockRatio = data.targetStockRatio !== undefined ? data.targetStockRatio : 50;
    state.deviation = data.deviation !== undefined ? data.deviation : 3;
    state.topUpWatch = (data.topUpWatch && typeof data.topUpWatch === 'object') ? data.topUpWatch : {};
    state.cashFlowFirst = data.cashFlowFirst !== undefined ? data.cashFlowFirst : true;
    state.rebalanceMode = data.rebalanceMode || 'global';
    state.watchStocks = (Array.isArray(data.watchStocks) ? data.watchStocks : []).map(s => sanitizeStockHistory({
        ...s,
        historyData: Array.isArray(s && s.historyData) ? s.historyData : [],
        historyFetchedDate: (s && Array.isArray(s.historyData) && s.historyData.length) ? (s.historyFetchedDate || null) : null
    }));
    state.cashFlows = normalizeCashFlows(data.cashFlows);
    state.dividends = Array.isArray(data.dividends) ? data.dividends : [];
    // API 金鑰不再由備份檔匯入，避免把金鑰散播到下載檔或第三方備份。
    
    state.stocks = data.stocks.map(s => {
        const item = {
            ...s,
            beta: s.beta !== undefined ? s.beta : 1,
            targetWeight: s.targetWeight !== undefined ? s.targetWeight : (isETFOrLeveraged(s.symbol, s.name) ? 1 : 0),
            isLocked: s.isLocked !== undefined ? s.isLocked : (s.targetWeight === 0),
            highPrice: s.highPrice !== undefined ? s.highPrice : null,
            highDate: s.highDate !== undefined ? s.highDate : null,
            lowPrice: s.lowPrice !== undefined ? s.lowPrice : null,
            lowDate: s.lowDate !== undefined ? s.lowDate : null,
            waterLevelSource: s.waterLevelSource || 'finmind',
            lastFetchedAt: Number.isFinite(s.lastFetchedAt) ? s.lastFetchedAt : null,
            historyData: Array.isArray(s.historyData) ? s.historyData : [],
            historyFetchedDate: (Array.isArray(s.historyData) && s.historyData.length) ? (s.historyFetchedDate || null) : null,
            realizedPnl: Number.isFinite(Number(s.realizedPnl)) ? Number(s.realizedPnl) : 0,
            transactions: s.transactions || [] // 確保新版交易簿相容並保留
        };

        // 資料驅動重算：若有交易紀錄，以交易明細推導真實持股與成本
        if (Array.isArray(item.transactions) && item.transactions.length > 0 && typeof recalculateStockFromTransactions === 'function') {
            recalculateStockFromTransactions(item);
        }
        return sanitizeStockHistory(item);
    });
    
    // 依序呼叫其他模組的刷新函式
    if (typeof balanceWeights === 'function') balanceWeights();
    saveState();
    if (typeof initUI === 'function') initUI(); 
    if (typeof updateAllData === 'function') updateAllData();
    // 瘦身備份無 historyData：補空陣列後觸發既有歷史抓取補齊（無 token 時安靜略過）。
    const needsHistory = [...state.stocks, ...state.watchStocks].some(s => !Array.isArray(s.historyData) || s.historyData.length === 0);
    if (needsHistory && state.finmindToken && typeof fetchFinmindHighLow === 'function') fetchFinmindHighLow({ auto: true }).catch(() => {});
    if (typeof showToast === 'function') showToast('資料已成功還原');
}
