// ==========================================
// MCE 模組化 - rebalance.js (再平衡策略與極簡試算頁面)
// 版本: v14.5 (UI Redesign - 精準對齊設計圖)
// ==========================================


// ---------- 補倉監看（17% 邊界＋前高 B；只顯示與記錄狀態，不下單） ----------
// 參數集中定義、由目標水位推導：邊界=目標-3%、小缺口取消=目標-1.5%、監看上限 10 個交易日。
function topUpWatchParams(targetStockRatio) {
    const target = Number.isFinite(Number(targetStockRatio)) ? Number(targetStockRatio) : 20;
    return { target, boundary: target - 3, cancelWater: target - 1.5, maxDays: 10 };
}
// 純函數：距邊界金額（股票市值再跌多少會碰到邊界；現金不變，總資產同步縮小）
function topUpWatchDistance(stockValue, total, boundaryPct) {
    const b = boundaryPct / 100;
    if (!(total > 0) || !(stockValue > 0) || b >= 1) return { amount: 0, pct: 0 };
    const amount = Math.max(0, (stockValue - b * total) / (1 - b));
    return { amount, pct: stockValue > 0 ? (amount / stockValue) * 100 : 0 };
}
// 純函數：交易日計數（有加權日線用日線日期，否則以平日估算並標記 estimated）
function topUpWatchDayCount(armedSince, today, taiexRows) {
    const dates = (Array.isArray(taiexRows) ? taiexRows : []).map(r => String(r?.date || '')).filter(Boolean).sort();
    const inRange = dates.filter(d => d >= armedSince && d <= today);
    if (inRange.length > 0 && dates[dates.length - 1] >= armedSince) {
        return { days: Math.max(1, inRange.length), estimated: false };
    }
    let days = 0;
    const cur = new Date(armedSince + 'T00:00:00');
    const end = new Date(today + 'T00:00:00');
    while (cur <= end) { const dow = cur.getDay(); if (dow >= 1 && dow <= 5) days++; cur.setDate(cur.getDate() + 1); }
    return { days: Math.max(1, days), estimated: true };
}
// 純函數：監看狀態機。watch={armedSince,triggeredDate,lastCancelledDate}；回傳顯示資訊與下一份 watch。
// 規則：水位<邊界進入監看（邊界只是進入門檻、非取消門檻）；B=加權收盤站上前一交易日高點；
// 取消只看：水位>=目標、B 觸發時水位>cancelWater、監看滿 maxDays 個交易日未觸發。
function computeTopUpWatch(input) {
    const p = topUpWatchParams(input?.targetStockRatio);
    const water = Number(input?.waterPct) || 0;
    const today = String(input?.today || '');
    const rows = (Array.isArray(input?.taiexRows) ? input.taiexRows : [])
        .filter(r => r && r.date && Number(r.high) > 0 && Number(r.close) > 0)
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const watch = { ...(input?.watch || {}) };
    const dist = topUpWatchDistance(Number(input?.stockValue) || 0, Number(input?.total) || 0, p.boundary);
    // B 觸發價：最近一個已完成交易日的高點（今日盤中列不算完成日）
    const completed = rows.filter(r => r.date < today);
    const lastCompleted = completed[completed.length - 1] || null;
    const bThreshold = lastCompleted ? Number(lastCompleted.high) : null;
    const result = { ...p, water, distanceAmount: dist.amount, distancePct: dist.pct, bThreshold, status: 'normal', dayCount: 0, estimatedDays: false, watch };

    if (watch.triggeredDate) {
        if (water >= p.target) { result.watch = {}; result.status = 'normal'; return result; }
        result.status = 'triggered';
        return result;
    }
    if (!watch.armedSince) {
        if (water < p.boundary && watch.lastCancelledDate !== today) {
            result.watch = { armedSince: today };
            result.status = 'armed'; result.dayCount = 1;
        }
        return result;
    }
    // 監看中
    const dc = topUpWatchDayCount(watch.armedSince, today, rows);
    result.dayCount = dc.days; result.estimatedDays = dc.estimated;
    if (water >= p.target) { result.watch = {}; result.status = 'normal'; return result; }
    // B 觸發檢查：進入監看後已完成交易日，收盤 > 前一交易日高點
    let triggeredDate = null;
    for (let i = 1; i < completed.length; i++) {
        if (completed[i].date >= watch.armedSince && Number(completed[i].close) > Number(completed[i - 1].high)) {
            triggeredDate = completed[i].date; break;
        }
    }
    if (triggeredDate) {
        if (water > p.cancelWater) {
            result.watch = { lastCancelledDate: today }; result.status = 'cancelled-small-gap';
        } else {
            result.watch = { armedSince: watch.armedSince, triggeredDate }; result.status = 'triggered';
        }
        return result;
    }
    if (dc.days > p.maxDays) {
        result.watch = { lastCancelledDate: today }; result.status = 'cancelled-timeout';
        return result;
    }
    result.status = 'armed';
    return result;
}
// 顯示監看狀態一行（水位卡）；狀態變化時持久化。B 資料先用快取，過期再背景抓取後重繪本行。
let topUpWatchFetchTriedDate = '';
function updateTopUpWatchLine(metrics, waterPct) {
    const el = document.getElementById('topup-watch-line');
    if (!el) return;
    const today = typeof taipeiDateStr === 'function' ? taipeiDateStr() : localDateStr();
    const cache = typeof getTaiexHistoryCache === 'function' ? getTaiexHistoryCache() : null;
    const rows = cache && Array.isArray(cache.data) ? cache.data : [];
    const r = computeTopUpWatch({
        targetStockRatio: state.targetStockRatio, waterPct,
        stockValue: metrics.activeStockValue, total: metrics.activeTotal,
        watch: state.topUpWatch, today, taiexRows: rows
    });
    if (JSON.stringify(r.watch) !== JSON.stringify(state.topUpWatch || {})) {
        state.topUpWatch = r.watch;
        if (typeof saveState === 'function') saveState();
    }
    const bText = r.bThreshold ? `加權收盤 > 前日高 ${fmt(r.bThreshold)}` : 'B 觸發價資料未取得';
    if (r.status === 'armed') {
        el.innerText = `🔍 監看第 ${r.dayCount}/${r.maxDays} 個交易日${r.estimatedDays ? '（平日估算）' : ''}・B 觸發價：${bText}`;
    } else if (r.status === 'triggered') {
        el.innerText = `✅ 前高 B 已觸發（${r.watch.triggeredDate || ''}）・依規則隔日一次補到 ${r.target}%`;
    } else if (r.status === 'cancelled-small-gap') {
        el.innerText = `監看取消：B 觸發時水位已 > ${r.cancelWater}%（小缺口）`;
    } else if (r.status === 'cancelled-timeout') {
        el.innerText = `監看取消：滿 ${r.maxDays} 個交易日未觸發`;
    } else {
        el.innerText = `距 ${r.boundary}% 監看邊界還差 NT$${fmt(r.distanceAmount)}（股票市值再跌約 ${r.distancePct.toFixed(1)}% 觸發）・邊界＝目標-3%，與容許偏差分開`;
    }
    if ((!cache || cache.fetchedDate !== today) && topUpWatchFetchTriedDate !== today && typeof fetchTaiexHistory === 'function') {
        topUpWatchFetchTriedDate = today;
        fetchTaiexHistory().then(() => updateTopUpWatchLine(metrics, waterPct)).catch(() => {});
    }
}

