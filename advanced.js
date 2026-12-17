// ==========================================
// MCE 模組化 - advanced.js (進階分析與自動化)
// 功能: N8 警示中心、N9 情境模擬、N10 集中度健檢、
//       N12 Gist 自動同步、本機快照 UI
// ==========================================

// ---------- N10: 集中度健檢 ----------
function computeConcentration() {
    if (typeof calculatePortfolioState !== 'function') return null;
    const metrics = calculatePortfolioState();
    const total = Number(metrics.displayTotal) || 0;
    if (total <= 0) return null;
    const holdings = (state.stocks || [])
        .map(s => ({ symbol: s.symbol, name: s.name || s.symbol, value: (Number(s.shares) || 0) * (Number(s.price) || Number(s.costPrice) || 0) }))
        .filter(h => h.value > 0)
        .sort((a, b) => b.value - a.value);
    if (!holdings.length) return null;
    const weights = holdings.map(h => ({ ...h, weight: (h.value / total) * 100 }));
    const top3Weight = weights.slice(0, 3).reduce((sum, h) => sum + h.weight, 0);
    let industryMax = null;
    if (typeof aggregateByIndustry === 'function') {
        const groups = aggregateByIndustry();
        if (groups.length) industryMax = groups.reduce((max, g) => (g.weight > (max?.weight || 0) ? g : max), null);
    }
    const warnings = [];
    if (weights[0] && weights[0].weight > 30) warnings.push(`單一持股「${weights[0].name}」占比 ${weights[0].weight.toFixed(1)}%，超過 30%`);
    if (top3Weight > 60) warnings.push(`前三大持股合計 ${top3Weight.toFixed(1)}%，超過 60%`);
    if (industryMax && industryMax.weight > 50) warnings.push(`單一產業「${industryMax.name}」占比 ${industryMax.weight.toFixed(1)}%，超過 50%`);
    return { weights, top3Weight, industryMax, warnings, count: weights.length };
}

// ---------- N9: 情境模擬（以個股 Beta 推估大盤衝擊） ----------
let scenarioShock = -10;
function computeScenario(shockPct) {
    if (typeof calculatePortfolioState !== 'function') return null;
    const metrics = calculatePortfolioState();
    const total = Number(metrics.displayTotal) || 0;
    if (total <= 0) return null;
    let stockImpact = 0;
    (state.stocks || []).forEach(s => {
        const value = (Number(s.shares) || 0) * (Number(s.price) || Number(s.costPrice) || 0);
        if (value <= 0) return;
        const beta = Number.isFinite(Number(s.beta)) ? Number(s.beta) : 1;
        stockImpact += value * (shockPct / 100) * beta;
    });
    const newTotal = total + stockImpact;
    const cash = Number(state.cash) || 0;
    return {
        shockPct,
        impact: stockImpact,
        newTotal,
        changePct: total > 0 ? (stockImpact / total) * 100 : 0,
        cashRatioAfter: newTotal > 0 ? (cash / newTotal) * 100 : 0
    };
}
function setScenarioShock(value) {
    scenarioShock = Number(value) || 0;
    lastAdvancedRenderAt = 0;
    renderAdvancedCards();
}

// ---------- N8: 警示中心 ----------
function buildAlerts() {
    const alerts = [];
    if (typeof computeRebalanceAlerts === 'function') {
        computeRebalanceAlerts().forEach(a => alerts.push({ level: 'warn', text: `再平衡偏離：${a.name} 現 ${a.currentWeight.toFixed(1)}% → 目標 ${a.targetWeight.toFixed(1)}%` }));
    }
    const conc = computeConcentration();
    if (conc) conc.warnings.forEach(w => alerts.push({ level: 'warn', text: `集中度：${w}` }));
    (state.stocks || []).forEach(s => {
        const cost = typeof calculateAllInCost === 'function' ? calculateAllInCost(s, Number(s.price) || 0) : null;
        const price = Number(s.price) || 0;
        if (cost && cost.totalCost > 0 && price > 0 && (Number(s.shares) || 0) > 0) {
            const pnlPct = (((Number(s.shares) * price) - cost.totalCost) / cost.totalCost) * 100;
            if (pnlPct <= -15) alerts.push({ level: 'danger', text: `未實現虧損：${s.name || s.symbol} ${pnlPct.toFixed(1)}%` });
        }
    });
    return alerts;
}

