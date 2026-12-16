// ==========================================
// MCE 模組化 - assets.js (核心渲染與持股邏輯)
// 版本: v14.6 (Fix Syntax Error & Add Volume to IntradayQuote)
// ==========================================

let assetChart = null;
let dailyPnlChart = null;

// 盈虧趨勢／每日績效顯示區間（天數，0 = 全部）
let dailyPnlRangeDays = 60;
function sliceDailyRows(rows) {
    return dailyPnlRangeDays > 0 ? rows.slice(-dailyPnlRangeDays) : rows.slice();
}
function setDailyPnlRange(days) {
    dailyPnlRangeDays = Number(days) || 0;
    document.querySelectorAll('.daily-range-btn').forEach(btn => {
        const active = Number(btn.dataset.days) === dailyPnlRangeDays;
        btn.classList.toggle('bg-slate-900', active);
        btn.classList.toggle('text-white', active);
        btn.classList.toggle('bg-white', !active);
        btn.classList.toggle('text-slate-700', !active);
    });
    renderDailyPerformanceTable();
}

// --- 全域格式化常數 ---
const fmt = (num) => new Intl.NumberFormat('en-US').format(Math.round(num));
const fmtCurrency = (num) => `NT$ ${fmt(num)}`;
const fmtPct = (num) => (num % 1 === 0 ? num : num.toFixed(1));
const fmtPrice = (num) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 }).format(num);

const symbolMap = {
    '元大台灣50正2': '00631L',
    '群益臺灣加權正2': '00685L',
    '南電': '8046',
    '欣興': '3037'
};

// 將交易簿彙整成總覽可讀的成本明細
function calculateTransactionBreakdown(stock = {}) {
    const breakdown = {
        buyAmount: 0,
        buyFee: 0,
        buyTax: 0,
        sellAmount: 0,
        sellFee: 0,
        sellTax: 0,
        buyShares: 0,
        sellShares: 0
    };

    (Array.isArray(stock.transactions) ? stock.transactions : []).forEach(transaction => {
        const type = getTransactionType(transaction);
        const shares = Math.max(0, parseInt(transaction.shares, 10) || 0);
        const price = Math.max(0, parseFloat(transaction.price) || 0);
        const cost = typeof calculateTradingCost === 'function'
            ? calculateTradingCost({
                type,
                price,
                shares,
                stock,
                feeOverride: Number.isFinite(Number(transaction.fee)) ? Number(transaction.fee) : null
            })
            : { amount: price * shares, fee: Number(transaction.fee) || 0, tax: Number(transaction.tax) || 0, netAmount: 0 };

        if (type === 'buy') {
            breakdown.buyAmount += cost.amount;
            breakdown.buyFee += cost.fee;
            breakdown.buyTax += cost.tax;
            breakdown.buyShares += shares;
        } else {
            breakdown.sellAmount += cost.amount;
            breakdown.sellFee += cost.fee;
            breakdown.sellTax += cost.tax;
            breakdown.sellShares += shares;
        }
    });

    breakdown.buyTotal = breakdown.buyAmount + breakdown.buyFee + breakdown.buyTax;
    breakdown.sellNet = breakdown.sellAmount - breakdown.sellFee - breakdown.sellTax;
    return breakdown;
}

function getTransactionType(transaction) {
    return transaction.type === 'buy' || transaction.type === '買進' ? 'buy' : 'sell';
}

// 每日歷史是全站最重的計算（天數 × 持股 × 交易重演），而 updateAllData 會被各模組
// 頻繁呼叫。以狀態簽名快取：簽名不變就直接回傳上次結果，避免重複重演整段歷史。
let dailyHistoryCache = { signature: null, rows: null };
function dailyHistorySignature() {
    const stockPart = (state.stocks || []).map(s => [
        s.symbol, s.shares, s.price, s.costPrice, s.paidCost, s.realizedPnl,
        Array.isArray(s.historyData) ? s.historyData.length : 0,
        Array.isArray(s.historyData) && s.historyData.length ? `${s.historyData[s.historyData.length - 1].d}:${s.historyData[s.historyData.length - 1].c}` : '',
        Array.isArray(s.transactions) ? s.transactions.length : 0,
        Array.isArray(s.transactions) && s.transactions.length ? s.transactions[0].id : ''
    ].join('|')).join(';');
    const flowPart = (state.cashFlows || []).map(f => `${f.date}:${f.amount}`).join(',');
    return [localDateStr(), state.cash, stockPart, flowPart].join('#');
}
function calculateDailyPortfolioHistory() {
    const signature = dailyHistorySignature();
    if (dailyHistoryCache.signature === signature && dailyHistoryCache.rows) return dailyHistoryCache.rows;
    const rows = calculateDailyPortfolioHistoryUncached();
    dailyHistoryCache = { signature, rows };
    return rows;
}

function calculateDailyPortfolioHistoryUncached() {
    const stocksWithHistory = (state.stocks || []).filter(stock =>
        Array.isArray(stock.historyData) && stock.historyData.length > 0
    ).map(stock => ({
        stock,
        prices: stock.historyData
            .filter(item => item.d && Number.isFinite(Number(item.c)))
            .map(item => ({ date: String(item.d), close: Number(item.c) }))
            .sort((a, b) => a.date.localeCompare(b.date)),
        transactions: (Array.isArray(stock.transactions) ? stock.transactions : [])
            .filter(transaction => transaction.date)
            .map(transaction => ({ ...transaction, date: String(transaction.date) }))
            .sort((a, b) => a.date.localeCompare(b.date))
    })).filter(series => series.prices.length > 0);
    const dateSet = new Set();
    stocksWithHistory.forEach(series => series.prices.forEach(item => dateSet.add(item.date)));
    const dates = [...dateSet].sort();
    if (dates.length === 0) return [];

    const initialDate = dates[0];
    // 交易現金事件改用「日期排序清單＋指標」重演（與下方外部現金流同一種模式）。
    // 舊寫法把事件放進 Map、逐列以交易日期精確對照，週末／假日成交的交易
    // 永遠對不到任何交易日列，整筆被吞掉（2026-11-15 週日的底倉買進就是這樣漏算的）。
    const cashEvents = [];
    const seriesState = stocksWithHistory.map(series => {
        const futureTransactions = series.transactions.filter(transaction => transaction.date > initialDate);
        const startingShares = futureTransactions.reduce((shares, transaction) =>
            shares + (getTransactionType(transaction) === 'buy' ? -(Number(transaction.shares) || 0) : (Number(transaction.shares) || 0)),
            Number(series.stock.shares) || 0
        );
        futureTransactions.forEach(transaction => {
            const type = getTransactionType(transaction);
            const netAmount = Number.isFinite(Number(transaction.netAmount))
                ? Number(transaction.netAmount)
                : calculateTradingCost({
                    type,
                    price: Number(transaction.price) || 0,
                    shares: Number(transaction.shares) || 0,
                    stock: series.stock
                }).netAmount;
            cashEvents.push({ date: transaction.date, amount: type === 'buy' ? -netAmount : netAmount });
        });
        return { ...series, futureTransactions, txIndex: 0, shares: Math.max(0, startingShares), priceIndex: 0, currentPrice: null };
    });
    cashEvents.sort((a, b) => a.date.localeCompare(b.date));
    let cashEventIndex = 0;
    // 股數重演共用：把日期 ≤ 指定日期的未來交易依序套用到股數（買加賣減）。
    const applyTransactionsUpTo = (series, date) => {
        while (series.txIndex < series.futureTransactions.length && series.futureTransactions[series.txIndex].date <= date) {
            const transaction = series.futureTransactions[series.txIndex];
            series.shares += getTransactionType(transaction) === 'buy'
                ? Number(transaction.shares) || 0
                : -(Number(transaction.shares) || 0);
            series.txIndex += 1;
        }
    };

    // 非交易現金流（入金／出金／手動調整）：重建現金時要計入餘額，但算每日盈虧時必須排除，
    // 否則入金會被誤認成獲利、出金被誤認成虧損。
    const externalFlows = (Array.isArray(state.cashFlows) ? state.cashFlows : [])
        .filter(flow => flow && flow.date && Number.isFinite(Number(flow.amount)))
        .map(flow => ({ date: String(flow.date), amount: Number(flow.amount) }))
        .sort((a, b) => a.date.localeCompare(b.date));
    const externalFlowTotalAfterStart = externalFlows
        .filter(flow => flow.date > initialDate)
        .reduce((sum, flow) => sum + flow.amount, 0);
    let externalFlowIndex = externalFlows.findIndex(flow => flow.date > initialDate);
    if (externalFlowIndex === -1) externalFlowIndex = externalFlows.length;

    const startingCash = (Number(state.cash) || 0) - cashEvents.reduce((sum, event) => sum + event.amount, 0) - externalFlowTotalAfterStart;
    let cashValue = startingCash;
    const rows = dates.map((date, index) => {
        let externalFlowToday = 0;
        // 交易（現金與股數）以「日期 ≤ 當列日期」推進指標生效：週末／假日的交易
        // 會在下一個交易日列反映，不再被漏掉。未來交易的日期都 > initialDate，
        // 第一列不會套用到任何交易，與舊行為一致。
        while (cashEventIndex < cashEvents.length && cashEvents[cashEventIndex].date <= date) {
            cashValue += cashEvents[cashEventIndex].amount;
            cashEventIndex += 1;
        }
        seriesState.forEach(series => applyTransactionsUpTo(series, date));
        if (index > 0) {
            while (externalFlowIndex < externalFlows.length && externalFlows[externalFlowIndex].date <= date) {
                externalFlowToday += externalFlows[externalFlowIndex].amount;
                externalFlowIndex += 1;
            }
            cashValue += externalFlowToday;
        }
        let stockValue = 0;
        seriesState.forEach(series => {
            while (series.priceIndex < series.prices.length && series.prices[series.priceIndex].date <= date) {
                series.currentPrice = series.prices[series.priceIndex].close;
                series.priceIndex += 1;
            }
            if (series.currentPrice !== null && series.shares > 0) stockValue += series.shares * series.currentPrice;
        });
        return { date, stockValue, cashValue, totalValue: stockValue + cashValue, externalFlow: externalFlowToday };
    });

    const todayStr = localDateStr();
    if (rows.length > 0 && rows[rows.length - 1].date < todayStr) {
        // 今日列建立前，先把歷史最後一列之後、今日以前（含今日）的交易套用到股數，
        // 使重演股數與目前實際股數一致。
        seriesState.forEach(series => applyTransactionsUpTo(series, todayStr));
        let currentStockValue = 0;
        // 今日列沿用與歷史列相同的股票範圍（只有 historyData 的持股）。
        // 舊寫法改用全部持股，會把無歷史資料持股的整筆市值灌進今日漲跌，
        // 造成累計盈虧與上方總盈虧對不起來。
        seriesState.forEach(series => {
            const livePrice = Number(series.stock.price) || 0;
            const currentPrice = livePrice > 0 ? livePrice : (series.currentPrice || Number(series.stock.costPrice) || 0);
            if (series.shares > 0) currentStockValue += series.shares * currentPrice;
        });
        const currentCash = Number(state.cash) || 0;
        rows.push({
            date: todayStr,
            stockValue: currentStockValue,
            cashValue: currentCash,
            totalValue: currentStockValue + currentCash,
            externalFlow: externalFlows.slice(externalFlowIndex).reduce((sum, flow) => sum + flow.amount, 0)
        });
    }

    let previousTotal = null;
    let cumulativePnl = 0;
    let annualYear = null;
    let annualPnl = 0;
    rows.forEach(row => {
        row.dailyPnl = previousTotal === null ? 0 : (row.totalValue - previousTotal) - (Number(row.externalFlow) || 0);
        row.dailyReturn = previousTotal > 0 ? (row.dailyPnl / previousTotal) * 100 : 0;
        cumulativePnl += row.dailyPnl;
        row.cumulativePnl = cumulativePnl;
        // 年度損益：同一曆年內的每日盈虧累計（跨年歸零重算），與每日／累計同為市值口徑
        const rowYear = String(row.date || '').slice(0, 4);
        if (rowYear !== annualYear) { annualYear = rowYear; annualPnl = 0; }
        annualPnl += row.dailyPnl;
        row.annualPnl = annualPnl;
        previousTotal = row.totalValue;
    });
    // 校準累計盈虧，使最後一筆與上方「目前總盈虧」一致。
    // 每日變化只反映歷史區間內的總資產增減，起點預設為 0；
    // 但上方總盈虧是以成本為基準（現值－含賣出手續費／交易稅的總成本），
    // 兩者基準不同必然對不起來。差額（區間開始前已存在的未實現盈虧、
    // 無歷史資料持股的盈虧、預估賣出成本）以固定偏移併入累計起點，
    // 每日盈虧的變化量維持不變，最後一筆累計即等於目前總盈虧。
    if (rows.length > 0 && typeof calculatePortfolioState === 'function') {
        try {
            const metrics = calculatePortfolioState();
            const targetCumulative = Number(metrics && (metrics.totalCombinedPnL ?? metrics.totalGrossPnL));
            if (Number.isFinite(targetCumulative)) {
                const offset = targetCumulative - rows[rows.length - 1].cumulativePnl;
                if (offset !== 0) rows.forEach(row => { row.cumulativePnl += offset; });
            }
        } catch (error) {
            console.warn('累計盈虧校準失敗，沿用原始累計值', error);
        }
    }
    return rows;
}