// ---------- 內部權重偏離提醒（只在偏離 >10 個百分點時顯示，不加噪音） ----------
// 純函數：以目標權重 >0 的股票為範圍，現值占比 vs 正規化目標權重；剛好 10pp 不提示。
function computeInternalWeightDeviation(stocks, threshold) {
    const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : 10;
    const rows = (stocks || []).map(s => {
        const price = Number(s.price) || Number(s.costPrice) || 0;
        return {
            symbol: s.symbol,
            currentValue: Math.max(0, (Number(s.shares) || 0) * price),
            weight: parseFloat(s.targetWeight) || 0,
            price
        };
    }).filter(r => r.weight > 0 && r.price > 0);
    const totalValue = rows.reduce((sum, r) => sum + r.currentValue, 0);
    const totalWeight = rows.reduce((sum, r) => sum + r.weight, 0);
    if (rows.length < 2 || totalValue <= 0 || totalWeight <= 0) {
        return { deviated: false, threshold: limit, maxDeviation: 0, items: [] };
    }
    const items = rows.map(r => {
        const currentWeight = (r.currentValue / totalValue) * 100;
        const targetWeight = (r.weight / totalWeight) * 100;
        return { symbol: r.symbol, currentWeight, targetWeight, deviation: currentWeight - targetWeight };
    });
    const maxDeviation = Math.max(...items.map(it => Math.abs(it.deviation)));
    return { deviated: maxDeviation > limit + 1e-9, threshold: limit, maxDeviation, items };
}
// 顯示偏離一行（水位卡監看行下方）；未偏離時整行隱藏。
function updateInternalWeightLine(stocks) {
    const el = document.getElementById('internal-weight-line');
    if (!el) return;
    const r = computeInternalWeightDeviation(stocks);
    if (!r.deviated) {
        el.innerText = '';
        el.classList.add('hidden');
        return;
    }
    const current = r.items.map(it => `${it.symbol} ${it.currentWeight.toFixed(1)}%`).join('／');
    const target = r.items.map(it => `${it.targetWeight.toFixed(1)}%`).join('／');
    el.innerText = `內部權重 ${current}，偏離目標（${target}）`;
    el.classList.remove('hidden');
}

function balanceWeights() {
    if (!state || !state.stocks) return;
    let lockedSum = state.stocks.filter(s => s.isLocked).reduce((sum, s) => sum + parseFloat(s.targetWeight || 0), 0);
    let remainder = Math.max(0, 100 - lockedSum);
    let unlocked = state.stocks.filter(s => !s.isLocked);
    
    if (unlocked.length > 0) {
        let autoVal = remainder / unlocked.length;
        unlocked.forEach(s => { s.targetWeight = autoVal; });
    }
}

function loadCurrentStockRatios() {
    if (state.stocks.length === 0) {
        if (typeof showToast === 'function') showToast('目前沒有任何持股可以計算比例');
        return;
    }

    let totalStockVal = state.stocks.reduce((sum, s) => {
        const price = s.price || s.costPrice || 0;
        return sum + Math.round(s.shares * price);
    }, 0);

    if (totalStockVal <= 0) {
        if (typeof showToast === 'function') showToast('股票總市值為 0，無法計算現有比例');
        return;
    }

    state.stocks.forEach(s => {
        const price = s.price || s.costPrice || 0;
        const currentVal = Math.round(s.shares * price);
        s.targetWeight = parseFloat(((currentVal / totalStockVal) * 100).toFixed(1));
        s.isLocked = true; 
    });

    saveState();
    renderTargetStockWeights();
    if (typeof updateAllData === 'function') updateAllData();
    if (typeof showToast === 'function') showToast('已成功載入現有股票市值分配比例！');
}

function resetAllAutoBalance() {
    if (state.stocks.length === 0) {
        if (typeof showToast === 'function') showToast('目前沒有任何持股可以均分');
        return;
    }
    state.stocks.forEach(s => { s.isLocked = false; });
    balanceWeights();
    saveState();
    renderTargetStockWeights();
    if (typeof updateAllData === 'function') updateAllData();
    if (typeof showToast === 'function') showToast('已重置為全部自動均分');
}

function handleSliderDrag(index, val) {
    let stock = state.stocks[index];
    stock.isLocked = true; 

    let numVal = parseFloat(val) || 0;
    let otherLockedSum = state.stocks.reduce((sum, s, i) => (s.isLocked && i !== index) ? sum + parseFloat(s.targetWeight || 0) : sum, 0);

    let allowedVal = Math.min(numVal, 100 - otherLockedSum);
    allowedVal = Math.max(0, allowedVal); 
    stock.targetWeight = allowedVal;

    balanceWeights();
    syncWeightUI(); 
}

