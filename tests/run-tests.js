// 單元／整合測試（無外部相依，Node 直接跑）：node tests/run-tests.js
// 以 vm 載入與瀏覽器相同順序的模組，localStorage／DOM 用最小 stub。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');

function makeLocalStorage() {
    const map = new Map();
    return {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        clear: () => map.clear()
    };
}

const sandbox = {
    console,
    localStorage: makeLocalStorage(),
    document: {
        getElementById: () => null,
        querySelectorAll: () => [],
        documentElement: { classList: { add() {}, toggle() {}, contains: () => false } },
        createElement: () => ({ click() {}, style: {} })
    },
    navigator: {},
    Chart: class { constructor() {} destroy() {} update() {} },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    Blob: class {},
    FileReader: class {},
    fetch: async () => { throw new Error('tests must not hit network'); },
    setTimeout, clearTimeout, setInterval, clearInterval
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

const files = ['state.js', 'core.js', 'api.js', 'stock-list.js', 'assets.js', 'transactions.js', 'trade.js', 'waterlevel.js', 'rebalance.js', 'watch.js', 'market.js', 'reports.js', 'advanced.js'];
for (const f of files) {
    vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), sandbox, { filename: f });
}
const run = (code) => vm.runInContext(code, sandbox);

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log(`  ok - ${name}`); }
    catch (e) { failed++; console.error(`  FAIL - ${name}: ${e.message}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function approx(a, b, eps, msg) { if (Math.abs(a - b) > eps) throw new Error(`${msg || ''} expected ${b}, got ${a}`); }

// ---------- core ----------
test('localDateStr 用本地日期', () => {
    assert(run(`localDateStr(new Date(2026, 0, 5, 1, 0))`) === '2026-01-05');
});
test('calculateTradingCost 買費與賣出稅', () => {
    const buy = run(`calculateTradingCost({ type:'buy', price:50, shares:1000, stock:{symbol:'2330'} })`);
    assert(buy.fee === 19 && buy.netAmount === 50019, JSON.stringify(buy));
    const sellEtf = run(`calculateTradingCost({ type:'sell', price:60, shares:1000, stock:{symbol:'0050'} })`);
    assert(sellEtf.tax === 60, 'ETF 稅 0.1%');
});
test('applyTransaction 已實現損益 +9,778', () => {
    run(`state.cash = 1000000; state.stocks = [{ symbol:'2330', name:'台積電', shares:0, transactions:[] }];`);
    run(`applyTransaction({ stock: state.stocks[0], type:'buy', price:50, shares:1000, date:'2026-01-05' })`);
    const r = run(`applyTransaction({ stock: state.stocks[0], type:'sell', price:60, shares:1000, date:'2026-02-02' })`);
    approx(r.transaction.realizedPnl, 9778, 1, 'realized');
    assert(run(`state.stocks[0].shares`) === 0);
});
test('賣出不改均價、買入才移動均價', () => {
    run(`state.cash = 1000000; state.stocks = [{ symbol:'2330', name:'台積電', shares:0, transactions:[] }];`);
    run(`applyTransaction({ stock: state.stocks[0], type:'buy', price:50, shares:100, date:'2026-01-01' })`);
    const before = run(`state.stocks[0].costPrice`);
    run(`applyTransaction({ stock: state.stocks[0], type:'sell', price:60, shares:40, date:'2026-01-02' })`);
    approx(run(`state.stocks[0].costPrice`), before, 0.0001, '賣出後均價');
    run(`applyTransaction({ stock: state.stocks[0], type:'buy', price:70, shares:60, date:'2026-01-03' })`);
    assert(run(`state.stocks[0].costPrice`) > before, '買入後均價應上升');
});
test('匯入交易含現成費用稅額，刪除不錯動現金', () => {
    run(`state.cash = 100000; state.stocks = [{ symbol:'00631L', name:'元大台灣50正2', shares:0, transactions:[] }];`);
    run(`applyTransaction({ stock: state.stocks[0], type:'buy', price:26.79, shares:250, feeOverride:2, date:'2026/11/06', syncCash:false, id:'import-buy' })`);
    run(`state.stocks[0].transactions[0].netAmount = 6699; state.stocks[0].transactions[0].tax = 0; recalculateStockFromTransactions(state.stocks[0]);`);
    const cashBefore = run(`state.cash`);
    run(`deleteTransactionWithRollback(state.stocks[0], 'import-buy')`);
    assert(run(`state.cash`) === cashBefore, '刪除匯入交易不應回滾現金');
    run(`state.stocks[0].transactions = [{ id:'csv_legacy_1', type:'buy', price:10, shares:10, fee:1, tax:0, netAmount:101, date:'2026-01-01' }]; recalculateStockFromTransactions(state.stocks[0]);`);
    const legacyCash = run(`state.cash`);
    run(`deleteTransactionWithRollback(state.stocks[0], 'csv_legacy_1')`);
    assert(run(`state.cash`) === legacyCash, '舊版 CSV 交易也不應回滾現金');
});
test('deleteTransactionWithRollback 回滾現金與已實現', () => {
    run(`state.cash = 1000000; state.stocks = [{ symbol:'2330', name:'台積電', shares:0, transactions:[] }];`);
    run(`applyTransaction({ stock: state.stocks[0], type:'buy', price:50, shares:1000, date:'2026-01-05' })`);
    run(`applyTransaction({ stock: state.stocks[0], type:'sell', price:60, shares:1000, date:'2026-02-02' })`);
    const cashBefore = run(`state.cash`);
    const txId = run(`state.stocks[0].transactions[0].id`);
    const deleted = run(`deleteTransactionWithRollback(state.stocks[0], '${txId}')`);
    assert(deleted && deleted.type === 'sell');
    assert(run(`state.stocks[0].shares`) === 1000, '股數回滾');
    approx(run(`state.stocks[0].realizedPnl`), 0, 1, '已實現歸零');
    assert(run(`state.cash`) > cashBefore - 60000, '現金已回滾');
    assert(run(`deleteTransactionWithRollback(state.stocks[0], 'nope')`) === null);
});
test('collectAllTransactions 彙整與排序', () => {
    const all = run(`collectAllTransactions([{ symbol:'A', name:'甲', transactions:[{id:'1', date:'2026-01-01'}] }, { symbol:'B', name:'乙', transactions:[{id:'2', date:'2026-03-01'}] }])`);
    assert(all.length === 2 && all[0].id === '2' && all[0].stockName === '乙');
});
test('computeXirr 已知答案 ~10%', () => {
    const x = run(`computeXirr([{ date:'2025-01-01', amount:100000 }], 110000, '2026-01-01')`);
    approx(x, 0.10, 0.005, 'xirr');
    assert(run(`computeXirr([], 110000, '2026-01-01')`) === null);
});
test('recordCashFlow / applyDividend / sumDividends', () => {
    run(`state.cashFlows = []; state.dividends = [];`);
    const before = run(`state.cash`);
    run(`applyDividend({ stock: state.stocks[0], amount: 500, date:'2026-03-01' })`);
    assert(run(`sumDividends()`) === 500);
    assert(run(`state.cash`) === before + 500);
    run(`recordCashFlow(200000, '2026-03-02', '入金')`);
    assert(run(`state.cashFlows.length`) === 1);
});

// ---------- state ----------
test('validateBackupData 擋壞檔、放行好檔', () => {
    assert(run(`validateBackupData({ cash: 100, stocks: [{ symbol:'2330', shares: 100 }] }).ok`));
    assert(!run(`validateBackupData({ cash: 'x', stocks: [] }).ok`));
    assert(!run(`validateBackupData({ cash: 100, stocks: [{ symbol:'', shares: 1 }] }).ok`));
    assert(!run(`validateBackupData(null).ok`));
});
test('validateBackupData 擋交易欄位注入與壞值（健檢 2026-10-29）', () => {
    assert(run(`validateBackupData({ cash: 100, stocks: [{ symbol:'2330', shares: 100, transactions: [{ id:'csv_1_2', date:'2026-01-05', price:50, shares:100, fee:19, tax:0 }] }] }).ok`), '正常交易應放行');
    assert(!run(`validateBackupData({ cash: 100, stocks: [{ symbol:'2330', transactions: [{ id:"1');alert(1);//" }] }] }).ok`), 'id 含引號應擋下');
    assert(!run(`validateBackupData({ cash: 100, stocks: [{ symbol:'2330', transactions: [{ id:'1', date:'<script>x</script>' }] }] }).ok`), 'date 非日期格式應擋下');
    assert(!run(`validateBackupData({ cash: 100, stocks: [{ symbol:'2330', transactions: [{ id:'1', fee:'abc' }] }] }).ok`), 'fee 非數字應擋下');
    assert(!run(`validateBackupData({ cash: 100, stocks: [], dividends: [{ id:'x y', amount: 100 }] }).ok`), '股利 id 含空白應擋下');
});
test('slimStocksForSave 歷史上限 320', () => {
    const out = run(`slimStocksForSave([{ symbol:'2330', historyData: Array.from({length: 400}, (_, i) => ({ d: '2026-01-' + String(1 + (i % 28)).padStart(2, '0'), c: i })) }])`);
    assert(out[0].historyData.length === 320);
});
test('escapeHtml 跳脫', () => {
    assert(run(`escapeHtml('<a href="x">&')`) === '&lt;a href=&quot;x&quot;&gt;&amp;');
});
test('本機快照建立與列出', () => {
    run(`localStorage.removeItem('mce_snapshots')`);
    assert(run(`createLocalSnapshot('test')`) === true);
    assert(run(`listLocalSnapshots().length`) === 1);
    assert(run(`listLocalSnapshots()[0].reason`) === 'test');
});

// ---------- assets 效能快取 / 區間 ----------
test('calculateDailyPortfolioHistory 快取同簽名回傳同一份', () => {
    run(`state.cash = 50000; state.cashFlows = []; state.stocks = [{ symbol:'2330', name:'台積電', shares:1000, price:100, costPrice:90, paidCost:90000, realizedPnl:0, historyData:[{d:'2026-10-26',c:95},{d:'2026-10-27',c:98},{d:'2026-10-28',c:100}], transactions:[] }];`);
    const a = run(`calculateDailyPortfolioHistory()`);
    const b = run(`calculateDailyPortfolioHistory()`);
    assert(a === b, '第二次應命中快取');
    assert(a.length >= 3);
    run(`state.stocks[0].price = 101;`);
    const c = run(`calculateDailyPortfolioHistory()`);
    assert(c !== a, '狀態變動後應重算');
});
test('券商 CSV 解析逗號與內建代號', () => {
    const row = run(`parseBrokerCsvLine('元大台灣50正2,2026/11/06,250,"-6,699",26.79,"6,697",2,0,0,k0ANR,台幣,')`);
    assert(row.length === 12 && row[3] === '-6,699', 'CSV quoted amount');
    assert(run(`resolveImportedSymbol('元大台灣50正2')`) === '00631L', '內建代號');
});
test('sliceDailyRows 依區間切片', () => {
    run(`dailyPnlRangeDays = 2;`);
    assert(run(`sliceDailyRows([1,2,3,4]).join(',')`) === '3,4');
    run(`dailyPnlRangeDays = 0;`);
    assert(run(`sliceDailyRows([1,2,3]).length`) === 3);
    run(`dailyPnlRangeDays = 60;`);
});

test('annualPnl 年度損益跨年歸零重算', () => {
    run(`state.cash = 0; state.cashFlows = []; state.stocks = [{ symbol:'2330', name:'台積電', shares:1000, price:92, costPrice:90, paidCost:90000, realizedPnl:0, historyData:[{d:'2025-12-30',c:90},{d:'2025-12-31',c:95},{d:'2026-01-02',c:92}], transactions:[] }];`);
    const rows = run(`calculateDailyPortfolioHistory()`);
    const byDate = Object.fromEntries(rows.map(r => [r.date, r]));
    approx(byDate['2025-12-31'].annualPnl, 5000, 1, '2025 年度累計');
    approx(byDate['2026-01-02'].dailyPnl, -3000, 1, '2026 首日每日盈虧');
    approx(byDate['2026-01-02'].annualPnl, -3000, 1, '跨年後年度損益應歸零重算，不是 2000');
});
test('週日買進在下一個交易日列生效（股數與現金都套用）', () => {
    // 2026-11-15 是週日（非交易日）：舊寫法以日期精確對照，這筆底倉買進永遠不會被重演套用。
    run(`state.cash = 90000; state.cashFlows = []; state.stocks = [{ symbol:'2330', name:'台積電', shares:1000, price:13, costPrice:10, paidCost:10000, realizedPnl:0, historyData:[{d:'2026-11-13',c:10},{d:'2026-11-16',c:11},{d:'2026-11-17',c:12}], transactions:[{ id:'base-sun', type:'buy', price:10, shares:1000, fee:0, tax:0, netAmount:10000, date:'2026-11-15' }] }];`);
    const rows = run(`calculateDailyPortfolioHistory()`);
    const byDate = Object.fromEntries(rows.map(r => [r.date, r]));
    approx(byDate['2026-11-13'].stockValue, 0, 1, '週五列尚未套用週日買進');
    approx(byDate['2026-11-13'].cashValue, 100000, 1, '週五列現金尚未扣款');
    approx(byDate['2026-11-16'].stockValue, 11000, 1, '週一列股數已套用（1000 股 × 收盤 11）');
    approx(byDate['2026-11-16'].cashValue, 90000, 1, '週一列現金已扣買進金額');
    approx(byDate['2026-11-17'].stockValue, 12000, 1, '週二列沿用完整股數');
});
test('今日附加列總資產 = 現金 + 完整目前股數 × 即時價', () => {
    run(`state.cash = 50000; state.cashFlows = []; state.stocks = [
        { symbol:'00631L', name:'元大台灣50正2', shares:100, price:50, costPrice:48, paidCost:4800, realizedPnl:0, historyData:[{d:'2026-11-19',c:48},{d:'2026-11-20',c:49}], transactions:[{ id:'a-base', type:'buy', price:48, shares:100, fee:0, tax:0, netAmount:4800, date:'2026-11-15' }] },
        { symbol:'00685L', name:'群益臺灣加權正2', shares:200, price:20, costPrice:19, paidCost:3800, realizedPnl:0, historyData:[{d:'2026-11-19',c:19},{d:'2026-11-20',c:19.5}], transactions:[{ id:'b-buy', type:'buy', price:19, shares:200, fee:0, tax:0, netAmount:3800, date:'2026-11-16' }] }
    ];`);
    const rows = run(`calculateDailyPortfolioHistory()`);
    const last = rows[rows.length - 1];
    assert(last.date > '2026-11-20', '最後一列應是今日附加列，實際 ' + last.date);
    approx(last.stockValue, 100 * 50 + 200 * 20, 1, '今日列股票市值用完整股數');
    approx(last.cashValue, 50000, 1, '今日列現金');
    approx(last.totalValue, 50000 + 100 * 50 + 200 * 20, 1, '今日列總資產');
});
test('交易日期恰為交易日時仍在當日列生效（回歸保護）', () => {
    run(`state.cash = 89000; state.cashFlows = []; state.stocks = [{ symbol:'2330', name:'台積電', shares:1000, price:11, costPrice:11, paidCost:11000, realizedPnl:0, historyData:[{d:'2026-11-13',c:10},{d:'2026-11-16',c:11}], transactions:[{ id:'mon-buy', type:'buy', price:11, shares:1000, fee:0, tax:0, netAmount:11000, date:'2026-11-16' }] }];`);
    const rows = run(`calculateDailyPortfolioHistory()`);
    const byDate = Object.fromEntries(rows.map(r => [r.date, r]));
    approx(byDate['2026-11-13'].stockValue, 0, 1, '買進前一列股數為 0');
    approx(byDate['2026-11-16'].stockValue, 11000, 1, '當日列即套用股數');
    approx(byDate['2026-11-16'].cashValue, 89000, 1, '當日列即扣現金');
});

// ---------- 新增股票自動連結 / 追蹤帶入買入清單 ----------
test('getCachedStockInfoBySymbol 自追蹤清單帶入名稱與現價', () => {
    run(`state.apiKey = ''; state.stocks = []; state.watchStocks = [{ symbol:'2330', name:'台積電', price: 1000, changePercent: 1.5, volume: 123 }];`);
    const info = run(`getCachedStockInfoBySymbol('2330')`);
    assert(info.name === '台積電' && info.price === 1000, JSON.stringify(info));
    const lower = run(`getCachedStockInfoBySymbol(' 2330 ')`);
    assert(lower.name === '台積電', '代號應 trim');
});
test('getCachedStockInfoBySymbol 名稱等於代號時不當真名、無資料回空', () => {
    run(`state.stocks = [{ symbol:'9999', name:'9999', price: 0 }]; state.watchStocks = [];`);
    const info = run(`getCachedStockInfoBySymbol('9999')`);
    assert(info.name === '' && info.price === 0, JSON.stringify(info));
    assert(run(`getCachedStockInfoBySymbol('0000').name`) === '');
});
test('listWatchOnlyStocks 只列未持有的追蹤股票並去重', () => {
    run(`state.stocks = [{ symbol:'2330', name:'台積電', shares:100, price:1000 }]; state.watchStocks = [{ symbol:'2330', name:'台積電', price:1000 }, { symbol:'0050', name:'元大台灣50', price:180 }, { symbol:'2317', name:'鴻海', price:200 }];`);
    const list = run(`listWatchOnlyStocks()`);
    assert(list.length === 2 && list[0].symbol === '0050' && list[0].name === '元大台灣50' && list[0].price === 180, JSON.stringify(list));
    assert(list[1].watchIndex === 2, 'watchIndex 要對應原追蹤清單位置');
});

// ---------- reports ----------
test('computePerformanceMetrics 合成序列', () => {
    const m = run(`computePerformanceMetrics([{totalValue:100, dailyReturn:0},{totalValue:110, dailyReturn:10},{totalValue:99, dailyReturn:-10}])`);
    assert(m && m.tradingDays === 2 && m.maxDrawdown <= -9.9);
});
test('computeRealizedByYear 與逐筆明細一致', () => {
    const stock = { symbol: '2330', name: '台積電', transactions: [
        { id: 'b1', type: 'buy', price: 50, shares: 1000, fee: 19, date: '2026-01-05' },
        { id: 's1', type: 'sell', price: 60, shares: 1000, fee: 23, date: '2026-02-02' }
    ]};
    run(`window.__testStock = ${JSON.stringify(stock)}`);
    const byYear = run(`computeRealizedByYear([window.__testStock])`);
    const detail = run(`computeRealizedDetail([window.__testStock])`);
    approx(byYear['2026'], 9778, 1, 'byYear');
    approx(detail[0].amount, byYear['2026'], 1, 'detail vs byYear');
});
test('年度稅費彙總：跨年、配息分類、筆數金額', () => {
    const stocks = [{ symbol: '2330', name: '台積電', transactions: [
        { id: 'b1', type: 'buy', price: 50, shares: 1000, fee: 19, tax: 0, date: '2025-06-02' },
        { id: 's1', type: 'sell', price: 60, shares: 1000, fee: 23, tax: 180, date: '2026-02-02' }
    ]}];
    const flows = [
        { type: 'dividend', amount: 2000, date: '2026-07-10' },
        { type: 'deposit', amount: 100000, date: '2026-01-05' }
    ];
    const divs = [{ symbol: '2330', amount: 1500, date: '2025-07-10' }];
    const rows = run(`computeAnnualTaxReport(${JSON.stringify(stocks)}, ${JSON.stringify(flows)}, ${JSON.stringify(divs)})`);
    assert(rows.length === 2 && rows[0].year === '2026' && rows[1].year === '2025', '年份新到舊');
    const y26 = rows[0], y25 = rows[1];
    assert(y26.fee === 23 && y26.tax === 180 && y26.sellCount === 1 && y26.sellAmount === 60000, JSON.stringify(y26));
    approx(y26.realized, 9778, 1, '已實現沿用平均成本口徑');
    assert(y26.dividend === 2000, 'cashFlows dividend 計入、deposit 不計');
    assert(y25.fee === 19 && y25.tax === 0 && y25.buyCount === 1 && y25.buyAmount === 50000 && y25.dividend === 1500, JSON.stringify(y25));
    assert(!y26.estimated && !y25.estimated, '欄位齊全不標估算');
});
test('年度稅費彙總：舊資料缺 fee/tax 以費率估算並標記', () => {
    const stocks = [{ symbol: '00631L', name: '元大台灣50正2', transactions: [
        { id: 'b1', type: 'buy', price: 20, shares: 1000, date: '2024-03-01' },
        { id: 's1', type: 'sell', price: 22, shares: 1000, date: '2024-09-02' }
    ]}];
    const rows = run(`computeAnnualTaxReport(${JSON.stringify(stocks)}, [], [])`);
    assert(rows.length === 1 && rows[0].estimated === true, '缺欄位標 estimated');
    assert(rows[0].fee === 7 + 8, `fee 估算 ${rows[0].fee}`);
    assert(rows[0].tax === 22, `ETF 交易稅 0.1% 估算 ${rows[0].tax}`);
    assert(run(`computeAnnualTaxReport([], [], []).length`) === 0, '無資料回空陣列');
});

// ---------- advanced ----------
test('computeScenario Beta 推估', () => {
    run(`state.cash = 100000; state.stocks = [{ symbol:'2330', name:'台積電', shares:1000, price:100, costPrice:90, beta:1, transactions:[] }];`);
    const s = run(`computeScenario(-10)`);
    approx(s.impact, -10000, 1, 'impact');
    approx(s.newTotal, 190000, 1, 'newTotal');
    approx(s.cashRatioAfter, 52.63, 0.1, 'cashRatio');
});
test('computeConcentration 集中警示', () => {
    const c = run(`computeConcentration()`);
    assert(c && c.weights[0].weight === 50, '單一 50%');
    assert(c.warnings.some(w => w.includes('30%')), '應有單一持股警示');
});
test('buildAlerts 空組合不報錯', () => {
    const alerts = run(`buildAlerts([])`);
    assert(Array.isArray(alerts));
});

// ---------- api ----------
test('apiCacheSet/Get + dataFreshnessLabel', () => {
    run(`apiCacheSet('test_key', { a: 1 })`);
    assert(run(`apiCacheGet('test_key', 60000).data.a`) === 1);
    run(`localStorage.setItem('test_key_old', JSON.stringify({ at: Date.now() - 100000, data: { a: 2 } }))`);
    assert(run(`apiCacheGet('test_key_old', 60000)`) === null, '超過 maxAge 應回 null');
    assert(run(`apiCacheGet('test_key_old', 200000).data.a`) === 2, '未過期應回資料');
    assert(run(`dataFreshnessLabel(Date.now())`).includes('資料時間'));
});

// ---------- 整合 ----------
test('updateAllData 呼叫鏈不 throw（三層 wrapper）', () => {
    run(`updateAllData()`);
    assert(run(`window.__marketWrapped && window.__reportsWrapped && window.__advancedWrapped`));
});

// ---------- 庫存 CSV 建立底倉 ----------
test('parseBasePositionCsv 解析庫存檔案並略過總計列', () => {
    const csv = '股票名稱,股數,總損益,交易別,成交均價,市價,現值,付出成本,預估損益,報酬率,幣別\n元大台灣50正2,"1,550","-3,937",現股,34.41,31.92,"49,414","53,351","-3,937",-7.38%,台幣\n群益臺灣加權正2,"3,100","-3,079",現股,11.38,10.4,"32,197","35,276","-3,079",-8.73%,台幣\n總預估損益,"-7,016",總報酬率,-7.92%\n總預估現值,"81,611",總成本,"88,627"\n總融資金額,0,總利息,0';
    const parsed = run('parseBasePositionCsv(' + JSON.stringify(csv) + ')');
    assert(parsed.rows.length === 2, '應解析出 2 檔持股');
    assert(parsed.rows[0].shares === 1550 && parsed.rows[0].paidCost === 53351, '股數與付出成本');
    approx(parsed.rows[0].avgPrice, 34.41, 0.001, '成交均價');
    approx(parsed.rows[1].marketPrice, 10.4, 0.001, '市價');
    assert(parsed.skipped === 3, '總計列應略過 3 列');
});
test('applyBasePositions 建立底倉、成本以付出成本為準、重複匯入略過', () => {
    run(`state.cash = 777; state.stocks = []; state.watchStocks = [];`);
    const rowsJson = JSON.stringify([{ name: '元大台灣50正2', shares: 1550, avgPrice: 34.41, paidCost: 53351, marketPrice: 31.92 }]);
    const r1 = run('applyBasePositions(' + rowsJson + ')');
    assert(r1.created === 1, '應建立 1 檔');
    const st = run(`state.stocks[0]`);
    assert(st.symbol === '00631L' && st.shares === 1550 && st.paidCost === 53351, JSON.stringify(st));
    approx(st.price, 31.92, 0.001, '現價應為市價');
    approx(st.costPrice, 53351 / 1550, 0.01, '均價應由付出成本推得');
    assert(run(`state.cash`) === 777, '建立底倉不扣現金');
    const r2 = run('applyBasePositions(' + rowsJson + ')');
    assert(r2.created === 0 && r2.skipped === 1, '重複匯入應略過');
    assert(run(`state.stocks[0].shares`) === 1550, '重複匯入不重複加股');
});
test('applyBasePositions 已有其他來源持股時不覆蓋', () => {
    run(`state.stocks = [{ symbol:'2330', name:'台積電', shares:100, price:1000, costPrice:900, paidCost:90000, transactions:[{id:'t1',type:'buy',price:900,shares:100,fee:128,tax:0,netAmount:90128,date:'2026-01-01'}] }]; state.watchStocks = [];`);
    const r = run('applyBasePositions(' + JSON.stringify([{ name: '台積電', shares: 500, avgPrice: 900, paidCost: 450000, marketPrice: 1000 }]) + ')');
    assert(r.created === 0 && r.skipped === 1, '已有持股應略過');
    assert(run(`state.stocks[0].shares`) === 100, '股數不變');
});
test('交易頁有獨立的底倉匯入按鍵', () => {
    const tradeJs = fs.readFileSync(path.join(root, 'trade.js'), 'utf8');
    assert(tradeJs.includes('匯入庫存建立底倉'), '缺少底倉匯入區塊');
    assert(tradeJs.includes('handleBasePositionUpload(event)'), '底倉按鍵應呼叫 handleBasePositionUpload');
    assert(tradeJs.includes('handleCSVUpload(event)'), '原券商對帳單匯入應保留');
});

// ---------- 全台股清單與搜尋 ----------
test('buildStockList 去重取最新日期、只留上市上櫃、含 ETF', () => {
    const rows = [
        { stock_id: '2330', stock_name: '台積電', type: 'twse', industry_category: '半導體業', date: '2024-01-01' },
        { stock_id: '2330', stock_name: '台積電', type: 'twse', industry_category: '半導體業', date: '2025-06-01' },
        { stock_id: '0050', stock_name: '元大台灣50', type: 'twse', industry_category: 'ETF', date: '2025-06-01' },
        { stock_id: '00631L', stock_name: '元大台灣50正2', type: 'twse', industry_category: 'ETF', date: '2025-06-01' },
        { stock_id: '6488', stock_name: '環球晶', type: 'tpex', industry_category: '半導體業', date: '2025-06-01' },
        { stock_id: '9999', stock_name: '興櫃測試', type: 'emerging', industry_category: '', date: '2025-06-01' }
    ];
    const list = run('buildStockList(' + JSON.stringify(rows) + ')');
    assert(list.length === 4, '應留 4 檔（去重且排除興櫃）: ' + list.length);
    assert(list.find(x => x.symbol === '0050').industry === 'ETF', 'ETF 應保留');
    assert(list.find(x => x.symbol === '6488').market === 'tpex', '上櫃應保留');
});
test('searchStockList 代號優先、名稱關鍵字、臺台正規化', () => {
    const list = [
        { symbol: '2330', name: '台積電', market: 'twse', industry: '半導體業' },
        { symbol: '00631L', name: '元大台灣50正2', market: 'twse', industry: 'ETF' },
        { symbol: '00685L', name: '群益臺灣加權正2', market: 'twse', industry: 'ETF' },
        { symbol: '2303', name: '聯電', market: 'twse', industry: '半導體業' }
    ];
    const bySymbol = run('searchStockList(' + JSON.stringify(list) + ', "23")');
    assert(bySymbol.length === 2 && bySymbol[0].symbol === '2303', '代號開頭應優先且排序');
    const byName = run('searchStockList(' + JSON.stringify(list) + ', "台灣50")');
    assert(byName.length === 1 && byName[0].symbol === '00631L', '名稱關鍵字（台）應對到臺灣');
    const byExact = run('searchStockList(' + JSON.stringify(list) + ', "2330")');
    assert(byExact[0].symbol === '2330', '代號完全符合應排第一');
    assert(run('searchStockList(' + JSON.stringify(list) + ', "不存在")').length === 0, '無符合應回空');
});
test('findStockSymbolByName 用快取清單以名稱對代號', () => {
    run(`localStorage.setItem('mce_stock_list', JSON.stringify({ fetchedAt: Date.now(), list: [{ symbol: '00685L', name: '群益臺灣加權正2', market: 'twse', industry: 'ETF' }] }))`);
    assert(run(`findStockSymbolByName('群益臺灣加權正2')`) === '00685L', '完全比對');
    assert(run(`findStockSymbolByName('群益台灣加權正2')`) === '00685L', '臺台正規化比對');
    assert(run(`findStockSymbolByName('沒這檔')`) === '', '對不到回空字串');
    run(`localStorage.removeItem('mce_stock_list')`);
});
test('追蹤頁有股票搜尋 UI 且載入 stock-list.js', () => {
    const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert(indexHtml.includes('id="stock-search-input"'), '缺少搜尋框');
    assert(indexHtml.includes('id="stock-search-results"'), '缺少搜尋結果區');
    assert(indexHtml.includes('src="stock-list.js"'), '缺少 stock-list.js script');
    const swJs = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
    assert(swJs.includes("'./stock-list.js'"), 'sw 快取清單應含 stock-list.js');
});

// ---------- 頁面重組（index.html 結構） ----------
const indexHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
test('底部標籤只留四個（同頁功能共用）且不再使用更多選單', () => {
    for (const id of ['tab-assets', 'tab-rebalance', 'tab-waterlevel', 'tab-settings']) {
        assert(indexHtml.includes(`id="${id}"`), `缺少 ${id}`);
    }
    for (const id of ['tab-trade', 'tab-target', 'tab-watch']) {
        assert(!indexHtml.includes(`id="${id}"`), `同頁功能不應再有底部標籤 ${id}`);
    }
    assert(!indexHtml.includes('more-menu'), '不應再有 more-menu');
    assert(!indexHtml.includes('tab-more'), '不應再有 tab-more');
    assert(!indexHtml.includes('toggleMoreMenu'), '不應再有 toggleMoreMenu');
});
test('資產/交易與市場水位/追蹤有共用切換頁首', () => {
    assert(indexHtml.includes('id="view-assets-head"'), '缺少 view-assets-head');
    assert(indexHtml.includes('id="view-market-head"'), '缺少 view-market-head');
    for (const t of ['assets', 'trade', 'waterlevel', 'watch']) {
        assert(indexHtml.includes(`data-toggle-tab="${t}"`), `缺少切換按鈕 ${t}`);
    }
});
test('再平衡頁整合：目標參數併入看板卡、內部權重在上方、無偏離徽章與 view-target', () => {
    assert(!indexHtml.includes('rebalance-status-badge'), '偏離提醒徽章應已移除');
    assert(!indexHtml.includes('id="view-target"'), 'view-target 應已刪除');
    assert(!indexHtml.includes('view-target'), '不得再有 view-target 殘留參照');
    const iBoard = indexHtml.indexOf('id="current-stock-waterlevel-text"');
    const iSlider = indexHtml.indexOf('id="target-stock-slider"');
    const iWeights = indexHtml.indexOf('id="target-stock-weights-container"');
    const iSim = indexHtml.indexOf('id="water-sim-card"');
    assert(iBoard > -1 && iSlider > iBoard, '目標水位滑桿應在水位看板卡內');
    assert(iWeights > iSlider && iWeights < iSim, '股票內部權重應在看板卡下方、水位模擬之前');
    assert(indexHtml.includes("getElementById('target-weights-section')"), 'target 標籤應捲到內部權重區');
    const rbJs = fs.readFileSync(path.join(root, 'rebalance.js'), 'utf8');
    assert(!rbJs.includes('rebalance-status-badge'), 'rebalance.js 不應再更新徽章');
});
test('switchTab 合併頁面對照正確', () => {
    assert(indexHtml.includes("rebalance: ['view-rebalance'],") && indexHtml.includes("target: ['view-rebalance'],"), '再平衡與目標配置應只顯示 view-rebalance');
    assert(indexHtml.includes("['view-assets-head', 'view-assets']"), '資產應含共用頁首');
    assert(indexHtml.includes("['view-assets-head', 'view-trade']"), '交易應含共用頁首');
    assert(indexHtml.includes("['view-market-head', 'view-waterlevel']"), '市場水位應含共用頁首');
    assert(indexHtml.includes("['view-market-head', 'view-watch']"), '追蹤應含共用頁首');
    assert(indexHtml.includes("trade: 'tab-assets'"), '交易模式應亮資產總覽標籤');
    assert(indexHtml.includes("target: 'tab-rebalance'"), '目標配置應亮再平衡標籤');
    assert(indexHtml.includes("watch: 'tab-waterlevel'"), '追蹤模式應亮市場水位標籤');
});

// ---------- 每日持股變化 + 追高/逢低判斷（方案 A）+ 每日持股趨勢 ----------
test('buildDailyChanges 同日多筆分組與加權均價', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 300, price: 55, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' },
        { id: 'b', type: 'buy', price: 60, shares: 200, fee: 0, tax: 0, netAmount: 12000, date: '2026-01-05' }
    ] };
    const rows = run(`buildDailyChanges(${JSON.stringify(stock)})`);
    assert(rows.length === 1, '同日應合併一列: ' + rows.length);
    assert(rows[0].buyShares === 300 && rows[0].netChange === 300, '當日股數');
    approx(rows[0].buyAvgPrice, 17000 / 300, 0.001, '加權買均');
    assert(rows[0].cumShares === 300, '累計股數');
    approx(rows[0].cumAvgCost, 17000 / 300, 0.001, '累計均價');
});
test('buildDailyChanges 累計均價含手續費、賣出不改均價、已實現價差', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 60, price: 55, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 20, tax: 0, netAmount: 5020, date: '2026-01-05' },
        { id: 'b', type: 'sell', price: 60, shares: 40, fee: 10, tax: 7, netAmount: 2383, date: '2026-01-06' }
    ] };
    const rows = run(`buildDailyChanges(${JSON.stringify(stock)})`);
    assert(rows.length === 2, '兩天兩列');
    assert(rows[0].date === '2026-01-06' && rows[1].date === '2026-01-05', '新到舊排序');
    approx(rows[1].cumAvgCost, 50.2, 0.001, '買入均價含費');
    approx(rows[0].cumAvgCost, 50.2, 0.001, '賣出後均價不變');
    assert(rows[0].cumShares === 60, '賣出後累計股數');
    approx(rows[0].realizedPnl, 375, 0.001, '已實現 = 2383 - 50.2*40');
});
test('buildDailyChanges FIFO 批次剩餘與價差', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 50, price: 66, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' },
        { id: 'b', type: 'buy', price: 60, shares: 100, fee: 0, tax: 0, netAmount: 6000, date: '2026-01-06' },
        { id: 'c', type: 'sell', price: 70, shares: 150, fee: 0, tax: 0, netAmount: 10500, date: '2026-01-07' }
    ] };
    const rows = run(`buildDailyChanges(${JSON.stringify(stock)})`);
    const held = rows.flatMap(r => r.remainingLots);
    assert(held.length === 1, 'FIFO 後只剩一批: ' + held.length);
    assert(held[0].buyPrice === 60 && held[0].remainingShares === 50, '剩第二批 50 股');
    approx(held[0].spreadTotal, 300, 0.001, '價差 (66-60)*50');
    approx(held[0].spreadPct, 10, 0.001, '價差 %');
    assert(rows[0].cumShares === 50, '累計與實際持股一致');
});
test('buildDailyChanges 範例核對：85 股 @31.11、現價 27.95', () => {
    const stock = { symbol: '00631L', name: '元大台灣50正2', shares: 85, price: 27.95, transactions: [
        { id: 'a', type: 'buy', price: 31.11, shares: 85, fee: 0, tax: 0, netAmount: 2644.35, date: '2026-11-16' }
    ] };
    const rows = run(`buildDailyChanges(${JSON.stringify(stock)})`);
    const lot = rows[0].remainingLots[0];
    approx(lot.spreadPerShare, -3.16, 0.001, '每股價差');
    approx(lot.spreadPct, -10.16, 0.01, '價差 %');
    assert(Math.round(lot.spreadTotal) === -269, '總價差約 -269: ' + lot.spreadTotal);
});
test('buildDailyChanges 期初持股兜底讓總數對上', () => {
    const stock = { symbol: '00631L', name: '元大台灣50正2', shares: 1000, price: 55, costPrice: 40, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' }
    ] };
    const rows = run(`buildDailyChanges(${JSON.stringify(stock)})`);
    const opening = rows[rows.length - 1];
    assert(opening.isOpening === true && opening.netChange === 900, '期初列補 900 股');
    assert(rows[0].cumShares === 1000, '最新列累計 = 實際持股');
});
test('computeEntryJudgement 逢低買進（方案A：現價 < 均價且 < 上次買）', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 100, price: 40, costPrice: 50, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' }
    ] };
    const j = run(`computeEntryJudgement(${JSON.stringify(stock)})`);
    assert(j.label === '逢低買進', '標籤: ' + j.label);
    approx(j.lastBuyPrice, 50, 0.001, '上次買價');
    approx(j.lowestBuyPrice, 50, 0.001, '最低買入價');
    assert(j.avgCost > 50 && j.avgCost < 51, '均價含費: ' + j.avgCost);
});
test('computeEntryJudgement 追高（方案A：現價 > 均價且 > 上次買）', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 100, price: 60, costPrice: 50, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' }
    ] };
    const j = run(`computeEntryJudgement(${JSON.stringify(stock)})`);
    assert(j.label === '追高', '標籤: ' + j.label);
});
test('computeEntryJudgement 區間中段（方案A：比均價貴、比上次買便宜）', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 200, price: 55, costPrice: 50, transactions: [
        { id: 'a', type: 'buy', price: 40, shares: 100, fee: 0, tax: 0, netAmount: 4000, date: '2026-01-05' },
        { id: 'b', type: 'buy', price: 60, shares: 100, fee: 0, tax: 0, netAmount: 6000, date: '2026-01-06' }
    ] };
    const j = run(`computeEntryJudgement(${JSON.stringify(stock)})`);
    assert(j.label === '區間中段', '標籤: ' + j.label);
    approx(j.lastBuyPrice, 60, 0.001, '上次買價取最近日');
    approx(j.lowestBuyPrice, 40, 0.001, '最低買入價');
});
test('computeEntryJudgement 缺上次買價時只用均價判斷', () => {
    const base = { symbol: '2330', name: '台積電', shares: 60, costPrice: 50, paidCost: 3000, transactions: [
        { id: 'a', type: 'sell', price: 60, shares: 40, fee: 0, tax: 0, netAmount: 2400, date: '2026-01-06' }
    ] };
    const low = run(`computeEntryJudgement(${JSON.stringify({ ...base, price: 40 })})`);
    assert(low.lastBuyPrice === null && low.lowestBuyPrice === null, '無買入紀錄');
    assert(low.label === '逢低買進', '現價 < 均價: ' + low.label);
    const high = run(`computeEntryJudgement(${JSON.stringify({ ...base, price: 60 })})`);
    assert(high.label === '追高', '現價 > 均價: ' + high.label);
    const equal = run(`computeEntryJudgement(${JSON.stringify({ ...base, price: 50 })})`);
    assert(equal.label === '區間中段', '現價 = 均價: ' + equal.label);
});
test('computeEntryJudgement 無交易回傳中性結果（不渲染卡片）', () => {
    const j = run(`computeEntryJudgement(${JSON.stringify({ symbol: '2330', name: '台積電', shares: 0, price: 50, costPrice: 50, transactions: [] })})`);
    assert(j.label === null, '無交易標籤應為 null: ' + j.label);
});
test('判斷卡已移除 FinMind 抓取（方案A）', () => {
    assert(run(`typeof ensureStockHistoryForJudgement`) === 'undefined', 'ensureStockHistoryForJudgement 應已移除');
    assert(run(`computeEntryJudgement.length`) === 1, 'computeEntryJudgement 只吃 stock 一個參數');
    const txJs = fs.readFileSync(path.join(root, 'transactions.js'), 'utf8');
    assert(!txJs.includes('api.finmindtrade'), 'transactions.js 不應再呼叫 FinMind');
    assert(!txJs.includes('僅依你的成本判斷'), '退回標記應移除');
});
test('buildHoldingTrend 舊到新、累計投入與方向（up/down）', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 150, price: 70, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 20, tax: 0, netAmount: 5020, date: '2026-01-05' },
        { id: 'b', type: 'buy', price: 60, shares: 100, fee: 0, tax: 0, netAmount: 6000, date: '2026-01-06' },
        { id: 'c', type: 'sell', price: 70, shares: 50, fee: 0, tax: 0, netAmount: 3500, date: '2026-01-07' }
    ] };
    const trend = run(`buildHoldingTrend(${JSON.stringify(stock)})`);
    assert(trend.length === 3, '三個交易日三個點: ' + trend.length);
    assert(trend[0].date === '2026-01-05' && trend[2].date === '2026-01-07', '舊到新排序');
    assert(trend[0].netChange === 100 && trend[0].cumulativeShares === 100, '第一天累計');
    approx(trend[0].cumulativeAvgCost, 50.2, 0.001, '第一天均價含費');
    assert(trend[0].cumulativeInvested === 5020, '第一天累計投入: ' + trend[0].cumulativeInvested);
    assert(trend[0].direction === 'flat', '第一點方向 flat');
    assert(trend[1].cumulativeShares === 200 && trend[1].direction === 'up', '第二天增持 up');
    assert(trend[1].cumulativeInvested === 11020, '第二天累計投入: ' + trend[1].cumulativeInvested);
    assert(trend[2].netChange === -50 && trend[2].cumulativeShares === 150, '第三天減持');
    assert(trend[2].direction === 'down', '第三天方向 down');
    assert(trend[2].cumulativeInvested === 8265, '第三天累計投入: ' + trend[2].cumulativeInvested);
});
test('buildHoldingTrend 同日買賣相抵方向 flat', () => {
    const stock = { symbol: '2330', name: '台積電', shares: 100, price: 55, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' },
        { id: 'b', type: 'buy', price: 50, shares: 50, fee: 0, tax: 0, netAmount: 2500, date: '2026-01-06' },
        { id: 'c', type: 'sell', price: 55, shares: 50, fee: 0, tax: 0, netAmount: 2750, date: '2026-01-06' }
    ] };
    const trend = run(`buildHoldingTrend(${JSON.stringify(stock)})`);
    assert(trend.length === 2, '兩天兩點');
    assert(trend[1].netChange === 0 && trend[1].cumulativeShares === 100, '同日相抵累計不變');
    assert(trend[1].direction === 'flat', '方向 flat: ' + trend[1].direction);
});
test('buildHoldingTrend 單日與無交易', () => {
    const one = run(`buildHoldingTrend(${JSON.stringify({ symbol: '2330', shares: 100, price: 55, transactions: [
        { id: 'a', type: 'buy', price: 50, shares: 100, fee: 0, tax: 0, netAmount: 5000, date: '2026-01-05' }
    ] })})`);
    assert(one.length === 1 && one[0].direction === 'flat' && one[0].cumulativeShares === 100, '單日一點');
    const empty = run(`buildHoldingTrend(${JSON.stringify({ symbol: '2330', shares: 0, price: 0, transactions: [] })})`);
    assert(Array.isArray(empty) && empty.length === 0, '無交易回空陣列');
});
test('個股明細有判斷卡與每日變化容器、單筆明細標題', () => {
    assert(indexHtml.includes('id="entry-judgement-card"'), '缺少判斷卡容器');
    assert(indexHtml.includes('id="daily-changes-container"'), '缺少每日變化容器');
    assert(indexHtml.includes('單筆明細'), '原列表標題應改為單筆明細');
    assert(indexHtml.indexOf('id="entry-judgement-card"') < indexHtml.indexOf('操作快捷方式'), '判斷卡應在總覽最上方');
    assert(indexHtml.indexOf('id="daily-changes-container"') < indexHtml.indexOf('id="transaction-list-container"'), '每日列表應在單筆明細上方');
});
test('個股明細有持股趨勢區（圖+表）在每日列表下方', () => {
    assert(indexHtml.includes('id="holding-trend-section"'), '缺少持股趨勢區');
    assert(indexHtml.includes('id="holding-trend-chart"'), '缺少趨勢圖 canvas');
    assert(indexHtml.includes('id="holding-trend-table"'), '缺少趨勢表容器');
    assert(indexHtml.includes('持股趨勢'), '缺少持股趨勢標題');
    assert(indexHtml.indexOf('id="daily-changes-container"') < indexHtml.indexOf('id="holding-trend-section"'), '趨勢區應在每日列表下方');
    assert(indexHtml.indexOf('id="holding-trend-section"') < indexHtml.indexOf('id="transaction-list-container"'), '趨勢區應在單筆明細上方');
});

// ---------- 貼上 JSON 匯入（assets.js parsePastedTrades / importPastedTrades） ----------
test('parsePastedTrades 驗證、中文買賣對照與包裝格式', () => {
    const ok = run(`parsePastedTrades(${JSON.stringify(JSON.stringify([{ id: '20261202-k03Nm', date: '2026-12-02', symbol: '00631L', name: '元大台灣50正2', type: '現賣', shares: 230, price: 28.45 }]))})`);
    assert(ok.ok && ok.trades.length === 1 && ok.trades[0].type === 'sell', '現賣應對照為 sell');
    const wrapped = run(`parsePastedTrades(${JSON.stringify(JSON.stringify({ trades: [{ id: 'a1', date: '2026-12-01', symbol: '0050', type: 'buy', shares: 10, price: 50 }] }))})`);
    assert(wrapped.ok && wrapped.trades[0].type === 'buy', '{trades:[...]} 包裝應可解析');
    assert(run(`parsePastedTrades('not json')`).ok === false, '壞 JSON 應不通過');
    assert(run(`parsePastedTrades(${JSON.stringify(JSON.stringify([{ id: 'a1', date: '2026-12-01', symbol: '0050', type: 'buy', shares: 0, price: 50 }]))})`).ok === false, '股數 0 應不通過');
    assert(run(`parsePastedTrades(${JSON.stringify(JSON.stringify([{ id: 'bad id!', date: '2026-12-01', symbol: '0050', type: 'buy', shares: 10, price: 50 }]))})`).ok === false, 'id 含非法字元應不通過');
    assert(run(`parsePastedTrades(${JSON.stringify(JSON.stringify([{ id: 'a1', date: '2026/12/01', symbol: '0050', type: 'buy', shares: 10, price: 50 }]))})`).ok === false, '日期格式錯誤應不通過');
});
test('importPastedTrades 買進同步現金、重複貼上自動略過', () => {
    const before = run(`JSON.stringify({ stocks: state.stocks, cash: state.cash })`);
    try {
        run(`state.stocks = []; state.cash = 100000;`);
        const text = JSON.stringify([{ id: 't-buy-1', date: '2026-12-01', symbol: '0050', name: '元大台灣50', type: 'buy', shares: 100, price: 100 }]);
        const r = run(`importPastedTrades(${JSON.stringify(text)}, { syncCash: true })`);
        assert(r.ok && r.imported === 1 && r.skippedDup === 0, '首次匯入應入 1 筆: ' + JSON.stringify(r));
        // 費用照 app 規則：floor(10000 × 0.1425% × 2.8折) = 3，淨付 10003
        approx(run(`state.cash`), 89997, 0.001, '買進應同步扣現金（含手續費）');
        assert(run(`state.stocks.find(s => s.symbol === '0050').shares`) === 100, '股數應為 100');
        const r2 = run(`importPastedTrades(${JSON.stringify(text)}, { syncCash: true })`);
        assert(r2.imported === 0 && r2.skippedDup === 1, '重複貼上應略過');
        approx(run(`state.cash`), 89997, 0.001, '重複匯入不應再扣現金');
    } finally {
        run(`(() => { const b = JSON.parse(${JSON.stringify(before)}); state.stocks = b.stocks; state.cash = b.cash; })()`);
    }
});
test('importPastedTrades 賣出不勾同步現金時現金不動、netAmount 以 JSON 為準', () => {
    const before = run(`JSON.stringify({ stocks: state.stocks, cash: state.cash })`);
    try {
        run(`state.stocks = []; state.cash = 50000;`);
        const buy = JSON.stringify([{ id: 't-b2', date: '2026-12-01', symbol: '0050', name: '元大台灣50', type: 'buy', shares: 100, price: 100 }]);
        run(`importPastedTrades(${JSON.stringify(buy)}, { syncCash: false })`);
        approx(run(`state.cash`), 50000, 0.001, '不同步時買進不扣現金');
        const sell = JSON.stringify([{ id: 't-s2', date: '2026-12-02', symbol: '0050', name: '元大台灣50', type: 'sell', shares: 40, price: 120, netAmount: 4700 }]);
        const r = run(`importPastedTrades(${JSON.stringify(sell)}, { syncCash: false })`);
        assert(r.ok && r.imported === 1, '賣出應入 1 筆');
        assert(run(`state.stocks.find(s => s.symbol === '0050').shares`) === 60, '賣出後股數應為 60');
        approx(run(`state.cash`), 50000, 0.001, '不同步時賣出現金不動');
        assert(run(`state.stocks.find(s => s.symbol === '0050').transactions.find(t => t.id === 't-s2').netAmount`) === 4700, '交易淨收付應以 JSON 為準');
    } finally {
        run(`(() => { const b = JSON.parse(${JSON.stringify(before)}); state.stocks = b.stocks; state.cash = b.cash; })()`);
    }
});
test('貼上 JSON 匯入區塊存在於交易頁（trade.js 結構）', () => {
    const tradeJs = fs.readFileSync(path.join(root, 'trade.js'), 'utf8');
    assert(tradeJs.includes('id="paste-json-input"'), '缺少貼上輸入框');
    assert(tradeJs.includes('id="paste-json-sync-cash"'), '缺少同步現金勾選');
    assert(tradeJs.includes('onclick="handlePasteJsonImport()"'), '缺少手動匯入按鈕');
    assert(tradeJs.includes('onclick="handleClipboardImport()"'), '缺少一鍵貼上並匯入按鈕');
    assert(tradeJs.includes('id="paste-json-manual"'), '缺少手動貼上備援區');
    assert(tradeJs.includes('onclick="toggleManualPaste()"'), '缺少手動貼上切換');
});
test('computeTxPriceDiff 價差金額與 %（已知答案、正負號、現價缺失）', () => {
    const up = run(`computeTxPriceDiff(28.45, 29.10)`);
    approx(up.diff, 0.65, 0.001, '價差 +0.65');
    approx(up.diffPct, 0.65 / 28.45 * 100, 0.001, '價差約 +2.3%');
    const down = run(`computeTxPriceDiff(29.07, 28.00)`);
    approx(down.diff, -1.07, 0.001, '價差 −1.07');
    assert(down.diffPct < 0, '下跌時 % 應為負');
    const flat = run(`computeTxPriceDiff(50, 50)`);
    approx(flat.diff, 0, 0.001, '同價價差 0');
    assert(run(`computeTxPriceDiff(28.45, 0)`) === null, '現價 0 回 null');
    assert(run(`computeTxPriceDiff(28.45, undefined)`) === null, '現價缺失回 null');
    assert(run(`computeTxPriceDiff(0, 29)`) === null, '成交價 0 回 null');
});
test('全域交易歷史顯示現價與價差（trade.js 結構）', () => {
    const tradeJs = fs.readFileSync(path.join(root, 'trade.js'), 'utf8');
    assert(tradeJs.includes('computeTxPriceDiff(t.price'), '全域歷史應以成交價與持股現價算價差');
    assert(tradeJs.includes('>現價</span>'), '全域歷史右側應有現價標籤');
    assert(tradeJs.includes('text-xl font-black text-slate-900 leading-tight'), '現價應為右側大字');
    assert(tradeJs.includes('價差 '), '全域歷史應顯示價差');
    assert(!tradeJs.includes('現價: ${diffInfo'), '左側資訊列不應再有小字現價');
});
const BROKER_CSV_TODAY = '﻿股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n'
    + '元大台灣50正2,2026/12/07,800,"-20,704",25.87,"20,696",8,0,0,k03p7,台幣,\n'
    + '群益臺灣加權正2,2026/12/07,"3,000","-24,939",8.31,"24,930",9,0,0,AF287,台幣,';
test('parseBrokerCsvText 券商格式買進兩筆（2026-12-07 已知答案）', () => {
    const r = run(`parseBrokerCsvText(${JSON.stringify(BROKER_CSV_TODAY)})`);
    assert(r.ok === true, '格式應通過');
    assert(r.trades.length === 2 && r.skipped === 0, '應解析 2 筆、跳過 0 筆');
    const a = r.trades[0], b = r.trades[1];
    assert(a.id === '20261207-k03p7' && a.date === '2026-12-07' && a.type === 'buy', '第一筆 id/日期/買進');
    assert(a.shares === 800 && a.price === 25.87 && a.fee === 8 && a.tax === 0 && a.netAmount === 20704, '第一筆金額欄位');
    assert(b.id === '20261207-AF287' && b.type === 'buy' && b.shares === 3000 && b.netAmount === 24939, '第二筆');
});
test('parseBrokerCsvText 賣出筆（2026-12-04 券商實際值）', () => {
    const csv = '股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n'
        + '元大台灣50正2,2026/12/04,"1,000","29,030",29.07,"29,070",11,29,29,AB516,台幣,';
    const r = run(`parseBrokerCsvText(${JSON.stringify(csv)})`);
    assert(r.ok && r.trades.length === 1, '應解析 1 筆');
    const t = r.trades[0];
    assert(t.type === 'sell' && t.id === '20261204-AB516' && t.netAmount === 29030 && t.tax === 29, '賣出判定與金額');
});
test('parseBrokerCsvText 缺必要欄位整份拒絕', () => {
    const csv = '股名,日期,成交股數,成交單價\n元大台灣50正2,2026/12/07,800,25.87';
    const r = run(`parseBrokerCsvText(${JSON.stringify(csv)})`);
    assert(r.ok === false, '缺欄位應拒絕');
    assert(r.missing.includes('委託書號') && r.missing.includes('淨收付'), 'missing 應列出缺的欄位');
    assert(r.trades.length === 0, '拒絕時不產出任何交易');
});
test('parseBrokerCsvText 淨收付驗算不過跳過該筆', () => {
    const csv = '股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n'
        + '元大台灣50正2,2026/12/07,800,"-20,000",25.87,"20,696",8,0,0,k03p7,台幣,\n'
        + '群益臺灣加權正2,2026/12/07,"3,000","-24,939",8.31,"24,930",9,0,0,AF287,台幣,';
    const r = run(`parseBrokerCsvText(${JSON.stringify(csv)})`);
    assert(r.ok && r.trades.length === 1 && r.skipped === 1, '驗算不過跳過 1 筆、保留 1 筆');
    assert(r.trades[0].id === '20261207-AF287', '保留的是驗算正確的那筆');
});
test('importBrokerCsvText 匯入同步現金且與 JSON 同 id 防重', () => {
    run(`state.stocks = []; state.watchStocks = []; state.cash = 1000000;`);
    const cash0 = run(`state.cash`);
    const r1 = run(`importBrokerCsvText(${JSON.stringify(BROKER_CSV_TODAY)})`);
    assert(r1.ok && r1.imported === 2, '第一次匯入 2 筆');
    approx(run(`state.cash`), cash0 - 20704 - 24939, 0.001, '買進照淨收付扣現金');
    const r2 = run(`importBrokerCsvText(${JSON.stringify(BROKER_CSV_TODAY)})`);
    assert(r2.imported === 0 && r2.skippedDup === 2, '同檔重匯應全部判重複');
    approx(run(`state.cash`), cash0 - 20704 - 24939, 0.001, '重複匯入不再扣現金');
    const r3 = run(`importBrokerCsvText('股名,日期\\n元大台灣50正2,2026/12/07')`);
    assert(r3.ok === false, '格式不符回 ok:false');
});
const BROKER_CSV_SPLIT = '﻿股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n'
    + '元大台灣50正2,2026/12/15,50,"-1,068",21.37,"1,068",0,0,0,k04sD,台幣,\n'
    + '元大台灣50正2,2026/12/15,200,"-4,274",21.36,"4,272",2,0,0,k04sD,台幣,\n'
    + '群益臺灣加權正2,2026/12/15,750,"-5,154",6.87,"5,152",2,0,0,k04sP,台幣,';
test('parseBrokerCsvText 同委託書號分次成交加序號 id（2026-12-15 已知答案）', () => {
    const r = run(`parseBrokerCsvText(${JSON.stringify(BROKER_CSV_SPLIT)})`);
    assert(r.ok && r.trades.length === 3 && r.skipped === 0, '三筆都應解析');
    assert(r.trades[0].id === '20261215-k04sD' && r.trades[0].shares === 50 && r.trades[0].fee === 0, '第一筆原 id');
    assert(r.trades[1].id === '20261215-k04sD-2' && r.trades[1].shares === 200 && r.trades[1].netAmount === 4274, '第二筆序號 id');
    assert(r.trades[2].id === '20261215-k04sP', '不同委託書號不受影響');
});
test('importBrokerCsvText 同委託書號兩筆都入帳、重匯防重', () => {
    run(`state.stocks = []; state.watchStocks = []; state.cash = 1000000;`);
    const r1 = run(`importBrokerCsvText(${JSON.stringify(BROKER_CSV_SPLIT)})`);
    assert(r1.ok && r1.imported === 3, '分次成交兩筆＋另一檔共 3 筆都入帳');
    approx(run(`state.cash`), 1000000 - 1068 - 4274 - 5154, 0.001, '現金照三筆淨收付扣');
    const r2 = run(`importBrokerCsvText(${JSON.stringify(BROKER_CSV_SPLIT)})`);
    assert(r2.imported === 0 && r2.skippedDup === 3, '同檔重匯全部判重複（序號 id 固定）');
});
test('computeRebalancePlan 自訂股數先定案、其餘分配剩餘池（使用者例子）', () => {
    const stocks = [
        { symbol: 'A', shares: 200, price: 10, targetWeight: 50 },
        { symbol: 'B', shares: 960, price: 10, targetWeight: 50 }
    ];
    const base = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 18600, 'individual', {})`);
    assert(base.items[0].suggestShares === 730 && base.items[1].suggestShares === 30, '無自訂：A 買 730、B 賣 30');
    const r = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 18600, 'individual', { A: 600 })`);
    assert(r.items[0].isCustom && r.items[0].suggestShares === 400, 'A 自訂 600 → 精確買 400');
    assert(r.items[1].suggestShares === 300, 'B 分剩餘池 12,600 → 買 300');
    approx(r.items[0].diffValue + r.items[1].diffValue, 7000, 0.001, '總差額守恆 7,000');
    assert(r.exceedsPool === false, '未超過總池');
});
test('computeRebalancePlan 自訂賣出與超過總池', () => {
    const stocks = [
        { symbol: 'A', shares: 200, price: 10, targetWeight: 50 },
        { symbol: 'B', shares: 960, price: 10, targetWeight: 50 }
    ];
    const sell = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 18600, 'individual', { A: 100 })`);
    assert(sell.items[0].suggestShares === 100 && sell.items[0].diffValue === -1000, 'A 自訂 100 → 賣 100');
    const over = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 5000, 'individual', { A: 600 })`);
    assert(over.exceedsPool === true, '自訂總值 6,000 > 池 5,000 應標記');
    assert(over.items[1].targetValue === 0 && over.items[1].suggestShares === 960, '其餘股票目標 0、出清 960');
});
test('computeRebalancePlan 優先校正權重：自訂先扣、買進只補低權重', () => {
    const stocks = [
        { symbol: 'A', shares: 200, price: 10, targetWeight: 50 },
        { symbol: 'B', shares: 960, price: 10, targetWeight: 50 }
    ];
    const r = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 18600, 'global', { A: 600 })`);
    assert(r.items[0].suggestShares === 400, 'A 自訂買 400');
    assert(r.items[1].suggestShares === 300, 'B 分剩餘差額 3,000 → 買 300');
    // 無自訂：現值 A2,000/B9,600、池18,600、總差額+7,000；目標值各9,300，
    // 只有 A 低於目標（缺口7,300），買進全補 A、不買已超重的 B，總額不變
    const plain = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 18600, 'global', {})`);
    assert(plain.items[0].suggestShares === 700 && plain.items[1].suggestShares === 0, '買進全補低權重 A');
    approx(plain.items[0].diffValue + plain.items[1].diffValue, 7000, 0.001, '總差額守恆 7,000');
});
test('computeInternalWeightDeviation 邊界：剛好10pp不提示、超過提示', () => {
    const at = [
        { symbol: '00631L', shares: 600, price: 10, targetWeight: 50 },
        { symbol: '00685L', shares: 400, price: 10, targetWeight: 50 }
    ];
    const rAt = run(`computeInternalWeightDeviation(${JSON.stringify(at)})`);
    assert(rAt.deviated === false, '60/40 對 50/50 剛好 10pp 不提示');
    approx(rAt.maxDeviation, 10, 0.001, '最大偏離 10pp');
    const over = [
        { symbol: '00631L', shares: 620, price: 10, targetWeight: 50 },
        { symbol: '00685L', shares: 380, price: 10, targetWeight: 50 }
    ];
    const rOver = run(`computeInternalWeightDeviation(${JSON.stringify(over)})`);
    assert(rOver.deviated === true, '62/38 超過 10pp 提示');
    approx(rOver.items[0].currentWeight, 62, 0.001, '00631L 現值權重');
    approx(rOver.items[1].deviation, -12, 0.001, '00685L 偏離 -12pp');
    // 目標權重正規化：25/25 等同 50/50；目標 0 的排除股不計入
    const norm = [
        { symbol: 'A', shares: 620, price: 10, targetWeight: 25 },
        { symbol: 'B', shares: 380, price: 10, targetWeight: 25 },
        { symbol: 'C', shares: 5000, price: 10, targetWeight: 0 }
    ];
    const rNorm = run(`computeInternalWeightDeviation(${JSON.stringify(norm)})`);
    assert(rNorm.deviated === true && rNorm.items.length === 2, '正規化且排除目標0');
    approx(rNorm.items[0].targetWeight, 50, 0.001, '正規化目標 50');
    const h = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert(h.includes('id="internal-weight-line"'), '水位卡有內部權重偏離行');
});
test('computeRebalancePlan 補倉優先低權重、減碼優先高權重（總額不變）', () => {
    const stocks = [
        { symbol: '00631L', shares: 620, price: 10, targetWeight: 50 },
        { symbol: '00685L', shares: 380, price: 10, targetWeight: 50 }
    ];
    // 補倉：池 10,000→11,000 買 1,000，全補低權重 00685L；補後 62/48=56.4/43.6 往 50/50 靠
    const buy = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 11000, 'global', {})`);
    assert(buy.items[0].diffValue === 0 && buy.items[1].diffValue === 1000, '買進全補低權重');
    assert(buy.items[1].suggestShares === 100, '00685L 買 100 股');
    approx(buy.items[0].diffValue + buy.items[1].diffValue, 1000, 0.001, '補倉總額不變');
    const postBuyWeight = buy.items[0].targetValue / 11000 * 100;
    assert(postBuyWeight < 62 && postBuyWeight > 50, '補後權重往目標靠: ' + postBuyWeight);
    // 減碼：池 10,000→9,000 賣 1,000，全減高權重 00631L；減後 52/38=57.8/42.2
    const sell = run(`computeRebalancePlan(${JSON.stringify(stocks)}, 9000, 'global', {})`);
    assert(sell.items[0].diffValue === -1000 && sell.items[1].diffValue === 0, '賣出全減高權重');
    approx(sell.items[0].diffValue + sell.items[1].diffValue, -1000, 0.001, '減碼總額不變');
    // 兩檔都低於目標值時按缺口比例分：A2,000/B4,000、池12,000、目標各6,000、缺口4,000/2,000
    const both = [
        { symbol: 'A', shares: 200, price: 10, targetWeight: 50 },
        { symbol: 'B', shares: 400, price: 10, targetWeight: 50 }
    ];
    const r = run(`computeRebalancePlan(${JSON.stringify(both)}, 12000, 'global', {})`);
    approx(r.items[0].diffValue, 4000, 0.001, 'A 補缺口 4,000');
    approx(r.items[1].diffValue, 2000, 0.001, 'B 補缺口 2,000');
});
test('自訂目標股數 UI 與頁面記憶體（rebalance.js 結構）', () => {
    const rbJs = fs.readFileSync(path.join(root, 'rebalance.js'), 'utf8');
    assert(rbJs.includes('let customTargetShares = {}'), '自訂股數只存頁面記憶體');
    assert(rbJs.includes('onchange="setCustomTargetShares('), '設定區應有自訂股數輸入框');
    assert(rbJs.includes('clearCustomTargetShares'), '應有清除鈕');
    assert(rbJs.includes('computeRebalancePlan(validTargetStocks'), '建議計算應走 plan');
    assert(!rbJs.includes('customTargetShares:') && !rbJs.includes('state.customTargetShares'), '不得寫入 state');
});
test('buildPasteImportPreview 確認預覽每筆一行', () => {
    const lines = run(`buildPasteImportPreview(parsePastedTrades(${JSON.stringify(JSON.stringify([
        { id: 'p1', date: '2026-12-02', symbol: '00631L', name: '元大台灣50正2', type: 'sell', shares: 230, price: 28.45 },
        { id: 'p2', date: '2026-12-02', symbol: '0050', name: '元大台灣50', type: 'buy', shares: 100, price: 50 }
    ]))}).trades)`);
    assert(lines.length === 2, '應有兩行預覽');
    assert(lines[0] === '00631L 元大台灣50正2 賣 230 股 @28.45', '賣出預覽行格式不符: ' + lines[0]);
    assert(lines[1] === '0050 元大台灣50 買 100 股 @50', '買進預覽行格式不符: ' + lines[1]);
});