function resetDailyPnlZoom() {
    if (!dailyPnlChart) return;
    if (dailyPnlChart.options && dailyPnlChart.options.scales && dailyPnlChart.options.scales.x) {
        dailyPnlChart.options.scales.x.min = undefined;
        dailyPnlChart.options.scales.x.max = undefined;
    }
    if (typeof dailyPnlChart.resetZoom === 'function') {
        dailyPnlChart.resetZoom('none');
    }
    dailyPnlChart.update();
}

function zoomWindowDailyPnl(ratio = 0.5) {
    if (!dailyPnlChart || !dailyPnlChart.data.labels.length) return;
    const total = dailyPnlChart.data.labels.length;
    const windowSize = Math.max(5, Math.round(total * ratio));
    const scrubber = document.getElementById('daily-pnl-scrubber');
    const currentCenter = scrubber ? parseInt(scrubber.value, 10) : total - 1;

    let min = Math.max(0, currentCenter - Math.floor(windowSize / 2));
    let max = min + windowSize;
    if (max >= total) {
        max = total - 1;
        min = Math.max(0, max - windowSize);
    }

    if (typeof dailyPnlChart.zoomScale === 'function') {
        dailyPnlChart.zoomScale('x', {min, max}, 'none');
    } else {
        if (dailyPnlChart.options && dailyPnlChart.options.scales && dailyPnlChart.options.scales.x) {
            dailyPnlChart.options.scales.x.min = min;
            dailyPnlChart.options.scales.x.max = max;
        }
        dailyPnlChart.update('none');
    }
}

function renderDailyPnlChart(rows) {
    const section = document.getElementById('daily-pnl-section');
    const summary = document.getElementById('daily-pnl-summary');
    const canvas = document.getElementById('daily-pnl-chart');
    if (!section || !summary || !canvas) return;
    if (dailyPnlChart) {
        dailyPnlChart.destroy();
        dailyPnlChart = null;
    }
    if (rows.length === 0) {
        section.classList.add('hidden');
        return;
    }

    section.classList.remove('hidden');
    const displayRows = sliceDailyRows(rows);
    const latest = displayRows[displayRows.length - 1];
    const pnlClass = latest.dailyPnl >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
    const cumulativeClass = latest.cumulativePnl >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
    const annualClass = (latest.annualPnl || 0) >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
    summary.innerHTML = `
        <div><div class="text-xs font-bold text-slate-400">最新每日盈虧</div><div class="text-lg font-black ${pnlClass}">${latest.dailyPnl >= 0 ? '+' : '-'}NT$${fmt(Math.abs(latest.dailyPnl))}</div></div>
        <div><div class="text-xs font-bold text-slate-400">${String(latest.date || '').slice(0, 4)} 年度損益</div><div class="text-lg font-black ${annualClass}">${(latest.annualPnl || 0) >= 0 ? '+' : '-'}NT$${fmt(Math.abs(latest.annualPnl || 0))}</div></div>
        <div class="text-right"><div class="text-xs font-bold text-slate-400">累計盈虧</div><div class="text-lg font-black ${cumulativeClass}">${latest.cumulativePnl >= 0 ? '+' : '-'}NT$${fmt(Math.abs(latest.cumulativePnl))}</div></div>`;

    const scrubber = document.getElementById('daily-pnl-scrubber');
    const scrubberDate = document.getElementById('daily-pnl-scrubber-date');
    const updateSummaryAt = (idx) => {
        const item = displayRows[idx] || latest;
        const pnlCls = item.dailyPnl >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
        const cumCls = item.cumulativePnl >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
        const annCls = (item.annualPnl || 0) >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
        summary.innerHTML = `
            <div><div class="text-xs font-bold text-slate-400">${item.date} 盈虧</div><div class="text-lg font-black ${pnlCls}">${item.dailyPnl >= 0 ? '+' : '-'}NT$${fmt(Math.abs(item.dailyPnl))}</div></div>
            <div><div class="text-xs font-bold text-slate-400">${String(item.date || '').slice(0, 4)} 年度損益</div><div class="text-lg font-black ${annCls}">${(item.annualPnl || 0) >= 0 ? '+' : '-'}NT$${fmt(Math.abs(item.annualPnl || 0))}</div></div>
            <div class="text-right"><div class="text-xs font-bold text-slate-400">累計盈虧</div><div class="text-lg font-black ${cumCls}">${item.cumulativePnl >= 0 ? '+' : '-'}NT$${fmt(Math.abs(item.cumulativePnl))}</div></div>`;
        if (scrubberDate) scrubberDate.textContent = item.date.slice(5);
    };

    let selectedDailyPnlIndex = displayRows.length - 1;

    dailyPnlChart = new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: {
            labels: displayRows.map(row => row.date.slice(5)),
            datasets: [
                {
                    label: '每日總資產',
                    data: displayRows.map(row => row.totalValue),
                    borderColor: '#101828',
                    backgroundColor: 'rgba(184, 243, 74, 0.22)',
                    borderWidth: 2,
                    pointRadius: (ctx) => ctx.dataIndex === selectedDailyPnlIndex ? 4 : 0,
                    pointBackgroundColor: '#101828',
                    tension: 0.25,
                    fill: true
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            layout: {
                padding: { right: 20 }
            },
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { labels: { boxWidth: 10, font: { size: 10 } } },
                tooltip: { callbacks: { label: context => `${context.dataset.label}: NT$${fmt(context.parsed.y)}` } }
            },
            scales: {
                x: { offset: true, ticks: { maxTicksLimit: 6, font: { size: 9 } }, grid: { display: false } },
                y: { ticks: { callback: value => `NT$${fmt(value)}`, font: { size: 9 } } }
            }
        }
    });

    if (scrubber) {
        scrubber.min = 0;
        scrubber.max = displayRows.length - 1;
        scrubber.value = displayRows.length - 1;
        scrubber.oninput = (e) => {
            const idx = parseInt(e.target.value, 10);
            selectedDailyPnlIndex = idx;
            updateSummaryAt(idx);
            dailyPnlChart.update('none');
        };
    }
    updateSummaryAt(displayRows.length - 1);

    const source = document.getElementById('daily-pnl-source');
    if (source) source.textContent = `資料截至 ${latest.date}，累計盈虧已與上方目前總盈虧對齊`;
}

function renderDailyPerformanceTable() {
    const container = document.getElementById('daily-performance-container');
    if (!container) return;
    const rows = calculateDailyPortfolioHistory();
    renderDailyPnlChart(rows);
    if (rows.length === 0) {
        container.innerHTML = '<div class="glass-card p-6 text-center text-xs font-semibold text-slate-400 border-dashed">尚無歷史價格資料，請先至市場水位抓取歷史高低點。</div>';
        return;
    }

    const displayRows = sliceDailyRows(rows).reverse();
    const color = value => value >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
    container.innerHTML = `
        <div class="glass-card overflow-hidden">
            <div class="overflow-x-auto max-h-[480px] overflow-y-auto">
                <table class="w-full min-w-[680px] text-xs">
                    <thead class="sticky top-0 bg-slate-100/95 text-slate-500 font-black z-10">
                        <tr>
                            <th class="px-3 py-2.5 text-left">日期</th>
                            <th class="px-3 py-2.5 text-right">總資產</th>
                            <th class="px-3 py-2.5 text-right">股票市值</th>
                            <th class="px-3 py-2.5 text-right">現金</th>
                            <th class="px-3 py-2.5 text-right">每日盈虧</th>
                            <th class="px-3 py-2.5 text-right">報酬率</th>
                            <th class="px-3 py-2.5 text-right">累計盈虧</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-100">
                        ${displayRows.map(row => `
                            <tr class="bg-white hover:bg-slate-50">
                                <td class="px-3 py-2.5 font-bold text-slate-700">${escapeHtml(row.date)}</td>
                                <td class="px-3 py-2.5 text-right font-black text-slate-800">NT$${fmt(row.totalValue)}</td>
                                <td class="px-3 py-2.5 text-right text-slate-600">NT$${fmt(row.stockValue)}</td>
                                <td class="px-3 py-2.5 text-right text-slate-600">NT$${fmt(row.cashValue)}</td>
                                <td class="px-3 py-2.5 text-right font-bold ${color(row.dailyPnl)}">${row.dailyPnl >= 0 ? '+' : '-'}NT$${fmt(Math.abs(row.dailyPnl))}</td>
                                <td class="px-3 py-2.5 text-right font-bold ${color(row.dailyReturn)}">${row.dailyReturn >= 0 ? '+' : ''}${row.dailyReturn.toFixed(2)}%</td>
                                <td class="px-3 py-2.5 text-right font-bold ${color(row.cumulativePnl)}">${row.cumulativePnl >= 0 ? '+' : '-'}NT$${fmt(Math.abs(row.cumulativePnl))}</td>
                            </tr>
                        `).join('')}
                    </tbody>
                </table>
            </div>
        </div>`;
}

function calculatePortfolioState() {
    let totalDisplayStockValue = 0; 
    let activeStockValue = 0;       
    let weightedBetaSum = 0;
    let totalTargetWeight = 0;
    let totalGrossPnL = 0;
    let totalPaidCostSum = 0;

    if (state && state.stocks) {
        state.stocks.forEach(s => {
            const currentPrice = s.price || s.costPrice || 0;
            const val = Math.round(s.shares * currentPrice); 
            totalDisplayStockValue += val; 

            const allInCost = calculateAllInCost(s, currentPrice);
            totalPaidCostSum += allInCost.totalCost;
            totalGrossPnL += (val - allInCost.totalCost);

            const weight = parseFloat(s.targetWeight) || 0;
            if (weight > 0) {
                totalTargetWeight += weight;
                activeStockValue += val;
                weightedBetaSum += val * (s.beta || 1);
            }
        });
    }
    
    const displayTotal = totalDisplayStockValue + state.cash;
    const displayCashRatio = displayTotal > 0 ? (state.cash / displayTotal) * 100 : 0;
    
    const activeTotal = activeStockValue + state.cash;
    const portfolioBeta = activeTotal > 0 ? (weightedBetaSum / activeTotal) : 0;

    let targetWeightedBetaSum = 0;
    if (totalTargetWeight > 0) {
        state.stocks.forEach(s => {
            const weight = parseFloat(s.targetWeight) || 0;
            if (weight > 0) {
                const normalizedRatio = weight / totalTargetWeight;
                targetWeightedBetaSum += normalizedRatio * (s.beta || 1);
            }
        });
    }
    const targetBeta = (state.targetStockRatio / 100) * targetWeightedBetaSum;
    const totalRealizedPnl = typeof sumRealizedPnl === 'function' ? sumRealizedPnl() : 0;
    const totalDividends = typeof sumDividends === 'function' ? sumDividends() : 0;
    const totalCombinedPnL = totalGrossPnL + totalRealizedPnl + totalDividends;

    return {
        totalDisplayStockValue,
        activeStockValue,
        totalTargetWeight,
        totalGrossPnL,
        totalRealizedPnl,
        totalDividends,
        totalCombinedPnL,
        totalPaidCostSum,
        displayTotal,
        displayCashRatio,
        activeTotal,
        portfolioBeta,
        targetBeta
    };
}