function handleSliderRelease() {
    saveState();
    renderTargetStockWeights();
    if (typeof updateAllData === 'function') updateAllData();
}

function syncWeightUI() {
    let lockedSum = 0;
    const metrics = calculatePortfolioState();
    const targetStockPoolValue = metrics.activeTotal * (state.targetStockRatio / 100);

    state.stocks.forEach((s, i) => {
        const slider = document.getElementById(`weight-slider-${i}`);
        const txt = document.getElementById(`weight-text-${i}`);
        if (slider && txt) {
            slider.value = s.targetWeight;
            txt.innerText = fmtPct(s.targetWeight) + '%';
        }
        if (s.isLocked) lockedSum += parseFloat(s.targetWeight || 0);

        const price = s.price || s.costPrice || 0;
        const customSharesForUi = customTargetShares[s.symbol];
        const targetValue = (customSharesForUi !== undefined && price > 0)
            ? Math.max(0, Math.round(Number(customSharesForUi) || 0)) * price
            : targetStockPoolValue * ((parseFloat(s.targetWeight) || 0) / 100);
        const currentValue = s.shares * price;
        const diffValue = targetValue - currentValue;

        const tSharesEl = document.getElementById(`target-shares-${i}`);
        const tValEl = document.getElementById(`target-val-${i}`);
        const dContainerEl = document.getElementById(`diff-container-${i}`);
        const dActionEl = document.getElementById(`diff-action-${i}`);
        const dSharesEl = document.getElementById(`diff-shares-${i}`);
        const dValEl = document.getElementById(`diff-val-${i}`);

        if (tSharesEl && tValEl && dContainerEl) {
            if (price <= 0) {
                tSharesEl.innerText = "--";
                tValEl.innerText = "無報價";
                if (dActionEl) dActionEl.innerText = "無法試算";
                if (dSharesEl) dSharesEl.innerText = "--";
                if (dValEl) dValEl.innerText = "--";
                dContainerEl.className = "text-xs font-medium text-slate-400 flex justify-between";
            } else {
                const targetShares = targetValue / price;
                const diffShares = diffValue / price;

                tSharesEl.innerText = fmt(targetShares);
                tValEl.innerText = "$" + fmt(targetValue);

                const isBuy = diffValue >= 0;
                if (dActionEl) dActionEl.innerText = isBuy ? "還需買進" : "還需賣出";
                
                const diffShareStr = (isBuy ? "+" : "-") + fmt(Math.abs(diffShares));
                const diffValStr = (isBuy ? "+$" : "-$") + fmt(Math.abs(diffValue));

                if (dSharesEl) dSharesEl.innerText = diffShareStr;
                if (dValEl) dValEl.innerText = diffValStr;

                dContainerEl.className = isBuy 
                    ? "text-xs font-medium text-[#22C55E] flex justify-between" 
                    : "text-xs font-medium text-[#EF4444] flex justify-between";
            }
        }
    });

    const sumTxt = document.getElementById('locked-sum-text');
    if (sumTxt) sumTxt.innerText = fmtPct(lockedSum);

    const remainTxt = document.getElementById('auto-remain-text');
    if (remainTxt) remainTxt.innerText = fmtPct(Math.max(0, 100 - lockedSum));
}

function toggleLock(index) {
    let stock = state.stocks[index];
    stock.isLocked = !stock.isLocked;
    saveState();
    renderTargetStockWeights();
    if (typeof updateAllData === 'function') updateAllData();
}

function updateTargetUI() {
    const elStockText = document.getElementById('target-stock-text');
    const elCashText = document.getElementById('target-cash-text');
    const elCashSlider = document.getElementById('target-cash-slider');
    const elStockSlider = document.getElementById('target-stock-slider');

    if (elStockText) elStockText.innerText = state.targetStockRatio;
    if (elCashText) elCashText.innerText = 100 - state.targetStockRatio;
    if (elCashSlider) elCashSlider.value = 100 - state.targetStockRatio;
    if (elStockSlider) elStockSlider.value = state.targetStockRatio;
}

// 選擇再平衡計算模式 (優先校正權重 vs 精準對齊權重)
function setRebalanceMode(mode) {
    state.rebalanceMode = mode;
    saveState();
    if (typeof updateAllData === 'function') updateAllData();
    renderRebalanceResult();
    if (typeof showToast === 'function') {
        showToast(mode === 'global' ? '已切換模式：優先校正權重' : '已切換模式：精準對齊權重');
    }
}

// ==========================================
// 核心渲染：精準對齊 UI 截圖之「再平衡試算」畫面
// ==========================================
// ---------- 水位模擬（純試算：假設股價漲跌推升／拉低水位，現金不變；不寫入 state、不存檔） ----------
// 純函數：給目前股票市值 S、現金 C、模擬水位 w%，算該水位時的股票市值／總資產與現有股票還需漲跌
// 公式：S' = w/(100-w) × C；總資產' = S' + C；需漲跌 = S' − S（金額）與 S'/S − 1（幅度）
function computeWaterLevelSimulation(stockValue, cash, targetPct) {
    const S = Number(stockValue), C = Number(cash), w = Number(targetPct);
    if (![S, C, w].every(Number.isFinite) || S < 0 || C < 0 || w < 0 || w >= 100) return null;
    const total = S + C;
    if (total <= 0) return null;
    const currentPct = (S / total) * 100;
    if (C <= 0) {
        return { canSimulate: false, currentPct, stockValue: S, cash: C, targetPct: w, simStockValue: null, simTotal: null, changeAmount: null, changePct: null };
    }
    const ratio = w / 100;
    const simStockValue = (ratio / (1 - ratio)) * C;
    const simTotal = simStockValue + C;
    return {
        canSimulate: true, currentPct, stockValue: S, cash: C, targetPct: w,
        simStockValue, simTotal,
        changeAmount: simStockValue - S,
        changePct: S > 0 ? (simStockValue / S - 1) * 100 : null
    };
}