// ---------- 水位模擬（rebalance.js computeWaterLevelSimulation） ----------
test('computeWaterLevelSimulation 滑到目前水位 → 變動為 0', () => {
    const r = run(`computeWaterLevelSimulation(200000, 800000, 20)`);
    assert(r.canSimulate === true, '應可模擬');
    approx(r.currentPct, 20, 0.001, '目前水位');
    approx(r.simStockValue, 200000, 0.001, '模擬股票市值');
    approx(r.simTotal, 1000000, 0.001, '模擬總資產');
    approx(r.changeAmount, 0, 0.001, '變動金額');
    approx(r.changePct, 0, 0.001, '變動%');
});
test('computeWaterLevelSimulation 調高水位 → 股票要漲（已知答案）', () => {
    const r = run(`computeWaterLevelSimulation(200000, 800000, 50)`);
    approx(r.simStockValue, 800000, 0.001, '50% 水位股票市值 = 現金');
    approx(r.simTotal, 1600000, 0.001, '50% 水位總資產');
    approx(r.changeAmount, 600000, 0.001, '還要漲金額');
    approx(r.changePct, 300, 0.001, '還要漲幅%');
});
test('computeWaterLevelSimulation 調低水位 → 股票要跌（已知答案）', () => {
    const r = run(`computeWaterLevelSimulation(200000, 800000, 10)`);
    approx(r.simStockValue, 800000 / 9, 0.001, '10% 水位股票市值');
    approx(r.simTotal, 800000 / 9 + 800000, 0.001, '10% 水位總資產');
    approx(r.changeAmount, 800000 / 9 - 200000, 0.001, '還要跌金額（負）');
    approx(r.changePct, (800000 / 9 / 200000 - 1) * 100, 0.001, '還要跌幅%（負）');
});
test('computeWaterLevelSimulation 邊界：現金 0 不可模擬、股票 0 只給金額、無效輸入回 null', () => {
    const noCash = run(`computeWaterLevelSimulation(100000, 0, 50)`);
    assert(noCash.canSimulate === false && noCash.currentPct === 100, '現金 0 時 canSimulate=false、水位 100%');
    const noStock = run(`computeWaterLevelSimulation(0, 100000, 20)`);
    assert(noStock.canSimulate === true && noStock.changePct === null, '股票 0 時 changePct 為 null');
    approx(noStock.simStockValue, 25000, 0.001, '股票 0 時 20% 水位市值');
    approx(noStock.changeAmount, 25000, 0.001, '股票 0 時變動金額');
    assert(run(`computeWaterLevelSimulation(100, 100, 100)`) === null, 'w=100 回 null');
    assert(run(`computeWaterLevelSimulation(100, 100, -5)`) === null, 'w<0 回 null');
    assert(run(`computeWaterLevelSimulation(0, 0, 20)`) === null, '總資產 0 回 null');
});
test('computePriceChangeSimulation 0% 時水位與總資產不變', () => {
    const r = run(`computePriceChangeSimulation(200000, 800000, 0)`);
    assert(r.canSimulate === true, '應可模擬');
    approx(r.simStockValue, 200000, 0.001, '股票市值不變');
    approx(r.simTotal, 1000000, 0.001, '總資產不變');
    approx(r.simPct, 20, 0.001, '水位不變 20%');
    approx(r.changeAmount, 0, 0.001, '變化為 0');
});
test('computePriceChangeSimulation 漲 10% → 水位與總資產上升（已知答案）', () => {
    const r = run(`computePriceChangeSimulation(200000, 800000, 10)`);
    approx(r.simStockValue, 220000, 0.001, '股票市值 220000');
    approx(r.simTotal, 1020000, 0.001, '總資產 1020000');
    approx(r.simPct, 220000 / 1020000 * 100, 0.001, '水位約 21.57%');
    approx(r.changeAmount, 20000, 0.001, '總資產 +20000');
});
test('computePriceChangeSimulation 跌 10% → 水位與總資產下降（已知答案）', () => {
    const r = run(`computePriceChangeSimulation(200000, 800000, -10)`);
    approx(r.simStockValue, 180000, 0.001, '股票市值 180000');
    approx(r.simTotal, 980000, 0.001, '總資產 980000');
    approx(r.simPct, 180000 / 980000 * 100, 0.001, '水位約 18.37%');
    approx(r.changeAmount, -20000, 0.001, '總資產 −20000');
});
test('computePriceChangeSimulation 邊界：無持股不可模擬、現金 0 水位恆 100%、跌逾 −100% 回 null', () => {
    const noStock = run(`computePriceChangeSimulation(0, 100000, 10)`);
    assert(noStock.canSimulate === false, '無持股 canSimulate=false');
    const noCash = run(`computePriceChangeSimulation(100000, 0, -10)`);
    assert(noCash.canSimulate === true, '現金 0 仍可模擬總資產變化');
    approx(noCash.simPct, 100, 0.001, '現金 0 水位恆 100%');
    approx(noCash.changeAmount, -10000, 0.001, '現金 0 時變化 −10000');
    assert(run(`computePriceChangeSimulation(100, 100, -101)`) === null, 'p<−100 回 null');
    assert(run(`computePriceChangeSimulation(0, 0, 5)`) === null, '總資產 0 回 null');
});
test('現價漲跌模擬區塊在水位模擬卡內且滑桿規格正確（index.html 結構）', () => {
    assert(indexHtml.includes('id="price-sim-slider"'), '缺少漲跌模擬滑桿');
    assert(indexHtml.includes('min="-30" max="30" step="0.5"'), '滑桿應為 −30~+30%、間隔 0.5');
    assert(indexHtml.includes('id="price-sim-level"') && indexHtml.includes('id="price-sim-total"') && indexHtml.includes('id="price-sim-change"'), '缺少模擬輸出欄位');
    assert(indexHtml.indexOf('id="water-sim-slider"') < indexHtml.indexOf('id="price-sim-slider"'), '漲跌模擬應在水位滑桿下方');
    assert(indexHtml.indexOf('id="price-sim-slider"') < indexHtml.indexOf('id="target-stock-market-val"'), '漲跌模擬應在同一張卡內（目標雙欄卡之前）');
});
test('水位模擬卡在再平衡頁且滑桿規格正確（index.html 結構）', () => {
    assert(indexHtml.includes('id="water-sim-card"'), '缺少水位模擬卡');
    assert(indexHtml.includes('id="water-sim-slider"'), '缺少模擬滑桿');
    assert(indexHtml.includes('min="0" max="90" step="0.5"'), '滑桿應為 0–90%、間隔 0.5');
    assert(indexHtml.includes('id="water-sim-total"') && indexHtml.includes('id="water-sim-change"'), '缺少模擬輸出欄位');
    assert(indexHtml.indexOf('id="current-stock-waterlevel-text"') < indexHtml.indexOf('id="water-sim-card"'), '模擬卡應在目前水位看板下方');
    assert(indexHtml.indexOf('id="water-sim-card"') < indexHtml.indexOf('id="target-stock-market-val"'), '模擬卡應在目標雙欄卡上方');
});