// 純函數：盈虧歸零目標水位。總盈虧 = 未實現（市值-成本）+ 已實現；
// 虧損時歸零所需市值 S* = 成本 - 已實現（已實現為負時 S* 高於成本），
// 歸零水位 = S*/(S*+現金)，股票需漲幅 = S*/目前市值 - 1。
// 已獲利、無持股/成本<=0、市值<=0 或 S*+現金<=0 時回 null（不顯示）。
function computeBreakevenWater({ stockValue, cost, realizedPnl, cash }) {
    const value = Number(stockValue) || 0;
    const costBasis = Number(cost) || 0;
    const realized = Number(realizedPnl) || 0;
    const cashAmt = Number(cash) || 0;
    if (value <= 0 || costBasis <= 0) return null;
    const totalPnl = (value - costBasis) + realized;
    if (totalPnl >= 0) return null;
    const targetValue = costBasis - realized;
    if (targetValue <= 0 || targetValue + cashAmt <= 0) return null;
    return {
        totalPnl,
        targetValue,
        waterPct: (targetValue / (targetValue + cashAmt)) * 100,
        risePct: (targetValue / value - 1) * 100
    };
}

function updateAllData() {
    const metrics = calculatePortfolioState();
    
    const elTotalAsset = document.getElementById('total-asset-value');
    const elTotalStock = document.getElementById('total-stock-value');
    const elCashVal = document.getElementById('cash-value-display');
    const elChartCenter = document.getElementById('chart-center-text');
    const elCashRatio = document.getElementById('cash-ratio-badge');

    if (elTotalAsset) elTotalAsset.innerText = fmt(metrics.displayTotal);
    if (elTotalStock) elTotalStock.innerText = fmt(metrics.totalDisplayStockValue);
    if (elCashVal) elCashVal.innerText = fmt(state.cash);
    if (elChartCenter) elChartCenter.innerText = `現金 ${metrics.displayCashRatio.toFixed(1)}%`;
    if (elCashRatio) elCashRatio.innerText = `${metrics.displayCashRatio.toFixed(1)}%`;
    const elWaterPct = document.getElementById('asset-water-pct');
    if (elWaterPct) elWaterPct.innerText = `${(100 - metrics.displayCashRatio).toFixed(1)}%`;

    const pBeta = document.getElementById('portfolio-beta');
    const tBeta = document.getElementById('target-portfolio-beta');
    const rBetaFlow = document.getElementById('rebalance-beta-flow');
    if (pBeta) pBeta.innerText = metrics.portfolioBeta.toFixed(2);
    if (tBeta) tBeta.innerText = metrics.targetBeta.toFixed(2);
    if (rBetaFlow) rBetaFlow.innerText = `${metrics.portfolioBeta.toFixed(2)} ➔ ${metrics.targetBeta.toFixed(2)}`;

    const breakevenEl = document.getElementById('breakeven-water-line');
    if (breakevenEl) {
        const be = computeBreakevenWater({
            stockValue: metrics.totalDisplayStockValue,
            cost: metrics.totalPaidCostSum,
            realizedPnl: metrics.totalRealizedPnl,
            cash: state.cash
        });
        if (be) {
            breakevenEl.innerText = `盈虧歸零水位 ${be.waterPct.toFixed(1)}%（股票需漲 +${be.risePct.toFixed(1)}%，含已實現損益）`;
            breakevenEl.classList.remove('hidden');
        } else {
            breakevenEl.innerText = '';
            breakevenEl.classList.add('hidden');
        }
    }

    const summaryEl = document.getElementById('total-pnl-summary');
    if (metrics.totalPaidCostSum > 0 && summaryEl) {
        summaryEl.classList.remove('hidden');
        const pnlPercent = (metrics.totalCombinedPnL / metrics.totalPaidCostSum) * 100;
        const pnlAmountEl = document.getElementById('total-pnl-amount');
        const pnlPercentEl = document.getElementById('total-pnl-percent');
        
        if (pnlAmountEl) pnlAmountEl.innerText = `${metrics.totalCombinedPnL >= 0 ? '' : '-'}NT$ ${fmt(Math.abs(metrics.totalCombinedPnL))}`;
        if (pnlPercentEl) pnlPercentEl.innerText = `${metrics.totalCombinedPnL >= 0 ? '' : '-'}${Math.abs(pnlPercent).toFixed(2)}%`;
        const breakdownEl = document.getElementById('total-pnl-breakdown');
        if (breakdownEl) {
            const fmtSigned = (v) => `${v >= 0 ? '+' : '-'}NT$${fmt(Math.abs(v))}`;
            breakdownEl.innerText = `未實現 ${fmtSigned(metrics.totalGrossPnL)}｜已實現 ${fmtSigned(metrics.totalRealizedPnl || 0)}｜股利 ${fmtSigned(metrics.totalDividends || 0)}`;
        }
        
        if (metrics.totalCombinedPnL >= 0) {
            if (pnlAmountEl) pnlAmountEl.className = 'text-3xl font-black text-[#22C55E] tracking-tight';
            if (pnlPercentEl) pnlPercentEl.className = 'text-sm font-bold text-[#22C55E]';
        } else {
            if (pnlAmountEl) pnlAmountEl.className = 'text-3xl font-black text-slate-800 tracking-tight';
            if (pnlPercentEl) pnlPercentEl.className = 'text-sm font-bold text-slate-500';
        }
    } else if (summaryEl) {
        summaryEl.classList.add('hidden');
    }

    const stockListEl = document.getElementById('stock-cards-container') || document.getElementById('stock-list');
    if (stockListEl) {
        stockListEl.innerHTML = state.stocks.length === 0 ? 
            '<div class="glass-card p-8 text-center text-slate-400 font-semibold border-dashed">尚無持股</div>' :
            state.stocks.map((s, index) => {
            
            const currentPrice = s.price || s.costPrice || 0;
            const currentValue = Math.round(s.shares * currentPrice); 
            const ratio = metrics.displayTotal > 0 ? (currentValue / metrics.displayTotal) * 100 : 0;
            
            const nameDisplay = escapeHtml(typeof formatStockName === 'function' ? formatStockName(s) : (s.name || s.symbol || 'Unknown'));
            const symbolDisplay = escapeHtml(s.symbol ? `${s.symbol}.TW` : '');
            
            const isExcluded = (parseFloat(s.targetWeight) || 0) <= 0;

            const costPrice = s.costPrice !== undefined ? s.costPrice : currentPrice;
            const allInCost = calculateAllInCost(s, currentPrice);
            const paidCost = allInCost.totalCost;
            const displayAverageCost = allInCost.averageCost || costPrice;
            const transactionBreakdown = calculateTransactionBreakdown(s);
            
            const grossPnL = currentValue - paidCost;
            const grossPnLPercent = paidCost > 0 ? (grossPnL / paidCost) * 100 : 0;
            const pnlColorClass = grossPnL >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]';
            const pnlSign = grossPnL >= 0 ? '+' : '';

            let dailyChangeHTML = '';
            if (s.changePercent !== undefined) {
                const cp = parseFloat(s.changePercent) || 0;
                if (cp > 0) {
                    dailyChangeHTML = `<span class="text-[14px] sm:text-[15px] font-black text-[#22C55E] tracking-tight">▲${cp.toFixed(2)}%</span>`;
                } else if (cp < 0) {
                    dailyChangeHTML = `<span class="text-[14px] sm:text-[15px] font-black text-[#EF4444] tracking-tight">▼${Math.abs(cp).toFixed(2)}%</span>`;
                } else {
                    dailyChangeHTML = `<span class="text-[14px] sm:text-[15px] font-black text-slate-400 tracking-tight">0.00%</span>`;
                }
            } else {
                dailyChangeHTML = `<span class="text-[14px] sm:text-[15px] font-black text-slate-300 tracking-tight">--</span>`;
            }
            
            return `
            <div class="glass-card p-4 transition-all hover:border-slate-300 relative overflow-hidden">
                <div class="flex justify-between items-center mb-3 pb-3 border-b border-slate-100">
                    <div class="flex items-center gap-2 max-w-[60%]">
                        <span class="bg-slate-200 text-slate-900 text-sm px-2.5 py-1 rounded-md font-black shrink-0 shadow-inner">${ratio.toFixed(1)}%</span>
                        <div class="font-bold text-slate-900 text-base sm:text-lg tracking-wide truncate">
                            ${nameDisplay} 
                            <span class="text-slate-600 text-xs sm:text-sm font-semibold ml-1">${symbolDisplay} β=${s.beta || 1}</span>
                            ${isExcluded ? '<span class="text-xs font-bold text-slate-600 bg-slate-200 px-2 py-0.5 rounded ml-1">不參與平衡</span>' : ''}
                        </div>
                    </div>
                    
                    <div class="flex items-center gap-1.5 shrink-0 relative z-20">
                        <button onclick="openWaterLevelDetail(${index})" class="flex items-center gap-1 px-3 py-1.5 text-xs sm:text-sm font-bold text-blue-700 bg-blue-100 border border-blue-200 hover:bg-blue-200 rounded-lg transition-colors" title="查看市場水位與歷史走勢">
                            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6"></path></svg>
                            <span>水位</span>
                        </button>
                        <button onclick="openEditModal(${index})" class="text-blue-600 hover:text-blue-800 hover:bg-slate-100 p-1.5 rounded-full transition-colors" title="編輯參數">
                            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"></path></svg>
                        </button>
                        <button onclick="promptRemoveStock(${index})" class="text-red-500 hover:text-red-700 hover:bg-slate-100 p-1.5 rounded-full transition-colors" title="刪除持股">
                            <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>
                        </button>
                    </div>
                </div>

                <div class="grid grid-cols-3 gap-2 mb-4">
                    <div class="bg-slate-100 border border-slate-200 p-2.5 rounded-xl flex flex-col justify-center items-center text-center">
                        <span class="text-xs font-bold text-slate-700 mb-0.5">當前現價</span>
                        <span class="text-base sm:text-xl font-black text-slate-900 tracking-tight">@${fmtPrice(currentPrice)}</span>
                    </div>
                    <div class="bg-slate-100 border border-slate-200 p-2.5 rounded-xl flex flex-col justify-center items-center text-center">
                        <span class="text-xs font-bold text-slate-700 mb-0.5">本日漲跌</span>
                        ${dailyChangeHTML}
                    </div>
                    <div class="bg-blue-50 border border-blue-200 p-2.5 rounded-xl flex flex-col justify-center items-center text-center">
                        <span class="text-xs font-bold text-blue-800 mb-0.5">均價</span>
                        <span class="text-base sm:text-xl font-black text-blue-900 tracking-tight">@${fmtPrice(displayAverageCost)}</span>
                    </div>
                </div>

                <div class="grid grid-cols-2 text-sm text-slate-700 gap-y-2.5 mb-3 font-semibold">
                    <div class="flex items-center gap-1">持有股數: <span class="font-black text-slate-900">${fmt(s.shares)} 股</span></div>
                    <div class="flex items-center gap-1">目前盈虧: <span class="font-black ${pnlColorClass}">${pnlSign}NT$${fmt(Math.abs(grossPnL))} (${pnlSign}${Math.abs(grossPnLPercent).toFixed(2)}%)</span></div>
                    <div class="flex items-center gap-1">目前市值: <span class="font-black text-slate-900">NT$${fmt(currentValue)}</span></div>
                    <div class="flex items-center gap-1">付出成本: <span class="font-black text-slate-900">NT$${fmt(paidCost)}</span></div>
                </div>

                <details class="pt-2 border-t border-slate-200 group/sub">
                    <summary class="text-xs font-bold text-slate-700 cursor-pointer flex items-center justify-between select-none list-none py-1.5 hover:text-slate-900">
                        <span>成本明細</span>
                        <svg class="w-4 h-4 text-slate-600 transition-transform group-open/sub:rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"></path></svg>
                    </summary>
                    <div class="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs text-slate-600 pt-2 border-t border-slate-200 mt-1 font-medium">
                        <div>買進成交金額 <span class="font-bold text-slate-900">NT$${fmt(transactionBreakdown.buyAmount)}</span></div>
                        <div>買進手續費 <span class="font-bold text-slate-900">NT$${fmt(transactionBreakdown.buyFee)}</span></div>
                        <div>若以現價賣出手續費 <span class="font-bold text-slate-900">NT$${fmt(allInCost.sellFee)}</span></div>
                        <div>若以現價賣出交易稅 <span class="font-bold text-slate-900">NT$${fmt(allInCost.sellTax)}</span></div>
                    </div>
                    <div class="mt-2 text-xs font-semibold text-slate-600">目前持有買入成本 <span class="font-black text-slate-900">NT$${fmt(allInCost.buyCost)}</span>。</div>
                </details>

            </div>`;
        }).join('');
    }

    renderChart(metrics.totalDisplayStockValue, state.cash);

    if (typeof populateQuickSelect === 'function') populateQuickSelect();
    if (typeof renderRebalanceResult === 'function') renderRebalanceResult(metrics);
    if (typeof syncWeightUI === 'function') syncWeightUI();
    if (typeof renderWaterLevel === 'function') renderWaterLevel();
    renderDailyPerformanceTable();
}