let waterSimPct = null; // 只存頁面記憶體，離開／重整即回到目前水位；絕不寫入 state 或 localStorage

function setWaterSimPct(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    waterSimPct = Math.min(90, Math.max(0, v));
    renderWaterSim();
}

function renderWaterSim(metrics) {
    const slider = document.getElementById('water-sim-slider');
    if (!slider) return;
    if (!metrics) metrics = calculatePortfolioState();
    const S = Number(metrics.totalDisplayStockValue) || 0;
    const C = Number(state.cash) || 0;
    const total = S + C;
    const currentPct = total > 0 ? (S / total) * 100 : 0;
    if (waterSimPct === null) waterSimPct = Math.round(currentPct * 2) / 2;
    waterSimPct = Math.min(90, Math.max(0, waterSimPct));
    slider.value = waterSimPct;

    const pctText = document.getElementById('water-sim-pct-text');
    const totalEl = document.getElementById('water-sim-total');
    const stockEl = document.getElementById('water-sim-stock');
    const changeEl = document.getElementById('water-sim-change');
    const noteEl = document.getElementById('water-sim-note');
    if (pctText) pctText.innerText = `${waterSimPct.toFixed(1)}%`;

    const sim = computeWaterLevelSimulation(S, C, waterSimPct);
    if (!sim || !sim.canSimulate) {
        if (totalEl) totalEl.innerText = '—';
        if (stockEl) stockEl.innerText = '—';
        if (changeEl) { changeEl.innerText = '—'; changeEl.className = 'text-xl sm:text-2xl font-black text-slate-900 tracking-tight'; }
        if (noteEl) { noteEl.innerText = '現金為 0 時水位恆為 100%，無法模擬'; noteEl.classList.remove('hidden'); }
        return;
    }
    if (noteEl) { noteEl.innerText = ''; noteEl.classList.add('hidden'); }
    if (totalEl) totalEl.innerText = fmt(sim.simTotal);
    if (stockEl) stockEl.innerText = fmt(sim.simStockValue);
    if (changeEl) {
        const amt = sim.changeAmount;
        const pctPart = sim.changePct !== null ? `（${amt >= 0 ? '+' : ''}${sim.changePct.toFixed(1)}%）` : '';
        changeEl.innerText = Math.abs(amt) < 0.5 ? '0（已在此水位）' : `${amt > 0 ? '還要漲 +' : '還要跌 −'}NT$${fmt(Math.abs(amt))}${pctPart}`;
        changeEl.className = `text-xl sm:text-2xl font-black tracking-tight ${Math.abs(amt) < 0.5 ? 'text-slate-900' : amt > 0 ? 'text-emerald-600' : 'text-rose-600'}`;
    }
}

// 純函數：給目前股票市值 S、現金 C、現價漲跌幅 p%，算模擬後股票市值／總資產／水位與總資產變化
// 公式：S' = S × (1 + p/100)；總資產' = S' + C；水位' = S' / 總資產'；變化 = S' − S
function computePriceChangeSimulation(stockValue, cash, changePct) {
    const S = Number(stockValue), C = Number(cash), p = Number(changePct);
    if (![S, C, p].every(Number.isFinite) || S < 0 || C < 0 || p < -100) return null;
    const total = S + C;
    if (total <= 0) return null;
    const currentPct = (S / total) * 100;
    if (S <= 0) {
        return { canSimulate: false, currentPct, stockValue: S, cash: C, changePct: p, simStockValue: 0, simTotal: C, simPct: 0, changeAmount: 0 };
    }
    const simStockValue = S * (1 + p / 100);
    const simTotal = simStockValue + C;
    return {
        canSimulate: true, currentPct, stockValue: S, cash: C, changePct: p,
        simStockValue, simTotal,
        simPct: simTotal > 0 ? (simStockValue / simTotal) * 100 : 0,
        changeAmount: simStockValue - S
    };
}

let priceSimPct = 0; // 只存頁面記憶體，離開／重整即回到 0%；絕不寫入 state 或 localStorage

function setPriceSimPct(value) {
    const v = Number(value);
    if (!Number.isFinite(v)) return;
    priceSimPct = Math.min(30, Math.max(-30, v));
    renderPriceSim();
}

function renderPriceSim(metrics) {
    const slider = document.getElementById('price-sim-slider');
    if (!slider) return;
    if (!metrics) metrics = calculatePortfolioState();
    const S = Number(metrics.totalDisplayStockValue) || 0;
    const C = Number(state.cash) || 0;
    priceSimPct = Math.min(30, Math.max(-30, priceSimPct));
    slider.value = priceSimPct;

    const pctText = document.getElementById('price-sim-pct-text');
    const levelEl = document.getElementById('price-sim-level');
    const totalEl = document.getElementById('price-sim-total');
    const changeEl = document.getElementById('price-sim-change');
    const noteEl = document.getElementById('price-sim-note');
    if (pctText) {
        pctText.innerText = `${priceSimPct > 0 ? '+' : ''}${priceSimPct.toFixed(1)}%`;
        pctText.className = `text-4xl sm:text-5xl font-black tracking-tight ${priceSimPct > 0 ? 'text-emerald-600' : priceSimPct < 0 ? 'text-rose-600' : 'text-slate-900'}`;
    }

    const sim = computePriceChangeSimulation(S, C, priceSimPct);
    if (!sim || !sim.canSimulate) {
        if (levelEl) levelEl.innerText = '—';
        if (totalEl) totalEl.innerText = '—';
        if (changeEl) { changeEl.innerText = '—'; changeEl.className = 'text-xl sm:text-2xl font-black text-slate-900 tracking-tight'; }
        if (noteEl) { noteEl.innerText = '目前沒有持股，無法模擬現價漲跌'; noteEl.classList.remove('hidden'); }
        return;
    }
    if (noteEl) { noteEl.innerText = ''; noteEl.classList.add('hidden'); }
    if (levelEl) levelEl.innerText = `${sim.simPct.toFixed(1)}%`;
    if (totalEl) totalEl.innerText = fmt(sim.simTotal);
    if (changeEl) {
        const amt = sim.changeAmount;
        changeEl.innerText = Math.abs(amt) < 0.5 ? '0（現價不變）' : `${amt > 0 ? '+' : '−'}NT$${fmt(Math.abs(amt))}`;
        changeEl.className = `text-xl sm:text-2xl font-black tracking-tight ${Math.abs(amt) < 0.5 ? 'text-slate-900' : amt > 0 ? 'text-emerald-600' : 'text-rose-600'}`;
    }
}