// ---------- 大盤高點（market.js computeTaiexHighs） ----------
test('computeTaiexHighs 前高排除昨日與今日（即使昨/今更高）、突破與區間位置', () => {
    const history = [
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-06', open: 105, high: 120, low: 100, close: 115 },
        { date: '2026-01-07', open: 115, high: 130, low: 110, close: 125 },
        { date: '2026-01-08', open: 125, high: 140, low: 120, close: 135 }
    ];
    const today = { open: 135, high: 150, low: 130, close: 145 };
    const r = run(`computeTaiexHighs(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-09')`);
    assert(r.todayDate === '2026-01-09' && r.todayHigh === 150 && r.todayClose === 145, '今日取盤中報價');
    assert(r.yesterdayHigh === 140 && r.yesterdayDate === '2026-01-08', '昨日高取緊鄰前一交易日: ' + r.yesterdayHigh);
    assert(r.prevHigh === 130 && r.prevHighDate === '2026-01-07', '前高排除昨日與今日: ' + r.prevHigh);
    approx(r.distToPrevHighPoints, 20, 0.001, '距前高點數');
    approx(r.distToPrevHighPct, (150 / 130 - 1) * 100, 0.001, '距前高%');
    assert(r.breakthrough === true, '今日高 >= 前高應為突破');
    approx(r.positionPct, 75, 0.001, '現價位於今日區間%');
});
test('computeTaiexHighs 未突破、盤中報價覆蓋同日歷史列', () => {
    const history = [
        { date: '2026-01-05', open: 190, high: 200, low: 185, close: 195 },
        { date: '2026-01-06', open: 170, high: 180, low: 165, close: 175 },
        { date: '2026-01-07', open: 160, high: 170, low: 158, close: 168 }
    ];
    const today = { open: 160, high: 175, low: 155, close: 165 };
    const r = run(`computeTaiexHighs(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-07')`);
    assert(r.todayHigh === 175, '同日以盤中報價為準: ' + r.todayHigh);
    assert(r.yesterdayHigh === 180 && r.yesterdayDate === '2026-01-06', '昨日高: ' + r.yesterdayHigh);
    assert(r.prevHigh === 200 && r.prevHighDate === '2026-01-05', '前高: ' + r.prevHigh);
    approx(r.distToPrevHighPoints, -25, 0.001, '距前高點數為負');
    approx(r.distToPrevHighPct, -12.5, 0.001, '距前高%為負');
    assert(r.breakthrough === false, '未突破');
    approx(r.positionPct, 50, 0.001, '區間位置');
});
test('computeTaiexHighs 週末無今日報價 → 最後一根歷史 K 為今日', () => {
    const history = [
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-06', open: 120, high: 130, low: 115, close: 125 },
        { date: '2026-01-07', open: 115, high: 120, low: 110, close: 118 },
        { date: '2026-01-08', open: 118, high: 125, low: 112, close: 122 }
    ];
    const r = run(`computeTaiexHighs(${JSON.stringify(history)}, null, '2026-01-10')`);
    assert(r.todayDate === '2026-01-08' && r.todayHigh === 125, '今日=最後交易日: ' + r.todayDate);
    assert(r.yesterdayHigh === 120 && r.yesterdayDate === '2026-01-07', '昨日高: ' + r.yesterdayHigh);
    assert(r.prevHigh === 130 && r.prevHighDate === '2026-01-06', '前高排除今/昨: ' + r.prevHigh);
    assert(r.breakthrough === false, '未突破');
    approx(r.positionPct, (122 - 112) / (125 - 112) * 100, 0.001, '區間位置');
});
test('computeTaiexHighs 今日區間除零保護（高=低）', () => {
    const history = [
        { date: '2026-01-05', open: 88, high: 90, low: 85, close: 89 },
        { date: '2026-01-06', open: 92, high: 95, low: 90, close: 94 },
        { date: '2026-01-07', open: 96, high: 98, low: 94, close: 97 }
    ];
    const today = { open: 100, high: 100, low: 100, close: 100 };
    const r = run(`computeTaiexHighs(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-08')`);
    assert(r.positionPct === 50, '高=低時 positionPct 應為 50: ' + r.positionPct);
    assert(r.yesterdayHigh === 98 && r.prevHigh === 95, '昨高/前高');
    assert(r.breakthrough === true, '100 >= 95 突破');
});
test('computeTaiexHighs 期間低點只算前高當天起（不含前高之前的更低點）', () => {
    const history = [
        { date: '2026-01-05', open: 90, high: 100, low: 50, close: 95 },
        { date: '2026-01-06', open: 190, high: 200, low: 180, close: 195 },
        { date: '2026-01-07', open: 150, high: 190, low: 120, close: 140 },
        { date: '2026-01-08', open: 160, high: 185, low: 140, close: 170 }
    ];
    const today = { open: 160, high: 170, low: 130, close: 165 };
    const r = run(`computeTaiexHighs(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-09')`);
    assert(r.prevHigh === 200 && r.prevHighDate === '2026-01-06', '前高: ' + r.prevHigh);
    assert(r.swingLow === 120 && r.swingLowDate === '2026-01-07', '期間低點應為前高之後的 120，不是前高之前的 50: ' + r.swingLow);
    assert(Array.isArray(r.fibLevels) && r.fibLevels.length === 6, '斐波那契應有 6 條（含 100% 最低點線）');
    approx(r.fibLevels[0].price, 200 - 80 * 0.236, 0.001, '23.6% 點位');
    approx(r.fibLevels[2].price, 160, 0.001, '50% 點位');
    approx(r.fibLevels[4].price, 200 - 80 * 0.786, 0.001, '78.6% 點位');
    approx(r.fibLevels[1].pct, 38.2, 0.001, '38.2% 標記');
    approx(r.fibLevels[5].pct, 100, 0.001, '100% 標記');
    approx(r.fibLevels[5].price, 120, 0.001, '100% 點位 = 期間低點');
});
test('buildFibLevels 無效區間回空陣列', () => {
    assert(run(`buildFibLevels(100, 100)`).length === 0, '低點=前高回空陣列');
    assert(run(`buildFibLevels(100, 120)`).length === 0, '低點>前高回空陣列');
    assert(run(`buildFibLevels(null, 50)`).length === 0, '前高為 null 回空陣列');
    assert(run(`buildFibLevels(200, null)`).length === 0, '低點為 null 回空陣列');
});
test('computeTaiexHighs 資料不足無前高 → 無期間低點與斐波那契', () => {
    const history = [
        { date: '2026-01-07', open: 96, high: 98, low: 94, close: 97 }
    ];
    const today = { open: 100, high: 101, low: 99, close: 100 };
    const r = run(`computeTaiexHighs(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-08')`);
    assert(r.prevHigh === null, '前高應為 null');
    assert(r.swingLow === null && r.swingLowDate === null, '期間低點應為 null');
    assert(Array.isArray(r.fibLevels) && r.fibLevels.length === 0, '斐波那契應為空陣列');
});
test('大盤高點趨勢圖放大彈窗結構與共用建圖函數（index.html 結構）', () => {
    assert(indexHtml.includes('id="taiex-highs-zoom-modal"'), '缺少放大彈窗');
    assert(indexHtml.includes('id="taiex-highs-zoom-chart"'), '缺少放大圖 canvas');
    assert(indexHtml.includes('onclick="openTaiexHighsZoom()"'), '小圖應可點擊放大');
    assert(run(`typeof createTaiexHighsChart`) === 'function', '應有共用建圖函數 createTaiexHighsChart');
    assert(run(`typeof openTaiexHighsZoom`) === 'function' && run(`typeof closeTaiexHighsZoom`) === 'function', '應有開關彈窗函數');
    const chart = run(`createTaiexHighsChart({ getContext: () => ({}) }, computeTaiexHighs([{date:'2026-01-05',open:100,high:200,low:90,close:150},{date:'2026-01-06',open:150,high:180,low:120,close:160},{date:'2026-01-07',open:160,high:170,low:140,close:165}], {open:160,high:175,low:155,close:165}, '2026-01-08'), buildTaiexRecentCandles([{date:'2026-01-05',open:100,high:200,low:90,close:150},{date:'2026-01-06',open:150,high:180,low:120,close:160},{date:'2026-01-07',open:160,high:170,low:140,close:165}], null, '2026-01-08'))`);
    assert(chart !== null && typeof chart === 'object', '共用建圖函數應能建立圖表');
});
test('大盤高點卡在指數條下方且預設折疊（index.html 結構）', () => {
    assert(indexHtml.includes('id="taiex-highs-card"'), '缺少大盤高點卡');
    assert(indexHtml.includes('id="taiex-highs-body" class="hidden"'), '展開區預設應 hidden（折疊）');
    assert(indexHtml.includes('id="taiex-highs-chart"'), '缺少高點圖 canvas');
    assert(indexHtml.indexOf('id="market-bar"') < indexHtml.indexOf('id="taiex-highs-card"'), '卡片應在指數條下方');
});
test('parseFinMindTaiexRows 對照 max→高/min→低、過濾無效列、日期舊→新', () => {
    const raw = [
        { date: '2026-01-07', open: 115, max: 130, min: 110, close: 125 },
        { date: '2026-01-05', open: 100, max: 110, min: 95, close: 105 },
        { date: '2026-01-06', open: 105, max: 120, min: 100, close: 0 },
        { date: '2026-01-08', open: 125, max: null, min: 120, close: 135 },
        { date: '', open: 1, max: 2, min: 1, close: 1 },
        { date: '2026-01-09', open: 'abc', max: 140, min: 120, close: 135 }
    ];
    const rows = run(`parseFinMindTaiexRows(${JSON.stringify(raw)})`);
    assert(rows.length === 2, '只保留 OHLC 皆有效且 close>0 的列: ' + rows.length);
    assert(rows[0].date === '2026-01-05' && rows[1].date === '2026-01-07', '日期舊→新排序');
    assert(rows[1].high === 130 && rows[1].low === 110, 'max→high、min→low 對照');
    assert(rows[0].open === 100 && rows[0].close === 105, 'open/close 對照');
    assert(run(`parseFinMindTaiexRows(null)`).length === 0, '非陣列回空陣列');
});
test('parseFugleTaiexRows 對照 high/low、過濾無效列、日期舊→新', () => {
    const raw = [
        { date: '2026-01-06', open: 105, high: 120, low: 100, close: 115 },
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-07', open: 115, high: 130, low: 110, close: -1 }
    ];
    const rows = run(`parseFugleTaiexRows(${JSON.stringify(raw)})`);
    assert(rows.length === 2 && rows[0].date === '2026-01-05' && rows[1].high === 120, 'Fugle 列正規化');
});
test('Fugle 備援查詢區間小於 1 年（常數與 URL）', () => {
    assert(run(`TAIEX_FUGLE_LOOKBACK_DAYS`) < 365, '回溯天數必須 < 365，避免 Fugle 回 400');
    const range = run(`getTaiexFugleDateRange(new Date(2026, 0, 10))`);
    assert(range.to === '2026-01-10', 'to=今天');
    const diffDays = Math.round((new Date(range.to) - new Date(range.from)) / 86400000);
    assert(diffDays === run(`TAIEX_FUGLE_LOOKBACK_DAYS`) && diffDays < 365, '區間天數=常數且 <365: ' + diffDays);
    const url = run(`buildTaiexFugleHistoryUrl('${range.from}', '${range.to}')`);
    assert(url.includes('/stock/historical/candles/IX0001') && url.includes(`from=${range.from}`) && url.includes(`to=${range.to}`), 'URL 帶入區間');
});
test('pickTaiexHistoryRows 主來源優先、為空才用備援', () => {
    const a = [{ date: '2026-01-05' }], b = [{ date: '2026-01-06' }];
    assert(run(`pickTaiexHistoryRows(${JSON.stringify(a)}, ${JSON.stringify(b)})`)[0].date === '2026-01-05', '主來源有資料優先');
    assert(run(`pickTaiexHistoryRows([], ${JSON.stringify(b)})`)[0].date === '2026-01-06', '主來源為空用備援');
    assert(run(`pickTaiexHistoryRows([], null)`).length === 0, '兩者皆空回空陣列');
});
test('buildTaiexRecentCandles 40 天歷史＋盤中今日 → 恰好 30 根、最後一根為盤中今日', () => {
    const history = [];
    for (let i = 0; i < 40; i++) {
        const d = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        history.push({ date: d, open: 100 + i, high: 105 + i, low: 95 + i, close: 102 + i });
    }
    const today = { open: 200, high: 210, low: 195, close: 205 };
    const candles = run(`buildTaiexRecentCandles(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-02-10')`);
    assert(candles.length === 30, '應回傳最近 30 根: ' + candles.length);
    const last = candles[candles.length - 1];
    assert(last.date === '2026-02-10', '最後一根日期為今日: ' + last.date);
    assert(last.open === 200 && last.high === 210 && last.low === 195 && last.close === 205, '最後一根使用盤中 OHLC');
    assert(candles[0].date === '2026-01-12', '由第 12 根歷史起算（41 根合併取後 30）: ' + candles[0].date);
    for (let i = 1; i < candles.length; i++) assert(candles[i].date > candles[i - 1].date, '日期嚴格舊→新');
});
test('buildTaiexRecentCandles 盤中覆蓋同日歷史列（不重複日期、根數正確）', () => {
    const history = [
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-06', open: 105, high: 120, low: 100, close: 115 },
        { date: '2026-01-07', open: 160, high: 170, low: 158, close: 168 }
    ];
    const today = { open: 160, high: 175, low: 155, close: 165 };
    const candles = run(`buildTaiexRecentCandles(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-07')`);
    assert(candles.length === 3, '同日不重複，仍為 3 根: ' + candles.length);
    assert(new Set(candles.map(c => c.date)).size === 3, '日期不重複');
    const last = candles[candles.length - 1];
    assert(last.date === '2026-01-07' && last.high === 175 && last.close === 165, '同日以盤中報價為準');
});
test('buildTaiexRecentCandles 不足 30 天 → 全部回傳且日期舊→新', () => {
    const history = [
        { date: '2026-01-07', open: 115, high: 120, low: 110, close: 118 },
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-06', open: 105, high: 118, low: 100, close: 112 }
    ];
    const candles = run(`buildTaiexRecentCandles(${JSON.stringify(history)}, null, '2026-01-10')`);
    assert(candles.length === 3, '不足 30 根全回: ' + candles.length);
    assert(candles[0].date === '2026-01-05' && candles[1].date === '2026-01-06' && candles[2].date === '2026-01-07', '未排序輸入也回舊→新');
    const five = run(`buildTaiexRecentCandles(${JSON.stringify(history)}, null, '2026-01-10', 2)`);
    assert(five.length === 2 && five[1].date === '2026-01-07', 'count 參數生效');
});
test('buildTaiexRecentCandles 無盤中報價 → 最後一根為最後一根歷史 K', () => {
    const history = [
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-06', open: 120, high: 130, low: 115, close: 125 },
        { date: '2026-01-08', open: 118, high: 125, low: 112, close: 122 }
    ];
    const candles = run(`buildTaiexRecentCandles(${JSON.stringify(history)}, null, '2026-01-10')`);
    const last = candles[candles.length - 1];
    assert(last.date === '2026-01-08' && last.high === 125 && last.close === 122, '週末情境最後一根=最後交易日: ' + last.date);
});
test('buildTaiexRecentCandles 過濾無效列（規則與 computeTaiexHighs 相同）', () => {
    const history = [
        { date: '2026-01-05', open: 100, high: 110, low: 95, close: 105 },
        { date: '2026-01-06', open: 105, high: 120, low: 100, close: 0 },
        { date: '2026-01-07', open: 115, high: null, low: 110, close: 125 },
        { date: '', open: 1, high: 2, low: 1, close: 1 },
        { date: '2026-01-08', open: -5, high: 130, low: 110, close: 125 },
        { d: '2026-01-09', o: 120, h: 128, l: 118, c: 126 }
    ];
    const candles = run(`buildTaiexRecentCandles(${JSON.stringify(history)}, null, '2026-01-10')`);
    assert(candles.length === 2, '只保留 OHLC 皆有效且 >0 的列: ' + candles.length);
    assert(candles[0].date === '2026-01-05' && candles[1].date === '2026-01-09', '有效列舊→新');
    assert(candles[1].high === 128 && candles[1].low === 118, '支援 d/o/h/l/c 短欄位正規化');
    assert(run(`buildTaiexRecentCandles(null, null, '2026-01-10')`).length === 0, '非陣列回空陣列');
});