function renderChart(stockVal, cashVal) {
    const canvasEl = document.getElementById('assetChart');
    if (!canvasEl) return;
    const ctx = canvasEl.getContext('2d');
    
    const dStock = (stockVal === 0 && cashVal === 0) ? 0 : stockVal;
    const dCash = (stockVal === 0 && cashVal === 0) ? 1 : cashVal;
    const colors = (stockVal === 0 && cashVal === 0) ? ['#F1F5F9', '#F1F5F9'] : ['#0F172A', '#84CC16']; 

    if (assetChart) {
        assetChart.data.datasets[0].data = [dCash, dStock];
        assetChart.data.datasets[0].backgroundColor = colors;
        assetChart.update('none');
        return;
    }
    assetChart = new Chart(ctx, {
        type: 'doughnut',
        data: {
            labels: ['現金', '股票'],
            datasets: [{
                data: [dCash, dStock],
                backgroundColor: colors,
                borderWidth: 0,
                hoverOffset: 0
            }]
        },
        options: {
            cutout: '72%',
            responsive: true,
            maintainAspectRatio: false,
            animation: { animateScale: true, animateRotate: true },
            plugins: { legend: { display: false }, tooltip: { enabled: false } }
        }
    });
}

function openCashEditModal() {
    const toggleEl = document.getElementById('modal-cash-mode-toggle');
    if (toggleEl) toggleEl.checked = false;
    toggleCashMode('modal'); 
    
    const cashValEl = document.getElementById('edit-cash-val');
    const originalCashEl = document.getElementById('modal-original-cash');
    if (cashValEl) cashValEl.value = state.cash;
    if (originalCashEl) originalCashEl.innerText = fmt(state.cash);
    
    const modal = document.getElementById('cash-edit-modal');
    const content = document.getElementById('cash-edit-modal-content');
    if (!modal) return;
    modal.classList.remove('hidden');
    void modal.offsetWidth; 
    modal.classList.remove('opacity-0');
    if (content) {
        content.classList.remove('scale-95');
        content.classList.add('scale-100');
    }
}

function closeCashEditModal() {
    const modal = document.getElementById('cash-edit-modal');
    const content = document.getElementById('cash-edit-modal-content');
    if (!modal) return;
    modal.classList.add('opacity-0');
    if (content) {
        content.classList.remove('scale-100');
        content.classList.add('scale-95');
    }
    setTimeout(() => modal.classList.add('hidden'), 200);
}

function toggleCashMode(context) {
    const toggleEl = document.getElementById(`${context}-cash-mode-toggle`);
    const textEl = document.getElementById(`${context}-cash-mode-text`);
    const inputEl = document.getElementById(context === 'modal' ? 'edit-cash-val' : 'cash-input');
    if (!toggleEl || !textEl || !inputEl) return;

    if (toggleEl.checked) {
        textEl.innerText = "模式：累加至原餘額";
        textEl.classList.replace('text-slate-700', 'text-green-600');
        inputEl.value = '';
        inputEl.placeholder = "輸入要增減的金額";
    } else {
        textEl.innerText = "模式：直接覆蓋";
        textEl.classList.replace('text-green-600', 'text-slate-700');
        inputEl.value = state.cash;
        inputEl.placeholder = "0";
    }
}

function appendCashInput(char) {
    const inputEl = document.getElementById('edit-cash-val');
    if (inputEl) {
        inputEl.value += char;
        inputEl.focus();
    }
}

function calculateExpression(valStr) {
    valStr = valStr.replace(/×/g, '*').replace(/÷/g, '/');
    const sanitized = valStr.replace(/[^0-9+\-*/().]/g, '');
    if (!sanitized) return 0;
    if (sanitized !== valStr.replace(/\s/g, '')) throw new Error("無效算式");

    const normalizedTokens = sanitized.match(/(?:\d+(?:\.\d*)?|\.\d+)|[+\-*/()]/g);
    if (!normalizedTokens || normalizedTokens.join('') !== sanitized) throw new Error("無效算式");
    let position = 0;
    const parseExpression = () => {
        let value = parseTerm();
        while (normalizedTokens[position] === '+' || normalizedTokens[position] === '-') {
            const operator = normalizedTokens[position++];
            const rhs = parseTerm();
            value = operator === '+' ? value + rhs : value - rhs;
        }
        return value;
    };
    const parseTerm = () => {
        let value = parseFactor();
        while (normalizedTokens[position] === '*' || normalizedTokens[position] === '/') {
            const operator = normalizedTokens[position++];
            const rhs = parseFactor();
            if (operator === '/' && rhs === 0) throw new Error("不可除以零");
            value = operator === '*' ? value * rhs : value / rhs;
        }
        return value;
    };
    const parseFactor = () => {
        const token = normalizedTokens[position++];
        if (token === '+' || token === '-') {
            const value = parseFactor();
            return token === '-' ? -value : value;
        }
        if (token === '(') {
            const value = parseExpression();
            if (normalizedTokens[position++] !== ')') throw new Error("括號不完整");
            return value;
        }
        if (!token || !/^\d+(?:\.\d*)?$|^\.\d+$/.test(token)) throw new Error("無效算式");
        return Number(token);
    };
    const result = parseExpression();
    if (position !== normalizedTokens.length) throw new Error("無效算式");
    if (isNaN(result) || !isFinite(result)) throw new Error("無效算式");
    return result;
}

function calculatePreview(context) {
    const inputId = context === 'modal' ? 'edit-cash-val' : 'cash-input';
    const inputEl = document.getElementById(inputId);
    if (!inputEl) return;
    try {
        if (inputEl.value.trim() === '') return;
        inputEl.value = calculateExpression(inputEl.value);
    } catch (err) {
        if (typeof showToast === 'function') showToast('計算式錯誤');
    }
}

function saveEditCash(e) {
    e.preventDefault();
    const inputVal = document.getElementById('edit-cash-val').value;
    const toggleEl = document.getElementById('modal-cash-mode-toggle');

    try {
        let calcResult = roundMoney(calculateExpression(inputVal));
        if (toggleEl && toggleEl.checked) calcResult = roundMoney(state.cash + calcResult);
        
        const cashDelta = calcResult - (Number(state.cash) || 0);
        state.cash = calcResult;
        if (cashDelta !== 0 && typeof recordCashFlow === 'function') recordCashFlow(cashDelta, localDateStr(), '手動調整現金', 'manual');
        saveState();
        updateAllData();
        closeCashEditModal();
        if (typeof showToast === 'function') showToast('現金餘額已更新');
    } catch (err) {
        if (typeof showToast === 'function') showToast('計算式錯誤，請檢查輸入內容');
    }
}

function openWaterLevelDetail(index) {
    if (!state.stocks || !state.stocks[index]) return;
    if (typeof openTrendModal === 'function') {
        openTrendModal(index);
    } else if (typeof switchTab === 'function') {
        switchTab('waterlevel');
    }
}

let editingIndex = -1;

function openEditModal(index) {
    editingIndex = index;
    const stock = state.stocks[index];
    
    document.getElementById('edit-symbol').value = stock.symbol || '';
    document.getElementById('edit-name').value = stock.name || '';
    document.getElementById('edit-shares').value = stock.shares;
    
    const cp = stock.costPrice !== undefined ? stock.costPrice : (stock.price || 0);
    document.getElementById('edit-cost-price').value = cp;
    
    const buyValue = Math.round(stock.shares * cp);
    const defaultPc = buyValue + calculateBrokerageFee(buyValue);
    document.getElementById('edit-paid-cost').value = stock.paidCost !== undefined ? stock.paidCost : defaultPc;
    document.getElementById('edit-beta').value = stock.beta !== undefined ? stock.beta : 1;
    
    const modal = document.getElementById('edit-modal');
    const content = document.getElementById('edit-modal-content');
    if (!modal) return;
    modal.classList.remove('hidden');
    void modal.offsetWidth; 
    modal.classList.remove('opacity-0');
    if (content) {
        content.classList.remove('scale-95');
        content.classList.add('scale-100');
    }
}

function closeEditModal() {
    const modal = document.getElementById('edit-modal');
    const content = document.getElementById('edit-modal-content');
    if (!modal) return;
    modal.classList.add('opacity-0');
    if (content) {
        content.classList.remove('scale-100');
        content.classList.add('scale-95');
    }
    setTimeout(() => {
        modal.classList.add('hidden');
        editingIndex = -1;
    }, 200);
}

function saveEditStock(e) {
    e.preventDefault();
    if (editingIndex === -1) return;

    state.stocks[editingIndex].shares = parseFloat(document.getElementById('edit-shares').value);
    state.stocks[editingIndex].costPrice = parseFloat(document.getElementById('edit-cost-price').value);
    state.stocks[editingIndex].paidCost = parseFloat(document.getElementById('edit-paid-cost').value);
    const beta = parseFloat(document.getElementById('edit-beta').value);
    state.stocks[editingIndex].beta = Number.isFinite(beta) ? beta : 1;

    saveState();
    updateAllData();
    closeEditModal();
    if (typeof showToast === 'function') showToast('持股參數已更新');
}

function promptRemoveStock(index) {
    const stockName = typeof formatStockName === 'function' ? formatStockName(state.stocks[index]) : (state.stocks[index].name || state.stocks[index].symbol);
    if (typeof showConfirm === 'function') {
        showConfirm(`<span class="font-bold text-slate-900">${stockName}</span><br>確定要從清單中移除此檔股票嗎？`, () => {
            state.stocks.splice(index, 1);
            if (typeof balanceWeights === 'function') balanceWeights(); 
            saveState();
            if (typeof renderTargetStockWeights === 'function') renderTargetStockWeights();
            updateAllData();
            if (typeof showToast === 'function') showToast('已刪除股票');
        });
    }
}

function populateQuickSelect() {
    const select = document.getElementById('quick-select-stock');
    if (!select) return;
    let html = '<option value="">-- 自現有持股／追蹤帶入 --</option>';
    const seen = new Set();
    if (state && state.stocks) {
        state.stocks.forEach((s, idx) => {
            seen.add(String(s.symbol || '').toUpperCase());
            html += `<option value="stock:${idx}">${escapeHtml(typeof formatStockName === 'function' ? formatStockName(s) : (s.symbol || ''))}</option>`;
        });
    }
    if (state && Array.isArray(state.watchStocks)) {
        state.watchStocks.forEach((s, idx) => {
            const sym = String(s.symbol || '').toUpperCase();
            if (!sym || seen.has(sym)) return;
            seen.add(sym);
            const label = (s.name && s.name !== s.symbol) ? `${s.name} ${s.symbol}` : (s.symbol || '');
            html += `<option value="watch:${idx}">${escapeHtml(label)} (追蹤)</option>`;
        });
    }
    select.innerHTML = html;
}