let customTargetShares = {}; // 只存頁面記憶體：{symbol: 目標總股數}，重整即清除，絕不寫入 state

function setCustomTargetShares(index, value) {
    const s = state.stocks[index];
    if (!s || !s.symbol) return;
    const v = Math.round(Number(value));
    if (value === '' || value === null || !Number.isFinite(v)) delete customTargetShares[s.symbol];
    else customTargetShares[s.symbol] = Math.max(0, v);
    if (typeof updateAllData === 'function') updateAllData();
}

function clearCustomTargetShares(index) {
    const s = state.stocks[index];
    if (s && s.symbol) delete customTargetShares[s.symbol];
    if (typeof updateAllData === 'function') updateAllData();
}

// 純函數：調倉建議計算。自訂目標股數的股票先定案（建議股數 = |目標 − 目前|，精確股數），
// 其餘股票分配剩餘股票池：individual 直接對齊目標權重（可一買一賣）；
// global 總差額不變、只同向交易：買進按「距目標值缺口」比例優先補低權重，
// 賣出按「超出目標值金額」比例優先減高權重，補後內部權重往目標靠（賣出不超過持有）。
function computeRebalancePlan(stocks, poolValue, mode, customMap) {
    const map = customMap || {};
    const items = (stocks || []).map(s => {
        const price = Number(s.price) || Number(s.costPrice) || 0;
        const shares = Number(s.shares) || 0;
        const currentValue = Math.round(shares * price);
        const rawCustom = map[s.symbol];
        const isCustom = rawCustom !== undefined && rawCustom !== null && price > 0;
        const targetShares = isCustom ? Math.max(0, Math.round(Number(rawCustom) || 0)) : null;
        return { symbol: s.symbol, price, shares, currentValue, weight: parseFloat(s.targetWeight) || 0, isCustom, targetShares, targetValue: 0, diffValue: 0, suggestShares: 0 };
    });
    let customValueSum = 0, customDiffSum = 0;
    items.forEach(it => {
        if (!it.isCustom) return;
        it.targetValue = it.targetShares * it.price;
        it.diffValue = it.targetValue - it.currentValue;
        it.suggestShares = Math.abs(it.targetShares - it.shares);
        customValueSum += it.targetValue;
        customDiffSum += it.diffValue;
    });
    const exceedsPool = customValueSum > poolValue;
    const others = items.filter(it => !it.isCustom);
    if (mode === 'global') {
        const totalCurrent = items.reduce((sum, it) => sum + it.currentValue, 0);
        const othersCurrent = others.reduce((sum, it) => sum + it.currentValue, 0);
        const remainingDiff = (poolValue - totalCurrent) - customDiffSum;
        const remainingPool = Math.max(0, poolValue - customValueSum);
        const totalWeight = others.reduce((sum, it) => sum + it.weight, 0);
        // 各檔在剩餘池中的目標值與缺口（正=低權重待補、負=高權重待減）
        others.forEach(it => {
            it.desiredValue = totalWeight > 0 ? remainingPool * (it.weight / totalWeight) : it.currentValue;
            it.gapValue = it.desiredValue - it.currentValue;
        });
        const positiveGapSum = others.reduce((sum, it) => sum + Math.max(0, it.gapValue), 0);
        const excessSum = others.reduce((sum, it) => sum + Math.max(0, -it.gapValue), 0);
        others.forEach(it => {
            if (remainingDiff > 0 && positiveGapSum > 0) {
                // 買進只補低權重，按缺口比例分配；總額 = remainingDiff 不變
                it.diffValue = it.gapValue > 0 ? remainingDiff * (it.gapValue / positiveGapSum) : 0;
            } else if (remainingDiff < 0 && excessSum > 0) {
                // 賣出只減高權重，按超額比例分配；總額 = remainingDiff 不變
                it.diffValue = it.gapValue < 0 ? remainingDiff * (-it.gapValue / excessSum) : 0;
            } else if (remainingDiff !== 0 && othersCurrent > 0) {
                // 無目標權重可參照時退回按現值比例
                it.diffValue = remainingDiff * (it.currentValue / othersCurrent);
            } else {
                it.diffValue = 0;
            }
            if (it.diffValue < -it.currentValue) it.diffValue = -it.currentValue;
            it.targetValue = it.currentValue + it.diffValue;
            it.suggestShares = it.price > 0 ? Math.round(Math.abs(it.diffValue) / it.price) : 0;
            delete it.desiredValue;
            delete it.gapValue;
        });
    } else {
        const remainingPool = Math.max(0, poolValue - customValueSum);
        const totalWeight = others.reduce((sum, it) => sum + it.weight, 0);
        others.forEach(it => {
            it.targetValue = totalWeight > 0 ? remainingPool * (it.weight / totalWeight) : 0;
            it.diffValue = it.targetValue - it.currentValue;
            it.suggestShares = it.price > 0 ? Math.round(Math.abs(it.diffValue) / it.price) : 0;
        });
    }
    return { items, exceedsPool, customValueSum };
}