// ---------- waterlevel: 歷史合併與批次抓取目標 ----------
test('mergeHistoryRows 補上缺漏日期', () => {
    const existing = [
        { d: '2026-01-05', o: 10, h: 11, l: 9, c: 10, v: 100 },
        { d: '2026-01-07', o: 12, h: 13, l: 11, c: 12, v: 100 }
    ];
    const fetched = [
        { d: '2026-01-06', o: 11, h: 12, l: 10, c: 11, v: 100 },
        { d: '2026-01-08', o: 13, h: 14, l: 12, c: 13, v: 100 }
    ];
    const merged = run(`mergeHistoryRows(${JSON.stringify(existing)}, ${JSON.stringify(fetched)})`);
    assert(merged.length === 4 && merged.map(r => r.d).join(',') === '2026-01-05,2026-01-06,2026-01-07,2026-01-08', '缺日已補齊且升序: ' + merged.map(r => r.d).join(','));
});
test('mergeHistoryRows 新抓資料覆蓋同日舊列', () => {
    const existing = [{ d: '2026-01-05', o: 10, h: 11, l: 9, c: 10, v: 100 }];
    const fetched = [{ d: '2026-01-05', o: 20, h: 22, l: 19, c: 21, v: 200 }];
    const merged = run(`mergeHistoryRows(${JSON.stringify(existing)}, ${JSON.stringify(fetched)})`);
    assert(merged.length === 1 && merged[0].c === 21 && merged[0].v === 200, '同日以新資料為準');
});
test('mergeHistoryRows 排序且無重複日期', () => {
    const existing = [
        { d: '2026-01-08', o: 13, h: 14, l: 12, c: 13, v: 1 },
        { d: '2026-01-05', o: 10, h: 11, l: 9, c: 10, v: 1 }
    ];
    const fetched = [
        { d: '2026-01-08', o: 13, h: 14, l: 12, c: 13, v: 1 },
        { d: '2026-01-06', o: 11, h: 12, l: 10, c: 11, v: 1 }
    ];
    const merged = run(`mergeHistoryRows(${JSON.stringify(existing)}, ${JSON.stringify(fetched)})`);
    const dates = merged.map(r => r.d);
    assert(dates.join(',') === '2026-01-05,2026-01-06,2026-01-08', '升序去重: ' + dates.join(','));
    assert(new Set(dates).size === dates.length, '無重複日期');
});
test('mergeHistoryRows 空舊資料 → 回傳新資料（升序）', () => {
    const fetched = [
        { d: '2026-01-07', o: 12, h: 13, l: 11, c: 12, v: 1 },
        { d: '2026-01-05', o: 10, h: 11, l: 9, c: 10, v: 1 }
    ];
    const merged = run(`mergeHistoryRows([], ${JSON.stringify(fetched)})`);
    assert(merged.length === 2 && merged[0].d === '2026-01-05' && merged[1].d === '2026-01-07', '空舊資料直接回新資料升序');
    assert(run(`mergeHistoryRows(null, ${JSON.stringify(fetched)})`).length === 2, '舊資料非陣列亦可');
});
test('collectHistoryFetchTargets 持股＋追蹤都入列，同代號兩邊各一份', () => {
    const fakeState = {
        stocks: [{ symbol: '00631L' }, { symbol: '00685L' }],
        watchStocks: [{ symbol: '0050' }, { symbol: '00631L' }]
    };
    const targets = run(`collectHistoryFetchTargets(${JSON.stringify(fakeState)})`);
    assert(targets.length === 4, '總數 = 持股 2 + 追蹤 2: ' + targets.length);
    assert(targets.filter(t => t.symbol === '00631L').length === 2, '00631L 在持股與追蹤各出現一次，不去重');
    assert(run(`collectHistoryFetchTargets({ stocks: [], watchStocks: [{ symbol: '2330' }] })`).length === 1, '無持股時追蹤仍入列');
    assert(run(`collectHistoryFetchTargets({})`).length === 0, '空 state 回空陣列');
});