function quickSelectStock(indexStr) {
    if (indexStr === '' || indexStr == null) return;
    let stock = null;
    if (String(indexStr).startsWith('watch:')) {
        stock = state.watchStocks && state.watchStocks[parseInt(String(indexStr).slice(6))];
    } else if (String(indexStr).startsWith('stock:')) {
        stock = state.stocks && state.stocks[parseInt(String(indexStr).slice(6))];
    } else {
        stock = state.stocks && state.stocks[parseInt(indexStr)];
    }
    if (stock) {
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        set('add-symbol', stock.symbol || '');
        set('add-name', (stock.name && stock.name !== stock.symbol) ? stock.name : '');
        set('add-beta', stock.beta || '');
        const priceEl = document.getElementById('add-price');
        if (priceEl && !priceEl.value && Number(stock.price) > 0) priceEl.value = stock.price;
    }
}

function executeMergeOrAdd(newStock) {
    let targetStock = state.stocks.find(s => s.symbol && s.symbol.toUpperCase() === (newStock.symbol || '').toUpperCase());
    if (targetStock) {
        if (!targetStock.name && newStock.name) targetStock.name = newStock.name;
        if (newStock.price) targetStock.price = newStock.price;
        if (!targetStock.transactions) targetStock.transactions = [];
        if (Array.isArray(newStock.transactions)) {
            targetStock.transactions.push(...newStock.transactions);
        }
    } else {
        targetStock = newStock;
        if (targetStock.targetWeight === undefined) {
            let isEtf = typeof isETFOrLeveraged === 'function' ? isETFOrLeveraged(targetStock.symbol, targetStock.name) : false;
            targetStock.targetWeight = isEtf ? 1 : 0;
            targetStock.isLocked = !isEtf; 
        }
        state.stocks.push(targetStock);
    }

    if (typeof recalculateStockFromTransactions === 'function') {
        recalculateStockFromTransactions(targetStock);
    }

    if (typeof balanceWeights === 'function') balanceWeights(); 
    saveState();
    if (typeof renderTargetStockWeights === 'function') renderTargetStockWeights();
    updateAllData();
    if (typeof renderTradeTab === 'function' && document.getElementById('trade-tab-content')) renderTradeTab();
    const form = document.getElementById('add-stock-form');
    if (form) form.reset();
}

async function addStockSubmit(e) {
    e.preventDefault();
    const btn = document.getElementById('add-submit-btn');
    if (!btn) return;
    const originalBtnHTML = btn.innerHTML;
    btn.classList.add('opacity-70', 'pointer-events-none');
    btn.innerHTML = `處理中...`;

    const symbol = document.getElementById('add-symbol').value.trim();
    const shares = parseFloat(document.getElementById('add-shares').value);
    let name = document.getElementById('add-name').value.trim();
    let priceInput = document.getElementById('add-price').value; 
    let beta = document.getElementById('add-beta').value;

    let costPrice = parseFloat(priceInput) || 0;
    let currentPrice = costPrice;

    // 只輸入代號時自動補齊：先查追蹤／持股快取，再查 Fugle（名稱與現價分開帶入）
    if (!name || name.toUpperCase() === symbol.toUpperCase() || !priceInput) {
        const info = await fetchStockInfoBySymbol(symbol);
        if ((!name || name.toUpperCase() === symbol.toUpperCase()) && info.name) name = info.name;
        if (!priceInput && info.price > 0) {
            currentPrice = info.price;
            costPrice = info.price;
        } else if (priceInput && info.price > 0) {
            // 有手填成本時，現價仍用查到的市價，不要把成本誤當現價
            currentPrice = info.price;
        }
        addStockSubmit._lastInfo = info;
    }

    costPrice = parseFloat(costPrice) || 0;
    currentPrice = parseFloat(currentPrice) || costPrice;

    const isETFOrLevFunc = typeof isETFOrLeveraged === 'function' ? isETFOrLeveraged : () => false;
    beta = parseFloat(beta) || (isETFOrLevFunc(symbol, name) && name.includes('正2') ? 2 : 1);
    if (!name) name = symbol;

    if (!costPrice) {
        const info = addStockSubmit._lastInfo;
        if (typeof showToast === 'function') showToast(info && info.hasApiKey === false && !info.price ? '找不到此代號的價格：請先至設定頁輸入 Fugle API Key，或手動輸入成本價' : '找不到此代號的價格，請手動輸入成本價');
        resetBtn();
        return;
    }

    const buyValue = Math.round(shares * costPrice);
    const buyFee = calculateBrokerageFee(buyValue);
    const paidCost = buyValue + buyFee;

    const newStock = { 
        name, 
        symbol, 
        shares, 
        price: currentPrice, 
        costPrice, 
        paidCost, 
        beta,
        transactions: [] 
    };

    newStock.transactions.push({
        id: "init_" + Date.now().toString(),
        date: localDateStr(), 
        type: 'buy',
        price: costPrice,
        shares: shares,
        fee: buyFee,
        tax: 0,
        netAmount: paidCost
    });

    const commitAddition = () => {
        let existing = state.stocks.find(s => s.symbol === newStock.symbol);
        if (existing) {
            if (!existing.transactions) existing.transactions = [];
            existing.transactions.push(...newStock.transactions);
        }
        executeMergeOrAdd(newStock);
    };

    const isExist = state.stocks.some(s => s.symbol === symbol);
    if (isExist && typeof showConfirm === 'function') {
        showConfirm(`發現相同代號 <span class="font-bold">${symbol}</span>\n是否與現有持股合併加權計算？`, () => {
            commitAddition();
            if (typeof showToast === 'function') showToast(`已成功合併 ${name}`);
            resetBtn();
        });
        const confirmModal = document.getElementById('confirm-modal');
        if (confirmModal) {
            const cancelBtn = confirmModal.querySelector('button.bg-slate-100');
            if (cancelBtn) {
                const newCancel = cancelBtn.cloneNode(true);
                cancelBtn.parentNode.replaceChild(newCancel, cancelBtn);
                newCancel.addEventListener('click', () => {
                    if (typeof closeConfirm === 'function') closeConfirm();
                    if (typeof showToast === 'function') showToast('已取消新增動作');
                    resetBtn();
                });
            }
        }
    } else {
        commitAddition();
        if (typeof showToast === 'function') showToast(`已成功新增 ${name}`);
        resetBtn();
    }

    function resetBtn() {
        btn.classList.remove('opacity-70', 'pointer-events-none');
        btn.innerHTML = originalBtnHTML;
    }
}

// 從本機已有的持股／追蹤資料找同一檔股票的名稱與現價（不打網路）。
// 新增股票只輸入代號時，先用這層帶入追蹤已有的資料，再向 Fugle 補齊。
function getCachedStockInfoBySymbol(symbol) {
    const target = String(symbol || '').trim().toUpperCase();
    const info = { symbol: target, name: '', price: 0, changePercent: 0, volume: 0, source: '' };
    if (!target || typeof state === 'undefined') return info;
    const sources = [];
    if (Array.isArray(state.stocks)) sources.push(...state.stocks);
    if (Array.isArray(state.watchStocks)) sources.push(...state.watchStocks);
    for (const s of sources) {
        if (!s || String(s.symbol || '').trim().toUpperCase() !== target) continue;
        if (!info.name && s.name && String(s.name).trim() && String(s.name).trim().toUpperCase() !== target) {
            info.name = String(s.name).trim();
        }
        const p = Number(s.price) || Number(s.costPrice) || 0;
        if (!info.price && p > 0) info.price = p;
        if (!info.changePercent && Number(s.changePercent)) info.changePercent = Number(s.changePercent) || 0;
        if (!info.volume && Number(s.volume)) info.volume = Number(s.volume) || 0;
        if (info.name || info.price) info.source = info.source || 'cache';
    }
    return info;
}

// 共用查詢：只給代號，自動找出股票名稱與現價。
// 順序：本機持股／追蹤快取 → Fugle ticker（名稱）／quote（現價），兩條分開處理，
// 任一條成功就帶入，不再要求兩個請求都成功；沒有 API Key 時回傳快取結果並標示。
async function fetchStockInfoBySymbol(symbol) {
    const target = String(symbol || '').trim().toUpperCase();
    const info = getCachedStockInfoBySymbol(target);
    info.symbol = target;
    if (!target) return info;
    const apiKey = (typeof state !== 'undefined' && state.apiKey) ? state.apiKey : '';
    if (!apiKey) {
        info.hasApiKey = false;
        return info;
    }
    info.hasApiKey = true;
    // ticker 與 quote 各自獨立，互不拖累
    try {
        const tickerRes = await fetch(`https://api.fugle.tw/marketdata/v1.0/stock/intraday/ticker/${target}`, { headers: { 'X-API-KEY': apiKey } });
        if (tickerRes && tickerRes.ok) {
            const ticker = await tickerRes.json();
            if (ticker && ticker.name) { info.name = String(ticker.name).trim(); info.source = 'fugle'; }
        }
    } catch (err) { console.log('Fugle ticker Fetch Error:', err); }
    try {
        const quoteRes = await fetch(`https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${target}`, { headers: { 'X-API-KEY': apiKey } });
        if (quoteRes && quoteRes.ok) {
            const quote = await quoteRes.json();
            const raw = quote?.closePrice ?? quote?.lastPrice ?? quote?.previousClose;
            if (Number.isFinite(Number(raw)) && Number(raw) > 0) {
                info.price = Number(raw);
                info.source = 'fugle';
            }
            if (Number.isFinite(Number(quote?.changePercent))) info.changePercent = Number(quote.changePercent);
            const vol = Number(quote?.total?.tradeVolume || quote?.volume || 0);
            if (vol) info.volume = vol;
            if (quote) info.quote = quote;
        }
    } catch (err) { console.log('Fugle quote Fetch Error:', err); }
    return info;
}

// 全域跨頁面同標的報價自動同步函式
function syncStockPriceBySymbol(symbol, price, changePercent = 0, intradayQuote = null) {
    if (!symbol || !Number.isFinite(Number(price)) || Number(price) <= 0) return;
    const targetSymbol = String(symbol).toUpperCase();

    if (Array.isArray(state.stocks)) {
        state.stocks.forEach(s => {
            if ((s.symbol || '').toUpperCase() === targetSymbol) {
                s.price = Number(price);
                if (changePercent !== undefined) s.changePercent = Number(changePercent);
                if (intradayQuote) s.intradayQuote = intradayQuote;
                s.lastFetchedAt = Date.now();
            }
        });
    }

    if (Array.isArray(state.watchStocks)) {
        state.watchStocks.forEach(w => {
            if ((w.symbol || '').toUpperCase() === targetSymbol) {
                w.price = Number(price);
                if (changePercent !== undefined) w.changePercent = Number(changePercent);
                if (intradayQuote) w.intradayQuote = intradayQuote;
            }
        });
    }
}