// ---------- N11: 報稅彙總（已實現逐筆 + 股利逐筆） ----------
function computeRealizedDetail(stocks) {
    const detail = [];
    (stocks || []).forEach(stock => {
        const txs = [...(stock.transactions || [])].sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
        let shares = 0, paidCost = 0;
        txs.forEach(t => {
            const type = (t.type === 'buy' || t.type === '買進') ? 'buy' : 'sell';
            const qty = Math.max(0, parseInt(t.shares, 10) || 0);
            const price = Math.max(0, parseFloat(t.price) || 0);
            if (!qty || !price) return;
            const cost = calculateTradingCost({ type, price, shares: qty, stock, feeOverride: Number.isFinite(Number(t.fee)) ? Number(t.fee) : null });
            if (type === 'buy') { shares += qty; paidCost += cost.netAmount; }
            else {
                const avg = shares > 0 ? paidCost / shares : 0;
                detail.push({ date: t.date || '', symbol: stock.symbol || '', name: stock.name || stock.symbol || '', amount: Math.round(cost.netAmount - avg * qty) });
                shares = Math.max(0, shares - qty);
                paidCost = Math.max(0, paidCost - avg * qty);
            }
        });
    });
    return detail;
}

// ---------- N12: Gist 自動同步（opt-in，預設關閉） ----------
function toggleGistAutoSync(checked) {
    state.gistAutoSync = !!checked;
    saveState();
    if (typeof showToast === 'function') showToast(state.gistAutoSync ? '已開啟 Gist 自動同步檢查' : '已關閉 Gist 自動同步檢查');
}

function toggleGistDailyBackup(checked) {
    state.gistDailyBackup = !!checked;
    saveState();
    if (typeof showToast === 'function') showToast(state.gistDailyBackup ? '已開啟每日第一次開啟自動備份到雲端' : '已關閉每日雲端備份');
}

function toggleGistAutoImportPending(checked) {
    state.gistAutoImportPending = !!checked;
    saveState();
    if (typeof showToast === 'function') showToast(state.gistAutoImportPending ? '已開啟自動入帳待處理成交' : '已關閉自動入帳待處理成交');
}

// 開啟自動拉取判定（純函式，方便測試）：
// skip=未啟用/缺設定；none=雲端不比上次同步新（本機較新走自動上傳）；
// pull=雲端較新且本機無未上傳變更；conflict=兩邊都改過。
function decideGistPullSync({ enabled, hasToken, hasId, remoteUpdatedAt, lastSyncAt, localModifiedAt, localFingerprint, syncedFingerprint }) {
    if (!enabled || !hasToken || !hasId) return 'skip';
    const remote = Number(remoteUpdatedAt) || 0;
    const lastSync = Number(lastSyncAt) || 0;
    if (remote <= lastSync + 1000) return 'none';
    // 本機未上傳變更：優先比對同步指紋（saveState 連行情刷新也會更新 localModified，時間不可靠）；
    // 舊版無指紋紀錄時退回時間比對。
    const localUnsynced = syncedFingerprint
        ? localFingerprint !== syncedFingerprint
        : (Number(localModifiedAt) || 0) > lastSync + 1000;
    return localUnsynced ? 'conflict' : 'pull';
}

