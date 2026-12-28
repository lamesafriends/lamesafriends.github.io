/* Bookstore Sales Reconciliation
 * Friends of the La Mesa Library
 *
 * Reads two Square reports (Items detail + Transactions) entirely in the
 * browser, joins them on Transaction ID, and produces:
 *   1. A category x payment-method matrix of net sales (for QuickBooks).
 *   2. A per-day / per-volunteer breakdown so each shift's cash can be
 *      checked against the deposit slip.
 *
 * Nothing leaves the browser; files are never uploaded anywhere.
 */
(function () {
    'use strict';

    /* ----------------------------- helpers ----------------------------- */

    // Parse a full CSV document, honoring quoted fields and quoted newlines.
    function parseCSV(text) {
        // Strip a UTF-8 BOM if present.
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        const rows = [];
        let row = [];
        let field = '';
        let inQuotes = false;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (inQuotes) {
                if (c === '"') {
                    if (text[i + 1] === '"') { field += '"'; i++; }
                    else { inQuotes = false; }
                } else {
                    field += c;
                }
            } else {
                if (c === '"') {
                    inQuotes = true;
                } else if (c === ',') {
                    row.push(field); field = '';
                } else if (c === '\n') {
                    row.push(field); field = '';
                    rows.push(row); row = [];
                } else if (c === '\r') {
                    // ignore; handled by \n (or trailing)
                } else {
                    field += c;
                }
            }
        }
        // flush last field/row
        if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
        return rows;
    }

    // Turn parsed rows into array of objects keyed by trimmed header names.
    function toObjects(rows) {
        if (!rows.length) return [];
        const headers = rows[0].map(h => h.trim());
        const out = [];
        for (let i = 1; i < rows.length; i++) {
            const r = rows[i];
            if (r.length === 1 && r[0].trim() === '') continue; // blank line
            const obj = {};
            for (let j = 0; j < headers.length; j++) obj[headers[j]] = (r[j] || '').trim();
            out.push(obj);
        }
        return out;
    }

    // "$1,234.50" / "-$2.00" / "" -> Number
    function money(s) {
        if (s == null) return 0;
        const n = parseFloat(String(s).replace(/[$,\s]/g, ''));
        return isNaN(n) ? 0 : n;
    }

    function fmt(n) {
        const neg = n < 0;
        const s = '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return neg ? '-' + s : s;
    }

    // "2026-11-30" -> "Sun, Nov 30, 2026"
    function prettyDate(iso) {
        const parts = iso.split('-');
        if (parts.length !== 3) return iso;
        const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
        if (isNaN(d.getTime())) return iso;
        return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    }

    /* --------------------------- categorization ------------------------ */

    // Order matters for display. First matching rule wins.
    const CATEGORY_RULES = [
        { label: 'Book Sales',  match: n => /\b(book|dvd|cd|puzzle|media|audio|vhs|magazine|record|vinyl|game)\b/i.test(n) },
        { label: 'Memberships', match: n => /member/i.test(n) },
        { label: 'Donations',   match: n => /donat/i.test(n) },
        { label: 'Merchandise', match: n => /merch|holiday|tote|bag|mug|shirt|card|gift/i.test(n) },
    ];
    const CATEGORY_ORDER = ['Book Sales', 'Memberships', 'Merchandise', 'Donations', 'Other'];

    function categorize(itemName) {
        const n = (itemName || '').trim();
        for (const rule of CATEGORY_RULES) if (rule.match(n)) return rule.label;
        return 'Other';
    }

    // Payment method for a transaction, from whichever tender column is non-zero.
    const TENDER_ORDER = ['Cash', 'Credit Card', 'Venmo', 'Gift Card', 'Other'];
    function tenderOf(t) {
        if (money(t['Cash']) !== 0) return 'Cash';
        if (money(t['Card']) !== 0) return 'Credit Card';
        if (money(t['Square Gift Card']) !== 0) return 'Gift Card';
        if (money(t['Other Tender']) !== 0) {
            const type = (t['Other Tender Type'] || '').trim();
            if (/venmo/i.test(type)) return 'Venmo';
            return type || 'Other';
        }
        return 'Cash'; // $0 transactions (fully discounted) -> treat as cash/no-tender
    }

    /* ------------------------------ state ------------------------------ */

    const state = {
        // Loaded report files, grouped by kind. Each: { name, raw, rows }.
        // Several of each kind are allowed (e.g. one Items + one Transactions per month).
        files: { items: [], txns: [] },
        items: null,       // combined + de-duplicated item rows (built by rebuildCombined)
        txns: null,        // combined + de-duplicated transaction rows
        skipped: { items: 0, txns: 0 }, // rows dropped as duplicates on the last rebuild
        slips: {},         // "YYYY-MM-DD|Staff Name" -> actual cash counted on the slip
    };

    // Merge every loaded file of each kind into one de-duplicated dataset.
    //  - Transactions are unique by Transaction ID + Payment ID + Event Type.
    //  - A given transaction's item rows are taken from the first file that
    //    contains that Transaction ID, so overlapping or re-dropped exports
    //    never double-count (and genuine duplicate line items are preserved,
    //    since they arrive together as one transaction's group).
    function rebuildCombined() {
        const txns = [];
        const seenTxn = new Set();
        let txnDupes = 0;
        state.files.txns.forEach(f => {
            f.rows.forEach(r => {
                const key = r['Transaction ID'] + '|' + r['Payment ID'] + '|' + r['Event Type'];
                if (seenTxn.has(key)) { txnDupes++; return; }
                seenTxn.add(key);
                txns.push(r);
            });
        });

        const items = [];
        const txnIdsLoaded = new Set();
        let itemDupes = 0;
        state.files.items.forEach(f => {
            const idsThisFile = new Set();
            f.rows.forEach(r => {
                const tid = r['Transaction ID'];
                if (txnIdsLoaded.has(tid)) { itemDupes++; return; } // from an earlier file
                items.push(r);
                idsThisFile.add(tid);
            });
            idsThisFile.forEach(id => txnIdsLoaded.add(id));
        });

        state.items = state.files.items.length ? items : null;
        state.txns = state.files.txns.length ? txns : null;
        state.skipped = { items: itemDupes, txns: txnDupes };
    }

    /* --------------------------- persistence --------------------------- */

    const LS_KEY = 'folml.bookstore.v2';
    const SLIPS_KEY = 'folml.bookstore.slips.v1';

    function slipKey(date, name) { return date + '|' + name; }
    function getSlip(date, name) {
        const v = state.slips[slipKey(date, name)];
        return (v === undefined || v === null || v === '') ? null : v;
    }
    function setSlip(date, name, value) {
        const k = slipKey(date, name);
        if (value === null || value === '' || isNaN(value)) delete state.slips[k];
        else state.slips[k] = value;
        persistSlips();
    }
    function persistSlips() {
        try { localStorage.setItem(SLIPS_KEY, JSON.stringify(state.slips)); }
        catch (e) { console.warn('Could not save slip amounts:', e); }
    }
    function loadSlips() {
        try { state.slips = JSON.parse(localStorage.getItem(SLIPS_KEY) || '{}') || {}; }
        catch (e) { state.slips = {}; }
    }

    function persist() {
        try {
            // Store only name + raw text per file; rows are re-parsed on restore.
            const slim = {
                items: state.files.items.map(f => ({ name: f.name, raw: f.raw })),
                txns: state.files.txns.map(f => ({ name: f.name, raw: f.raw })),
            };
            localStorage.setItem(LS_KEY, JSON.stringify(slim));
        } catch (e) {
            // Storage may be full or disabled (private mode) — fail quietly.
            console.warn('Could not save to localStorage:', e);
        }
    }

    function restore() {
        let saved;
        try { saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); }
        catch (e) { saved = null; }
        if (!saved) return false;
        ['items', 'txns'].forEach(kind => {
            (saved[kind] || []).forEach(f => {
                if (!f || !f.raw) return;
                state.files[kind].push({ name: f.name || ('saved ' + kind), raw: f.raw, rows: toObjects(parseCSV(f.raw)) });
            });
        });
        rebuildCombined();
        return !!(state.files.items.length || state.files.txns.length);
    }

    function clearAll() {
        try { localStorage.removeItem(LS_KEY); localStorage.removeItem(SLIPS_KEY); } catch (e) { /* ignore */ }
        state.files = { items: [], txns: [] };
        state.items = state.txns = null;
        state.skipped = { items: 0, txns: 0 };
        state.slips = {};
        model = null;
        openDate = null;
        updateChips();
        clearStatus();
        document.getElementById('metaLine').classList.add('hidden');
        document.getElementById('dataToolbar').classList.add('hidden');
        document.getElementById('summaryCard').classList.add('hidden');
        document.getElementById('insightsCard').classList.add('hidden');
        document.getElementById('reviewCard').classList.add('hidden');
    }

    // Remove one loaded file (by kind + name), then re-reconcile or clear.
    function removeFile(kind, name) {
        state.files[kind] = state.files[kind].filter(f => f.name !== name);
        rebuildCombined();
        persist();
        if (!state.files.items.length && !state.files.txns.length) { clearAll(); return; }
        finishLoad([]);
    }

    /* ----------------------- file detection / load --------------------- */

    // Decide which report a parsed object array is, by its headers.
    function detectKind(headers) {
        const h = headers.map(x => x.toLowerCase());
        const has = name => h.indexOf(name.toLowerCase()) !== -1;
        // Transactions report has per-tender columns + Staff Name + Total Collected.
        if (has('Total Collected') && has('Staff Name') && has('Cash')) return 'txns';
        // Items report has one row per line item.
        if (has('Itemization Type') || (has('Item') && has('Qty') && has('Net Sales'))) return 'items';
        return null;
    }

    function handleFiles(fileList) {
        const files = Array.from(fileList).filter(f => /\.csv$/i.test(f.name) || f.type === 'text/csv');
        if (!files.length) {
            showStatus('error', 'Please choose .csv files exported from Square.');
            return;
        }
        let pending = files.length;
        let problems = [];
        files.forEach(file => {
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const rows = parseCSV(reader.result);
                    const objs = toObjects(rows);
                    const headers = rows.length ? rows[0].map(s => s.trim()) : [];
                    const kind = detectKind(headers);
                    if (kind === 'items' || kind === 'txns') {
                        addFile(kind, file.name, reader.result, objs);
                    } else {
                        problems.push(file.name + ' — not recognized as a Square Items or Transactions report.');
                    }
                } catch (e) {
                    problems.push(file.name + ' — could not be read (' + e.message + ').');
                }
                if (--pending === 0) { rebuildCombined(); finishLoad(problems); }
            };
            reader.onerror = () => {
                problems.push(file.name + ' — read error.');
                if (--pending === 0) { rebuildCombined(); finishLoad(problems); }
            };
            reader.readAsText(file);
        });
    }

    // Add (or replace, by filename) a loaded file within its kind.
    function addFile(kind, name, raw, rows) {
        const list = state.files[kind];
        const existing = list.findIndex(f => f.name === name);
        const entry = { name, raw, rows };
        if (existing >= 0) list[existing] = entry; else list.push(entry);
    }

    function finishLoad(problems) {
        updateChips();
        const anyFiles = state.files.items.length || state.files.txns.length;
        if (anyFiles) {
            persist();
            document.getElementById('dataToolbar').classList.remove('hidden');
        } else {
            document.getElementById('dataToolbar').classList.add('hidden');
        }

        const notes = [];
        const dupes = state.skipped.items + state.skipped.txns;
        if (dupes) notes.push('Skipped ' + dupes + ' duplicate row(s) found in overlapping files — nothing double-counted.');

        if (state.items && state.txns) {
            try {
                render();
                document.getElementById('summaryCard').classList.remove('hidden');
                if (problems.length) showStatus('error', 'Some files were skipped:', problems);
                else if (notes.length) showStatus('info', notes.join(' '));
                else clearStatus();
            } catch (e) {
                showStatus('error', 'Something went wrong while reconciling: ' + e.message);
                console.error(e);
            }
        } else if (problems.length) {
            showStatus('error', 'Some files were skipped:', problems);
        } else if (anyFiles) {
            const need = !state.items ? 'an Items report' : 'a Transactions report';
            showStatus('info', 'Loaded. Still need ' + need + ' to reconcile.' + (notes.length ? ' ' + notes.join(' ') : ''));
        } else {
            clearStatus();
        }
    }

    // Render the loaded-files summary (two chips, each listing its files).
    function updateChips() {
        const el = document.getElementById('fileStatus');
        el.innerHTML =
            chipHtml('Items reports', 'items', state.files.items, state.items ? state.items.length + ' line items' : '') +
            chipHtml('Transactions reports', 'txns', state.files.txns, state.txns ? state.txns.length + ' transactions' : '');
        el.querySelectorAll('.rm').forEach(btn =>
            btn.addEventListener('click', () => removeFile(btn.dataset.kind, btn.dataset.name)));
    }
    function chipHtml(title, kind, files, detail) {
        const loaded = files.length > 0;
        const head = '<div class="role">' + escapeHtml(title) +
            (loaded ? ' <span style="color:#888;font-weight:400;">· ' + files.length + ' file' +
                (files.length === 1 ? '' : 's') + (detail ? ', ' + escapeHtml(detail) : '') + '</span>' : '') +
            '</div>';
        const list = loaded
            ? '<ul class="flist">' + files.map(f =>
                '<li><span class="fn" title="' + escapeHtml(f.name) + '">' + escapeHtml(f.name) + '</span>' +
                '<button type="button" class="rm" data-kind="' + kind + '" data-name="' + escapeHtml(f.name) +
                '" aria-label="Remove ' + escapeHtml(f.name) + '">&times;</button></li>').join('') + '</ul>'
            : '<div class="empty">not loaded yet</div>';
        return '<div class="file-chip ' + (loaded ? 'loaded' : 'pending') + '">' + head + list + '</div>';
    }

    function showStatus(type, msg, list) {
        const el = document.getElementById('statusMessage');
        el.className = 'status-message show ' + type;
        let html = msg;
        if (list && list.length) {
            html += '<ul style="margin:8px 0 0;padding-left:20px;">' +
                list.map(x => '<li>' + escapeHtml(x) + '</li>').join('') + '</ul>';
        }
        el.innerHTML = html;
    }
    function clearStatus() {
        const el = document.getElementById('statusMessage');
        el.className = 'status-message';
        el.textContent = '';
    }

    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    /* ------------------------------ compute ---------------------------- */

    // Returns the full reconciled model from current state.
    function reconcile() {
        // Index transactions by Transaction ID.
        const txnById = {};
        state.txns.forEach(t => { txnById[t['Transaction ID']] = t; });

        // Which tender labels actually appear (preserve canonical order, keep extras).
        const tenderSet = new Set();

        // Category x tender matrix of item net sales.
        const matrix = {};          // matrix[cat][tender] = amount
        const catTotals = {};       // catTotals[cat] = amount
        CATEGORY_ORDER.forEach(c => { matrix[c] = {}; catTotals[c] = 0; });

        let unmatchedItems = 0;
        const seenCatNames = {};    // cat -> Set of raw item names (for the legend)

        state.items.forEach(it => {
            const t = txnById[it['Transaction ID']];
            if (!t) { unmatchedItems++; return; }
            const cat = categorize(it['Item']);
            const tender = tenderOf(t);
            tenderSet.add(tender);
            const amt = money(it['Net Sales']);
            matrix[cat][tender] = (matrix[cat][tender] || 0) + amt;
            catTotals[cat] += amt;
            (seenCatNames[cat] = seenCatNames[cat] || new Set()).add((it['Item'] || '').trim());
        });

        // Deposit / tender totals straight from the transaction columns (exact,
        // independent of the item join) — used for the per-day/per-staff view.
        const dayMap = {};   // date -> { staff: {name -> agg}, totals: agg, order:[] }

        function blankAgg() {
            return { Cash: 0, 'Credit Card': 0, Venmo: 0, 'Gift Card': 0, Other: 0,
                     total: 0, count: 0, cats: {} };
        }

        // First, roll transaction tender columns into day/staff aggregates.
        state.txns.forEach(t => {
            const date = t['Date'];
            const staff = (t['Staff Name'] || '').trim() || 'Unknown volunteer';
            if (!dayMap[date]) dayMap[date] = { staff: {}, totals: blankAgg() };
            const day = dayMap[date];
            if (!day.staff[staff]) day.staff[staff] = blankAgg();
            const agg = day.staff[staff];

            const cash = money(t['Cash']);
            const card = money(t['Card']);
            const venmo = /venmo/i.test(t['Other Tender Type'] || '') ? money(t['Other Tender']) : 0;
            const otherNonVenmo = money(t['Other Tender']) - venmo;
            const gift = money(t['Square Gift Card']);
            const total = money(t['Total Collected']);

            [agg, day.totals].forEach(a => {
                a.Cash += cash; a['Credit Card'] += card; a.Venmo += venmo;
                a['Gift Card'] += gift; a.Other += otherNonVenmo;
                a.total += total; a.count += 1;
            });
            if (venmo) tenderSet.add('Venmo');
            if (gift) tenderSet.add('Gift Card');
        });

        // Then attribute item net sales to day/staff category buckets (via txn).
        state.items.forEach(it => {
            const t = txnById[it['Transaction ID']];
            if (!t) return;
            const date = t['Date'];
            const staff = (t['Staff Name'] || '').trim() || 'Unknown volunteer';
            const day = dayMap[date];
            if (!day || !day.staff[staff]) return;
            const cat = categorize(it['Item']);
            const amt = money(it['Net Sales']);
            day.staff[staff].cats[cat] = (day.staff[staff].cats[cat] || 0) + amt;
            day.totals.cats[cat] = (day.totals.cats[cat] || 0) + amt;
        });

        // Ordered tender list: canonical first, then any extras.
        const tenders = TENDER_ORDER.filter(t => tenderSet.has(t))
            .concat([...tenderSet].filter(t => TENDER_ORDER.indexOf(t) === -1).sort());

        // Date range.
        const dates = Object.keys(dayMap).sort();
        const grandTotal = Object.values(catTotals).reduce((a, b) => a + b, 0);

        // Fees + refunds info.
        let fees = 0, refunds = 0, refundCount = 0;
        state.txns.forEach(t => {
            fees += money(t['Fees']);
            if ((t['Event Type'] || '').toLowerCase() === 'refund') { refunds += money(t['Total Collected']); refundCount++; }
        });

        // Gross sales + discounts ("lost" to discounts), from the item rows.
        // grandTotal (net) = grossSales + discounts (discounts are negative).
        let grossSales = 0, discounts = 0;
        state.items.forEach(it => {
            grossSales += money(it['Gross Sales']);
            discounts += money(it['Discounts']);
        });
        // Sales volume by shift and by day of week (net sales, from the txn rows).
        const SHIFTS = [
            { label: 'Morning · 10a–1p',   test: h => h >= 10 && h < 13 },
            { label: 'Afternoon · 1p–4p',  test: h => h >= 13 && h < 16 },
            { label: 'Other (outside shifts)', test: () => true },
        ];
        const shiftAgg = SHIFTS.map(s => ({ label: s.label, net: 0, count: 0 }));
        const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
        const wdAgg = WD.map(name => ({ name, net: 0, count: 0, days: new Set() }));

        state.txns.forEach(t => {
            const net = money(t['Net Sales']);
            // shift
            const hour = parseInt((t['Time'] || '').split(':')[0], 10);
            if (!isNaN(hour)) {
                for (let i = 0; i < SHIFTS.length; i++) {
                    if (SHIFTS[i].test(hour)) { shiftAgg[i].net += net; shiftAgg[i].count += 1; break; }
                }
            }
            // weekday
            const p = (t['Date'] || '').split('-');
            if (p.length === 3) {
                const dt = new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
                if (!isNaN(dt.getTime())) {
                    const a = wdAgg[dt.getDay()];
                    a.net += net; a.count += 1; a.days.add(t['Date']);
                }
            }
        });
        // Keep shift buckets that have activity; weekdays reduced to those seen, with avg/open-day.
        const shiftStats = shiftAgg.filter(s => s.count > 0);
        const weekdayStats = wdAgg
            .filter(a => a.count > 0)
            .map(a => ({ name: a.name, net: a.net, count: a.count, openDays: a.days.size,
                         avg: a.days.size ? a.net / a.days.size : 0 }));

        // Total sales per volunteer across the period (for the leaderboard).
        const staffAgg = {}; // name -> { total, count, days:Set }
        state.txns.forEach(t => {
            const name = (t['Staff Name'] || '').trim() || 'Unknown volunteer';
            if (!staffAgg[name]) staffAgg[name] = { name, total: 0, count: 0, days: new Set() };
            staffAgg[name].total += money(t['Total Collected']);
            staffAgg[name].count += 1;
            staffAgg[name].days.add(t['Date']);
        });
        const staffTotals = Object.values(staffAgg)
            .map(s => ({ name: s.name, total: s.total, count: s.count, days: s.days.size }))
            .sort((a, b) => b.total - a.total);

        return {
            matrix, catTotals, grandTotal, tenders,
            categories: CATEGORY_ORDER.filter(c => catTotals[c] !== 0),
            dayMap, dates, seenCatNames, unmatchedItems,
            fees, refunds, refundCount, staffTotals,
            grossSales, discounts, shiftStats, weekdayStats,
        };
    }

    /* ------------------------------ render ----------------------------- */

    let model = null;

    function render() {
        model = reconcile();
        renderMeta();
        renderMatrix();
        renderInsights();
        renderReview();
        renderSlipFinder();
        renderOverShortLog();
        document.getElementById('summaryCard').classList.remove('hidden');
        document.getElementById('insightsCard').classList.remove('hidden');
        document.getElementById('reviewCard').classList.remove('hidden');
    }

    function renderInsights() {
        const totals = model.staffTotals;
        const body = document.getElementById('insightsBody');

        // Top stat strip: gross -> discounts -> net sales -> fees -> cash over/short.
        const discPct = model.grossSales ? (Math.abs(model.discounts) / model.grossSales * 100) : 0;
        const os = periodOverShort();
        const strip =
            '<div class="stat-strip">' +
                statTile('Gross sales', fmt(model.grossSales)) +
                statTile('Discounts given', fmt(model.discounts), discPct.toFixed(1) + '% of gross', 'neg') +
                statTile('Net sales', fmt(model.grandTotal)) +
                statTile('Square fees', fmt(model.fees), 'credit card only', 'neg') +
                statTile('Cash over/short', os.n ? fmt(os.total) : '—',
                    os.n ? os.n + ' slip' + (os.n === 1 ? '' : 's') + ' entered' : 'no slips entered yet',
                    (os.n && Math.abs(os.total) >= 0.005) ? 'neg' : '', 'overShort') +
            '</div>';

        if (!totals.length) { body.innerHTML = strip + '<p class="empty-hint">No volunteers found.</p>'; return; }
        const max = Math.max(1, ...totals.map(s => s.total));
        const rows = totals.map((s, i) => {
            const pct = Math.max(2, (s.total / max) * 100);
            return '<div class="rank-row">' +
                '<div class="rnum">' + (i + 1) + '</div>' +
                '<div class="rbar-wrap">' +
                    '<div class="rname">' + escapeHtml(s.name) +
                        ' <span class="rsub">· ' + s.count + ' txn' + (s.count === 1 ? '' : 's') +
                        ' over ' + s.days + ' day' + (s.days === 1 ? '' : 's') + '</span></div>' +
                    '<div class="rbar" style="width:' + pct.toFixed(1) + '%"></div>' +
                '</div>' +
                '<div class="rval">' + fmt(s.total) + '</div>' +
            '</div>';
        }).join('');

        // Sales by shift (natural order: morning, afternoon, other).
        const shiftMax = Math.max(1, ...model.shiftStats.map(s => s.net));
        const shiftBars = barList(model.shiftStats.map(s => ({
            label: s.label, value: fmt(s.net),
            sub: s.count + ' txn' + (s.count === 1 ? '' : 's'),
            pct: (s.net / shiftMax) * 100, cls: 'blue',
        })));

        // Sales by day of week, ranked by average per open day (fairer than raw total).
        const wd = model.weekdayStats.slice().sort((a, b) => b.avg - a.avg);
        const wdMax = Math.max(1, ...wd.map(a => a.avg));
        const wdBars = barList(wd.map(a => ({
            label: a.name, value: fmt(a.avg) + '/day',
            sub: fmt(a.net) + ' over ' + a.openDays + ' day' + (a.openDays === 1 ? '' : 's') +
                 ' · ' + a.count + ' txn' + (a.count === 1 ? '' : 's'),
            pct: (a.avg / wdMax) * 100, cls: 'blue',
        })));

        body.innerHTML = strip +
            '<div class="section-lab" style="margin:22px 0 10px;">Total sales by volunteer</div>' +
            '<div class="rank-list">' + rows + '</div>' +
            '<div class="section-lab" style="margin:26px 0 10px;">Sales by shift</div>' +
            '<div class="rank-list">' + shiftBars + '</div>' +
            '<div class="section-lab" style="margin:26px 0 10px;">Sales by day of week ' +
                '<span style="text-transform:none;letter-spacing:0;color:#bbb;">· average per open day</span></div>' +
            '<div class="rank-list">' + wdBars + '</div>';
    }

    // Renders rows of {label, value, sub, pct, cls} as labelled bars.
    function barList(items) {
        return items.map(it =>
            '<div class="bar-row">' +
                '<div class="rbar-wrap">' +
                    '<div class="rname">' + escapeHtml(it.label) +
                        (it.sub ? ' <span class="rsub">· ' + escapeHtml(it.sub) + '</span>' : '') + '</div>' +
                    '<div class="rbar' + (it.cls ? ' ' + it.cls : '') + '" style="width:' +
                        Math.max(2, it.pct).toFixed(1) + '%"></div>' +
                '</div>' +
                '<div class="rval">' + escapeHtml(it.value) + '</div>' +
            '</div>'
        ).join('');
    }

    function statTile(label, value, sub, cls, id) {
        return '<div class="stat-tile' + (cls ? ' ' + cls : '') + '">' +
            '<div class="stat-lab">' + escapeHtml(label) + '</div>' +
            '<div class="stat-val"' + (id ? ' id="' + id + 'Val"' : '') + '>' + escapeHtml(value) + '</div>' +
            (sub ? '<div class="stat-sub"' + (id ? ' id="' + id + 'Sub"' : '') + '>' + escapeHtml(sub) + '</div>' : '') +
            '</div>';
    }

    function renderMeta() {
        const el = document.getElementById('metaLine');
        el.classList.remove('hidden');
        const range = model.dates.length
            ? prettyDate(model.dates[0]) + ' – ' + prettyDate(model.dates[model.dates.length - 1])
            : '—';
        el.innerHTML =
            '<strong>Period:</strong> ' + escapeHtml(range) +
            ' &nbsp;·&nbsp; <strong>' + model.dates.length + '</strong> day' + (model.dates.length === 1 ? '' : 's') +
            ' &nbsp;·&nbsp; <strong>' + state.txns.length + '</strong> transactions' +
            ' &nbsp;·&nbsp; total net sales <strong>' + fmt(model.grandTotal) + '</strong>';
    }

    function renderMatrix() {
        const tenders = model.tenders;
        const rowsHtml = model.categories.map(cat => {
            const tds = tenders.map(t => {
                const v = model.matrix[cat][t] || 0;
                return '<td class="num' + (v === 0 ? ' zero' : '') + '">' + fmt(v) + '</td>';
            }).join('');
            return '<tr><td>' + escapeHtml(cat) + '</td>' + tds +
                '<td class="num total-col">' + fmt(model.catTotals[cat]) + '</td></tr>';
        }).join('');

        const footTds = tenders.map(t => {
            const sum = model.categories.reduce((a, c) => a + (model.matrix[c][t] || 0), 0);
            return '<td class="num">' + fmt(sum) + '</td>';
        }).join('');

        const head = '<thead><tr><th>Category</th>' +
            tenders.map(t => '<th>' + escapeHtml(t) + '</th>').join('') +
            '<th>Total</th></tr></thead>';
        const body = '<tbody>' + rowsHtml + '</tbody>';
        const foot = '<tfoot><tr><td>Total</td>' + footTds +
            '<td class="num">' + fmt(model.grandTotal) + '</td></tr></tfoot>';

        document.getElementById('matrixTable').innerHTML = head + body + foot;

        // Note: legend + refunds/fees.
        const legend = model.categories.map(cat => {
            const names = [...(model.seenCatNames[cat] || [])].filter(Boolean).sort();
            return '<strong>' + escapeHtml(cat) + ':</strong> ' + escapeHtml(names.join(', '));
        }).join('<br>');
        let note = legend;
        const extra = [];
        if (model.refundCount) extra.push(model.refundCount + ' refund' + (model.refundCount === 1 ? '' : 's') +
            ' (' + fmt(model.refunds) + ') are included above.');
        if (model.fees) extra.push('Square processing fees for the period: ' + fmt(model.fees) +
            ' (deducted from card deposits; not part of sales).');
        if (model.unmatchedItems) extra.push('<span style="color:#b26a00;">' + model.unmatchedItems +
            ' line item(s) had no matching transaction and were left out — check that both reports cover the same dates.</span>');
        if (extra.length) note += '<br><br>' + extra.join('<br>');
        document.getElementById('summaryNote').innerHTML = note;
    }

    function copyMatrix() {
        const tenders = model.tenders;
        const rows = [];
        rows.push(['Category', ...tenders, 'Total']);
        model.categories.forEach(cat => {
            rows.push([cat, ...tenders.map(t => (model.matrix[cat][t] || 0).toFixed(2)), model.catTotals[cat].toFixed(2)]);
        });
        rows.push(['Total',
            ...tenders.map(t => model.categories.reduce((a, c) => a + (model.matrix[c][t] || 0), 0).toFixed(2)),
            model.grandTotal.toFixed(2)]);
        const tsv = rows.map(r => r.join('\t')).join('\n');
        navigator.clipboard.writeText(tsv).then(
            () => { const b = document.getElementById('copyMatrixBtn'); const o = b.textContent; b.textContent = 'Copied!'; setTimeout(() => b.textContent = o, 1500); },
            () => showStatus('error', 'Could not copy to clipboard.')
        );
    }

    /* ----------------------- daily / staff review ---------------------- */

    let openDate = null;

    function renderReview() {
        renderDayView();
        renderStaffView();
    }

    function tenderLine(agg) {
        // Build the "Credit Card / Venmo / Gift Card / Other" mini-rows (cash shown separately).
        const parts = [];
        if (agg['Credit Card']) parts.push(['Credit card', agg['Credit Card']]);
        if (agg.Venmo) parts.push(['Venmo', agg.Venmo]);
        if (agg['Gift Card']) parts.push(['Gift card', agg['Gift Card']]);
        if (agg.Other) parts.push(['Other', agg.Other]);
        return parts;
    }

    function renderDayView() {
        const view = document.getElementById('dayView');
        if (!model.dates.length) { view.innerHTML = '<p class="empty-hint">No transactions found.</p>'; return; }

        const list = model.dates.slice().map(date => {
            const day = model.dayMap[date];
            const nStaff = Object.keys(day.staff).length;
            const isOpen = date === openDate;
            const st = dayStatusInfo(date);
            return '<button type="button" class="day-row' + (isOpen ? ' open' : '') + '" data-date="' + date + '">' +
                '<div>' +
                    '<div class="day-main">' + escapeHtml(prettyDate(date)) + '</div>' +
                    '<div class="day-sub">' + nStaff + ' volunteer' + (nStaff === 1 ? '' : 's') +
                        ' · ' + day.totals.count + ' transactions · ' + fmt(day.totals.total) + ' total</div>' +
                '</div>' +
                '<div class="day-fig">' +
                    '<span class="day-status ' + st.cls + '" data-date="' + date + '">' + st.text + '</span>' +
                    '<div class="day-cash"><span class="lab">Cash</span>' + fmt(day.totals.Cash) + '</div>' +
                '</div>' +
                '</button>' +
                (isOpen ? '<div class="day-detail">' + dayDetailHtml(date) + '</div>' : '');
        }).join('');

        view.innerHTML = '<div class="day-list">' + list + '</div>';
        view.querySelectorAll('.day-row').forEach(btn => {
            btn.addEventListener('click', () => {
                openDate = (btn.dataset.date === openDate) ? null : btn.dataset.date;
                renderDayView();
            });
        });
        // Slip inputs: save on edit, then refresh the over/short figures in place.
        view.querySelectorAll('.slip-input').forEach(inp => {
            inp.addEventListener('input', () => {
                const v = inp.value.trim();
                setSlip(inp.dataset.date, inp.dataset.staff, v === '' ? null : parseFloat(v));
                updateVariances();
            });
            // Stop the day-row toggle from firing when interacting with the input.
            inp.addEventListener('click', e => e.stopPropagation());
        });
        updateVariances();
    }

    // Reconciliation status for a day: none / partial / all slips entered.
    function dayStatusInfo(date) {
        const day = model.dayMap[date];
        const names = Object.keys(day.staff);
        let entered = 0;
        names.forEach(n => { if (getSlip(date, n) !== null) entered++; });
        if (entered === 0) return { cls: 'none', text: 'Not reconciled' };
        if (entered < names.length) return { cls: 'partial', text: 'Partial ' + entered + '/' + names.length };
        return { cls: 'done', text: 'Reconciled' };
    }

    // Over/short = actual cash counted (slip) − expected cash (Square).
    function varianceInfo(expected, slip) {
        if (slip === null) return { cls: 'none', text: 'Enter slip amount to compare' };
        const d = slip - expected;
        if (Math.abs(d) < 0.005) return { cls: 'ok', text: '✓ Balances with Square' };
        if (d > 0) return { cls: 'over', text: '▲ Over by ' + fmt(d) + ' · likely unrung sales' };
        return { cls: 'short', text: '▼ Short by ' + fmt(-d) };
    }

    // Recompute every on-screen over/short figure from state.slips (no re-render,
    // so input focus is preserved while typing).
    function updateVariances() {
        // Per-volunteer cards (only the open day's are in the DOM).
        document.querySelectorAll('.variance').forEach(el => {
            const exp = parseFloat(el.dataset.expected);
            const slip = getSlip(el.dataset.date, el.dataset.staff);
            const info = varianceInfo(exp, slip);
            el.textContent = info.text;
            el.className = 'variance ' + info.cls;
        });
        // Per-day roll-up (across volunteers who have a slip entered that day).
        document.querySelectorAll('.day-variance').forEach(el => {
            const date = el.dataset.date;
            const day = model.dayMap[date];
            let exp = 0, slip = 0, n = 0;
            Object.keys(day.staff).forEach(name => {
                const s = getSlip(date, name);
                if (s === null) return;
                exp += day.staff[name].Cash; slip += s; n++;
            });
            if (!n) { el.textContent = ''; el.className = 'day-variance'; return; }
            const d = slip - exp;
            const label = Math.abs(d) < 0.005 ? 'balances'
                : (d > 0 ? 'over ' + fmt(d) : 'short ' + fmt(-d));
            el.textContent = 'Day cash over/short (' + n + ' slip' + (n === 1 ? '' : 's') + '): ' + label;
            el.className = 'day-variance ' + (Math.abs(d) < 0.005 ? 'ok' : (d > 0 ? 'over' : 'short'));
        });
        // Period total tile in Insights.
        const tile = document.getElementById('overShortVal');
        if (tile) {
            const os = periodOverShort();
            tile.textContent = os.n ? fmt(os.total) : '—';
        }
        const tileSub = document.getElementById('overShortSub');
        if (tileSub) {
            const os = periodOverShort();
            tileSub.textContent = os.n ? (os.n + ' slip' + (os.n === 1 ? '' : 's') + ' entered') : 'no slips entered yet';
        }
        // Day-row status pills (collapsed rows stay in sync as slips are entered).
        document.querySelectorAll('.day-status[data-date]').forEach(el => {
            const info = dayStatusInfo(el.dataset.date);
            el.textContent = info.text;
            el.className = 'day-status ' + info.cls;
        });
        renderOverShortLog();
        updateFinder();
    }

    // Total over/short across every date/volunteer with a slip entered.
    function periodOverShort() {
        let total = 0, n = 0;
        model.dates.forEach(date => {
            const day = model.dayMap[date];
            Object.keys(day.staff).forEach(name => {
                const s = getSlip(date, name);
                if (s === null) return;
                total += s - day.staff[name].Cash; n++;
            });
        });
        return { total, n };
    }

    // Every non-zero over/short entry (date, volunteer, variance), oldest first.
    function overShortEntries() {
        const entries = [];
        let balanced = 0;
        model.dates.forEach(date => {
            const day = model.dayMap[date];
            Object.keys(day.staff).forEach(name => {
                const s = getSlip(date, name);
                if (s === null) return;
                const v = s - day.staff[name].Cash;
                if (Math.abs(v) < 0.005) balanced++;
                else entries.push({ date, name, v });
            });
        });
        entries.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.name < b.name ? -1 : 1));
        return { entries, balanced };
    }

    function mdy(iso) {
        const p = iso.split('-');
        return p.length === 3 ? (Number(p[1]) + '/' + Number(p[2]) + '/' + p[0]) : iso;
    }
    function signed(v) { return (v >= 0 ? '+' : '-') + '$' + Math.abs(v).toFixed(2); }

    // On-screen over/short log with a "Copy for QuickBooks" button. Rebuilt
    // whenever slips change, so it stays current while you type.
    function renderOverShortLog() {
        const el = document.getElementById('overShortLog');
        if (!el || !model) return;
        const { entries, balanced } = overShortEntries();

        if (!entries.length && !balanced) {
            el.innerHTML = '<div class="os-log"><h3>Cash over/short log</h3>' +
                '<div class="hint">Enter slip amounts on the volunteer cards above to build a log you can paste into QuickBooks.</div></div>';
            return;
        }

        let inner = '<div class="os-log"><h3>Cash over/short log</h3>';
        if (entries.length) {
            const total = entries.reduce((a, e) => a + e.v, 0);
            const rows = entries.map(e => {
                const cls = e.v > 0 ? 'over' : 'short';
                return '<tr><td class="date">' + escapeHtml(mdy(e.date)) + '</td>' +
                    '<td>' + escapeHtml(e.name) + '</td>' +
                    '<td class="amt ' + cls + '">' + signed(e.v) + (e.v > 0 ? ' over' : ' short') + '</td></tr>';
            }).join('');
            inner += '<table><tbody>' + rows + '</tbody>' +
                '<tfoot><tr><td colspan="2">Net cash over/short</td>' +
                '<td class="amt">' + signed(total) + '</td></tr></tfoot></table>' +
                '<div class="toolbar"><button type="button" class="btn-secondary" id="copyOverShortBtn">Copy for QuickBooks</button></div>';
        } else {
            inner += '<div class="hint">No variances — every entered slip balances with Square.</div>';
        }
        if (balanced) inner += '<div class="balanced-note">✓ ' + balanced + ' slip' + (balanced === 1 ? '' : 's') +
            ' balanced exactly.</div>';
        inner += '</div>';
        el.innerHTML = inner;

        const btn = document.getElementById('copyOverShortBtn');
        if (btn) btn.addEventListener('click', copyOverShort);
    }

    function copyOverShort() {
        const { entries } = overShortEntries();
        if (!entries.length) return;
        const total = entries.reduce((a, e) => a + e.v, 0);
        const range = model.dates.length
            ? prettyDate(model.dates[0]) + ' – ' + prettyDate(model.dates[model.dates.length - 1]) : '';
        const lines = ['Cash over/short — ' + range];
        entries.forEach(e => lines.push(mdy(e.date) + '  ' + e.name + '  ' + signed(e.v) + (e.v > 0 ? ' (over)' : ' (short)')));
        lines.push('Net: ' + signed(total));
        const text = lines.join('\n');
        navigator.clipboard.writeText(text).then(
            () => { const b = document.getElementById('copyOverShortBtn'); const o = b.textContent; b.textContent = 'Copied!'; setTimeout(() => b.textContent = o, 1500); },
            () => showStatus('error', 'Could not copy to clipboard.')
        );
    }

    /* ------------------- undated / unnamed slip finder ----------------- */

    // Unreconciled shifts (no slip yet), sorted by how close their expected
    // cash is to the amount on a slip you're trying to place.
    function finderMatches(amount) {
        const cand = [];
        model.dates.forEach(date => {
            const day = model.dayMap[date];
            Object.keys(day.staff).forEach(name => {
                if (getSlip(date, name) !== null) return; // already reconciled
                const exp = day.staff[name].Cash;
                cand.push({ date, name, exp, diff: Math.abs(exp - amount) });
            });
        });
        cand.sort((a, b) => a.diff - b.diff || (a.date < b.date ? -1 : 1));
        return cand;
    }

    function renderSlipFinder() {
        const el = document.getElementById('slipFinder');
        if (!el || !model) return;
        el.innerHTML =
            '<div class="finder"><h3>Find an undated slip</h3>' +
            '<p class="finder-hint">Have a slip with no date or name? Enter its cash amount to see which not-yet-reconciled shifts it most likely belongs to. Click one to open that day and enter it.</p>' +
            '<div class="slip-inrow finder-in"><span>$</span>' +
                '<input type="number" step="0.01" inputmode="decimal" id="finderInput" placeholder="0.00"></div>' +
            '<div id="finderResults"></div></div>';
        const inp = document.getElementById('finderInput');
        if (inp) inp.addEventListener('input', updateFinder);
    }

    function updateFinder() {
        const inp = document.getElementById('finderInput');
        const res = document.getElementById('finderResults');
        if (!inp || !res) return;
        const v = inp.value.trim();
        const amt = parseFloat(v);
        if (v === '' || isNaN(amt)) { res.innerHTML = ''; return; }

        const cand = finderMatches(amt).slice(0, 6);
        if (!cand.length) {
            res.innerHTML = '<div class="finder-none">Every shift already has a slip entered — nothing left to match.</div>';
            return;
        }
        res.innerHTML = cand.map(c => {
            const exact = c.diff < 0.005;
            const tag = exact
                ? '<span class="fc-tag exact">exact match</span>'
                : '<span class="fc-tag near">off by ' + fmt(c.diff) + '</span>';
            return '<button type="button" class="finder-cand" data-date="' + c.date + '" data-staff="' + escapeHtml(c.name) + '">' +
                '<span><span class="fc-name">' + escapeHtml(c.name) + '</span>' +
                    '<span class="fc-date">' + escapeHtml(prettyDate(c.date)) + '</span></span>' +
                '<span class="fc-right"><span class="fc-exp">' + fmt(c.exp) + '</span>' + tag + '</span>' +
            '</button>';
        }).join('');
        res.querySelectorAll('.finder-cand').forEach(btn => {
            btn.addEventListener('click', () => {
                const date = btn.dataset.date, name = btn.dataset.staff;
                openDate = date;
                renderDayView();
                const target = [...document.querySelectorAll('.slip-input')]
                    .find(i => i.dataset.date === date && i.dataset.staff === name);
                if (target) { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); target.focus(); }
            });
        });
    }

    function dayDetailHtml(date) {
        const day = model.dayMap[date];
        const staffNames = Object.keys(day.staff).sort();

        const tt = day.totals;
        const totLine = '<div class="day-tot-line">' +
            '<span>Cash: <b>' + fmt(tt.Cash) + '</b></span>' +
            (tt['Credit Card'] ? '<span>Credit card: <b>' + fmt(tt['Credit Card']) + '</b></span>' : '') +
            (tt.Venmo ? '<span>Venmo: <b>' + fmt(tt.Venmo) + '</b></span>' : '') +
            (tt['Gift Card'] ? '<span>Gift card: <b>' + fmt(tt['Gift Card']) + '</b></span>' : '') +
            (tt.Other ? '<span>Other: <b>' + fmt(tt.Other) + '</b></span>' : '') +
            '<span>Total: <b>' + fmt(tt.total) + '</b></span>' +
            '</div>';

        const dayVar = '<div class="day-variance" data-date="' + date + '"></div>';
        const cards = staffNames.map(name => staffCardHtml(date, name, day.staff[name])).join('');
        return totLine + dayVar + '<div class="staff-grid">' + cards + '</div>';
    }

    function staffCardHtml(date, name, agg) {
        const neg = agg.Cash < 0;
        const other = tenderLine(agg);
        const otherRows = other.length
            ? '<div class="section-lab">Other payments</div>' +
              other.map(([k, v]) => '<div class="r"><span class="k">' + escapeHtml(k) + '</span><span class="v">' + fmt(v) + '</span></div>').join('')
            : '';

        const catRows = CATEGORY_ORDER.filter(c => agg.cats[c])
            .map(c => '<div class="r"><span class="k">' + escapeHtml(c) + '</span><span class="v">' + fmt(agg.cats[c]) + '</span></div>')
            .join('');
        const catBlock = catRows ? '<div class="section-lab">Sales by category</div>' + catRows : '';

        // Slip reconciliation: expected cash (Square) vs actual cash counted (slip).
        const slip = getSlip(date, name);
        const slipBlock =
            '<div class="slip-recon">' +
                '<label>Slip / actual cash counted</label>' +
                '<div class="slip-inrow"><span>$</span>' +
                    '<input type="number" class="slip-input" step="0.01" inputmode="decimal" placeholder="0.00"' +
                        ' data-date="' + date + '" data-staff="' + escapeHtml(name) + '"' +
                        ' data-expected="' + agg.Cash.toFixed(2) + '"' +
                        (slip !== null ? ' value="' + slip + '"' : '') + '></div>' +
                '<div class="variance" data-date="' + date + '" data-staff="' + escapeHtml(name) + '"' +
                    ' data-expected="' + agg.Cash.toFixed(2) + '"></div>' +
            '</div>';

        return '<div class="staff-card">' +
            '<div class="sname">' + escapeHtml(name) + '</div>' +
            '<div class="cash-owed' + (neg ? ' negative' : '') + '">' +
                '<div class="lab">' + (neg ? 'Cash owed to drawer · Square' : 'Expected cash · Square') + '</div>' +
                '<div class="val">' + fmt(agg.Cash) + '</div>' +
            '</div>' +
            slipBlock +
            '<div class="mini-rows">' + otherRows + catBlock + '</div>' +
            '<div class="txn-count">' + agg.count + ' transaction' + (agg.count === 1 ? '' : 's') + '</div>' +
        '</div>';
    }

    // "By volunteer" view: each volunteer's totals across the whole period,
    // with a per-day cash breakdown underneath.
    function renderStaffView() {
        const view = document.getElementById('staffView');
        const byStaff = {}; // name -> { agg, days: {date->cash} }
        model.dates.forEach(date => {
            const day = model.dayMap[date];
            Object.keys(day.staff).forEach(name => {
                const a = day.staff[name];
                if (!byStaff[name]) byStaff[name] = { agg: { Cash: 0, 'Credit Card': 0, Venmo: 0, 'Gift Card': 0, Other: 0, total: 0, count: 0, cats: {} }, days: {} };
                const s = byStaff[name].agg;
                ['Cash', 'Credit Card', 'Venmo', 'Gift Card', 'Other', 'total', 'count'].forEach(k => s[k] += a[k]);
                CATEGORY_ORDER.forEach(c => { if (a.cats[c]) s.cats[c] = (s.cats[c] || 0) + a.cats[c]; });
                byStaff[name].days[date] = a.Cash;
            });
        });

        const names = Object.keys(byStaff).sort();
        if (!names.length) { view.innerHTML = '<p class="empty-hint">No volunteers found.</p>'; return; }

        const cards = names.map(name => {
            const agg = byStaff[name].agg;
            const dayRows = Object.keys(byStaff[name].days).sort()
                .map(d => '<div class="r"><span class="k">' + escapeHtml(prettyDate(d)) + '</span><span class="v">' + fmt(byStaff[name].days[d]) + '</span></div>')
                .join('');
            const other = tenderLine(agg);
            const otherRows = other.length
                ? '<div class="section-lab">Other payments</div>' +
                  other.map(([k, v]) => '<div class="r"><span class="k">' + escapeHtml(k) + '</span><span class="v">' + fmt(v) + '</span></div>').join('')
                : '';
            const neg = agg.Cash < 0;
            return '<div class="staff-card">' +
                '<div class="sname">' + escapeHtml(name) + '</div>' +
                '<div class="cash-owed' + (neg ? ' negative' : '') + '">' +
                    '<div class="lab">Total cash · period</div>' +
                    '<div class="val">' + fmt(agg.Cash) + '</div>' +
                '</div>' +
                '<div class="mini-rows">' +
                    '<div class="section-lab">Cash by day</div>' + dayRows +
                    otherRows +
                '</div>' +
                '<div class="txn-count">' + agg.count + ' transaction' + (agg.count === 1 ? '' : 's') + '</div>' +
            '</div>';
        }).join('');

        view.innerHTML = '<div class="staff-grid">' + cards + '</div>';
    }

    /* ------------------------------ wire-up ---------------------------- */

    /* ----------------------------- PDF report -------------------------- */

    let logoBytesCache = null;

    async function downloadPdf() {
        if (typeof PDFLib === 'undefined') {
            showStatus('error', 'The PDF library did not load — reload the page and try again.');
            return;
        }
        if (!model) return;
        const btn = document.getElementById('pdfBtn');
        const orig = btn.textContent;
        btn.disabled = true; btn.textContent = 'Building…';
        try { await buildPdf(); }
        catch (e) { console.error(e); showStatus('error', 'Sorry, the PDF could not be generated: ' + (e.message || e)); }
        finally { btn.disabled = false; btn.textContent = orig; }
    }

    async function buildPdf() {
        const { PDFDocument, StandardFonts, rgb } = PDFLib;
        const doc = await PDFDocument.create();
        const font = await doc.embedFont(StandardFonts.Helvetica);
        const bold = await doc.embedFont(StandardFonts.HelveticaBold);

        let logo = null;
        try {
            if (!logoBytesCache) {
                const r = await fetch('logo.png');
                if (r.ok) logoBytesCache = await r.arrayBuffer();
            }
            if (logoBytesCache) logo = await doc.embedPng(logoBytesCache);
        } catch (e) { console.warn('Logo not embedded:', e); }

        const PW = 612, PH = 792, margin = 40;
        const contentW = PW - margin * 2;
        const ink = rgb(0.15, 0.15, 0.15), muted = rgb(0.5, 0.5, 0.5), lineC = rgb(0.8, 0.8, 0.8);
        const green = rgb(0.18, 0.49, 0.2), amber = rgb(0.70, 0.42, 0.0), blue = rgb(0.12, 0.40, 0.75);

        let page, y;
        const addPage = () => { page = doc.addPage([PW, PH]); y = PH - margin; };
        const ensure = space => { if (y - space < margin) addPage(); };
        const text = (s, x, yy, size, fnt, color) => page.drawText(String(s), { x, y: yy, size, font: fnt || font, color: color || ink });
        const right = (s, xR, yy, size, fnt, color) => { const w = (fnt || font).widthOfTextAtSize(String(s), size); text(s, xR - w, yy, size, fnt, color); };
        const rule = (yy, color, th) => page.drawLine({ start: { x: margin, y: yy }, end: { x: PW - margin, y: yy }, thickness: th || 0.75, color: color || lineC });
        const heading = t => { ensure(44); text(t.toUpperCase(), margin, y, 11, bold, muted); y -= 6; rule(y, lineC, 0.5); y -= 18; };

        addPage();

        // Header: logo + title + period + generated date.
        const logoH = 42;
        let logoW = 0;
        if (logo) { const d = logo.scale(logoH / logo.height); logoW = d.width; page.drawImage(logo, { x: margin, y: y - logoH, width: d.width, height: logoH }); }
        const tx = margin + (logo ? logoW + 24 : 0);
        text('Sales Reconciliation Report', tx, y - 16, 18, bold);
        const range = model.dates.length ? prettyDate(model.dates[0]) + ' – ' + prettyDate(model.dates[model.dates.length - 1]) : '';
        text(range, tx, y - 32, 10, font, muted);
        text('Generated ' + prettyDate(new Date().toISOString().slice(0, 10)) +
             ' · ' + model.dates.length + ' days · ' + state.txns.length + ' transactions', tx, y - 45, 9, font, muted);
        y -= logoH + 16;
        rule(y); y -= 26;

        // Summary stat row.
        const os = periodOverShort();
        const stats = [
            { label: 'Gross sales', value: fmt(model.grossSales) },
            { label: 'Discounts', value: fmt(model.discounts), color: amber },
            { label: 'Net sales', value: fmt(model.grandTotal), color: green },
            { label: 'Square fees', value: fmt(model.fees), color: amber },
        ];
        if (os.n) stats.push({ label: 'Cash over/short', value: fmt(os.total), color: amber });
        const colW = contentW / stats.length;
        stats.forEach((it, i) => {
            const x = margin + i * colW;
            text(it.label.toUpperCase(), x, y, 7, bold, muted);
            text(it.value, x, y - 16, 13, bold, it.color || ink);
        });
        y -= 46;

        // Sales by Category & Payment matrix.
        heading('Sales by Category & Payment (net sales)');
        const tenders = model.tenders;
        const labelW = 150;
        const numW = (contentW - labelW) / (tenders.length + 1);
        const colR = i => margin + labelW + (i + 1) * numW - 4; // right edge of numeric col i
        text('Category', margin, y, 8, bold, muted);
        tenders.forEach((t, i) => right(t, colR(i), y, 8, bold, muted));
        right('Total', colR(tenders.length), y, 8, bold, muted);
        y -= 5; rule(y, lineC, 0.5); y -= 15;
        model.categories.forEach(cat => {
            ensure(16);
            text(cat, margin, y, 9, font);
            tenders.forEach((t, i) => right(fmt(model.matrix[cat][t] || 0), colR(i), y, 9, font));
            right(fmt(model.catTotals[cat]), colR(tenders.length), y, 9, bold);
            y -= 16;
        });
        y -= 2; rule(y, rgb(0.4, 0.4, 0.4), 1); y -= 15;
        text('Total', margin, y, 9, bold);
        tenders.forEach((t, i) => right(fmt(model.categories.reduce((a, c) => a + (model.matrix[c][t] || 0), 0)), colR(i), y, 9, bold));
        right(fmt(model.grandTotal), colR(tenders.length), y, 9, bold, green);
        y -= 26;

        // Insights: bar tables.
        const barTable = (title, rows, maxVal, barColor, ranked) => {
            heading(title);
            const valR = PW - margin;
            rows.forEach((r, i) => {
                ensure(24);
                // Name and meta on one line (e.g. "Lauren Gillihan  ·  27 txns over 3 days").
                const name = (ranked ? (i + 1) + '.  ' : '') + r.label;
                text(name, margin, y, 9, bold);
                if (r.sub) {
                    const nameW = bold.widthOfTextAtSize(name, 9);
                    text('  ·  ' + r.sub, margin + nameW, y, 8, font, muted);
                }
                right(r.value, valR, y, 9, bold);
                // Bar spans the full width on the line below.
                const w = Math.max(2, (r.val / maxVal) * contentW);
                page.drawRectangle({ x: margin, y: y - 9, width: w, height: 5, color: barColor });
                y -= 23;
            });
            y -= 8;
        };

        const vmax = Math.max(1, ...model.staffTotals.map(s => s.total));
        barTable('Total sales by volunteer', model.staffTotals.map(s => ({
            label: s.name, value: fmt(s.total),
            sub: s.count + ' txn' + (s.count === 1 ? '' : 's') + ' over ' + s.days + ' day' + (s.days === 1 ? '' : 's'),
            val: s.total,
        })), vmax, green, true);

        const smax = Math.max(1, ...model.shiftStats.map(s => s.net));
        barTable('Sales by shift', model.shiftStats.map(s => ({
            label: s.label, value: fmt(s.net), sub: s.count + ' txns', val: s.net,
        })), smax, blue, false);

        const wd = model.weekdayStats.slice().sort((a, b) => b.avg - a.avg);
        const wmax = Math.max(1, ...wd.map(a => a.avg));
        barTable('Sales by day of week (avg per open day)', wd.map(a => ({
            label: a.name, value: fmt(a.avg) + '/day',
            sub: fmt(a.net) + ' over ' + a.openDays + ' day' + (a.openDays === 1 ? '' : 's'), val: a.avg,
        })), wmax, blue, false);

        // Footer on every page.
        const pages = doc.getPages();
        pages.forEach((p, i) => {
            p.drawText('Friends of the La Mesa Library · Sales Reconciliation · page ' + (i + 1) + ' of ' + pages.length,
                { x: margin, y: 24, size: 7.5, font, color: muted });
        });

        const bytes = await doc.save();
        const fname = 'sales-report_' + model.dates[0] + '_to_' + model.dates[model.dates.length - 1] + '.pdf';
        const blob = new Blob([bytes], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = fname; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    }

    function init() {
        loadSlips();
        const dropZone = document.getElementById('dropZone');
        const fileInput = document.getElementById('fileInput');

        dropZone.addEventListener('click', () => fileInput.click());
        dropZone.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
        });
        ['dragover', 'dragenter'].forEach(ev =>
            dropZone.addEventListener(ev, e => { e.preventDefault(); dropZone.classList.add('drag-over'); }));
        ['dragleave', 'dragend'].forEach(ev =>
            dropZone.addEventListener(ev, () => dropZone.classList.remove('drag-over')));
        dropZone.addEventListener('drop', e => {
            e.preventDefault();
            dropZone.classList.remove('drag-over');
            if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
        });
        fileInput.addEventListener('change', () => {
            if (fileInput.files.length) handleFiles(fileInput.files);
            fileInput.value = '';
        });

        document.getElementById('copyMatrixBtn').addEventListener('click', copyMatrix);
        document.getElementById('pdfBtn').addEventListener('click', downloadPdf);
        document.getElementById('clearBtn').addEventListener('click', () => {
            if (confirm('Clear the loaded Square reports and saved data from this browser?')) clearAll();
        });

        const segDay = document.getElementById('segDay');
        const segStaff = document.getElementById('segStaff');
        segDay.addEventListener('click', () => {
            segDay.classList.add('active'); segStaff.classList.remove('active');
            document.getElementById('dayView').classList.remove('hidden');
            document.getElementById('staffView').classList.add('hidden');
        });
        segStaff.addEventListener('click', () => {
            segStaff.classList.add('active'); segDay.classList.remove('active');
            document.getElementById('staffView').classList.remove('hidden');
            document.getElementById('dayView').classList.add('hidden');
        });

        // Restore any previously loaded reports from a prior visit.
        if (restore()) {
            updateChips();
            document.getElementById('dataToolbar').classList.remove('hidden');
            if (state.items && state.txns) {
                try { render(); }
                catch (e) { showStatus('error', 'Saved data could not be reconciled: ' + e.message); console.error(e); }
            } else {
                const need = !state.items ? 'the Items report' : 'the Transactions report';
                showStatus('info', 'Restored saved data. Still need ' + need + ' to reconcile.');
            }
        }
    }

    document.addEventListener('DOMContentLoaded', init);
})();