async function fetchLatestPrices() {
    if (!state.apiKey || !Array.isArray(state.stocks) || state.stocks.length === 0) return;
    
    const lastUpdateEl = document.getElementById('last-update');
    if (lastUpdateEl) {
        lastUpdateEl.innerText = "連線取得報價中...";
        if (lastUpdateEl.previousElementSibling) {
            lastUpdateEl.previousElementSibling.classList.remove('bg-green-500');
            lastUpdateEl.previousElementSibling.classList.add('bg-amber-500');
        }
    }

    const now = new Date();
    const todayStr = localDateStr(now);
    const delay = (ms) => new Promise(res => setTimeout(res, ms));
    let updated = false;
    const failedSymbols = [];

    const batchSize = 3;
    for (let i = 0; i < state.stocks.length; i += batchSize) {
        const batch = state.stocks.slice(i, i + batchSize);
        await Promise.all(batch.map(async (stock) => {
            if (!stock || !stock.symbol) return;

            if (stock.lastFetchedAt && (now.getTime() - stock.lastFetchedAt < 180000) && Number(stock.price) > 0) {
                return;
            }

            try {
                const fetches = [
                    fetch(`https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${stock.symbol}`, { headers: { 'X-API-KEY': state.apiKey } })
                ];
                const needsName = (!stock.name || stock.name === stock.symbol);
                if (needsName) {
                    fetches.push(fetch(`https://api.fugle.tw/marketdata/v1.0/stock/intraday/ticker/${stock.symbol}`, { headers: { 'X-API-KEY': state.apiKey } }));
                }

                const responses = await Promise.all(fetches);
                if (responses[0] && responses[0].ok) {
                    const quote = await responses[0].json();
                    const rawPrice = quote?.closePrice ?? quote?.lastPrice ?? quote?.previousClose;
                    const latestPrice = Number.isFinite(Number(rawPrice)) && Number(rawPrice) > 0 
                        ? Number(rawPrice) 
                        : (Number(stock.price) || Number(stock.costPrice) || 0);

                    if (latestPrice > 0) {
                        const changePercent = Number.isFinite(Number(quote?.changePercent)) ? Number(quote.changePercent) : (stock.changePercent || 0);
                        const tradeVolume = Number(quote?.total?.tradeVolume || quote?.volume || 0);

                        stock.volume = tradeVolume;

                        const intradayQuote = {
                            date: todayStr,
                            open: Number(quote?.openPrice) || latestPrice,
                            high: Number(quote?.highPrice) || latestPrice,
                            low: Number(quote?.lowPrice) || latestPrice,
                            close: latestPrice,
                            volume: tradeVolume
                        };

                        syncStockPriceBySymbol(stock.symbol, latestPrice, changePercent, intradayQuote);

                        if ((Number(stock.shares) || 0) === 0 && !stock.firstPriceDate) {
                            stock.costPrice = latestPrice;
                            stock.firstPriceDate = todayStr;
                        }
                        updated = true;
                    } else {
                        failedSymbols.push(stock.symbol);
                    }
                } else {
                    failedSymbols.push(stock.symbol);
                }

                if (needsName && responses[1] && responses[1].ok) {
                    const ticker = await responses[1].json();
                    if (ticker && ticker.name) {
                        stock.name = ticker.name;
                        updated = true;
                    }
                }
            } catch (err) {
                console.warn(`[主頁面報價] 抓取代號 ${stock.symbol} 失敗:`, err);
                failedSymbols.push(stock.symbol);
            }
        }));

        if (i + batchSize < state.stocks.length) {
            await delay(250);
        }
    }

    if (updated) {
        saveState();
        if (typeof renderWatchStocks === 'function') renderWatchStocks();
        if (typeof updateAllData === 'function') updateAllData();
    }

    if (lastUpdateEl) {
        if (failedSymbols.length > 0) {
            lastUpdateEl.innerText = `未取得最新價: ${failedSymbols.join(', ')} (使用歷史價格)`;
            if (lastUpdateEl.previousElementSibling) {
                lastUpdateEl.previousElementSibling.classList.remove('bg-green-500', 'bg-amber-500');
                lastUpdateEl.previousElementSibling.classList.add('bg-slate-400');
            }
        } else {
            const timeStr = `${now.getHours().toString().padStart(2,'0')}:${now.getMinutes().toString().padStart(2,'0')}`;
            lastUpdateEl.innerText = `最新報價 ${timeStr}`;
            if (lastUpdateEl.previousElementSibling) {
                lastUpdateEl.previousElementSibling.classList.remove('bg-amber-500', 'bg-slate-400');
                lastUpdateEl.previousElementSibling.classList.add('bg-green-500');
            }
        }
    }
}

async function manualRefreshFromChart() {
    const chartCenter = document.getElementById('chart-center-text');
    const marketStatus = document.getElementById('market-update-status');
    if (marketStatus) marketStatus.innerText = '更新中...';
    if (chartCenter) {
        chartCenter.classList.replace('bg-slate-900', 'bg-blue-500');
        chartCenter.classList.add('animate-pulse');
    }

    if (typeof showToast === 'function') {
        showToast('開始更新股票價格與市場水位資料...');
    }

    try {
        // 分別包裝任務並追蹤執行結果
        const priceTask = typeof fetchLatestPrices === 'function' 
            ? fetchLatestPrices().then(() => true).catch(() => false) 
            : Promise.resolve(null);

        const waterlevelTask = typeof fetchFinmindHighLow === 'function' 
            ? fetchFinmindHighLow().then(() => true).catch(() => false) 
            : Promise.resolve(null);

        const watchTask = typeof fetchWatchStockPrices === 'function' 
            ? fetchWatchStockPrices().then(() => true).catch(() => false) 
            : Promise.resolve(null);

        const [priceSuccess, waterlevelSuccess] = await Promise.all([priceTask, waterlevelTask, watchTask]);

        saveState();
        updateAllData();
        if (typeof renderWaterLevel === 'function') {
            renderWaterLevel();
        }

        // 精準組合顯示訊息
        let msg = '';
        if (priceSuccess === true && waterlevelSuccess === true) {
            msg = '✅ 即時報價與市場水位皆更新成功！';
        } else if (priceSuccess === true && waterlevelSuccess === false) {
            msg = '⚠️ 即時報價已更新，但市場水位更新失敗';
        } else if (priceSuccess === false && waterlevelSuccess === true) {
            msg = '⚠️ 市場水位已更新，但即時報價更新失敗';
        } else if (priceSuccess === false && waterlevelSuccess === false) {
            msg = '❌ 即時報價與市場水位更新皆失敗';
        } else {
            msg = '股票價格更新完成！';
        }

        if (typeof showToast === 'function') {
            showToast(msg);
        }

        const nowStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
        if (marketStatus) {
            marketStatus.innerText = (priceSuccess && waterlevelSuccess) 
                ? `已更新 ${nowStr}` 
                : `部分更新 ${nowStr}`;
        }
    } catch (error) {
        console.error('更新資料時發生錯誤:', error);
        if (typeof showToast === 'function') {
            showToast('資料更新過程發生異常');
        }
        if (marketStatus) marketStatus.innerText = '更新失敗';
    } finally {
        if (chartCenter) {
            chartCenter.classList.replace('bg-blue-500', 'bg-slate-900');
            chartCenter.classList.remove('animate-pulse');
        }
    }
}

function parseBrokerCsvLine(line) {
    const cells = []; let cell = ''; let quoted = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"' && line[i + 1] === '"' && quoted) { cell += '"'; i++; continue; }
        if (ch === '"') { quoted = !quoted; continue; }
        if (ch === ',' && !quoted) { cells.push(cell.trim()); cell = ''; continue; }
        cell += ch;
    }
    cells.push(cell.trim());
    return cells;
}

function resolveImportedSymbol(name) {
    const exact = (state.stocks || []).find(s => s.name === name && s.symbol);
    if (exact && exact.symbol) return exact.symbol;
    if (symbolMap[name]) return symbolMap[name];
    // 最後用全台股清單（本機快取）以名稱比對代號，臺／台視為同字
    if (typeof findStockSymbolByName === 'function') return findStockSymbolByName(name) || '';
    return '';
}

function addImportedWatchStock(symbol, name) {
    if (!symbol || !Array.isArray(state.watchStocks)) return;
    if (!state.watchStocks.some(s => String(s.symbol).toUpperCase() === String(symbol).toUpperCase())) {
        state.watchStocks.push({ symbol, name, price: 0, change: 0, changePercent: 0, volume: 0, addedAt: localDateStr(), isWatch: true, historyData: [] });
    }
}

// ---------- 券商 CSV 匯入（只接受券商成交明細格式；以委託書號 id 防重，照淨收付同步現金） ----------
const BROKER_CSV_REQUIRED_HEADERS = ['股名', '日期', '成交股數', '淨收付', '成交單價', '成交價金', '手續費', '交易稅', '委託書號'];

// 純函數：嚴格解析券商成交明細 CSV。標題缺任一必要欄位 → 整份拒絕（ok:false＋missing）。
// 每筆：買賣看淨收付正負（負=買、正=賣），並驗算淨收付與價金/手續費/交易稅的關係，差 >1 元跳過該筆。
function parseBrokerCsvText(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim() !== '');
    if (lines.length < 2) return { ok: false, missing: BROKER_CSV_REQUIRED_HEADERS.slice(), trades: [], skipped: 0 };
    const headers = parseBrokerCsvLine(lines[0]).map(h => String(h || '').trim());
    const missing = BROKER_CSV_REQUIRED_HEADERS.filter(h => !headers.includes(h));
    if (missing.length) return { ok: false, missing, trades: [], skipped: 0 };
    const at = name => headers.indexOf(name);
    const idxName = at('股名'), idxDate = at('日期'), idxShares = at('成交股數'), idxNet = at('淨收付');
    const idxPrice = at('成交單價'), idxAmount = at('成交價金'), idxFee = at('手續費'), idxTax = at('交易稅'), idxOrder = at('委託書號');
    const trades = [];
    const idCounts = {};
    let skipped = 0;
    for (let i = 1; i < lines.length; i++) {
        const row = parseBrokerCsvLine(lines[i]);
        const num = index => parseFloat(String(row[index] ?? '').replace(/,/g, ''));
        const name = String(row[idxName] || '').trim();
        const date = String(row[idxDate] || '').trim().replace(/\//g, '-');
        const orderNo = String(row[idxOrder] || '').trim();
        const shares = Math.round(num(idxShares));
        const price = Math.abs(num(idxPrice)), amount = Math.abs(num(idxAmount));
        const fee = num(idxFee), tax = num(idxTax), net = num(idxNet);
        if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[A-Za-z0-9_-]{1,64}$/.test(orderNo)
            || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(price) || price <= 0
            || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(fee) || fee < 0
            || !Number.isFinite(tax) || tax < 0 || !Number.isFinite(net) || net === 0) { skipped++; continue; }
        const type = net < 0 ? 'buy' : 'sell';
        const expected = type === 'buy' ? amount + fee : amount - fee - tax;
        if (Math.abs(Math.abs(net) - expected) > 1) { skipped++; continue; }
        // 同一委託單分次成交（同委託書號多列）：第 2 筆起 id 加序號 -2、-3，
        // 避免被防重判定為重複而漏記；序號依檔案列序固定，重匯同一份檔案 id 不變。
        const baseId = `${date.replace(/-/g, '')}-${orderNo}`;
        const seen = (idCounts[baseId] = (idCounts[baseId] || 0) + 1);
        const id = seen === 1 ? baseId : `${baseId}-${seen}`;
        trades.push({ id, date, name, type, shares, price, amount, fee, tax, netAmount: Math.abs(net) });
    }
    return { ok: true, missing: [], trades, skipped };
}

// ---------- 跨來源防重（同一委託單不同拆筆粒度） ----------
// 成交信可能把一張單拆成 654+96、CSV 合併成 750，id 逐筆比對擋不住。
// 匯入前以「日期+委託書號」彙總：同單已入帳總股數與本次總股數相等 → 整組跳過；
// 已入帳但總股數不同（部分重疊）→ 整組不自動入帳，回報衝突讓使用者處理。
function tradeOrderBaseId(id) {
    const s = String(id || '');
    if (!/^\d{8}-/.test(s)) return null; // 非委託書號格式的 id 不做彙總比對
    const m = s.match(/^(\d{8}-.+?)-\d+$/);
    return m ? m[1] : s;
}
function groupImportedTrades(trades, stockKeyOf) {
    const groups = [];
    const byKey = new Map();
    for (const t of trades) {
        const baseId = tradeOrderBaseId(t.id);
        const key = baseId ? `${stockKeyOf(t)}|${t.type}|${baseId}` : null;
        if (key && byKey.has(key)) { byKey.get(key).trades.push(t); continue; }
        const group = { baseId, type: t.type, trades: [t] };
        if (key) byKey.set(key, group);
        groups.push(group);
    }
    return groups;
}
// 回傳 'new'（可入帳）/ 'dup'（同單已完整入帳）/ 'conflict'（部分重疊）
function checkOrderGroupAgainstStock(stock, group) {
    if (!group.baseId || !stock) return 'new';
    const existingShares = (stock.transactions || [])
        .filter(x => x.type === group.type && tradeOrderBaseId(x.id) === group.baseId)
        .reduce((sum, x) => sum + (Number(x.shares) || 0), 0);
    if (!existingShares) return 'new';
    const incomingShares = group.trades.reduce((sum, t) => sum + t.shares, 0);
    return existingShares === incomingShares ? 'dup' : 'conflict';
}