// ---------- 階段一：跨來源防重 / lowPrice 污染 / 現金分類 ----------
const CSV_750 = '股名,日期,成交股數,淨收付,成交單價,成交價金,手續費,交易稅,稅款,委託書號,幣別,備註\n'
    + '群益臺灣加權正2,2026/12/15,750,"-5,154",6.87,"5,152",2,0,0,k04sP,台幣,';
const JSON_SPLIT_750 = JSON.stringify([
    { id: '20261215-k04sP', date: '2026-12-15', symbol: '00685L', name: '群益臺灣加權正2', type: 'buy', shares: 654, price: 6.87, fee: 1, tax: 0, netAmount: 4494 },
    { id: '20261215-k04sP-2', date: '2026-12-15', symbol: '00685L', name: '群益臺灣加權正2', type: 'buy', shares: 96, price: 6.87, fee: 0, tax: 0, netAmount: 660 }
]);
test('跨來源防重：CSV 750 先匯，TG JSON 654+96 整組跳過', () => {
    run(`state.stocks = []; state.watchStocks = []; state.cash = 100000;`);
    const r1 = run(`importBrokerCsvText(${JSON.stringify(CSV_750)})`);
    assert(r1.imported === 1 && run(`state.stocks[0].shares`) === 750, 'CSV 入 750 股');
    approx(run(`state.cash`), 100000 - 5154, 0.001, '現金扣一次');
    const r2 = run(`importPastedTrades(${JSON.stringify(JSON_SPLIT_750)}, { syncCash: true })`);
    assert(r2.imported === 0 && r2.skippedDup === 2 && r2.conflicts.length === 0, 'JSON 拆筆整組判重複: ' + JSON.stringify(r2));
    assert(run(`state.stocks[0].shares`) === 750, '股數不重複增加');
    approx(run(`state.cash`), 100000 - 5154, 0.001, '現金不重扣');
});
test('跨來源防重：TG JSON 654+96 先匯，CSV 750 整組跳過', () => {
    run(`state.stocks = []; state.watchStocks = []; state.cash = 100000;`);
    const r1 = run(`importPastedTrades(${JSON.stringify(JSON_SPLIT_750)}, { syncCash: true })`);
    assert(r1.imported === 2 && run(`state.stocks[0].shares`) === 750, 'JSON 入 654+96=750 股');
    approx(run(`state.cash`), 100000 - 5154, 0.001, '現金扣 4494+660');
    const r2 = run(`importBrokerCsvText(${JSON.stringify(CSV_750)})`);
    assert(r2.imported === 0 && r2.skippedDup === 1 && r2.conflicts.length === 0, 'CSV 合併筆判重複: ' + JSON.stringify(r2));
    assert(run(`state.stocks[0].shares`) === 750, '股數維持 750');
    approx(run(`state.cash`), 100000 - 5154, 0.001, '現金不重扣');
});
test('跨來源防重：部分重疊警告且不自動入帳', () => {
    run(`state.stocks = []; state.watchStocks = []; state.cash = 100000;`);
    const partial = JSON.stringify([JSON.parse(JSON_SPLIT_750)[0]]);
    run(`importPastedTrades(${JSON.stringify(partial)}, { syncCash: true })`);
    assert(run(`state.stocks[0].shares`) === 654, '先入 654 股');
    const r = run(`importBrokerCsvText(${JSON.stringify(CSV_750)})`);
    assert(r.imported === 0 && r.conflicts.length === 1 && r.conflicts[0].baseId === '20261215-k04sP', '部分重疊回報衝突: ' + JSON.stringify(r));
    assert(run(`state.stocks[0].shares`) === 654, '衝突組不入帳，股數維持 654');
});
test('adjustForStockSplits 純函數不改寫輸入', () => {
    const raw = [
        { d: '2026-03-30', o: 440, h: 450, l: 430, c: 440, v: 100 },
        { d: '2026-03-31', o: 20, h: 21, l: 19, c: 20, v: 2200 }
    ];
    const adj = run(`adjustForStockSplits(${JSON.stringify(raw)})`);
    approx(adj[0].c, 20, 0.001, '分割前價格除以倍數');
    assert(raw[0].c === 440, '輸入列未被改寫');
});
test('mergeHistoryRows 冪等：重複抓取三次數值不變', () => {
    const existing = [{ d: '2026-03-27', o: 20, h: 20.5, l: 19.5, c: 20, v: 2000 }];
    const fetched = [
        { d: '2026-03-30', o: 440, h: 450, l: 430, c: 440, v: 100 },
        { d: '2026-03-31', o: 20, h: 21, l: 19, c: 20, v: 2200 },
        { d: '2026-04-01', o: 21, h: 22, l: 20, c: 21.5, v: 2000 }
    ];
    const once = run(`mergeHistoryRows(${JSON.stringify(existing)}, ${JSON.stringify(fetched)})`);
    const twice = run(`mergeHistoryRows(${JSON.stringify(once)}, ${JSON.stringify(fetched)})`);
    const thrice = run(`mergeHistoryRows(${JSON.stringify(twice)}, ${JSON.stringify(fetched)})`);
    assert(JSON.stringify(once) === JSON.stringify(thrice), '三次合併結果一致');
    approx(once.find(r => r.d === '2026-03-27').c, 20, 0.001, '視窗外已校正舊列不被重複除');
    approx(Math.min(...once.map(r => r.l)), 19, 0.001, 'lowPrice 合理');
});
test('mergeHistoryRows 清除污染列、sanitizeStockHistory 清 lowPrice', () => {
    const existing = [
        { d: '2025-11-17', o: 2.4e-36, h: 2.4e-36, l: 2.4e-36, c: 2.4e-36, v: 5e44 },
        { d: '2026-12-15', o: 21.59, h: 21.8, l: 21.09, c: 21.15, v: 100 }
    ];
    const merged = run(`mergeHistoryRows(${JSON.stringify(existing)}, [])`);
    assert(merged.length === 1 && merged[0].d === '2026-12-15', '污染列被清除');
    const stock = run(`sanitizeStockHistory({ symbol: '00631L', lowPrice: 2.4e-36, lowDate: '2025-11-17', historyFetchedDate: '2026-12-16', historyData: ${JSON.stringify(existing)} })`);
    assert(stock.lowPrice === null && stock.lowDate === null && stock.historyFetchedDate === null, 'lowPrice 歸 null 待重抓');
    assert(stock.historyData.length === 1, 'historyData 污染列清除');
});
test('現金流分類與金額到元', () => {
    run(`state.cashFlows = [];`);
    const f = run(`recordCashFlow(100.6, '2026-12-16', '入金', 'deposit')`);
    assert(f.amount === 101 && f.type === 'deposit', '入金四捨五入到元且帶 type');
    const old = run(`normalizeCashFlows([{ id: 'x', amount: 1.349999999976717, date: '2026-11-19', note: '手動調整現金' }])`);
    assert(old[0].amount === 1 && old[0].type === 'manual', '舊資料尾數清除、type 預設 manual');
    const bad = run(`normalizeCashFlow({ amount: -50.4, type: 'bogus' })`);
    assert(bad.amount === -50 && bad.type === 'manual', '非法 type 歸 manual');
    assert(run(`CASH_FLOW_TYPE_LABELS.withdraw`) === '出金', '類型標籤');
});
test('calculateTradingCost 淨收付到元', () => {
    const c = run(`calculateTradingCost({ type: 'buy', price: 21.37, shares: 50, stock: { symbol: '00631L' }, feeOverride: 0 })`);
    assert(c.netAmount === 1069, '價金 1068.5 四捨五入到元: ' + c.netAmount);
});