// 拉取還原：processImport 會先存 before-import 快照，且不碰 token/同步設定；還原後更新 lastSync 與指紋。
function applyGistBackup(data, remoteUpdatedAt) {
    const keep = { token: state.gistToken, id: state.gistId, autoSync: state.gistAutoSync, autoUpload: state.gistAutoUpload, autoImportPending: state.gistAutoImportPending, dailyBackup: state.gistDailyBackup };
    processImport(data);
    state.gistToken = keep.token; state.gistId = keep.id;
    state.gistAutoSync = keep.autoSync; state.gistAutoUpload = keep.autoUpload; state.gistAutoImportPending = keep.autoImportPending; state.gistDailyBackup = keep.dailyBackup;
    state.gistLastSyncAt = remoteUpdatedAt || new Date().toISOString();
    if (typeof markGistUploaded === 'function') markGistUploaded();
    saveState();
    renderGistSyncStatus();
    const when = String(state.gistLastSyncAt).slice(0, 16).replace('T', ' ');
    if (typeof showToast === 'function') showToast(`已同步雲端資料（${when} UTC）`);
}

async function fetchGistBackupData(gist) {
    const file = gist.files && gist.files['rebalance-backup.json'];
    if (!file) throw new Error('Gist 內沒有備份檔');
    let content = file.content;
    if (file.truncated && file.raw_url) content = await (await fetch(file.raw_url)).text();
    const data = JSON.parse(content);
    if (!Array.isArray(data.stocks)) throw new Error('備份格式不符');
    return data;
}

async function maybeAutoGistSync() {
    // 自動同步與自動上傳共用開關：任一開啟即在開啟時檢查拉取。
    const enabled = !!(state.gistAutoSync || state.gistAutoUpload);
    if (!enabled || !state.gistToken || !state.gistId) return 'skip';
    try {
        const gist = await gistApi(`/${state.gistId}`);
        const localFingerprint = gistDataFingerprint();
        const syncedFingerprint = localStorage.getItem('mce_gist_synced_fingerprint') || '';
        const backupInfo = await getGistBackupInfo(gist);
        // 同一 Gist 還有 pending-trades.json：Muse 寫入待入帳成交也會更新 gist.updated_at，
        // 但備份內容沒變時不能誤判成雲端新備份（拉取/衝突）。以備份指紋判定是否真的變了。
        if (backupInfo && (backupInfo.fingerprint === localFingerprint || backupInfo.fingerprint === syncedFingerprint)) {
            if (backupInfo.fingerprint === localFingerprint) markGistUploaded();
            return 'none';
        }
        const decision = decideGistPullSync({
            enabled, hasToken: !!state.gistToken, hasId: !!state.gistId,
            remoteUpdatedAt: new Date(gist.updated_at || 0).getTime(),
            lastSyncAt: state.gistLastSyncAt ? new Date(state.gistLastSyncAt).getTime() : 0,
            localModifiedAt: Number(localStorage.getItem('mce_local_modified_at') || 0),
            localFingerprint,
            syncedFingerprint
        });
        if (decision === 'pull') {
            applyGistBackup(backupInfo ? backupInfo.data : await fetchGistBackupData(gist), gist.updated_at);
        } else if (decision === 'conflict') {
            const msg = '雲端與本機都改過（可能另一台裝置同步過）。按「確定」拉雲端覆蓋本機（還原前會先存快照）；按「取消」保留本機。';
            // 待入帳成交要在衝突解決後才入帳：先拉雲端再入，避免被還原覆蓋後又被清空遺失。
            const doPull = async () => {
                try { applyGistBackup(backupInfo ? backupInfo.data : await fetchGistBackupData(gist), gist.updated_at); }
                catch (e) { console.warn('Gist 拉取失敗', e); return; }
                await maybeAutoImportPendingTrades();
            };
            const keepLocal = () => { maybeAutoImportPendingTrades(); };
            if (typeof showConfirm === 'function') showConfirm(msg, doPull, keepLocal);
            else if (confirm(msg)) await doPull();
            else await maybeAutoImportPendingTrades();
        }
        return decision;
    } catch (error) {
        // 抓取失敗安靜跳過，不打擾使用者。
        console.warn('Gist 自動同步檢查失敗', error);
        return 'error';
    }
}