function importBrokerCsvText(text) {
    const parsed = parseBrokerCsvText(text);
    if (!parsed.ok) return { ok: false, imported: 0, skippedDup: 0, skipped: 0, failed: [], conflicts: [], missing: parsed.missing };
    let imported = 0, skippedDup = 0;
    const failed = [];
    const conflicts = [];
    for (const group of groupImportedTrades(parsed.trades, t => resolveImportedSymbol(t.name) || t.name)) {
      const first = group.trades[0];
      const symbol0 = resolveImportedSymbol(first.name);
      const existingStock = state.stocks.find(s => (symbol0 && s.symbol === symbol0) || s.name === first.name);
      const verdict = checkOrderGroupAgainstStock(existingStock, group);
      if (verdict === 'dup') { skippedDup += group.trades.length; continue; }
      if (verdict === 'conflict') {
          conflicts.push({ baseId: group.baseId, name: first.name, incomingShares: group.trades.reduce((s, t) => s + t.shares, 0) });
          continue;
      }
      for (const t of group.trades) {
        const symbol = resolveImportedSymbol(t.name);
        let stock = state.stocks.find(s => (symbol && s.symbol === symbol) || s.name === t.name);
        if (!stock) {
            stock = { symbol, name: t.name, shares: 0, price: t.price, costPrice: 0, paidCost: 0, beta: t.name.includes('正2') ? 2 : 1, targetWeight: isETF(symbol, t.name) ? 1 : 0, isLocked: !isETF(symbol, t.name), transactions: [] };
            state.stocks.push(stock);
        }
        if ((stock.transactions || []).some(x => x.id === t.id)) { skippedDup++; continue; }
        try {
            const result = applyTransaction({ stock, type: t.type, price: t.price, shares: t.shares, feeOverride: t.fee, date: t.date, note: 'CSV 匯入', syncCash: true, isImported: true, id: t.id });
            const internalNet = result.transaction.netAmount;
            result.transaction.tax = t.tax;
            // 門檻用 0.01：價金小數 .5 被券商捨去時差正好 0.5，>0.5 會漏調整、現金差半元累積
            if (Math.abs(t.netAmount - internalNet) > 0.01) {
                const delta = t.netAmount - internalNet;
                result.transaction.netAmount = t.netAmount;
                state.cash = (Number(state.cash) || 0) + (t.type === 'buy' ? -delta : delta);
                if (t.type === 'sell' && Number.isFinite(result.transaction.realizedPnl)) {
                    result.transaction.realizedPnl += delta;
                    stock.realizedPnl = (Number(stock.realizedPnl) || 0) + delta;
                }
            }
            if (typeof recalculateStockFromTransactions === 'function') recalculateStockFromTransactions(stock);
            addImportedWatchStock(symbol, t.name);
            imported++;
        } catch (e) { failed.push({ id: t.id, reason: e.message || '匯入失敗' }); }
      }
    }
    if (typeof balanceWeights === 'function') balanceWeights();
    saveState();
    return { ok: true, imported, skippedDup, skipped: parsed.skipped, failed, conflicts, missing: [] };
}

function handleCSVUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();

    const btn = e.target.previousElementSibling;
    let oriBtnHTML = btn ? btn.innerHTML : '';
    if (btn) {
        btn.innerHTML = `<span>解析匯入中...</span>`;
    }

    reader.onload = async (event) => {
        try { if (typeof ensureStockList === 'function') await ensureStockList(); } catch (_) {}
        const result = importBrokerCsvText(event.target.result);
        if (!result.ok) {
            if (typeof showToast === 'function') showToast(`只接受券商成交明細格式（缺少欄位：${result.missing.join('、')}）`);
            resetUpload();
            return;
        }
        if (typeof renderTargetStockWeights === 'function') renderTargetStockWeights();
        if (typeof renderWatchStocks === 'function') renderWatchStocks();
        if (typeof renderTradeTab === 'function') renderTradeTab();
        const extra = [
            result.skippedDup ? `重複略過 ${result.skippedDup} 筆` : '',
            result.skipped ? `格式/驗算略過 ${result.skipped} 筆` : '',
            result.failed.length ? `失敗 ${result.failed.length} 筆` : '',
            result.conflicts && result.conflicts.length ? `同單部分重疊未入帳 ${result.conflicts.length} 組（${result.conflicts.map(c => c.baseId).join('、')}）` : ''
        ].filter(Boolean).join('，');
        if (typeof showToast === 'function') showToast(`已匯入 ${result.imported} 筆交易${extra ? `，${extra}` : ''}`);
        try {
            await fetchLatestPrices();
        } catch (e) {}
        updateAllData();
        resetUpload();
    };

    function resetUpload() {
        if (btn) btn.innerHTML = oriBtnHTML;
        e.target.value = '';
    }
    reader.readAsText(file);
}

// ---------- 貼上 JSON 匯入（信件成交；以委託單號 id 防重，可同步現金） ----------
// 純函數：解析並嚴格驗證貼上的成交 JSON。接受陣列、單筆物件或 {trades:[...]}。
// 任一筆不合格 → 整批不通過（回 ok:false 與逐筆錯誤），避免半套帳。
function parsePastedTrades(text) {
    let data;
    try { data = JSON.parse(String(text || '').trim()); } catch { return { ok: false, trades: [], errors: ['JSON 格式錯誤，無法解析'] }; }
    const list = Array.isArray(data) ? data : (Array.isArray(data?.trades) ? data.trades : (data && typeof data === 'object' ? [data] : null));
    if (!list || !list.length) return { ok: false, trades: [], errors: ['沒有任何成交資料'] };
    if (list.length > 500) return { ok: false, trades: [], errors: ['單次最多 500 筆'] };
    const errors = [];
    const trades = list.map((raw, i) => {
        const at = `第 ${i + 1} 筆`;
        if (!raw || typeof raw !== 'object') { errors.push(`${at}：不是物件`); return null; }
        const id = String(raw.id || '');
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) { errors.push(`${at}：id 格式無效`); return null; }
        const date = String(raw.date || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { errors.push(`${at}：date 必須是 YYYY-MM-DD`); return null; }
        const symbol = String(raw.symbol || '').trim().toUpperCase();
        if (!symbol || symbol.length > 16) { errors.push(`${at}：symbol 無效`); return null; }
        const typeRaw = String(raw.type || '');
        const type = ['buy', '買進', '現買'].includes(typeRaw) ? 'buy' : ['sell', '賣出', '現賣'].includes(typeRaw) ? 'sell' : null;
        if (!type) { errors.push(`${at}：type 必須是 buy 或 sell`); return null; }
        const shares = Number(raw.shares);
        if (!Number.isInteger(shares) || shares <= 0) { errors.push(`${at}：shares 必須是正整數`); return null; }
        const price = Number(raw.price);
        if (!Number.isFinite(price) || price <= 0) { errors.push(`${at}：price 必須大於 0`); return null; }
        const optNum = (v, label) => {
            if (v === undefined || v === null || v === '') return null;
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) { errors.push(`${at}：${label} 無效`); return null; }
            return n;
        };
        const fee = optNum(raw.fee, 'fee');
        const tax = optNum(raw.tax, 'tax');
        const netAmount = optNum(raw.netAmount, 'netAmount');
        if (netAmount !== null && netAmount <= 0) { errors.push(`${at}：netAmount 必須大於 0`); return null; }
        return { id, date, symbol, name: String(raw.name || symbol).trim() || symbol, type, shares, price, fee, tax, netAmount };
    });
    if (errors.length) return { ok: false, trades: [], errors };
    return { ok: true, trades, errors: [] };
}

// 匯入貼上的成交：同 id 已存在自動略過；syncCash 時照淨收付同步現金。
// JSON 若帶 netAmount/tax 且與 app 內算不同（券商折扣差異），以 JSON 為準並回調現金與已實現損益。
function importPastedTrades(text, options = {}) {
    const syncCash = options.syncCash !== false;
    const parsed = parsePastedTrades(text);
    if (!parsed.ok) return { ok: false, imported: 0, skippedDup: 0, failed: [], conflicts: [], errors: parsed.errors };
    let imported = 0, skippedDup = 0;
    const failed = [];
    const conflicts = [];
    for (const group of groupImportedTrades(parsed.trades, t => t.symbol)) {
      const first = group.trades[0];
      const existingStock = (state.stocks || []).find(s => String(s.symbol || '').toUpperCase() === first.symbol) || (state.stocks || []).find(s => s.name === first.name);
      const verdict = checkOrderGroupAgainstStock(existingStock, group);
      if (verdict === 'dup') { skippedDup += group.trades.length; continue; }
      if (verdict === 'conflict') {
          conflicts.push({ baseId: group.baseId, name: first.name, incomingShares: group.trades.reduce((s, t) => s + t.shares, 0) });
          continue;
      }
      for (const t of group.trades) {
        let stock = (state.stocks || []).find(s => String(s.symbol || '').toUpperCase() === t.symbol) || (state.stocks || []).find(s => s.name === t.name);
        if (!stock) {
            stock = { symbol: t.symbol, name: t.name, shares: 0, price: t.price, costPrice: 0, paidCost: 0, beta: t.name.includes('正2') ? 2 : 1, targetWeight: isETF(t.symbol, t.name) ? 1 : 0, isLocked: !isETF(t.symbol, t.name), transactions: [] };
            state.stocks.push(stock);
        }
        if ((stock.transactions || []).some(x => x.id === t.id)) { skippedDup++; continue; }
        try {
            const result = applyTransaction({ stock, type: t.type, price: t.price, shares: t.shares, feeOverride: t.fee, date: t.date, note: 'JSON 匯入', syncCash, isImported: true, id: t.id });
            const internalNet = result.transaction.netAmount;
            if (t.tax !== null) result.transaction.tax = t.tax;
            if (t.netAmount !== null && Math.abs(t.netAmount - internalNet) > 0.01) {
                const delta = t.netAmount - internalNet;
                result.transaction.netAmount = t.netAmount;
                if (syncCash) state.cash = (Number(state.cash) || 0) + (t.type === 'buy' ? -delta : delta);
                if (t.type === 'sell' && Number.isFinite(result.transaction.realizedPnl)) {
                    result.transaction.realizedPnl += delta;
                    stock.realizedPnl = (Number(stock.realizedPnl) || 0) + delta;
                }
            }
            if (typeof recalculateStockFromTransactions === 'function') recalculateStockFromTransactions(stock);
            imported++;
        } catch (e) { failed.push({ id: t.id, reason: e.message || '匯入失敗' }); }
      }
    }
    if (typeof balanceWeights === 'function') balanceWeights();
    saveState();
    return { ok: true, imported, skippedDup, failed, conflicts, errors: [] };
}