test('每日首次開啟自動快照：同日不重複、隔日新建（Asia/Taipei 日期）', () => {
    run(`localStorage.removeItem('mce_snapshots');`);
    // 台北 2026-12-16 01:00 = UTC 12-15 17:00，舊邏輯用 UTC 日期字串會誤判
    assert(run(`ensureDailySnapshot(new Date('2026-12-15T17:00:00Z'))`) === true, '首次開啟建立');
    assert(run(`ensureDailySnapshot(new Date('2026-12-16T10:00:00Z'))`) === false, '同日（台北）第二次開啟不重複建');
    assert(run(`listLocalSnapshots().filter(s => s.reason === 'auto-daily').length`) === 1);
    assert(run(`listLocalSnapshots()[0].date`) === '2026-12-16', '記錄台北日期');
    assert(run(`ensureDailySnapshot(new Date('2026-12-16T17:30:00Z'))`) === true, '隔日（台北 12-17）新建');
    assert(run(`listLocalSnapshots().filter(s => s.reason === 'auto-daily').length`) === 2);
});
test('快照保留：自動保留最近 7 份刪最舊、手動不刪', () => {
    run(`localStorage.removeItem('mce_snapshots'); createLocalSnapshot('manual', new Date('2026-12-01T00:00:00Z'));`);
    for (let d = 2; d <= 10; d++) {
        run(`createLocalSnapshot('auto-daily', new Date('2026-12-${String(d).padStart(2, '0')}T00:00:00Z'))`);
    }
    const autos = run(`listLocalSnapshots().filter(s => s.reason === 'auto-daily').map(s => s.date)`);
    assert(autos.length === 7, '自動快照保留 7 份: ' + autos.length);
    assert(!autos.includes('2026-12-02') && !autos.includes('2026-12-03'), '最舊兩份被刪');
    assert(run(`listLocalSnapshots().some(s => s.reason === 'manual')`), '手動快照保留');
    run(`localStorage.removeItem('mce_snapshots');`);
});