// ---------- 待入帳成交自動入帳（pending-trades.json，與備份同一 Gist） ----------
// Muse 每晚把成交信寫入 pending-trades.json；開啟時讀取、用貼上 JSON 同一套防重邏輯入帳，
// 成功後清空該檔。無 token 也可憑 Gist ID 讀取入帳，只是不清空（下次防重擋下）。
let gistPendingImportInFlight = false;
async function maybeAutoImportPendingTrades() {
    if (state.gistAutoImportPending === false || !state.gistId || gistPendingImportInFlight) return { status: 'skip', imported: 0 };
    gistPendingImportInFlight = true;
    try {
        const gist = await gistApi(`/${state.gistId}`);
        const file = gist.files && gist.files['pending-trades.json'];
        if (!file) return { status: 'none', imported: 0 };
        let content = file.content;
        if (file.truncated && file.raw_url) content = await (await fetch(file.raw_url)).text();
        let data;
        try { data = JSON.parse(content); } catch (e) {
            console.warn('pending-trades.json 不是有效 JSON，未入帳', e);
            return { status: 'invalid', imported: 0 };
        }
        if (!data || !Array.isArray(data.trades)) {
            console.warn('pending-trades.json 格式不符（缺 trades 陣列），未入帳');
            return { status: 'invalid', imported: 0 };
        }
        if (!data.trades.length) return { status: 'none', imported: 0 };
        const result = importPastedTrades(JSON.stringify(data), { syncCash: true });
        if (!result.ok) {
            console.warn('待入帳成交格式不符，未入帳', result.errors);
            return { status: 'invalid', imported: 0, errors: result.errors };
        }
        if (result.imported > 0) {
            if (typeof showToast === 'function') showToast(`已自動入帳 ${result.imported} 筆成交`);
            try { if (typeof renderTradeTab === 'function') renderTradeTab(); } catch (e) { /* 渲染失敗不影響入帳 */ }
            try { if (typeof updateAllData === 'function') updateAllData(); } catch (e) { /* 同上 */ }
        }
        // 有衝突/失敗時不清檔，避免遺失未入帳成交；全部入帳或全部防重略過才清空。
        const settled = !result.conflicts.length && !result.failed.length;
        if (!settled) console.warn('待入帳成交有衝突或失敗，保留 pending-trades.json', result);
        let cleared = false;
        if (settled && state.gistToken) {
            try {
                await gistApi(`/${state.gistId}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ files: { 'pending-trades.json': { content: JSON.stringify({ trades: [] }, null, 2) } } })
                });
                cleared = true;
            } catch (e) {
                // 清空失敗不影響已入帳結果，下次開啟防重會擋下重複入帳。
                console.warn('清空 pending-trades.json 失敗', e);
            }
        }
        return { status: settled ? 'imported' : 'partial', imported: result.imported, skippedDup: result.skippedDup, conflicts: result.conflicts, failed: result.failed, cleared };
    } catch (error) {
        // 抓取失敗安靜跳過，不打擾使用者。
        console.warn('待入帳成交檢查失敗', error);
        return { status: 'error', imported: 0 };
    } finally {
        gistPendingImportInFlight = false;
    }
}

// ---------- Gist 自動上傳（opt-in，預設關閉；資料變更後 debounce） ----------
let gistAutoUploadDelayMs = 15000;
let gistAutoUploadTimer = null;
let gistAutoUploadInFlight = false;
let gistLastUploadedFingerprint = '';
let gistAutoUploadErrorNotified = false;
let gistConflictFingerprint = '';

// 只看會影響備份內容的欄位（不含現價/歷史等行情資料），避免價格刷新觸發上傳。
// 本機 state 與雲端備份共用同一正規化，才能比對「備份內容是否真的變了」
// （pending-trades.json 寫入只會更新 gist.updated_at，不應觸發拉取/衝突）。
function gistFingerprintFromData(data) {
    return JSON.stringify({
        cash: roundMoney(data.cash), targetStockRatio: data.targetStockRatio, deviation: data.deviation,
        cashFlowFirst: data.cashFlowFirst, rebalanceMode: data.rebalanceMode,
        cashFlows: normalizeCashFlows(data.cashFlows), dividends: data.dividends || [],
        stocks: (data.stocks || []).map(s => ({
            symbol: s.symbol, name: s.name, shares: Number(s.shares) || 0,
            costPrice: Number(s.costPrice) || 0, paidCost: Number(s.paidCost) || 0,
            beta: s.beta ?? null, targetWeight: s.targetWeight ?? null, isLocked: !!s.isLocked,
            transactions: s.transactions || [], realizedPnl: Number(s.realizedPnl) || 0
        })),
        watchStocks: (data.watchStocks || []).map(s => s.symbol)
    });
}
function gistDataFingerprint() {
    try { return gistFingerprintFromData(state); } catch { return ''; }
}
// 讀雲端備份內容與指紋；沒有備份檔或格式壞掉回 null（呼叫端退回 updated_at 判定）。
async function getGistBackupInfo(gist) {
    try {
        const data = await fetchGistBackupData(gist);
        return { data, fingerprint: gistFingerprintFromData(data) };
    } catch { return null; }
}
function markGistUploaded() {
    gistLastUploadedFingerprint = gistDataFingerprint();
    // 持久化同步指紋：重開 app 後仍能判定本機是否有未上傳變更（供自動拉取衝突判定）。
    try { localStorage.setItem('mce_gist_synced_fingerprint', gistLastUploadedFingerprint); } catch (e) { /* 空間不足時略過 */ }
}

function toggleGistAutoUpload(checked) {
    state.gistAutoUpload = !!checked;
    saveState();
    if (typeof showToast === 'function') showToast(state.gistAutoUpload ? '已開啟 Gist 自動上傳（資料變更後約 15 秒同步）' : '已關閉 Gist 自動上傳');
    if (state.gistAutoUpload) scheduleGistAutoUpload();
}

function scheduleGistAutoUpload() {
    if (!state.gistAutoUpload || !state.gistToken || !state.gistId) return;
    const fp = gistDataFingerprint();
    if (fp === gistLastUploadedFingerprint || fp === gistConflictFingerprint) return;
    if (gistAutoUploadTimer) clearTimeout(gistAutoUploadTimer);
    gistAutoUploadTimer = setTimeout(() => { gistAutoUploadTimer = null; runGistAutoUpload(); }, gistAutoUploadDelayMs);
}

async function runGistAutoUpload(force = false, opts = {}) {
    const daily = !!opts.daily; // 每日備份獨立於變更自動上傳開關，仍走衝突檢查
    if ((!state.gistAutoUpload && !daily) || !state.gistToken || !state.gistId || gistAutoUploadInFlight) return 'skipped';
    // 排程後資料又被拉取還原成已同步狀態時，不必再上傳。
    if (!force && !daily && gistDataFingerprint() === gistLastUploadedFingerprint) return 'skipped';
    gistAutoUploadInFlight = true;
    try {
        if (!force) {
            const gist = await gistApi(`/${state.gistId}`);
            const remoteUpdated = new Date(gist.updated_at || 0).getTime();
            const lastSync = state.gistLastSyncAt ? new Date(state.gistLastSyncAt).getTime() : 0;
            const backupInfo = await getGistBackupInfo(gist);
            // 雲端備份已與本機相同（例如待入帳成交已由另一台入帳上傳）就不必再上傳。
            if (!daily && backupInfo && backupInfo.fingerprint === gistDataFingerprint()) {
                markGistUploaded();
                return 'skipped';
            }
            // gist.updated_at 變新但備份指紋與上次同步相同 → 只是 pending-trades.json 被寫入，不是備份衝突。
            const backupUnchanged = backupInfo && backupInfo.fingerprint === (localStorage.getItem('mce_gist_synced_fingerprint') || '');
            const cloudSameAsLocal = backupInfo && backupInfo.fingerprint === gistDataFingerprint();
            if (remoteUpdated > lastSync + 1000 && !backupUnchanged && !cloudSameAsLocal) {
                gistConflictFingerprint = gistDataFingerprint();
                if (daily) {
                    if (typeof showToast === 'function') showToast('每日雲端備份因衝突停下，未覆蓋雲端');
                } else {
                    const msg = '雲端備份比上次同步新（可能另一台裝置改過），自動上傳已停下以免覆蓋。按「確定」強制用本機覆蓋雲端；按「取消」保留雲端，可自行按「從雲端還原」。';
                    if (typeof showConfirm === 'function') showConfirm(msg, () => runGistAutoUpload(true));
                    else if (typeof showToast === 'function') showToast('Gist 自動上傳因衝突停下，未覆蓋雲端');
                }
                return 'conflict';
            }
        }
        const payload = { description: 'rebalance backup', files: { 'rebalance-backup.json': { content: JSON.stringify(buildBackupData(), null, 2) } } };
        const result = await gistApi(`/${state.gistId}`, { method: 'PATCH', body: JSON.stringify(payload) });
        state.gistLastSyncAt = result.updated_at || new Date().toISOString();
        markGistUploaded();
        gistAutoUploadErrorNotified = false;
        saveState();
        renderGistSyncStatus();
        return 'uploaded';
    } catch (error) {
        console.warn('Gist 自動上傳失敗', error && error.message);
        if (!gistAutoUploadErrorNotified) {
            gistAutoUploadErrorNotified = true;
            if (typeof showToast === 'function') showToast('Gist 自動上傳失敗（網路或 Token 問題），下次資料變更會再試');
        }
        return 'error';
    } finally {
        gistAutoUploadInFlight = false;
    }
}

// ---------- 每日第一次開啟雲端備份（獨立於變更自動上傳開關，預設開） ----------
// 即使資料沒變更也上傳一次，確保雲端每天至少一份當日備份（exportAt 更新）。
function decideDailyGistBackup({ enabled, hasToken, hasId, lastDate, today }) {
    if (!enabled || !hasToken || !hasId) return false;
    return lastDate !== today;
}
async function maybeDailyGistBackup(now = new Date()) {
    const today = taipeiDateStr(now);
    const lastDate = localStorage.getItem('mce_gist_daily_backup_date') || '';
    if (!decideDailyGistBackup({ enabled: state.gistDailyBackup !== false, hasToken: !!state.gistToken, hasId: !!state.gistId, lastDate, today })) return 'skip';
    const result = await runGistAutoUpload(false, { daily: true });
    if (result === 'uploaded') {
        try { localStorage.setItem('mce_gist_daily_backup_date', today); } catch (e) { /* 空間不足時略過 */ }
    }
    return result; // 失敗/衝突不記錄日期，下次開啟重試
}

function renderGistSyncStatus() {
    const el = document.getElementById('gist-last-sync');
    if (!el) return;
    el.innerText = state.gistLastSyncAt
        ? `上次同步：${String(state.gistLastSyncAt).slice(0, 16).replace('T', ' ')}（UTC）`
        : '上次同步：尚無';
}

// ---------- 本機快照 UI ----------
function createManualSnapshot() {
    if (createLocalSnapshot('manual')) {
        if (typeof showToast === 'function') showToast('已建立本機快照');
        renderSnapshotCard();
    } else if (typeof showToast === 'function') showToast('建立快照失敗（儲存空間不足）');
}

function restoreSnapshotAt(index) {
    const snapshots = listLocalSnapshots();
    const snap = snapshots[index];
    if (!snap) return;
    const doRestore = () => {
        if (restoreLocalSnapshot(index)) {
            if (typeof showToast === 'function') showToast('已還原快照（還原前狀態已自動另存一份）');
            renderSnapshotCard();
        }
    };
    const label = `${formatTaipeiDateTime(snap.at)}（${snap.reason || ''}）`;
    if (typeof showConfirm === 'function') showConfirm(`確定要還原 ${label} 的快照嗎？\n目前狀態會先自動存成一份新快照。`, doRestore);
    else if (confirm('確定要還原這份快照嗎？')) doRestore();
}

function renderSnapshotCard() {
    const el = document.getElementById('snapshot-card');
    if (!el) return;
    const snapshots = listLocalSnapshots();
    const rows = snapshots.length
        ? snapshots.map((s, i) => `<div class="flex justify-between items-center py-1.5 border-b border-slate-50 last:border-0">
            <span class="font-bold text-slate-600">${escapeHtml(formatTaipeiDateTime(s.at))} <span class="text-slate-400">${escapeHtml(s.reason || '')}</span></span>
            <button onclick="restoreSnapshotAt(${i})" class="text-blue-600 font-black">還原</button>
        </div>`).join('')
        : '<div class="text-slate-400 font-semibold py-1">尚無快照</div>';
    el.innerHTML = `<p class="text-xs font-semibold text-slate-400 mb-3">每日首次開啟自動備份，保留 7 份；手動快照不刪。</p>
        <div class="text-xs mb-3">${rows}</div>
        <button onclick="createManualSnapshot()" class="w-full bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold py-3 rounded-xl text-sm">建立快照</button>`;
}

// ---------- 進階卡片渲染 ----------
function renderAdvancedCards() {
    const el = document.getElementById('advanced-cards');
    if (!el) return;
    const alerts = buildAlerts();
    const conc = computeConcentration();
    const scenario = computeScenario(scenarioShock);

    const alertsHtml = `<div class="glass-card p-4 mb-6">
        <h2 class="mb-2">警示</h2>
        ${alerts.length ? alerts.map(a => `<div class="text-xs font-bold py-1.5 border-b border-slate-50 last:border-0 ${a.level === 'danger' ? 'text-rose-600' : a.level === 'warn' ? 'text-amber-600' : 'text-slate-600'}">${a.level === 'info' ? 'ℹ️' : '⚠️'} ${escapeHtml(a.text)}</div>`).join('') : '<div class="text-xs font-semibold text-slate-400">目前沒有需要注意的事項</div>'}
    </div>`;

    const scenarioHtml = scenario ? `<div class="glass-card p-4 mb-6">
        <h2 class="text-xl font-black text-slate-900 mb-2">情境模擬 <span class="text-xs font-bold text-slate-400">以個股 Beta 推估</span></h2>
        <div class="flex gap-2 mb-3">${[-5, -10, -20].map(v => `<button onclick="setScenarioShock(${v})" class="px-3 py-1.5 rounded-lg text-xs font-black border ${scenarioShock === v ? 'bg-slate-900 text-white' : 'bg-white text-slate-700 border-slate-200'}">大盤 ${v}%</button>`).join('')}</div>
        <div class="grid grid-cols-3 gap-2 text-center">
            <div><div class="text-xs font-bold text-slate-400">預估影響</div><div class="text-base font-black ${scenario.impact >= 0 ? 'text-[#22C55E]' : 'text-[#EF4444]'}">${scenario.impact >= 0 ? '+' : '-'}NT$${fmt(Math.abs(scenario.impact))}</div></div>
            <div><div class="text-xs font-bold text-slate-400">組合變化</div><div class="text-base font-black text-slate-900">${scenario.changePct.toFixed(2)}%</div></div>
            <div><div class="text-xs font-bold text-slate-400">模擬後總資產</div><div class="text-base font-black text-slate-900">NT$${fmt(scenario.newTotal)}</div></div>
        </div>
        <div class="text-xs font-semibold text-slate-400 mt-2">模擬後現金比例約 ${scenario.cashRatioAfter.toFixed(1)}%（現金不隨大盤變動）</div>
    </div>` : '';

    const concHtml = conc ? `<div class="glass-card p-4 mb-6">
        <h2 class="text-xl font-black text-slate-900 mb-2">集中度健檢</h2>
        <div class="grid grid-cols-3 gap-2 text-center mb-2">
            <div><div class="text-xs font-bold text-slate-400">持股檔數</div><div class="text-base font-black text-slate-900">${conc.count}</div></div>
            <div><div class="text-xs font-bold text-slate-400">最大單一持股</div><div class="text-base font-black ${conc.weights[0] && conc.weights[0].weight > 30 ? 'text-rose-600' : 'text-slate-900'}">${conc.weights[0] ? conc.weights[0].weight.toFixed(1) + '%' : '—'}</div></div>
            <div><div class="text-xs font-bold text-slate-400">前三大合計</div><div class="text-base font-black ${conc.top3Weight > 60 ? 'text-rose-600' : 'text-slate-900'}">${conc.top3Weight.toFixed(1)}%</div></div>
        </div>
        ${conc.weights.slice(0, 5).map(h => `<div class="flex justify-between text-xs py-1 border-b border-slate-50 last:border-0"><span class="font-black text-slate-800">${escapeHtml(h.name)}</span><span class="font-bold text-slate-500">${h.weight.toFixed(1)}%</span></div>`).join('')}
        ${conc.warnings.length ? `<div class="text-xs font-bold text-amber-600 mt-2">${conc.warnings.map(w => escapeHtml(w)).join('；')}</div>` : '<div class="text-xs font-semibold text-slate-400 mt-2">集中度在一般範圍內（單一 ≤30%、前三大 ≤60%、單一產業 ≤50%）</div>'}
    </div>` : '';

    const benchCache = typeof getBenchmarkCache === 'function' ? getBenchmarkCache() : null;
    const freshness = `<div class="text-xs font-semibold text-slate-400 mb-4 px-1">資料新鮮度：0050 基準 ${benchCache && benchCache.fetchedDate ? benchCache.fetchedDate : '未抓取'}</div>`;

    el.innerHTML = freshness + alertsHtml + scenarioHtml + concHtml;
}

// ---------- 整合 ----------
let lastAdvancedRenderAt = 0;
function renderAdvancedFeatures(force = false) {
    const now = Date.now();
    if (!force && now - lastAdvancedRenderAt < 5000) return;
    lastAdvancedRenderAt = now;
    try { renderAdvancedCards(); } catch (e) { console.warn('進階卡片渲染失敗', e); }
    try { renderSnapshotCard(); } catch (e) { console.warn('快照卡渲染失敗', e); }
}

function initAdvancedFeatures() {
    gistLastUploadedFingerprint = localStorage.getItem('mce_gist_synced_fingerprint') || '';
    const autoEl = document.getElementById('gist-auto-sync');
    if (autoEl) autoEl.checked = !!state.gistAutoSync;
    const uploadEl = document.getElementById('gist-auto-upload');
    if (uploadEl) uploadEl.checked = !!state.gistAutoUpload;
    const pendingEl = document.getElementById('gist-auto-import-pending');
    if (pendingEl) pendingEl.checked = state.gistAutoImportPending !== false;
    const dailyEl = document.getElementById('gist-daily-backup');
    if (dailyEl) dailyEl.checked = state.gistDailyBackup !== false;
    renderGistSyncStatus();
    // 每日第一次開啟自動備份一份本機快照（Asia/Taipei 日期判定，同日不重複）
    ensureDailySnapshot();
    renderAdvancedFeatures(true);
    setTimeout(async () => {
        const decision = await maybeAutoGistSync();
        // 衝突時待入帳成交由確認對話框解決後接續處理，避免被還原覆蓋。
        if (decision !== 'conflict') {
            await maybeAutoImportPendingTrades();
            await maybeDailyGistBackup();
        }
    }, 3000);
}

if (typeof updateAllData === 'function' && !window.__advancedWrapped) {
    window.__advancedWrapped = true;
    const originalUpdateAllDataAdv = updateAllData;
    updateAllData = function (...args) {
        const result = originalUpdateAllDataAdv.apply(this, args);
        renderAdvancedFeatures();
        return result;
    };
}