function handlePasteJsonImport() {
    const input = document.getElementById('paste-json-input');
    const status = document.getElementById('paste-json-status');
    const syncEl = document.getElementById('paste-json-sync-cash');
    if (!input) return;
    const result = importPastedTrades(input.value, { syncCash: syncEl ? syncEl.checked : true });
    if (!result.ok) {
        if (status) status.innerText = `匯入失敗：${result.errors[0] || '格式不符'}`;
        if (typeof showToast === 'function') showToast('JSON 格式不符，未匯入任何資料');
        return;
    }
    const parts = [`已匯入 ${result.imported} 筆`];
    if (result.skippedDup) parts.push(`略過重複 ${result.skippedDup} 筆`);
    if (result.failed.length) parts.push(`失敗 ${result.failed.length} 筆（${result.failed[0].reason}）`);
    if (result.conflicts && result.conflicts.length) parts.push(`同單部分重疊未入帳 ${result.conflicts.length} 組（${result.conflicts.map(c => c.baseId).join('、')}）`);
    if (status) status.innerText = parts.join('，');
    if (typeof showToast === 'function') showToast(parts.join('，'));
    if (result.imported > 0) input.value = '';
    if (typeof renderTradeTab === 'function') renderTradeTab();
    if (typeof updateAllData === 'function') updateAllData();
    // renderTradeTab 會重繪整個交易頁（狀態列隨之消失），結果改以 toast 為準；狀態列僅在原地保留失敗訊息
    const statusAfter = document.getElementById('paste-json-status');
    if (statusAfter && result.failed.length) statusAfter.innerText = parts.join('，');
}

// 一鍵匯入的確認預覽（純函數，可測試）：每筆一行「代號 名稱 買/賣 股數 @單價」
function buildPasteImportPreview(trades) {
    return (trades || []).map(t => `${t.symbol} ${t.name} ${t.type === 'buy' ? '買' : '賣'} ${t.shares} 股 @${t.price}`);
}

function toggleManualPaste(forceShow) {
    const el = document.getElementById('paste-json-manual');
    if (!el) return;
    if (forceShow === true) el.classList.remove('hidden');
    else el.classList.toggle('hidden');
}

// 一鍵匯入：讀剪貼簿 → 驗證 → 跳確認 → 匯入。讀不到剪貼簿時展開手動貼上備援。
async function handleClipboardImport() {
    const status = document.getElementById('paste-json-status');
    const syncEl = document.getElementById('paste-json-sync-cash');
    const syncCash = syncEl ? syncEl.checked : true;
    let text = '';
    try {
        if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') throw new Error('unsupported');
        text = await navigator.clipboard.readText();
    } catch {
        toggleManualPaste(true);
        if (status) status.innerText = '無法讀取剪貼簿，請改用手動貼上';
        if (typeof showToast === 'function') showToast('無法讀取剪貼簿，已展開手動貼上');
        return;
    }
    const parsed = parsePastedTrades(text);
    if (!parsed.ok) {
        if (status) status.innerText = `剪貼簿內容不是有效的成交 JSON${parsed.errors[0] ? `：${parsed.errors[0]}` : ''}`;
        if (typeof showToast === 'function') showToast('剪貼簿內容不是有效的成交 JSON');
        return;
    }
    const preview = buildPasteImportPreview(parsed.trades).join('\n');
    if (!confirm(`要匯入以下 ${parsed.trades.length} 筆成交嗎？\n\n${preview}`)) return;
    const result = importPastedTrades(text, { syncCash });
    const parts = [`已匯入 ${result.imported} 筆`];
    if (result.skippedDup) parts.push(`略過重複 ${result.skippedDup} 筆`);
    if (result.failed.length) parts.push(`失敗 ${result.failed.length} 筆（${result.failed[0].reason}）`);
    if (result.conflicts && result.conflicts.length) parts.push(`同單部分重疊未入帳 ${result.conflicts.length} 組（${result.conflicts.map(c => c.baseId).join('、')}）`);
    if (typeof showToast === 'function') showToast(parts.join('，'));
    if (typeof renderTradeTab === 'function') renderTradeTab();
    if (typeof updateAllData === 'function') updateAllData();
    const statusAfter = document.getElementById('paste-json-status');
    if (statusAfter) statusAfter.innerText = parts.join('，');
}

// ---------- 庫存 CSV 建立底倉（與券商交易明細匯入是不同格式、不同按鍵） ----------
// 格式：股票名稱,股數,總損益,交易別,成交均價,市價,現值,付出成本,預估損益,報酬率,幣別
// 檔案尾端的總計列（總預估損益／總預估現值／總融資金額…）不是持股，解析時略過。
function parseBasePositionCsv(text) {
    const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) return { rows: [], skipped: 0 };
    const headers = parseBrokerCsvLine(lines.shift() || '');
    const at = name => headers.indexOf(name);
    const idxName = at('股票名稱') !== -1 ? at('股票名稱') : at('股名');
    const idxShares = at('股數'), idxAvg = at('成交均價'), idxMarket = at('市價'), idxCost = at('付出成本');
    if ([idxName, idxShares, idxAvg, idxCost].some(i => i < 0)) throw new Error('找不到庫存檔案欄位');
    const rows = []; let skipped = 0;
    lines.forEach(line => {
        const row = parseBrokerCsvLine(line);
        const num = idx => parseFloat(String(row[idx] || '').replace(/,/g, ''));
        const name = String(row[idxName] || '').trim();
        const shares = Math.round(num(idxShares)), avgPrice = num(idxAvg), paidCost = num(idxCost);
        const marketPrice = idxMarket >= 0 ? num(idxMarket) : NaN;
        if (!name || name.startsWith('總') || !Number.isFinite(shares) || shares <= 0 || !Number.isFinite(avgPrice) || avgPrice <= 0 || !Number.isFinite(paidCost) || paidCost <= 0) { skipped++; return; }
        rows.push({ name, shares, avgPrice, paidCost, marketPrice: Number.isFinite(marketPrice) && marketPrice > 0 ? marketPrice : avgPrice });
    });
    return { rows, skipped };
}

// 把解析出的庫存列建成底倉：每檔一筆「底倉匯入」買進（不扣現金），成本以檔案的付出成本為準。
// 已建立過底倉、或該檔已有其他來源持股時略過，避免重複匯入或覆蓋既有帳本。
function applyBasePositions(rows) {
    let created = 0, skipped = 0;
    const unresolved = [];
    (rows || []).forEach(r => {
        const symbol = resolveImportedSymbol(r.name);
        if (!symbol) unresolved.push(r.name);
        let stock = state.stocks.find(s => (symbol && s.symbol === symbol) || s.name === r.name);
        const baseId = `base_${symbol || r.name}`;
        if (stock && Array.isArray(stock.transactions) && stock.transactions.some(t => t.id === baseId)) { skipped++; return; }
        if (stock && (Number(stock.shares) || 0) > 0) { skipped++; return; }
        if (!stock) {
            stock = { symbol, name: r.name, shares: 0, price: r.marketPrice, costPrice: 0, paidCost: 0, beta: r.name.includes('正2') ? 2 : 1, targetWeight: isETF(symbol, r.name) ? 1 : 0, isLocked: !isETF(symbol, r.name), transactions: [] };
            state.stocks.push(stock);
        }
        try {
            const impliedFee = Math.max(0, Math.round(r.paidCost - r.avgPrice * r.shares));
            const result = applyTransaction({ stock, type: 'buy', price: r.avgPrice, shares: r.shares, feeOverride: impliedFee, date: localDateStr(), note: '底倉匯入', syncCash: false, isImported: true, id: baseId });
            result.transaction.netAmount = r.paidCost;
            result.transaction.isBasePosition = true;
            recalculateStockFromTransactions(stock);
            if (r.marketPrice > 0) stock.price = r.marketPrice;
            created++;
        } catch (_) { skipped++; }
    });
    return { created, skipped, unresolved };
}

function handleBasePositionUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async (event) => {
        try {
            try { if (typeof ensureStockList === 'function') await ensureStockList(); } catch (_) {}
            const parsed = parseBasePositionCsv(event.target.result);
            if (!parsed.rows.length) {
                if (typeof showToast === 'function') showToast('檔案裡沒有可建立底倉的持股');
                return;
            }
            const { created, skipped, unresolved } = applyBasePositions(parsed.rows);
            if (typeof balanceWeights === 'function') balanceWeights();
            saveState();
            if (typeof renderTargetStockWeights === 'function') renderTargetStockWeights();
            if (typeof renderTradeTab === 'function') renderTradeTab();
            let msg = `已建立 ${created} 檔底倉${skipped ? `，略過 ${skipped} 檔` : ''}`;
            if (unresolved.length) msg += `；${unresolved.join('、')} 未能對應代號，先以名稱建立`;
            if (typeof showToast === 'function') showToast(msg);
            try { await fetchLatestPrices(); } catch (_) {}
            updateAllData();
        } catch (err) {
            if (typeof showToast === 'function') showToast(err.message || '底倉匯入失敗');
        } finally {
            e.target.value = '';
        }
    };
    reader.readAsText(file);
}

function calculateEstimatedSellCost(stock, currentPrice) {
  const shares = Number(stock?.shares) || 0;
  const price = Number(currentPrice) || Number(stock?.price) || Number(stock?.costPrice) || 0;
  if (shares <= 0 || price <= 0 || typeof calculateTradingCost !== 'function') {
      return { fee: 0, tax: 0, netValue: 0 };
  }
  
  const { fee, tax, netAmount } = calculateTradingCost({ type: 'sell', price, shares, stock });
  return { fee, tax, netValue: netAmount };
}

function getBreakEvenCost(stock, currentPrice) {
  const shares = Number(stock?.shares) || 0;
  if (shares <= 0 || typeof calculateAllInCost !== 'function') {
      return { totalCost: 0, breakEvenPrice: 0, sellFee: 0, sellTax: 0 };
  }

  const price = Number(currentPrice) || Number(stock?.price) || Number(stock?.costPrice) || 0;
  const allIn = calculateAllInCost(stock, price);

  return {
    totalCost: allIn.totalCost,
    breakEvenPrice: allIn.averageCost,
    sellFee: allIn.sellFee,
    sellTax: allIn.sellTax
  };
}

async function fetchWatchStockPrices() {
    if (!state.apiKey || !Array.isArray(state.watchStocks) || state.watchStocks.length === 0) return;
    const now = new Date();
    const todayStr = localDateStr(now);

    for (let stock of state.watchStocks) {
        if (!stock || !stock.symbol) continue;
        try {
            const quoteRes = await fetch(`https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${stock.symbol}`, {
                headers: { 'X-API-KEY': state.apiKey }
            });
            if (quoteRes.ok) {
                const quote = await quoteRes.json();
                const rawPrice = quote?.closePrice ?? quote?.lastPrice ?? quote?.previousClose;
                const latestPrice = Number.isFinite(Number(rawPrice)) && Number(rawPrice) > 0 
                    ? Number(rawPrice) 
                    : (Number(stock.price) || 0);

                if (latestPrice > 0) {
                    const changePercent = Number.isFinite(Number(quote?.changePercent)) ? Number(quote.changePercent) : (stock.changePercent || 0);
                    const tradeVolume = Number(quote?.total?.tradeVolume || quote?.volume || 0);
                    
                    stock.volume = tradeVolume;
                    
                    const intradayQuote = {
                        date: todayStr,
                        open: Number(quote?.openPrice) || latestPrice,
                        high: Number(quote?.highPrice) || latestPrice,
                        low: Number(quote?.lowPrice) || latestPrice,
                        close: latestPrice,
                        volume: tradeVolume
                    };

                    syncStockPriceBySymbol(stock.symbol, latestPrice, changePercent, intradayQuote);
                }
            }
            if (!stock.name || stock.name === stock.symbol) {
                const tickerRes = await fetch(`https://api.fugle.tw/marketdata/v1.0/stock/intraday/ticker/${stock.symbol}`, {
                    headers: { 'X-API-KEY': state.apiKey }
                });
                if (tickerRes.ok) {
                    const ticker = await tickerRes.json();
                    if (ticker && ticker.name) stock.name = ticker.name;
                }
            }
        } catch (e) {
            console.warn(`[追蹤報價] 無法取得追蹤標的 ${stock.symbol} 報價:`, e);
        }
    }
    state.watchLastFetchedTime = now.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
    saveState();
    if (typeof updateAllData === 'function') updateAllData();
    if (typeof renderWatchStocks === 'function') renderWatchStocks();

    const updateEl = document.getElementById('watch-last-update');
    if (updateEl) updateEl.textContent = `· 已更新 ${state.watchLastFetchedTime}`;
}