function renderRebalanceResult(metrics) {
    if (!metrics) metrics = calculatePortfolioState();
    const actionList = document.getElementById('action-list');
    if (!actionList) return;

    // 1. 計算基本水位數值
    const activeStockRatio = metrics.activeTotal > 0 ? (metrics.activeStockValue / metrics.activeTotal) * 100 : 0;
    const targetStockPoolValue = metrics.activeTotal * (state.targetStockRatio / 100);
    const targetCashValue = metrics.activeTotal * ((100 - state.targetStockRatio) / 100);

    // 2. 更新頂部水位看板與數值
    const elCurrentWater = document.getElementById('current-stock-waterlevel-text');
    const elTargetWater = document.getElementById('target-stock-waterlevel-text');
    const elDevDisp = document.getElementById('deviation-display-text');
    const elDevSliderVal = document.getElementById('deviation-slider-val-text');
    const elDevSlider = document.getElementById('deviation-slider');

    if (elCurrentWater) elCurrentWater.innerText = `${activeStockRatio.toFixed(1)}%`;
    if (elTargetWater) elTargetWater.innerText = state.targetStockRatio;
    if (elDevDisp) elDevDisp.innerText = state.deviation || 3;
    if (elDevSliderVal) elDevSliderVal.innerText = state.deviation || 3;
    if (elDevSlider) elDevSlider.value = state.deviation || 3;
    updateTopUpWatchLine(metrics, activeStockRatio);
    updateInternalWeightLine(state.stocks);

    // 3. 更新目標數值雙欄卡片
    const elTargetStockMarket = document.getElementById('target-stock-market-val');
    const elTargetCashMarket = document.getElementById('target-cash-market-val');

    if (elTargetStockMarket) elTargetStockMarket.innerText = fmt(targetStockPoolValue);
    if (elTargetCashMarket) elTargetCashMarket.innerText = fmt(targetCashValue);

    // 4. 更新調整方式按鈕選取狀態 (膠囊選單)
    const btnGlobal = document.getElementById('btn-mode-global');
    const btnIndividual = document.getElementById('btn-mode-individual');
    
    if (state.rebalanceMode === 'global') {
        if (btnGlobal) btnGlobal.className = "py-2.5 px-3 rounded-lg text-xs sm:text-sm font-black transition-all bg-slate-900 text-white shadow-sm";
        if (btnIndividual) btnIndividual.className = "py-2.5 px-3 rounded-lg text-xs sm:text-sm font-bold transition-all text-slate-600 hover:text-slate-900";
    } else {
        if (btnIndividual) btnIndividual.className = "py-2.5 px-3 rounded-lg text-xs sm:text-sm font-black transition-all bg-slate-900 text-white shadow-sm";
        if (btnGlobal) btnGlobal.className = "py-2.5 px-3 rounded-lg text-xs sm:text-sm font-bold transition-all text-slate-600 hover:text-slate-900";
    }

    // 6. 建議動作內容渲染
    const validTargetStocks = state.stocks.filter(s => (parseFloat(s.targetWeight) || 0) > 0 || customTargetShares[s.symbol] !== undefined);
    const hasCustomTargets = validTargetStocks.some(s => customTargetShares[s.symbol] !== undefined);

    // 💡 空狀態防呆：若無設定任何目標權重 > 0 的股票 (對齊圖片中央虛線卡片)
    if (validTargetStocks.length === 0 || (metrics.totalTargetWeight <= 0 && !hasCustomTargets)) {
        actionList.innerHTML = `
        <div class="glass-card p-12 text-center text-slate-400 font-bold text-sm border-2 border-dashed border-slate-200/80 rounded-2xl flex items-center justify-center min-h-[140px] tracking-wide">
            尚未設定任何目標權重
        </div>`;
        return;
    }

    // 有設定目標權重時，渲染詳細調倉試算清單
    let actionsHTML = '';
    const planMode = (state.rebalanceMode === 'global' && metrics.activeStockValue > 0) ? 'global' : 'individual';
    const plan = computeRebalancePlan(validTargetStocks, targetStockPoolValue, planMode, customTargetShares);

    let subItemsHTML = '';
    let totalStockDiff = 0;
    let totalBuyNeed = 0;
    let totalSellValue = 0;
    validTargetStocks.forEach((s, planIdx) => {
        const planItem = plan.items[planIdx];
        const currentPrice = s.price || s.costPrice || 0;
        const diffStock = planItem.diffValue;
        totalStockDiff += diffStock;
        const isBuy = diffStock >= 0;
        // 再平衡建議以整股計算，並用同一套交易成本規則估算實際金額。
        const suggestShares = planItem.suggestShares;
        const suggestedTrade = currentPrice > 0 && suggestShares > 0
            ? calculateTradingCost({ type: isBuy ? 'buy' : 'sell', price: currentPrice, shares: suggestShares, stock: s })
            : { amount: 0, fee: 0, tax: 0, netAmount: 0 };
        const currentAverageCost = currentPrice > 0
            ? (calculateAllInCost(s, currentPrice).averageCost || Number(s.costPrice) || 0)
            : 0;
        const postAverageCost = currentPrice > 0
            ? calculatePostRebalanceAverageCost(s, currentPrice, isBuy ? 'buy' : 'sell', suggestShares)
            : 0;
        const averageCostChange = formatAverageCostChange(currentAverageCost, postAverageCost);
        const averageCostChangeClass = averageCostChange.startsWith('-')
            ? 'text-[#22C55E]'
            : averageCostChange.startsWith('+')
                ? 'text-[#EF4444]'
                : 'text-slate-500';
        if (isBuy) totalBuyNeed += suggestedTrade.netAmount;
        else totalSellValue += suggestedTrade.netAmount;
        const actionType = isBuy ? '買入' : '賣出';
        const actionColorClass = isBuy ? 'text-slate-900 font-black' : 'text-[#EF4444] font-black';
        const nameDisplay = escapeHtml(formatStockName(s));
        const actionDetail = `<div class="text-sm ${actionColorClass}">${actionType} ${fmt(suggestShares)} 股</div>
               <div class="text-xs text-slate-500 font-medium">計算股價 NT$${fmtPrice(currentPrice)}</div>
               <div class="text-xs text-slate-500 font-medium">${isBuy ? '買進總成本' : '賣出實收'} NT$${fmt(suggestedTrade.netAmount)}</div>
               <div class="text-xs text-slate-400">成交 NT$${fmt(suggestedTrade.amount)} · 手續費 NT$${fmt(suggestedTrade.fee)}${suggestedTrade.tax > 0 ? ` · 稅 NT$${fmt(suggestedTrade.tax)}` : ''}</div>`;
        const customBadge = planItem.isCustom ? `<div class="text-xs font-bold text-blue-600">🎯 自訂目標 ${fmt(planItem.targetShares)} 股（目前 ${fmt(s.shares)} 股）</div>` : '';
        const averageCostDetail = currentPrice > 0 && postAverageCost > 0
            ? `<div class="mt-1 text-xs font-bold ${averageCostChangeClass}">再平衡後均價 @${fmtPrice(postAverageCost)} · 與現有均價 ${averageCostChange}</div>`
            : currentPrice > 0
                ? '<div class="mt-1 text-xs text-slate-400">再平衡後均價 --（本次將清空持股）</div>'
                : '<div class="mt-1 text-xs text-slate-400">無法試算再平衡後均價</div>';

        subItemsHTML += `
        <div class="flex justify-between items-center py-3 border-b border-slate-100 last:border-0 px-1">
            <div class="font-bold text-slate-800 text-sm truncate max-w-[55%]">${nameDisplay}</div>
            <div class="text-right shrink-0">
                ${actionDetail}
                ${customBadge}
                ${averageCostDetail}
            </div>
        </div>`;
    });

    const rebalanceModeStr = state.rebalanceMode === 'global' ? '優先校正權重' : '精準對齊權重';
    const isAggregateBuy = totalStockDiff >= 0;
    const aggregateType = isAggregateBuy ? '組合加碼' : '組合減碼';
    const aggregateColorClass = isAggregateBuy ? 'bg-slate-900 text-white' : 'bg-[#EF4444] text-white';

    const customWarning = plan.exceedsPool
        ? `<div class="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-700">⚠️ 自訂目標股數的總值已超過目標股票總額，其餘股票改以出清方向計算。</div>`
        : '';
    const availableForBuys = Math.max(0, Number(state.cash) || 0) + (state.cashFlowFirst ? totalSellValue : 0);
    const cashWarning = totalBuyNeed > availableForBuys
        ? `<div class="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-700">⚠️ 買進需求超過可用現金，建議先完成賣出，或降低股票目標比例。</div>`
        : `<div class="mb-4 rounded-xl border border-emerald-100 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-700">✓ ${state.cashFlowFirst ? '已將預計賣出所得納入買進資金估算。' : '目前以現金餘額估算買進能力。'}</div>`;

    actionsHTML += `
    <div class="glass-card p-5 relative overflow-hidden shadow-sm">
        <div class="flex justify-between items-center mb-4 pb-3 border-b border-slate-100">
            <div class="flex items-center gap-2">
                <span class="text-base">⚖️</span>
                <span class="font-black text-slate-900">調倉試算建議</span>
                <span class="text-xs text-slate-400 font-semibold">(${rebalanceModeStr})</span>
            </div>
        </div>
        
        <div class="flex items-center justify-between mb-4 bg-slate-50 p-3 rounded-xl border border-slate-100">
            <span class="text-xs font-semibold text-slate-500">股票現值: <span class="text-slate-900 font-black">NT$${fmt(metrics.activeStockValue)}</span></span>
            <span class="text-slate-300 font-black">➔</span>
            <span class="text-xs font-semibold text-slate-500">目標總額: <span class="text-blue-600 font-black">NT$${fmt(targetStockPoolValue)}</span></span>
        </div>

        ${cashWarning}
        ${customWarning}
        <div class="flex justify-between items-center mb-4 px-1">
            <div class="font-black text-base text-slate-900">總計畫差額</div>
            <div class="${aggregateColorClass} px-3 py-1.5 rounded-xl text-right shrink-0 shadow-sm flex items-center gap-2">
                <span class="text-xs font-bold opacity-90">${aggregateType}</span>
                <span class="text-base font-black">NT$${fmt(Math.abs(totalStockDiff))}</span>
            </div>
        </div>
        
        <div class="bg-white rounded-xl p-3 border border-slate-100 shadow-inner">
            <div class="text-xs font-bold text-slate-400 mb-1 px-1">個股調整細節：</div>
            ${subItemsHTML}
        </div>
    </div>`;

    actionList.innerHTML = actionsHTML;
    renderWaterSim(metrics);
    renderPriceSim(metrics);
}