// ---------- Gist 自動上傳（階段二） ----------
async function asyncTests() {
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    async function atest(name, fn) {
        try { await fn(); passed++; console.log(`  ok - ${name}`); }
        catch (e) { failed++; console.error(`  FAIL - ${name}: ${e.message}`); }
    }
    run(`gistAutoUploadDelayMs = 30; state.gistToken = 'test-token'; state.gistId = 'gist123';
         state.gistAutoUpload = true; state.gistLastSyncAt = '2026-12-16T00:00:00Z';
         gistLastUploadedFingerprint = ''; gistConflictFingerprint = '';`);
    await atest('Gist 自動上傳：變更後 debounce 觸發、成功更新同步時間', async () => {
        run(`window.__calls = [];
             gistApi = async (path, options = {}) => { window.__calls.push((options.method || 'GET') + ' ' + path);
                 return (options.method === 'PATCH') ? { id: 'gist123', updated_at: '2026-12-16T01:00:00Z' }
                                                    : { updated_at: '2026-12-16T00:00:00Z' }; };`);
        run(`state.cash = 123456; saveState(); state.cash = 123457; saveState();`);
        await sleep(120);
        const calls = run(`window.__calls.join(',')`);
        assert(calls === 'GET /gist123,PATCH /gist123', 'debounce 只上傳一次: ' + calls);
        assert(run(`state.gistLastSyncAt`) === '2026-12-16T01:00:00Z', '同步時間更新為伺服器 updated_at');
        run(`saveState();`); // 無變更不應再上傳
        await sleep(80);
        assert(run(`window.__calls.length`) === 2, '無資料變更不重複上傳');
    });
    await atest('Gist 自動上傳：未設定 token/id 或未開啟不動作', async () => {
        run(`window.__calls = []; gistApi = async () => { window.__calls.push('x'); return {}; };
             state.gistAutoUpload = false; state.cash = 1; saveState();
             state.gistAutoUpload = true; state.gistToken = ''; state.cash = 2; saveState();
             state.gistToken = 'test-token'; state.gistId = ''; state.cash = 3; saveState();`);
        await sleep(80);
        assert(run(`window.__calls.length`) === 0, '未設定不呼叫 API');
        run(`state.gistId = 'gist123';`);
    });
    await atest('Gist 自動上傳：雲端較新時衝突停下、不覆蓋', async () => {
        run(`window.__calls = []; window.__confirmMsg = '';
             showConfirm = (msg, cb) => { window.__confirmMsg = msg; };
             gistApi = async (path, options = {}) => { window.__calls.push(options.method || 'GET');
                 return { updated_at: '2026-12-16T02:00:00Z' }; };
             state.gistLastSyncAt = '2026-12-16T01:00:00Z'; state.cash = 999; saveState();`);
        await sleep(120);
        assert(run(`window.__calls.join(',')`) === 'GET', '只檢查、不 PATCH: ' + run(`window.__calls.join(',')`));
        assert(run(`window.__confirmMsg`).includes('覆蓋'), '有衝突提示');
        run(`saveState();`); // 同一份資料不連環提示
        await sleep(80);
        assert(run(`window.__calls.length`) === 1, '衝突後同資料不重複提示');
    });
    await atest('備份不含 token', async () => {
        const json = run(`JSON.stringify(buildBackupData())`);
        assert(!json.includes('test-token') && !json.includes('gistToken'), 'token 不進備份');
    });
    // ---------- 開啟自動拉取同步 ----------
    await atest('自動拉取判定：雲端新/本機新/衝突/無 token 四情境', async () => {
        const base = { enabled: true, hasToken: true, hasId: true, remoteUpdatedAt: 200000, lastSyncAt: 100000, localModifiedAt: 90000, localFingerprint: 'A', syncedFingerprint: 'A' };
        assert(run(`decideGistPullSync(${JSON.stringify(base)})`) === 'pull', '雲端新且本機無變更→pull');
        assert(run(`decideGistPullSync(${JSON.stringify({ ...base, remoteUpdatedAt: 90000 })})`) === 'none', '本機較新→none 不拉');
        assert(run(`decideGistPullSync(${JSON.stringify({ ...base, localFingerprint: 'B' })})`) === 'conflict', '兩邊都改→conflict');
        assert(run(`decideGistPullSync(${JSON.stringify({ ...base, hasToken: false })})`) === 'skip', '無 token→skip');
        assert(run(`decideGistPullSync(${JSON.stringify({ ...base, enabled: false })})`) === 'skip', '開關關→skip');
    });
    await atest('自動拉取：雲端較新自動還原、更新 lastSync、不覆寫 token', async () => {
        run(`state.gistAutoSync = true; state.gistAutoUpload = false; state.gistToken = 'test-token'; state.gistId = 'gist123';
             state.gistLastSyncAt = '2026-12-16T00:00:00Z'; state.cash = 111; state.stocks = [];
             markGistUploaded();
             window.__confirmMsg = '';
             showConfirm = (msg, cb) => { window.__confirmMsg = msg; };
             gistApi = async () => ({ updated_at: '2026-12-16T03:00:00Z', files: { 'rebalance-backup.json': { content: JSON.stringify({ cash: 777, stocks: [], watchStocks: [], cashFlows: [], dividends: [] }) } } });`);
        const decision = await run(`maybeAutoGistSync()`);
        assert(decision === 'pull', 'decision=' + decision);
        assert(run(`state.cash`) === 777, '已拉取雲端現金');
        assert(run(`state.gistLastSyncAt`) === '2026-12-16T03:00:00Z', 'lastSync 更新');
        assert(run(`state.gistToken`) === 'test-token' && run(`state.gistAutoSync`) === true, 'token/開關保留');
        assert(run(`window.__confirmMsg`) === '', '自動拉取不跳確認');
        assert(run(`listLocalSnapshots().some(s => s.reason === 'before-import')`), '還原前有快照');
    });
    await atest('自動拉取：兩邊都改跳衝突提示、預設保留本機；無 token 安靜跳過', async () => {
        run(`state.cash = 555; localStorage.setItem('mce_gist_synced_fingerprint', 'stale-fp');
             state.gistLastSyncAt = '2026-12-16T00:00:00Z'; window.__confirmMsg = ''; window.__confirmCb = null;
             showConfirm = (msg, cb) => { window.__confirmMsg = msg; window.__confirmCb = cb; };`);
        const decision = await run(`maybeAutoGistSync()`);
        assert(decision === 'conflict', 'decision=' + decision);
        assert(run(`window.__confirmMsg`).includes('保留本機'), '衝突提示含保留本機選項');
        assert(run(`state.cash`) === 555, '未確認前不覆蓋本機');
        run(`window.__calls = []; gistApi = async () => { window.__calls.push('x'); return {}; }; state.gistToken = '';`);
        assert(await run(`maybeAutoGistSync()`) === 'skip', '無 token skip');
        assert(run(`window.__calls.length`) === 0, '無 token 不呼叫 API');
        run(`state.gistAutoSync = false;`);
    });
    // ---------- 待入帳成交自動入帳（pending-trades.json） ----------
    await atest('pending 寫入只更新 gist 時間、備份未變時不誤判拉取/衝突', async () => {
        run(`state.gistAutoSync = true; state.gistAutoUpload = false; state.gistToken = 'test-token'; state.gistId = 'gist123';
             state.gistLastSyncAt = '2026-12-16T00:00:00Z'; state.cash = 424242; state.stocks = [];
             localStorage.setItem('mce_gist_synced_fingerprint', 'stale-fp');
             window.__confirmMsg = ''; showConfirm = (msg, cb) => { window.__confirmMsg = msg; };
             gistApi = async () => ({ updated_at: '2026-12-16T05:00:00Z', files: {
                 'rebalance-backup.json': { content: JSON.stringify(buildBackupData()) },
                 'pending-trades.json': { content: JSON.stringify({ trades: [] }) } } });`);
        assert(await run(`maybeAutoGistSync()`) === 'none', '備份內容相同應為 none');
        assert(run(`window.__confirmMsg`) === '', '不跳衝突提示');
        assert(run(`state.cash`) === 424242, '不還原覆蓋本機');
    });
    await atest('待入帳成交：自動入帳同步現金、提示、清空 pending；重跑防重不重複扣款', async () => {
        run(`state.gistAutoSync = false; state.gistAutoImportPending = true;
             state.gistToken = 'test-token'; state.gistId = 'gist123';
             state.stocks = []; state.cash = 100000;
             window.__calls = []; window.__toasts = [];
             showToast = (msg) => { window.__toasts.push(msg); };
             window.__origUpdateAllData = updateAllData; updateAllData = () => {};
             if (typeof renderTradeTab === 'function') { window.__origRenderTradeTab = renderTradeTab; renderTradeTab = () => {}; }
             gistApi = async (path, options = {}) => {
                 window.__calls.push({ method: options.method || 'GET', body: options.body || '' });
                 if (options.method === 'PATCH') return { id: 'gist123', updated_at: '2026-12-16T06:00:00Z' };
                 return { updated_at: '2026-12-16T05:30:00Z', files: { 'pending-trades.json': { content: JSON.stringify({ trades: [
                     { id: '20261216-pending1', date: '2026-12-16', symbol: '00631L', name: '元大台灣50正2', type: 'buy', shares: 100, price: 20, fee: 1, tax: 0, netAmount: 2001 }
                 ] }) } } };
             };`);
        const r1 = await run(`maybeAutoImportPendingTrades()`);
        assert(r1.status === 'imported' && r1.imported === 1 && r1.cleared === true, JSON.stringify(r1));
        assert(run(`state.stocks.find(s => s.symbol === '00631L').shares`) === 100, '股數入帳');
        approx(run(`state.cash`), 97999, 0.001, '現金依 netAmount 同步');
        assert(run(`window.__toasts.join('|')`).includes('已自動入帳 1 筆成交'), '有入帳提示');
        const patch = run(`window.__calls.find(c => c.method === 'PATCH')`);
        assert(patch && JSON.parse(patch.body).files['pending-trades.json'].content.includes('"trades": []'), 'pending 已清空');
        const r2 = await run(`maybeAutoImportPendingTrades()`);
        assert(r2.imported === 0 && r2.skippedDup === 1, '重跑防重略過: ' + JSON.stringify(r2));
        approx(run(`state.cash`), 97999, 0.001, '重跑不重複扣現金');
        assert(run(`window.__toasts.length`) === 1, '全部防重時安靜不提示');
    });
    await atest('待入帳成交：無 token 只入帳不清檔；格式錯誤不入帳不清檔；開關關不呼叫', async () => {
        run(`state.stocks = []; state.cash = 50000; state.gistToken = ''; window.__calls = []; window.__toasts = [];
             gistApi = async (path, options = {}) => {
                 window.__calls.push(options.method || 'GET');
                 return { files: { 'pending-trades.json': { content: JSON.stringify({ trades: [
                     { id: '20261216-pending2', date: '2026-12-16', symbol: '00685L', name: '群益臺灣加權正2', type: 'buy', shares: 200, price: 7, fee: 1, tax: 0, netAmount: 1401 }
                 ] }) } } };
             };`);
        const r = await run(`maybeAutoImportPendingTrades()`);
        assert(r.imported === 1 && r.cleared === false, '無 token 入帳但不清檔: ' + JSON.stringify(r));
        assert(run(`window.__calls.join(',')`) === 'GET', '無 token 不 PATCH');
        run(`state.gistToken = 'test-token'; window.__calls = [];
             gistApi = async (path, options = {}) => { window.__calls.push(options.method || 'GET');
                 return { files: { 'pending-trades.json': { content: '{"trades":[{"id":"bad"}]}' } } }; };`);
        const bad = await run(`maybeAutoImportPendingTrades()`);
        assert(bad.status === 'invalid' && bad.imported === 0, '格式錯誤不入帳');
        assert(run(`window.__calls.join(',')`) === 'GET', '格式錯誤不清檔');
        run(`state.gistAutoImportPending = false; window.__calls = [];`);
        assert((await run(`maybeAutoImportPendingTrades()`)).status === 'skip', '開關關 skip');
        assert(run(`window.__calls.length`) === 0, '開關關不呼叫 API');
        run(`state.gistAutoImportPending = true;
             updateAllData = window.__origUpdateAllData;
             if (window.__origRenderTradeTab) renderTradeTab = window.__origRenderTradeTab;`);
    });
    await atest('每日雲端備份：變更上傳關閉也上傳、無變更仍 PATCH、同日不重複', async () => {
        run(`state.gistAutoUpload = false; state.gistDailyBackup = true;
             state.gistToken = 'test-token'; state.gistId = 'gist123';
             state.gistLastSyncAt = '2026-12-16T00:00:00Z'; state.cash = 424242; state.stocks = [];
             markGistUploaded(); localStorage.removeItem('mce_gist_daily_backup_date');
             window.__calls = [];
             gistApi = async (path, options = {}) => { window.__calls.push(options.method || 'GET');
                 return (options.method === 'PATCH') ? { updated_at: '2026-12-17T01:00:00Z' }
                                                    : { updated_at: '2026-12-16T00:00:00Z' }; };`);
        // 台北 2026-12-17 09:24 = UTC 01:24
        const r = await run(`maybeDailyGistBackup(new Date('2026-12-17T01:24:00Z'))`);
        assert(r === 'uploaded', '每日備份上傳: ' + r);
        assert(run(`window.__calls.join(',')`) === 'GET,PATCH', '無變更仍 PATCH: ' + run(`window.__calls.join(',')`));
        assert(run(`localStorage.getItem('mce_gist_daily_backup_date')`) === '2026-12-17', '記錄台北日期');
        const r2 = await run(`maybeDailyGistBackup(new Date('2026-12-17T10:00:00Z'))`);
        assert(r2 === 'skip' && run(`window.__calls.length`) === 2, '同日第二次開啟跳過');
    });
    await atest('每日雲端備份：衝突不覆蓋、失敗不記錄日期', async () => {
        run(`localStorage.removeItem('mce_gist_daily_backup_date');
             state.gistLastSyncAt = '2026-12-16T00:00:00Z'; state.cash = 111;
             localStorage.setItem('mce_gist_synced_fingerprint', 'stale-fp');
             window.__calls = []; window.__toasts = [];
             showToast = (m) => { window.__toasts.push(m); };
             gistApi = async (path, options = {}) => { window.__calls.push(options.method || 'GET');
                 return { updated_at: '2026-12-17T02:00:00Z', files: { 'rebalance-backup.json': { content: JSON.stringify({ cash: 999, stocks: [], watchStocks: [], cashFlows: [], dividends: [] }) } } }; };`);
        const r = await run(`maybeDailyGistBackup(new Date('2026-12-17T03:00:00Z'))`);
        assert(r === 'conflict', '衝突停下: ' + r);
        assert(run(`window.__calls.join(',')`) === 'GET', '衝突不 PATCH');
        assert(run(`localStorage.getItem('mce_gist_daily_backup_date')`) === null, '衝突不記錄日期');
        run(`gistApi = async () => { throw new Error('network down'); }; gistAutoUploadErrorNotified = false;`);
        const r2 = await run(`maybeDailyGistBackup(new Date('2026-12-17T04:00:00Z'))`);
        assert(r2 === 'error', '失敗回 error: ' + r2);
        assert(run(`localStorage.getItem('mce_gist_daily_backup_date')`) === null, '失敗不記錄日期，下次重試');
        run(`state.gistToken = ''; window.__calls = []; gistApi = async () => { window.__calls.push('x'); return {}; };`);
        assert((await run(`maybeDailyGistBackup(new Date('2026-12-17T05:00:00Z'))`)) === 'skip', '無 token 安靜跳過');
        assert(run(`window.__calls.length`) === 0, '無 token 不呼叫 API');
    });
    run(`state.gistAutoUpload = false; state.gistToken = ''; state.gistId = '';`);
}


