/* Online & Digital Payments reconciliation
 * Friends of the La Mesa Library
 *
 * Reads Stripe, PayPal, and Venmo reports in the browser and produces, per
 * processor: totals by category, fees, transfers to checking, and a
 * holding-account reconciliation (gross - fees - transfers = what should be
 * left in the processor, ideally $0). Also rolls everything up across
 * processors for a single QuickBooks entry.
 *
 * Categorization per processor: Stripe is auto-categorized from its
 * Description; PayPal uses PayPal's own donation flag (Record Type
 * "Other Payments" / subtype "Donation") and treats every other payment as a
 * book sale; Venmo isn't auto-categorized (defaults to Book Sales). Any
 * transaction can be overridden per row, and the overrides are saved to
 * localStorage. Nothing leaves the browser.
 */
(function () {
    'use strict';

    const CATS = ['Book Sales', 'Memberships', 'Donations', 'Merchandise', 'Uncategorized'];

    /* ------------------------------ helpers ---------------------------- */

    function csvRows(text) {
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        const rows = []; let row = [], field = '', q = false;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (q) {
                if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
                else field += c;
            } else if (c === '"') q = true;
            else if (c === ',') { row.push(field); field = ''; }
            else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
            else if (c !== '\r') field += c;
        }
        if (field.length || row.length) { row.push(field); rows.push(row); }
        return rows;
    }
    function toObjects(rows) {
        if (!rows.length) return [];
        const h = rows[0].map(s => s.trim());
        const out = [];
        for (let i = 1; i < rows.length; i++) {
            const r = rows[i];
            if (r.length === 1 && r[0].trim() === '') continue;
            const o = {}; for (let j = 0; j < h.length; j++) o[h[j]] = (r[j] || '').trim();
            out.push(o);
        }
        return out;
    }
    function money(s) {
        if (s == null) return 0;
        const n = parseFloat(String(s).replace(/[$,+\s]/g, ''));
        return isNaN(n) ? 0 : n;
    }
    function fmt(n) {
        const neg = n < 0;
        const s = '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        return neg ? '-' + s : s;
    }
    function prettyDate(iso) {
        const p = (iso || '').split('-');
        if (p.length !== 3) return iso || '';
        const d = new Date(+p[0], +p[1] - 1, +p[2]);
        return isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    }
    function escapeHtml(s) {
        return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function venmoDate(s) {
        const p = (s || '').split('/');
        if (p.length !== 3) return '';
        return p[2] + '-' + ('0' + p[0]).slice(-2) + '-' + ('0' + p[1]).slice(-2);
    }
    function cleanId(s) { return String(s || '').replace(/"/g, '').trim(); }
    // Split "Name (email@x.com)" into { name, email }; tolerate a bare email or bare name.
    function splitContact(s) {
        s = (s || '').trim();
        const m = s.match(/^(.*?)\s*\(([^)]*@[^)]*)\)\s*$/);
        if (m) return { name: m[1].trim(), email: m[2].trim() };
        if (/^[^\s@]+@[^\s@]+$/.test(s)) return { name: '', email: s };
        return { name: s, email: '' };
    }

    /* ------------------------- category guessing ----------------------- */

    function guess(text) {
        const t = (text || '').toLowerCase();
        if (/donat/.test(t)) return 'Donations';
        if (/member|individual|family|household|subscription|senior|student|patron/.test(t)) return 'Memberships';
        if (/book|puzzle|dvd|\bcd\b|media|magazine|vinyl/.test(t)) return 'Book Sales';
        if (/merch|tote|mug|shirt|holiday/.test(t)) return 'Merchandise';
        return 'Uncategorized';
    }

    /* ---------------------------- detection ---------------------------- */

    const PROC_LABEL = { stripe: 'Stripe', paypal: 'PayPal', venmo: 'Venmo' };

    // PayPal's activity / statement download (Date, Time, Description, Gross, Fee, Net ...),
    // as opposed to the balance reconciliation report.
    function isPayPalActivity(headers) {
        return !!headers && ['Transaction ID', 'From Email Address', 'Gross', 'Fee', 'Net'].every(h => headers.indexOf(h) !== -1);
    }

    function detect(raw, headers) {
        if (/BALANCE_RECONCILIATION_REPORT/.test(raw) || (headers && headers.indexOf('Merchant Account ID') !== -1)) return 'paypal';
        if (isPayPalActivity(headers)) return 'paypal';
        // Stripe's unified payments export only includes "PaymentIntent ID" when that
        // column is selected, so also accept its other distinctive columns.
        if (headers && (headers.indexOf('PaymentIntent ID') !== -1 ||
            (headers.indexOf('Created date (UTC)') !== -1 && headers.indexOf('Amount Refunded') !== -1))) return 'stripe';
        if (headers && headers.indexOf('Amount (net)') !== -1 && headers.indexOf('Amount (fee)') !== -1) return 'venmo';
        return null;
    }

    /* ----------------------------- parsers ----------------------------- */

    function parseStripe(raw) {
        const out = [];
        toObjects(csvRows(raw)).forEach(r => {
            if ((r['Status'] || '') !== 'Paid') return; // skip failed / pending
            const gross = money(r['Amount']) - money(r['Amount Refunded']);
            if (gross <= 0) return;
            const fee = money(r['Fee']);
            const c = splitContact(r['Customer Description'] || r['Customer Email'] || '');
            out.push({
                proc: 'stripe', id: r['id'] || r['PaymentIntent ID'], date: (r['Created date (UTC)'] || '').slice(0, 10),
                name: c.name, email: c.email || r['Customer Email'] || '', note: r['Description'] || '',
                kind: 'revenue', gross, fee, net: gross - fee, guess: guess(r['Description']),
            });
        });
        return out;
    }

    function parsePayPalActivity(rows) {
        const out = [];
        toObjects(rows).forEach(r => {
            const desc = r['Description'] || '', id = r['Transaction ID'], date = venmoDate(r['Date']);
            const gross = money(r['Gross']);
            if (/withdrawal/i.test(desc)) { out.push({ proc: 'paypal', id, date, kind: 'transfer', amount: gross }); return; }
            if (gross <= 0) return; // refunds / adjustments handled as needed later
            const fee = Math.abs(money(r['Fee']));
            out.push({
                proc: 'paypal', id, date, name: r['Name'] || '', email: r['From Email Address'] || '', note: desc,
                kind: 'revenue', gross, fee, net: gross - fee, guess: /donation/i.test(desc) ? 'Donations' : 'Book Sales',
            });
        });
        return out;
    }

    function parsePayPal(raw) {
        const rows = csvRows(raw);
        if (rows.length && isPayPalActivity(rows[0].map(s => s.trim()))) return parsePayPalActivity(rows);
        let hdr = null;
        for (const r of rows) if (r[0] === 'RD' && r[1] === 'Merchant Account ID') { hdr = r; break; }
        if (!hdr) return [];
        const idx = {}; hdr.forEach((h, i) => idx[h] = i);
        const g = (r, name) => r[idx[name]];
        const out = [];
        rows.forEach(r => {
            if (r[0] !== 'RD' || r === hdr) return;
            const recType = g(r, 'Record Type');
            if (!recType) return;
            const date = (g(r, 'Created At') || '').slice(0, 10);
            const gross = money(g(r, 'Gross Transaction Amount'));
            const id = g(r, 'Record ID');
            if (recType === 'Withdraw Money') { out.push({ proc: 'paypal', id, date, kind: 'transfer', amount: gross }); return; }
            if (gross <= 0) return; // refunds / adjustments handled as needed later
            const sub = g(r, 'Record Subtype'), memo = g(r, 'MEMO'), desc = g(r, 'Description');
            const fee = Math.abs(money(g(r, 'Total Net Fees')));
            // PayPal flags donations itself: "Other Payments" / subtype "Donation".
            // Everything else is a regular payment (book sale). No memo-guessing.
            const isDonation = /donation/i.test(sub) || /donation/i.test(recType);
            out.push({
                proc: 'paypal', id, date, name: g(r, 'Customer Name') || '', note: memo || desc || sub || '',
                kind: 'revenue', gross, fee, net: gross - fee, guess: isDonation ? 'Donations' : 'Book Sales',
            });
        });
        return out;
    }

    function parseVenmo(raw) {
        const out = [];
        toObjects(csvRows(raw)).forEach(r => {
            const type = r['Type'], status = r['Status'];
            if (type === 'Payment' && status === 'Complete') {
                const net = money(r['Amount (net)']), fee = money(r['Amount (fee)']);
                out.push({
                    proc: 'venmo', id: cleanId(r['Transaction ID']), date: venmoDate(r['Date']),
                    name: r['From'] || '', note: r['Note'] || '', kind: 'revenue',
                    // Venmo notes are freeform and unreliable, so no auto-categorization:
                    // default to Book Sales and let the user flip the rare donation by hand.
                    gross: net + fee, fee, net, guess: 'Book Sales', // gross = net + fee (the "total" column is unreliable)
                });
            } else if (/transfer/i.test(type || '')) {
                out.push({ proc: 'venmo', id: cleanId(r['Transaction ID']), date: venmoDate(r['Date']), kind: 'transfer', amount: -Math.abs(money(r['Amount (total)'])) });
            }
        });
        return out;
    }

    const PARSERS = { stripe: parseStripe, paypal: parsePayPal, venmo: parseVenmo };

    /* ------------------------------ state ------------------------------ */

    const state = {
        files: { stripe: [], paypal: [], venmo: [] }, // each: { name, raw }
        cats: {},   // "proc|id" -> category override
    };
    let model = null;

    const LS_KEY = 'folml.online.v1';
    const CATS_KEY = 'folml.online.cats.v1';

    function persist() {
        try {
            const slim = {};
            Object.keys(state.files).forEach(p => slim[p] = state.files[p].map(f => ({ name: f.name, raw: f.raw })));
            localStorage.setItem(LS_KEY, JSON.stringify(slim));
        } catch (e) { console.warn('online persist failed', e); }
    }
    function persistCats() {
        try { localStorage.setItem(CATS_KEY, JSON.stringify(state.cats)); } catch (e) { /* ignore */ }
    }
    function restore() {
        try {
            const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
            if (saved) Object.keys(state.files).forEach(p => { (saved[p] || []).forEach(f => { if (f && f.raw) state.files[p].push({ name: f.name, raw: f.raw }); }); });
        } catch (e) { /* ignore */ }
        try { state.cats = JSON.parse(localStorage.getItem(CATS_KEY) || '{}') || {}; } catch (e) { state.cats = {}; }
        return hasFiles();
    }
    function hasFiles() { return state.files.stripe.length || state.files.paypal.length || state.files.venmo.length; }

    function clearAll() {
        try { localStorage.removeItem(LS_KEY); localStorage.removeItem(CATS_KEY); } catch (e) { /* ignore */ }
        state.files = { stripe: [], paypal: [], venmo: [] };
        state.cats = {};
        model = null;
        updateChips();
        document.getElementById('onMetaLine').classList.add('hidden');
        document.getElementById('onDataToolbar').classList.add('hidden');
        document.getElementById('onRollupCard').classList.add('hidden');
        document.getElementById('onDonationsCard').classList.add('hidden');
        document.getElementById('onProcessors').innerHTML = '';
        clearStatus();
    }

    function addFile(proc, name, raw) {
        const list = state.files[proc];
        const i = list.findIndex(f => f.name === name);
        if (i >= 0) list[i] = { name, raw }; else list.push({ name, raw });
    }

    /* ------------------------------ compute ---------------------------- */

    function catOf(rec) { return state.cats[rec.proc + '|' + rec.id] || rec.guess; }

    function computeProc(proc) {
        const recs = [];
        state.files[proc].forEach(f => { PARSERS[proc](f.raw).forEach(r => recs.push(r)); });
        // de-dup by id (same file re-dropped or overlapping months)
        const seen = new Set();
        const unique = [];
        recs.forEach(r => { const k = (r.id || '') + '|' + r.kind + '|' + r.date + '|' + (r.gross || r.amount || ''); if (seen.has(k)) return; seen.add(k); unique.push(r); });

        const rev = unique.filter(r => r.kind === 'revenue');
        const tr = unique.filter(r => r.kind === 'transfer');
        const gross = rev.reduce((a, r) => a + r.gross, 0);
        const fees = rev.reduce((a, r) => a + r.fee, 0);
        const transfers = tr.reduce((a, r) => a + Math.abs(r.amount), 0);
        const holding = gross - fees - transfers;
        const catTotals = {}; CATS.forEach(c => catTotals[c] = 0);
        rev.forEach(r => { catTotals[catOf(r)] += r.gross; });
        const dates = unique.map(r => r.date).filter(Boolean).sort();
        return { proc, rev, tr, gross, fees, net: gross - fees, transfers, holding, catTotals, dates, count: rev.length };
    }

    function reconcile() {
        const procs = {};
        ['stripe', 'paypal', 'venmo'].forEach(p => { if (state.files[p].length) procs[p] = computeProc(p); });
        // roll-up by category across processors
        const rollup = {}; CATS.forEach(c => rollup[c] = 0);
        let fees = 0, gross = 0;
        Object.values(procs).forEach(pc => { CATS.forEach(c => rollup[c] += pc.catTotals[c]); fees += pc.fees; gross += pc.gross; });
        const dates = [].concat(...Object.values(procs).map(p => p.dates)).filter(Boolean).sort();
        let uncategorized = rollup['Uncategorized'];
        return { procs, rollup, fees, gross, dates, uncategorized };
    }

    /* ------------------------------ render ----------------------------- */

    function render() {
        model = reconcile();
        const active = Object.keys(model.procs);
        if (!active.length) { clearAll(); return; }
        renderMeta();
        renderRollup();
        renderDonations();
        renderProcessors();
        document.getElementById('onRollupCard').classList.remove('hidden');
    }

    /* --- donations: surfaced separately so each can be recorded by hand --- */

    function donationRows() {
        const out = [];
        Object.keys(model.procs).forEach(p => {
            model.procs[p].rev.forEach(r => { if (catOf(r) === 'Donations') out.push(r); });
        });
        out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        return out;
    }

    function renderDonations() {
        const card = document.getElementById('onDonationsCard');
        const host = document.getElementById('onDonations');
        const btn = document.getElementById('onCopyDonationsBtn');
        const rows = donationRows();
        card.classList.remove('hidden');
        if (!rows.length) {
            btn.classList.add('hidden');
            host.innerHTML = '<div class="don-empty">No donations yet. Stripe and PayPal donations show up here automatically; mark any Venmo (or other) payment as a Donation below to add it.</div>';
            return;
        }
        btn.classList.remove('hidden');
        const total = rows.reduce((a, r) => a + r.gross, 0);
        const items = rows.map(r => {
            const name = r.name
                ? '<span class="don-name">' + escapeHtml(r.name) + '</span>'
                : '<span class="don-anon">no name on record</span>';
            const email = r.email
                ? ' · <span class="don-email"><a href="mailto:' + escapeHtml(r.email) + '">' + escapeHtml(r.email) + '</a></span>'
                : '';
            const meta = prettyDate(r.date) + ' · ' + PROC_LABEL[r.proc] + (r.note ? ' · ' + escapeHtml(r.note) : '');
            return '<div class="don-row">' +
                '<div class="don-amt">' + fmt(r.gross) + '</div>' +
                '<div class="don-who">' + name + email + '<div class="don-meta">' + meta + '</div></div>' +
                '</div>';
        }).join('');
        host.innerHTML = '<div class="don-list">' + items + '</div>' +
            '<div class="note" style="margin-top:12px;">' + rows.length + ' donation' + (rows.length === 1 ? '' : 's') +
            ' totaling <strong>' + fmt(total) + '</strong>.</div>';
    }

    function copyDonations() {
        const rows = donationRows();
        const clean = s => String(s || '').replace(/[\t\n\r]/g, ' ');
        const lines = [['Date', 'Processor', 'Name', 'Email', 'Amount', 'Note']];
        rows.forEach(r => lines.push([prettyDate(r.date), PROC_LABEL[r.proc], clean(r.name), clean(r.email), r.gross.toFixed(2), clean(r.note)]));
        const tsv = lines.map(r => r.join('\t')).join('\n');
        navigator.clipboard.writeText(tsv).then(() => { const b = document.getElementById('onCopyDonationsBtn'); const o = b.textContent; b.textContent = 'Copied!'; setTimeout(() => b.textContent = o, 1500); });
    }

    function renderMeta() {
        const el = document.getElementById('onMetaLine');
        el.classList.remove('hidden');
        const names = Object.keys(model.procs).map(p => PROC_LABEL[p]).join(', ');
        const range = model.dates.length ? prettyDate(model.dates[0]) + ' – ' + prettyDate(model.dates[model.dates.length - 1]) : '—';
        el.innerHTML = '<strong>Processors:</strong> ' + escapeHtml(names) +
            ' &nbsp;·&nbsp; <strong>Period:</strong> ' + escapeHtml(range) +
            ' &nbsp;·&nbsp; gross received <strong>' + fmt(model.gross) + '</strong>' +
            ' &nbsp;·&nbsp; fees <strong>' + fmt(-model.fees) + '</strong>';
    }

    function renderRollup() {
        const procKeys = Object.keys(model.procs);
        const head = '<thead><tr><th>Category</th>' +
            procKeys.map(p => '<th>' + PROC_LABEL[p] + '</th>').join('') + '<th>Total</th></tr></thead>';
        const cats = CATS.filter(c => procKeys.some(p => model.procs[p].catTotals[c] !== 0));
        const body = cats.map(c => {
            const tds = procKeys.map(p => { const v = model.procs[p].catTotals[c]; return '<td class="num' + (v === 0 ? ' zero' : '') + '">' + fmt(v) + '</td>'; }).join('');
            const tot = procKeys.reduce((a, p) => a + model.procs[p].catTotals[c], 0);
            const cls = c === 'Uncategorized' ? ' style="color:#b26a00"' : '';
            return '<tr' + cls + '><td>' + c + '</td>' + tds + '<td class="num total-col">' + fmt(tot) + '</td></tr>';
        }).join('');
        const grossRow = '<tr><td>Gross received</td>' +
            procKeys.map(p => '<td class="num">' + fmt(model.procs[p].gross) + '</td>').join('') +
            '<td class="num">' + fmt(model.gross) + '</td></tr>';
        const feeRow = '<tr><td>Processing fees</td>' +
            procKeys.map(p => '<td class="num">' + fmt(-model.procs[p].fees) + '</td>').join('') +
            '<td class="num">' + fmt(-model.fees) + '</td></tr>';
        const foot = '<tfoot>' + grossRow + feeRow + '</tfoot>';
        document.getElementById('onRollupTable').innerHTML = head + '<tbody>' + body + '</tbody>' + foot;

        let note = 'Category rows show gross revenue to record in QuickBooks. Fees are charged to each processor’s holding account.';
        if (model.uncategorized > 0.005) note += '<br><span style="color:#b26a00;">' + fmt(model.uncategorized) +
            ' is still uncategorized — set the category on those transactions below so your book-sale and donation totals are complete.</span>';
        document.getElementById('onRollupNote').innerHTML = note;
    }

    function statTile(label, value, sub, cls) {
        return '<div class="stat-tile' + (cls ? ' ' + cls : '') + '">' +
            '<div class="stat-lab">' + escapeHtml(label) + '</div>' +
            '<div class="stat-val">' + escapeHtml(value) + '</div>' +
            (sub ? '<div class="stat-sub">' + escapeHtml(sub) + '</div>' : '') + '</div>';
    }

    function renderProcessors() {
        const host = document.getElementById('onProcessors');
        host.innerHTML = Object.keys(model.procs).map(procCard).join('');
        // wire category selects
        host.querySelectorAll('.cat-select').forEach(sel => {
            sel.addEventListener('change', () => {
                const key = sel.dataset.key;
                if (sel.value === sel.dataset.guess) delete state.cats[key];
                else state.cats[key] = sel.value;
                persistCats();
                render(); // recompute totals + roll-up
            });
        });
        host.querySelectorAll('.txn-toggle').forEach(btn => {
            btn.addEventListener('click', () => {
                const t = document.getElementById(btn.dataset.target);
                const hidden = t.classList.toggle('hidden');
                btn.textContent = (hidden ? 'Show all ' : 'Hide ') + btn.dataset.count + ' transactions ' + (hidden ? '▸' : '▾');
            });
        });
    }

    function procCard(proc) {
        const pc = model.procs[proc];
        const range = pc.dates.length ? prettyDate(pc.dates[0]) + ' – ' + prettyDate(pc.dates[pc.dates.length - 1]) : '';
        const settles = Math.abs(pc.holding) < 0.005;
        const holdHtml = settles
            ? '<span class="recon-ok">settles to $0.00 ✓</span>'
            : '<span class="recon-off">' + fmt(pc.holding) + ' still in ' + PROC_LABEL[proc] + ' (not yet transferred)</span>';

        const strip = '<div class="stat-strip">' +
            statTile('Gross received', fmt(pc.gross)) +
            statTile('Processing fees', fmt(-pc.fees), 'charged to holding', 'neg') +
            statTile('Net', fmt(pc.net)) +
            statTile('Transfers to checking', fmt(-pc.transfers)) +
            statTile('Holding balance', fmt(pc.holding), settles ? 'reconciled' : 'awaiting transfer', settles ? '' : 'neg') +
            '</div>';

        const recon = '<div class="note" style="margin-top:4px;">Holding check: ' +
            'gross ' + fmt(pc.gross) + ' − fees ' + fmt(pc.fees) + ' − transfers ' + fmt(pc.transfers) +
            ' = ' + holdHtml + '</div>';

        // transaction table with category selects
        const rows = pc.rev.slice().sort((a, b) => (a.date < b.date ? -1 : 1)).map(r => {
            const key = r.proc + '|' + r.id;
            const cur = catOf(r);
            const opts = CATS.map(c => '<option value="' + c + '"' + (c === cur ? ' selected' : '') + '>' + c + '</option>').join('');
            const uncat = cur === 'Uncategorized' ? ' uncat' : '';
            const fromCell = (r.name ? '<div>' + escapeHtml(r.name) + '</div>' : (r.email ? '' : '—')) +
                (r.email ? '<div class="email">' + escapeHtml(r.email) + '</div>' : '');
            return '<tr><td class="date">' + escapeHtml(prettyDate(r.date)) + '</td>' +
                '<td class="from">' + fromCell + '</td>' +
                '<td style="color:#888;">' + escapeHtml(r.note || '') + '</td>' +
                '<td class="num">' + fmt(r.gross) + '</td>' +
                '<td class="num" style="color:#b26a00;">' + fmt(-r.fee) + '</td>' +
                '<td><select class="cat-select' + uncat + '" data-key="' + escapeHtml(key) + '" data-guess="' + escapeHtml(r.guess) + '">' + opts + '</select></td></tr>';
        }).join('');
        const tableId = 'txns-' + proc;
        const toggle = '<button type="button" class="txn-toggle" data-target="' + tableId + '" data-count="' + pc.rev.length + '">' +
            'Show all ' + pc.rev.length + ' transactions ▸</button>';
        const table = toggle + '<div class="table-wrap hidden" id="' + tableId + '"><table class="matrix">' +
            '<thead><tr><th>Date</th><th>From</th><th>Note</th><th>Amount</th><th>Fee</th><th>Category</th></tr></thead>' +
            '<tbody>' + rows + '</tbody></table></div>';

        const transfers = pc.tr.length
            ? '<div class="note" style="margin-top:10px;">' + pc.tr.length + ' transfer' + (pc.tr.length === 1 ? '' : 's') +
              ' to checking totaling ' + fmt(pc.transfers) + '.</div>'
            : (proc === 'stripe'
                ? '<div class="note" style="margin-top:10px;">Stripe payouts aren’t itemized in this report; the net above is what settles to checking.</div>'
                : '<div class="note" style="margin-top:10px;">No transfers to checking in this period — the net is still held in ' + PROC_LABEL[proc] + '.</div>');

        return '<div class="card">' +
            '<div class="proc-head"><span class="proc-badge ' + proc + '">' + PROC_LABEL[proc] + '</span>' +
            '<h2 style="margin:0;border:none;text-transform:none;letter-spacing:0;color:#333;font-size:15px;">' +
            pc.count + ' payment' + (pc.count === 1 ? '' : 's') + '</h2>' +
            '<span style="color:#999;font-size:13px;">' + escapeHtml(range) + '</span></div>' +
            '<div style="margin-top:16px;">' + strip + '</div>' +
            recon + transfers + '<div style="margin-top:16px;">' + table + '</div>' +
            '</div>';
    }

    /* ------------------------------ status ----------------------------- */

    function showStatus(type, msg) {
        const el = document.getElementById('onStatusMessage');
        el.className = 'status-message show ' + type; el.innerHTML = msg;
    }
    function clearStatus() {
        const el = document.getElementById('onStatusMessage'); el.className = 'status-message'; el.textContent = '';
    }

    function updateChips() {
        const el = document.getElementById('onFileStatus');
        el.innerHTML = ['stripe', 'paypal', 'venmo'].map(p => chip(p)).join('');
        el.querySelectorAll('.rm').forEach(b => b.addEventListener('click', () => removeFile(b.dataset.proc, b.dataset.name)));
    }
    function chip(proc) {
        const files = state.files[proc];
        const loaded = files.length > 0;
        const head = '<div class="role">' + PROC_LABEL[proc] +
            (loaded ? ' <span style="color:#888;font-weight:400;">· ' + files.length + ' file' + (files.length === 1 ? '' : 's') + '</span>' : '') + '</div>';
        const list = loaded
            ? '<ul class="flist">' + files.map(f => '<li><span class="fn" title="' + escapeHtml(f.name) + '">' + escapeHtml(f.name) + '</span>' +
                '<button type="button" class="rm" data-proc="' + proc + '" data-name="' + escapeHtml(f.name) + '" aria-label="Remove">&times;</button></li>').join('') + '</ul>'
            : '<div class="empty">not loaded yet</div>';
        return '<div class="file-chip ' + (loaded ? 'loaded' : 'pending') + '">' + head + list + '</div>';
    }

    function removeFile(proc, name) {
        state.files[proc] = state.files[proc].filter(f => f.name !== name);
        persist();
        if (!hasFiles()) { clearAll(); return; }
        updateChips(); render();
    }

    /* ------------------------------ loading ---------------------------- */

    function handleFiles(fileList) {
        const files = Array.from(fileList).filter(f => /\.csv$/i.test(f.name) || f.type === 'text/csv');
        if (!files.length) { showStatus('error', 'Please choose .csv files exported from Stripe, PayPal, or Venmo.'); return; }
        let pending = files.length; const problems = [];
        files.forEach(file => {
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const rows = csvRows(reader.result);
                    const headers = rows.length ? rows[0].map(s => s.trim()) : [];
                    const proc = detect(reader.result, headers);
                    if (proc) addFile(proc, file.name, reader.result);
                    else problems.push(file.name + ' — not recognized as a Stripe, PayPal, or Venmo report.');
                } catch (e) { problems.push(file.name + ' — could not be read (' + e.message + ').'); }
                if (--pending === 0) finish(problems);
            };
            reader.onerror = () => { problems.push(file.name + ' — read error.'); if (--pending === 0) finish(problems); };
            reader.readAsText(file);
        });
    }

    function finish(problems) {
        updateChips();
        if (hasFiles()) { persist(); document.getElementById('onDataToolbar').classList.remove('hidden'); }
        if (problems.length) showStatus('error', 'Some files were skipped:<ul style="margin:8px 0 0;padding-left:20px;">' + problems.map(p => '<li>' + escapeHtml(p) + '</li>').join('') + '</ul>');
        else clearStatus();
        if (hasFiles()) { try { render(); } catch (e) { showStatus('error', 'Could not reconcile: ' + e.message); console.error(e); } }
    }

    /* -------------------------------- PDF ------------------------------ */

    let logoBytes = null;
    async function downloadPdf() {
        if (typeof PDFLib === 'undefined') { showStatus('error', 'The PDF library did not load — reload the page.'); return; }
        if (!model) return;
        const btn = document.getElementById('onPdfBtn'); const orig = btn.textContent;
        btn.disabled = true; btn.textContent = 'Building…';
        try { await buildPdf(); } catch (e) { console.error(e); showStatus('error', 'PDF failed: ' + (e.message || e)); }
        finally { btn.disabled = false; btn.textContent = orig; }
    }

    async function buildPdf() {
        const { PDFDocument, StandardFonts, rgb } = PDFLib;
        const doc = await PDFDocument.create();
        const font = await doc.embedFont(StandardFonts.Helvetica);
        const bold = await doc.embedFont(StandardFonts.HelveticaBold);
        let logo = null;
        try { if (!logoBytes) { const r = await fetch('logo.png'); if (r.ok) logoBytes = await r.arrayBuffer(); } if (logoBytes) logo = await doc.embedPng(logoBytes); } catch (e) { /* ignore */ }

        const PW = 612, PH = 792, margin = 40, contentW = PW - margin * 2;
        const ink = rgb(0.15, 0.15, 0.15), muted = rgb(0.5, 0.5, 0.5), lineC = rgb(0.8, 0.8, 0.8), green = rgb(0.18, 0.49, 0.2), amber = rgb(0.70, 0.42, 0.0);
        let page, y;
        const addPage = () => { page = doc.addPage([PW, PH]); y = PH - margin; };
        const ensure = s => { if (y - s < margin) addPage(); };
        // The standard PDF fonts only cover WinAnsi: swap the minus sign for a hyphen
        // and anything else unencodable (e.g. an emoji in a payment note) for "?".
        const charset = new Set(font.getCharacterSet());
        const safe = s => Array.from(String(s).replace(/\u2212/g, '-')).map(ch => charset.has(ch.codePointAt(0)) ? ch : '?').join('');
        const text = (s, x, yy, size, f, c) => page.drawText(safe(s), { x, y: yy, size, font: f || font, color: c || ink });
        const right = (s, xR, yy, size, f, c) => { s = safe(s); const w = (f || font).widthOfTextAtSize(s, size); text(s, xR - w, yy, size, f, c); };
        const rule = (yy, c, t) => page.drawLine({ start: { x: margin, y: yy }, end: { x: PW - margin, y: yy }, thickness: t || 0.75, color: c || lineC });
        const heading = t => { ensure(40); text(t.toUpperCase(), margin, y, 11, bold, muted); y -= 6; rule(y, lineC, 0.5); y -= 16; };

        addPage();
        const logoH = 42; let logoW = 0;
        if (logo) { const d = logo.scale(logoH / logo.height); logoW = d.width; page.drawImage(logo, { x: margin, y: y - logoH, width: d.width, height: logoH }); }
        const tx = margin + (logo ? logoW + 24 : 0);
        text('Online & Digital Payments Report', tx, y - 16, 17, bold);
        const range = model.dates.length ? prettyDate(model.dates[0]) + ' – ' + prettyDate(model.dates[model.dates.length - 1]) : '';
        text(range, tx, y - 32, 10, font, muted);
        text('Generated ' + prettyDate(new Date().toISOString().slice(0, 10)), tx, y - 45, 9, font, muted);
        y -= logoH + 16; rule(y); y -= 26;

        // Roll-up table
        heading('Online totals (gross revenue by category)');
        const procKeys = Object.keys(model.procs);
        const labelW = 150, numW = (contentW - labelW) / (procKeys.length + 1);
        const colR = i => margin + labelW + (i + 1) * numW - 4;
        text('Category', margin, y, 8, bold, muted);
        procKeys.forEach((p, i) => right(PROC_LABEL[p], colR(i), y, 8, bold, muted));
        right('Total', colR(procKeys.length), y, 8, bold, muted);
        y -= 5; rule(y, lineC, 0.5); y -= 15;
        CATS.filter(c => procKeys.some(p => model.procs[p].catTotals[c] !== 0)).forEach(c => {
            ensure(16);
            text(c, margin, y, 9, font, c === 'Uncategorized' ? amber : ink);
            procKeys.forEach((p, i) => right(fmt(model.procs[p].catTotals[c]), colR(i), y, 9, font));
            right(fmt(procKeys.reduce((a, p) => a + model.procs[p].catTotals[c], 0)), colR(procKeys.length), y, 9, bold);
            y -= 16;
        });
        y -= 2; rule(y, rgb(0.4, 0.4, 0.4), 1); y -= 15;
        text('Gross received', margin, y, 9, bold);
        procKeys.forEach((p, i) => right(fmt(model.procs[p].gross), colR(i), y, 9, bold));
        right(fmt(model.gross), colR(procKeys.length), y, 9, bold, green);
        y -= 15;
        text('Processing fees', margin, y, 9, bold);
        procKeys.forEach((p, i) => right(fmt(-model.procs[p].fees), colR(i), y, 9, bold, amber));
        right(fmt(-model.fees), colR(procKeys.length), y, 9, bold, amber);
        y -= 28;

        // Per-processor holding reconciliation
        heading('Holding-account reconciliation');
        procKeys.forEach(p => {
            const pc = model.procs[p];
            ensure(30);
            text(PROC_LABEL[p], margin, y, 11, bold);
            const settles = Math.abs(pc.holding) < 0.005;
            right(settles ? 'settles to $0.00' : fmt(pc.holding) + ' held', PW - margin, y, 10, bold, settles ? green : amber);
            y -= 14;
            text('gross ' + fmt(pc.gross) + '  −  fees ' + fmt(pc.fees) + '  −  transfers ' + fmt(pc.transfers), margin, y, 9, font, muted);
            y -= 22;
        });

        const pages = doc.getPages();
        pages.forEach((p, i) => p.drawText('Friends of the La Mesa Library · Online & Digital Payments · page ' + (i + 1) + ' of ' + pages.length, { x: margin, y: 24, size: 7.5, font, color: muted }));

        const bytes = await doc.save();
        const fname = 'online-payments_' + (model.dates[0] || '') + '_to_' + (model.dates[model.dates.length - 1] || '') + '.pdf';
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
        a.download = fname; document.body.appendChild(a); a.click(); a.remove();
    }

    /* ------------------------------ copy ------------------------------- */

    function copyRollup() {
        const procKeys = Object.keys(model.procs);
        const rows = [['Category', ...procKeys.map(p => PROC_LABEL[p]), 'Total']];
        CATS.filter(c => procKeys.some(p => model.procs[p].catTotals[c] !== 0)).forEach(c =>
            rows.push([c, ...procKeys.map(p => model.procs[p].catTotals[c].toFixed(2)), procKeys.reduce((a, p) => a + model.procs[p].catTotals[c], 0).toFixed(2)]));
        rows.push(['Gross received', ...procKeys.map(p => model.procs[p].gross.toFixed(2)), model.gross.toFixed(2)]);
        rows.push(['Processing fees', ...procKeys.map(p => (-model.procs[p].fees).toFixed(2)), (-model.fees).toFixed(2)]);
        const tsv = rows.map(r => r.join('\t')).join('\n');
        navigator.clipboard.writeText(tsv).then(() => { const b = document.getElementById('onCopyBtn'); const o = b.textContent; b.textContent = 'Copied!'; setTimeout(() => b.textContent = o, 1500); });
    }

    /* ------------------------------ init ------------------------------- */

    function wireDrop() {
        const dz = document.getElementById('onDropZone'), fi = document.getElementById('onFileInput');
        dz.addEventListener('click', () => fi.click());
        dz.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
        ['dragover', 'dragenter'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag-over'); }));
        ['dragleave', 'dragend'].forEach(ev => dz.addEventListener(ev, () => dz.classList.remove('drag-over')));
        dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('drag-over'); if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files); });
        fi.addEventListener('change', () => { if (fi.files.length) handleFiles(fi.files); fi.value = ''; });
    }

    function wireTabs() {
        const tS = document.getElementById('tabSquare'), tO = document.getElementById('tabOnline');
        const pS = document.getElementById('panel-square'), pO = document.getElementById('panel-online');
        tS.addEventListener('click', () => { tS.classList.add('active'); tO.classList.remove('active'); pS.classList.remove('hidden'); pO.classList.add('hidden'); });
        tO.addEventListener('click', () => { tO.classList.add('active'); tS.classList.remove('active'); pO.classList.remove('hidden'); pS.classList.add('hidden'); });
    }

    // Venmo statements are per month: link last month (the one usually being
    // reconciled) and the current month.
    function venmoLinks() {
        const now = new Date();
        const link = d => '<a href="https://account.venmo.com/statement?accountType=business&amp;month=' + (d.getMonth() + 1) +
            '&amp;profileId=3922864432482186645&amp;year=' + d.getFullYear() + '" target="_blank" rel="noopener">Venmo ' +
            d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) + '</a>';
        document.getElementById('onVenmoLinks').innerHTML =
            link(new Date(now.getFullYear(), now.getMonth() - 1, 1)) + link(new Date(now.getFullYear(), now.getMonth(), 1));
    }

    function init() {
        wireTabs();
        venmoLinks();
        wireDrop();
        document.getElementById('onClearBtn').addEventListener('click', () => { if (confirm('Clear the loaded online reports and saved categories from this browser?')) clearAll(); });
        document.getElementById('onCopyBtn').addEventListener('click', copyRollup);
        document.getElementById('onCopyDonationsBtn').addEventListener('click', copyDonations);
        document.getElementById('onPdfBtn').addEventListener('click', downloadPdf);
        if (restore()) {
            updateChips();
            document.getElementById('onDataToolbar').classList.remove('hidden');
            try { render(); } catch (e) { console.error(e); }
        } else {
            updateChips();
        }
    }

    document.addEventListener('DOMContentLoaded', init);
})();