function renderTargetStockWeights() {
    const container = document.getElementById('target-stock-weights-container');
    if (!container) return;

    if (state.stocks.length === 0) {
        container.innerHTML = '<div class="text-sm text-slate-400 text-center py-6 font-semibold bg-slate-50 border border-dashed border-slate-200">無持股資料，請先至設定頁新增</div>';
        return;
    }

    const lockedStocks = [];
    const autoStocks = [];

    state.stocks.forEach((s, idx) => {
        const isExcluded = (s.targetWeight === 0 && s.isLocked);
        const html = `
        <div class="flex flex-col p-3 hover:bg-slate-50 transition-colors border-b border-slate-100 last:border-0 ${isExcluded ? 'opacity-50' : ''}">
            <div class="flex justify-between items-center mb-2">
                <span class="font-bold text-sm truncate pr-3 text-slate-800">${escapeHtml(formatStockName ? formatStockName(s) : (s.name || s.symbol))}</span>
                <button onclick="toggleLock(${idx})" class="text-xs font-bold px-2.5 py-1 rounded-md transition-all active:scale-95 border ${s.isLocked ? 'bg-slate-800 text-white border-slate-800 shadow-sm' : 'bg-slate-50 text-slate-500 hover:bg-slate-100 border-slate-200'}">
                    ${s.isLocked ? '📌 已指定' : '🔓 自動分配'}
                </button>
            </div>
            <div class="flex items-center gap-3">
                <input type="range" id="weight-slider-${idx}" min="0" max="100" step="0.1" value="${s.targetWeight}"
                       oninput="handleSliderDrag(${idx}, this.value)"
                       onchange="handleSliderRelease()"
                       class="flex-1 h-2 bg-slate-200 rounded-lg appearance-none cursor-pointer accent-slate-900">
                <span id="weight-text-${idx}" class="text-sm font-black ${s.isLocked ? 'text-blue-600' : 'text-slate-600'} w-12 text-right">${fmtPct(s.targetWeight)}%</span>
            </div>
            <div class="mt-2 pt-2 border-t border-slate-100/60 flex flex-col gap-1">
                <div class="text-xs text-slate-500 font-medium flex justify-between">
                    <span>📊 調整後: <span id="target-shares-${idx}" class="font-bold text-slate-700">--</span> 股</span>
                    <span id="target-val-${idx}" class="font-bold text-slate-700">--</span>
                </div>
                <div class="text-xs font-medium text-slate-400 flex justify-between" id="diff-container-${idx}">
                    <span>💡 <span id="diff-action-${idx}">異動</span>: <span id="diff-shares-${idx}" class="font-bold">--</span> 股</span>
                    <span id="diff-val-${idx}" class="font-bold">--</span>
                </div>
                <div class="mt-1.5 flex items-center gap-2">
                    <span class="text-xs font-bold text-slate-500 whitespace-nowrap">🎯 自訂目標總股數</span>
                    <input type="number" min="0" step="1" inputmode="numeric" placeholder="未設定" value="${customTargetShares[s.symbol] !== undefined ? customTargetShares[s.symbol] : ''}" onchange="setCustomTargetShares(${idx}, this.value)" class="w-24 px-2 py-1 text-sm font-bold text-slate-800 bg-white border border-slate-200 rounded-md">
                    ${customTargetShares[s.symbol] !== undefined ? `<button onclick="clearCustomTargetShares(${idx})" class="text-xs font-bold px-2 py-1 rounded-md border border-slate-200 bg-slate-50 text-slate-500">清除</button>` : '<span class="text-xs text-slate-400 font-medium">重整即清除</span>'}
                </div>
            </div>
        </div>`;

        if (s.isLocked) lockedStocks.push(html);
        else autoStocks.push(html);
    });

    let lockedSum = state.stocks.filter(s => s.isLocked).reduce((sum, s) => sum + parseFloat(s.targetWeight||0), 0);
    let remain = Math.max(0, 100 - lockedSum);

    container.innerHTML = `
        <div class="bg-white">
            <div class="flex justify-between items-end px-3 py-2.5 bg-slate-100/80 border-b border-slate-200/60">
                <span class="text-xs font-bold text-slate-600 tracking-wide flex items-center gap-1.5"><span class="text-sm">📌</span> 已指定比例</span>
                <span class="text-xs font-bold text-slate-500 bg-white px-2 py-0.5 rounded shadow-sm border border-slate-200">總和: <span id="locked-sum-text" class="text-slate-800">${fmtPct(lockedSum)}</span>%</span>
            </div>
            <div class="pb-1">${lockedStocks.length > 0 ? lockedStocks.join('') : '<div class="text-xs text-slate-400 font-semibold text-center py-4 bg-slate-50/50">尚無鎖定項目</div>'}</div>
        </div>
        <div class="border-t-2 border-slate-100/80">
            <div class="flex justify-between items-end px-3 py-2.5 bg-blue-50/50 border-b border-slate-100/80">
                <span class="text-xs font-bold text-blue-700 tracking-wide flex items-center gap-1.5"><span class="text-sm">🔓</span> 自動均分部位</span>
                <span class="text-xs font-bold text-blue-600 bg-white px-2 py-0.5 rounded shadow-sm border border-blue-100">剩餘: <span id="auto-remain-text" class="text-blue-800">${fmtPct(remain)}</span>%</span>
            </div>
            <div>${autoStocks.length > 0 ? autoStocks.join('') : '<div class="text-xs text-slate-400 font-semibold text-center py-4 bg-slate-50/50">項目已全部鎖定指定</div>'}</div>
        </div>
    `;
    
    syncWeightUI();
}