// ---------- 補倉監看（rebalance.js computeTopUpWatch） ----------
test('監看參數由目標推導：邊界17、取消18.5、10天', () => {
    const p = run(`topUpWatchParams(20)`);
    assert(p.boundary === 17 && p.cancelWater === 18.5 && p.maxDays === 10, JSON.stringify(p));
});
test('未監看：距邊界金額與跌幅', () => {
    // 股票 73,758 / 總 391,396（水位18.84%）：跌到17%需股票再跌 (73758-0.17*391396)/0.83 ≈ 8,700
    const r = run(`computeTopUpWatch({targetStockRatio:20, waterPct:18.84, stockValue:73758, total:391396, watch:{}, today:'2026-12-16', taiexRows:[]})`);
    assert(r.status === 'normal', r.status);
    approx(r.distanceAmount, 8700, 5, '距邊界金額');
    approx(r.distancePct, 11.8, 0.2, '距邊界跌幅%');
});
test('水位跌破邊界進入監看；回到邊界上不取消（邊界非取消門檻）', () => {
    const r1 = run(`computeTopUpWatch({targetStockRatio:20, waterPct:16.4, stockValue:65000, total:396000, watch:{}, today:'2026-12-16', taiexRows:[]})`);
    assert(r1.status === 'armed' && r1.watch.armedSince === '2026-12-16' && r1.dayCount === 1, JSON.stringify(r1));
    const r2 = run(`computeTopUpWatch({targetStockRatio:20, waterPct:17.5, stockValue:69000, total:394000, watch:{armedSince:'2026-12-16'}, today:'2026-12-17', taiexRows:[{date:'2026-12-16',high:36694,close:36102}]})`);
    assert(r2.status === 'armed', '17.5% 仍監看: ' + r2.status);
    approx(r2.bThreshold, 36694, 0.01, 'B觸發價=前日高');
});
test('B觸發：收盤站上前日高→triggered；水位>18.5→小缺口取消', () => {
    const rows = `[{date:'2026-12-15',high:36694,close:36102},{date:'2026-12-16',high:36800,close:36750}]`;
    const r = run(`computeTopUpWatch({targetStockRatio:20, waterPct:17.2, stockValue:68000, total:395000, watch:{armedSince:'2026-12-15'}, today:'2026-12-17', taiexRows:${rows}})`);
    assert(r.status === 'triggered' && r.watch.triggeredDate === '2026-12-16', JSON.stringify(r));
    const r2 = run(`computeTopUpWatch({targetStockRatio:20, waterPct:19.0, stockValue:75000, total:395000, watch:{armedSince:'2026-12-15'}, today:'2026-12-17', taiexRows:${rows}})`);
    assert(r2.status === 'cancelled-small-gap' && !r2.watch.armedSince, JSON.stringify(r2));
});
test('監看滿10交易日未觸發→取消；水位回目標→結案', () => {
    const r = run(`computeTopUpWatch({targetStockRatio:20, waterPct:16.0, stockValue:63000, total:394000, watch:{armedSince:'2026-12-01'}, today:'2026-12-16', taiexRows:[]})`);
    assert(r.status === 'cancelled-timeout' && r.estimatedDays === true, JSON.stringify(r));
    const r2 = run(`computeTopUpWatch({targetStockRatio:20, waterPct:20.1, stockValue:80000, total:398000, watch:{armedSince:'2026-12-15'}, today:'2026-12-16', taiexRows:[]})`);
    assert(r2.status === 'normal' && !r2.watch.armedSince, JSON.stringify(r2));
});
test('百分比一位小數：股票%+現金%=100.0', () => {
    const cashRatio = 317638.5 / 391396.1 * 100;
    const stockRatio = 100 - cashRatio;
    const sum = Number(stockRatio.toFixed(1)) + Number(cashRatio.toFixed(1));
    approx(sum, 100.0, 0.051, '加總');
    const aJs = fs.readFileSync(path.join(root, 'assets.js'), 'utf8');
    assert(!aJs.includes('Math.round(metrics.displayCashRatio)'), '現金比例不再取整');
    assert(aJs.includes('displayCashRatio.toFixed(1)'), '現金比例一位小數');
});
test('容許偏差新安裝預設3、監看邊界註明與偏差分開', () => {
    const sJs = fs.readFileSync(path.join(root, 'state.js'), 'utf8');
    assert(sJs.includes("mce_deviation'))) ? parseFloat(localStorage.getItem('mce_deviation')) : 3"), 'deviation 預設3');
    const h = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert(h.includes('id="topup-watch-line"'), '水位卡有監看狀態行');
});

// ---------- 階段四：版本提示＋備份瘦身 ----------
test('版本常數一致：APP_VERSION 與 sw CACHE_NAME 同版', () => {
    const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
    const m = sw.match(/rebalance-shell-(v\d+)/);
    assert(m && run('APP_VERSION') === m[1], `APP_VERSION=${run('APP_VERSION')} sw=${m && m[1]}`);
    assert(sw.includes('SKIP_WAITING') && sw.includes('GET_VERSION'), 'SW 支援更新訊息');
    const h = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert(h.includes('id="app-version"') && h.includes('initVersionCheck'), '設定頁顯示版號並啟動檢查');
});
test('備份瘦身：預設排除 historyData、完整備份保留', () => {
    run(`state.stocks = [{ symbol:'00631L', name:'正2', shares:100, historyData:[{d:'2026-12-15',o:21,h:22,l:20,c:21,v:1}], historyFetchedDate:'2026-12-15', transactions:[] }];
         state.watchStocks = [{ symbol:'2330', name:'台積電', historyData:[{d:'2026-12-15',o:1,h:1,l:1,c:1,v:1}] }];`);
    const slim = run(`buildBackupData()`);
    assert(!('historyData' in slim.stocks[0]) && !('historyData' in slim.watchStocks[0]), '瘦身備份無 historyData');
    assert(slim.stocks[0].historyFetchedDate === null, '瘦身後抓取日期清空待重抓');
    assert(run(`state.stocks[0].historyData.length`) === 1, '不改動記憶體原資料');
    const full = run(`buildBackupData({ includeHistory: true })`);
    assert(full.stocks[0].historyData.length === 1, '完整備份保留歷史');
});
test('無 history 備份匯入相容：補空陣列不報錯', () => {
    run(`state.finmindToken = '';`);
    const slim = run(`JSON.parse(JSON.stringify(buildBackupData()))`);
    run(`processImport(${JSON.stringify(slim)})`);
    assert(run(`Array.isArray(state.stocks[0].historyData) && state.stocks[0].historyData.length === 0`), '持股 history 補空陣列');
    assert(run(`Array.isArray(state.watchStocks[0].historyData)`), '追蹤股 history 補空陣列');
    assert(run(`state.stocks[0].shares`) === 100, '股數保留');
});
test('舊格式完整備份匯入相容：history 保留', () => {
    const old = { version:'14.0', cash: 1000, stocks: [{ symbol:'00631L', name:'正2', shares:50, historyData:[{d:'2026-12-15',o:21,h:22,l:20,c:21,v:1}], historyFetchedDate:'2026-12-15', transactions:[] }], watchStocks: [] };
    run(`processImport(${JSON.stringify(old)})`);
    assert(run(`state.stocks[0].historyData.length`) === 1, '舊備份歷史保留');
    assert(run(`state.stocks[0].historyFetchedDate`) === '2026-12-15', '抓取日期保留');
});

// ---------- 績效歸因（TWR vs 0050 vs 現金） ----------
test('績效歸因 TWR 排除中途入金（已知現金流情境）', () => {
    // 1/5 入金10萬買1000股@100；1/6 收盤110（+10%）同日再入金5萬；1/7 收盤121
    // TWR：1/6 +10%（入金不算獲利）；1/7 盈虧11,000/前日總資產160,000=+6.875%
    // 鏈結 = 1.10*1.06875-1 = +17.56%，不是把入金算進去的假報酬
    run(`state.cash = 50000; state.cashFlows = [{date:'2026-01-05',amount:100000,type:'deposit'},{date:'2026-01-06',amount:50000,type:'deposit'}];
         state.stocks = [{ symbol:'2330', name:'台積電', shares:1000, price:121, costPrice:100, paidCost:100000, realizedPnl:0,
           historyData:[{d:'2026-01-05',c:100},{d:'2026-01-06',c:110},{d:'2026-01-07',c:121}],
           transactions:[{ id:'buy1', type:'buy', price:100, shares:1000, fee:0, tax:0, netAmount:100000, date:'2026-01-05' }] }];`);
    const bench = [{d:'2026-01-02',c:50},{d:'2026-01-07',c:55}];
    const r = run(`computeAttribution(calculateDailyPortfolioHistory(), ${JSON.stringify(bench)}, portfolioInceptionDate(), '2026-01-07')`);
    assert(r.inceptionDate === '2026-01-05', '成立日取最早交易/現金流');
    approx(r.inception.portfolio, 17.56, 0.05, 'TWR 排除入金');
    approx(r.inception.bench, 10, 0.001, '0050 50->55');
    assert(r.inception.cash === 0, '純現金 0%');
});
test('績效歸因年初至今以去年底為基準', () => {
    const rows = [
        { date:'2025-12-31', totalValue:100000, dailyReturn:0 },
        { date:'2026-01-02', totalValue:102000, dailyReturn:2 },
        { date:'2026-01-05', totalValue:99960, dailyReturn:-2 }
    ];
    const bench = [{d:'2025-12-31',c:100},{d:'2026-01-05',c:103}];
    const r = run(`computeAttribution(${JSON.stringify(rows)}, ${JSON.stringify(bench)}, '2025-06-01', '2026-01-05')`);
    approx(r.ytd.portfolio, -0.04, 0.001, 'YTD 1.02*0.98-1');
    approx(r.ytd.bench, 3, 0.001, '0050 YTD');
    assert(r.inception.bench === null, '0050 無成立日前收盤 → 資料不足');
});
test('績效歸因資料不足不假造', () => {
    const r1 = run(`computeAttribution([], [], null, '2026-01-05')`);
    assert(r1.inception.portfolio === null && r1.ytd.bench === null, '無資料全 null');
    const rows = [{ date:'2026-01-02', totalValue:0, dailyReturn:0 }, { date:'2026-01-05', totalValue:100, dailyReturn:5 }];
    const r2 = run(`computeAttribution(${JSON.stringify(rows)}, [], '2026-01-02', '2026-01-05')`);
    assert(r2.inception.portfolio === null, '總資產<=0 的期間 TWR 無效');
    assert(r2.inception.bench === null, '無 0050 資料 → null');
});

test('computePrevHighStatus 站上前日高未站上前高、盤中標示', () => {
    const history = [
        { date: '2026-01-05', open: 190, high: 200, low: 185, close: 195 },
        { date: '2026-01-06', open: 170, high: 180, low: 165, close: 175 }
    ];
    const today = { open: 178, high: 190, low: 176, close: 189 };
    const r = run(`computePrevHighStatus(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-07')`);
    assert(r.current === 189 && r.isIntraday === true && r.date === '2026-01-07', '目前價位取盤中');
    assert(r.yesterdayHigh.value === 180 && r.yesterdayHigh.above === true, '站上前日高');
    approx(r.yesterdayHigh.distPct, 5, 0.001, '距前日高 +5%');
    assert(r.prevHigh.value === 200 && r.prevHigh.above === false, '未站上前高');
    approx(r.prevHigh.distPct, -5.5, 0.001, '距前高 -5.5%');
});
test('computePrevHighStatus 剛好等於前日高不算站上（B 需嚴格大於）、收盤標示', () => {
    const history = [
        { date: '2026-01-05', open: 190, high: 200, low: 185, close: 195 },
        { date: '2026-01-06', open: 170, high: 180, low: 165, close: 175 },
        { date: '2026-01-07', open: 176, high: 182, low: 174, close: 180 }
    ];
    const r = run(`computePrevHighStatus(${JSON.stringify(history)}, null, '2026-01-07')`);
    assert(r.current === 180 && r.isIntraday === false, '無盤中報價取最近收盤');
    assert(r.yesterdayHigh.value === 180 && r.yesterdayHigh.above === false, '等於前日高不算站上');
    approx(r.yesterdayHigh.distPct, 0, 0.001, '距離 0%');
    assert(r.prevHigh.above === false, '未站上前高');
});
test('computePrevHighStatus 站上前高、資料不足回 null/欄位 null', () => {
    const history = [
        { date: '2026-01-05', open: 190, high: 200, low: 185, close: 195 },
        { date: '2026-01-06', open: 170, high: 180, low: 165, close: 175 }
    ];
    const today = { open: 198, high: 210, low: 196, close: 205 };
    const r = run(`computePrevHighStatus(${JSON.stringify(history)}, ${JSON.stringify(today)}, '2026-01-07')`);
    assert(r.prevHigh.above === true && r.yesterdayHigh.above === true, '雙站上');
    approx(r.prevHigh.distPct, 2.5, 0.001, '距前高 +2.5%');
    assert(run(`computePrevHighStatus([], null, '2026-01-07')`) === null, '無歷史回 null');
    const one = run(`computePrevHighStatus(${JSON.stringify([history[0]])}, null, '2026-01-05')`);
    assert(one.current === 195 && one.yesterdayHigh === null && one.prevHigh === null, '只有一根 K：門檻皆 null');
});

test('computeBreakevenWater 虧損含已實現虧損：歸零水位與需漲幅', () => {
    // 市值 80,961、成本 102,604、已實現 -7,027、現金 317,641（範例）
    const r = run(`computeBreakevenWater({stockValue:80961, cost:102604, realizedPnl:-7027, cash:317641})`);
    assert(r.targetValue === 109631, 'S* = 成本 - 已實現 = 109,631');
    approx(r.waterPct, 25.65, 0.01, '歸零水位約 25.7%');
    approx(r.risePct, 35.41, 0.01, '股票需漲約 +35.4%');
    approx(r.totalPnl, -28670, 0.01, '總盈虧 = 未實現 + 已實現');
});
test('computeBreakevenWater 已獲利/無持股/成本零回 null', () => {
    assert(run(`computeBreakevenWater({stockValue:120000, cost:100000, realizedPnl:0, cash:300000})`) === null, '未實現獲利不顯示');
    assert(run(`computeBreakevenWater({stockValue:90000, cost:100000, realizedPnl:15000, cash:300000})`) === null, '未實現虧但含已實現總盈虧為正不顯示');
    assert(run(`computeBreakevenWater({stockValue:0, cost:0, realizedPnl:-5000, cash:300000})`) === null, '無持股不顯示');
    assert(run(`computeBreakevenWater({stockValue:50000, cost:0, realizedPnl:0, cash:300000})`) === null, '成本為零不顯示');
});

test('saveState 空 token/id 不覆寫本機已存值，有值正常寫入', () => {
    run(`state.gistAutoUpload = false;
         localStorage.setItem('mce_gist_token', 'saved-token');
         localStorage.setItem('mce_gist_id', 'saved-id');
         state.gistToken = ''; state.gistId = ''; saveState();`);
    assert(run(`localStorage.getItem('mce_gist_token')`) === 'saved-token', '空 token 不清掉已存 token');
    assert(run(`localStorage.getItem('mce_gist_id')`) === 'saved-id', '空 id 不清掉已存 id');
    run(`state.gistToken = 'new-token'; state.gistId = 'new-id'; saveState();`);
    assert(run(`localStorage.getItem('mce_gist_token')`) === 'new-token', '有值寫入 token');
    assert(run(`localStorage.getItem('mce_gist_id')`) === 'new-id', '有值寫入 id');
    run(`state.gistToken = ''; state.gistId = '';`);
});

test('每日雲端備份判定：今天未備份才上傳、開關/設定缺一不可', () => {
    const base = { enabled: true, hasToken: true, hasId: true, lastDate: '2026-12-16', today: '2026-12-17' };
    assert(run(`decideDailyGistBackup(${JSON.stringify(base)})`) === true, '隔日→上傳');
    assert(run(`decideDailyGistBackup(${JSON.stringify({ ...base, lastDate: '2026-12-17' })})`) === false, '今天已備份→跳過');
    assert(run(`decideDailyGistBackup(${JSON.stringify({ ...base, enabled: false })})`) === false, '開關關→跳過');
    assert(run(`decideDailyGistBackup(${JSON.stringify({ ...base, hasToken: false })})`) === false, '無 token→跳過');
    assert(run(`decideDailyGistBackup(${JSON.stringify({ ...base, hasId: false })})`) === false, '無 id→跳過');
    assert(run(`decideDailyGistBackup(${JSON.stringify({ ...base, lastDate: '' })})`) === true, '從未備份→上傳');
});

test('快照時間顯示轉 Asia/Taipei（UTC 01:24 → 台北 09:24）', () => {
    assert(run(`formatTaipeiDateTime('2026-12-17T01:24:00.000Z')`) === '2026-12-17 09:24');
    assert(run(`formatTaipeiDateTime('2026-12-16T17:30:00Z')`) === '2026-12-17 01:30', '跨日');
    assert(run(`formatTaipeiDateTime('')`) === '', '空值');
    assert(run(`formatTaipeiDateTime('bad')`) === '', '壞值');
});

test('開啟初始化不在滑桿事件內：init 呼叫位於 window.onload（設定回填/自動入帳/版次）', () => {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const onload = html.slice(html.indexOf('window.onload'));
    ['initReportFeatures', 'initAdvancedFeatures', 'initVersionCheck'].forEach(fn => {
        assert(onload.includes(fn + '()'), fn + ' 應在 window.onload 內呼叫');
        assert(html.split(fn + '()').length - 1 === 1, fn + ' 只應呼叫一次（不在滑桿 listener 內）');
    });
});

test('saveGistSettings 欄位空白保留既有 token/id 並回填', () => {
    run(`state.gistToken = 'keep-token'; state.gistId = 'keep-id'; state.gistAutoUpload = false;
         document.getElementById = (id) => id === 'gist-token-input' ? window.__tokEl : (id === 'gist-id-input' ? window.__idEl : null);
         window.__tokEl = { value: '  ' }; window.__idEl = { value: '' };
         saveGistSettings();`);
    assert(run(`state.gistToken`) === 'keep-token' && run(`state.gistId`) === 'keep-id', '空白不洗掉');
    assert(run(`window.__tokEl.value`) === 'keep-token' && run(`window.__idEl.value`) === 'keep-id', '回填顯示');
    run(`window.__tokEl.value = ' new-token '; saveGistSettings();`);
    assert(run(`state.gistToken`) === 'new-token', '有值正常更新');
    run(`document.getElementById = () => null; state.gistToken = ''; state.gistId = '';`);
});

asyncTests().then(() => {
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
});