// 以總覽相同的「含交易成本均價」口徑，試算建議交易完成後的均價。
function calculatePostRebalanceAverageCost(stock, currentPrice, type, shares) {
    const currentShares = Number(stock.shares) || 0;
    const tradeShares = Number(shares) || 0;
    const price = Number(currentPrice) || 0;
    if (currentShares <= 0 || tradeShares <= 0 || price <= 0) {
        return calculateAllInCost(stock, price).averageCost || Number(stock.costPrice) || 0;
    }

    const currentCost = calculateAllInCost(stock, price);
    const buyCostPerShare = currentShares > 0 ? currentCost.buyCost / currentShares : 0;
    const resultShares = type === 'buy'
        ? currentShares + tradeShares
        : Math.max(0, currentShares - tradeShares);
    if (resultShares <= 0) return 0;

    const tradeCost = calculateTradingCost({ type, price, shares: tradeShares, stock });
    const resultBuyCost = type === 'buy'
        ? currentCost.buyCost + tradeCost.netAmount
        : Math.max(0, currentCost.buyCost - buyCostPerShare * tradeShares);
    const resultStock = {
        ...stock,
        shares: resultShares,
        paidCost: resultBuyCost,
        costPrice: resultBuyCost / resultShares
    };
    return calculateAllInCost(resultStock, price).averageCost || 0;
}

function formatAverageCostChange(currentAverageCost, postAverageCost) {
    if (!Number.isFinite(currentAverageCost) || currentAverageCost <= 0 || !Number.isFinite(postAverageCost) || postAverageCost <= 0) {
        return '--';
    }
    const changePercent = ((postAverageCost - currentAverageCost) / currentAverageCost) * 100;
    const sign = changePercent > 0 ? '+' : '';
    return `${sign}${changePercent.toFixed(2)}%`;
}
