// Square Member Sync
//
// Builds a Square customer import file from the JoinIt "All Memberships Report".
// JoinIt is the source of truth for every field. The Square customer export is
// used only to look up each member's existing Square Customer ID, so the import
// updates existing customers instead of creating duplicates.

// ---------------------------------------------------------------------------
// CSV helpers
// ---------------------------------------------------------------------------

// Parse CSV text into an array of rows. Handles quoted fields that contain
// commas, escaped quotes, and line breaks (Square's Memo/address fields can).
function parseCSV(text) {
    text = text.replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
        const char = text[i];

        if (inQuotes) {
            if (char === '"') {
                if (text[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    inQuotes = false;
                }
            } else {
                field += char;
            }
        } else if (char === '"') {
            inQuotes = true;
        } else if (char === ',') {
            row.push(field);
            field = '';
        } else if (char === '\n' || char === '\r') {
            if (char === '\r' && text[i + 1] === '\n') i++;
            row.push(field);
            rows.push(row);
            row = [];
            field = '';
        } else {
            field += char;
        }
    }

    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }

    // Drop blank lines
    return rows.filter(r => r.some(v => v.trim() !== ''));
}

// Convert parsed rows into objects keyed by the header row
function rowsToObjects(headers, rows) {
    return rows.map(values => {
        const obj = {};
        headers.forEach((h, i) => {
            obj[h] = (values[i] || '').trim();
        });
        return obj;
    });
}

// Escape a value for CSV output (quote if it contains comma, quote, or newline)
function escapeCSV(value) {
    const str = value == null ? '' : String(value);
    if (/[",\r\n]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

// ---------------------------------------------------------------------------
// Report parsing
// ---------------------------------------------------------------------------

// Work out which report a CSV is from its header row
function detectReportKind(text) {
    const rows = parseCSV(text);
    if (rows.length === 0) return null;
    const headers = rows[0].map(h => h.trim().toLowerCase());
    if (headers.includes('square customer id')) return 'square';
    if (headers.includes('membership_type_id') && headers.includes('_id')) return 'joinit';
    return null;
}

function parseJoinitReport(text) {
    const rows = parseCSV(text);
    const headers = rows[0].map(h => h.trim().toLowerCase());
    let dataRows = rows.slice(1);
    // JoinIt exports include a second row describing each column
    if (dataRows.length && /associated with/i.test(dataRows[0].join(' '))) {
        dataRows = dataRows.slice(1);
    }
    return rowsToObjects(headers, dataRows);
}

function parseSquareExport(text) {
    const rows = parseCSV(text);
    const headers = rows[0].map(h => h.trim());
    return rowsToObjects(headers, rows.slice(1))
        .filter(r => r['Square Customer ID']);
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const normEmail = e => (e || '').trim().toLowerCase();
const normPhone = p => {
    const digits = (p || '').replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : '';
};
const normName = (first, last) =>
    `${first || ''} ${last || ''}`
        .toLowerCase()
        .replace(/[^a-z0-9& ]/g, '')
        .replace(/\s+/g, ' ')
        .trim();

// Match strength, highest first. A pair that fits none of these isn't a match.
const MATCH = {
    REFERENCE: { score: 6, label: 'Reference ID' },
    EMAIL_NAME: { score: 5, label: 'Email + name' },
    PHONE_NAME: { score: 4, label: 'Phone + name' },
    EMAIL_ONLY: { score: 3, label: 'Email (name differs)' },
    NAME_ONLY: { score: 2, label: 'Name only' }
};

function classifyPair(member, customer) {
    if (member.refId && member.refId === customer.refId) return MATCH.REFERENCE;

    const emailMatch = member.email && member.email === customer.email;
    const nameMatch = member.name && member.name === customer.name;
    const phoneMatch = member.phone && member.phone === customer.phone;

    if (emailMatch && nameMatch) return MATCH.EMAIL_NAME;
    if (phoneMatch && nameMatch) return MATCH.PHONE_NAME;
    if (emailMatch) return MATCH.EMAIL_ONLY;
    // Same name is only trusted when the emails don't contradict each other
    if (nameMatch && (!member.email || !customer.email)) return MATCH.NAME_ONLY;
    return null;
}

function addToIndex(index, key, value) {
    if (!key) return;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(value);
}

// Pair each JoinIt member with at most one Square customer, and vice versa.
// The strongest matches are assigned first. Ties go to the Square customer
// with the most transactions, so purchase history stays on the kept record.
function matchMembers(joinitRows, squareRows) {
    const members = joinitRows.map((row, i) => ({
        i,
        row,
        refId: row._id || '',
        email: normEmail(row.email),
        phone: normPhone(row.phone),
        name: normName(row.first_name, row.last_name)
    }));

    const customers = squareRows.map((row, i) => ({
        i,
        row,
        id: row['Square Customer ID'],
        refId: row['Reference ID'] || '',
        email: normEmail(row['Email Address']),
        phone: normPhone(row['Phone Number']),
        name: normName(row['First Name'], row['Last Name']),
        txCount: parseInt(row['Transaction Count'], 10) || 0
    }));

    const byRef = new Map(), byEmail = new Map(), byPhone = new Map(), byName = new Map();
    customers.forEach(c => {
        addToIndex(byRef, c.refId, c);
        addToIndex(byEmail, c.email, c);
        addToIndex(byPhone, c.phone, c);
        addToIndex(byName, c.name, c);
    });

    const pairs = [];
    members.forEach(m => {
        const candidates = new Set([
            ...(byRef.get(m.refId) || []),
            ...(byEmail.get(m.email) || []),
            ...(byPhone.get(m.phone) || []),
            ...(byName.get(m.name) || [])
        ]);
        candidates.forEach(c => {
            const match = classifyPair(m, c);
            if (match) pairs.push({ m, c, match });
        });
    });

    pairs.sort((a, b) =>
        b.match.score - a.match.score ||
        b.c.txCount - a.c.txCount ||
        a.c.i - b.c.i ||
        a.m.i - b.m.i
    );

    const memberMatch = new Map();   // member index -> { c, match }
    const claimed = new Set();       // square customer ids already used
    pairs.forEach(p => {
        if (memberMatch.has(p.m.i) || claimed.has(p.c.id)) return;
        memberMatch.set(p.m.i, { c: p.c, match: p.match });
        claimed.add(p.c.id);
    });

    // Square customers that look like a member but lost out to a stronger
    // record: these are duplicates to merge in Square.
    const duplicates = [];
    const seenDup = new Set();
    pairs.forEach(p => {
        if (claimed.has(p.c.id) || seenDup.has(p.c.id)) return;
        const kept = memberMatch.get(p.m.i);
        if (!kept) return;
        seenDup.add(p.c.id);
        duplicates.push({ member: p.m, dup: p.c, kept: kept.c });
    });

    return { members, customers, memberMatch, duplicates };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const TEMPLATE_COLUMNS = [
    'Square Customer ID',
    'Reference ID',
    'First Name',
    'Last Name',
    'Company Name',
    'Email Address',
    'Phone Number',
    'Street Address 1',
    'Street Address 2',
    'City',
    'State',
    'Postal Code',
    'Birthday',
    'Email Subscription Status',
    'Member Status',
    'Membership Expiration',
    'Membership Type'
];

// JoinIt can list one person more than once (e.g. a lapsed membership plus a
// renewed one). Square needs one row per person, so keep their best
// membership: Active first, then the latest expiration, then the latest join.
function dedupeMembers(joinitRows) {
    const groups = new Map();
    joinitRows.forEach(row => {
        const key = normEmail(row.email) || `name:${normName(row.first_name, row.last_name)}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    });

    const rank = r => [
        (r.status || '').toLowerCase() === 'active' ? 1 : 0,
        r.expiration_date || r.rebilling_date || '',
        r.joined_date || ''
    ];
    const compare = (a, b) => {
        const ra = rank(a), rb = rank(b);
        for (let k = 0; k < ra.length; k++) {
            if (ra[k] > rb[k]) return -1;
            if (ra[k] < rb[k]) return 1;
        }
        return 0;
    };

    const rows = [];
    const combined = [];
    groups.forEach(group => {
        const sorted = group.slice().sort(compare);
        rows.push(sorted[0]);
        if (sorted.length > 1) combined.push({ kept: sorted[0], dropped: sorted.slice(1) });
    });
    return { rows, combined };
}

function buildImport(joinitRows, squareRows) {
    const deduped = dedupeMembers(joinitRows);
    const result = matchMembers(deduped.rows, squareRows);
    result.combined = deduped.combined;

    const output = result.members.map(m => {
        const r = m.row;
        const matched = result.memberMatch.get(m.i);
        // Square only recognizes Active or Expired; anything else (e.g. Cancelled) -> Expired
        const memberStatus = (r.status || '').toLowerCase() === 'active' ? 'Active' : 'Expired';
        return {
            lastName: r.last_name || '',
            firstName: r.first_name || '',
            values: [
                matched ? matched.c.id : '',              // Square Customer ID
                r._id || '',                              // Reference ID (JoinIt membership ID)
                r.first_name || '',
                r.last_name || '',
                r.company || '',
                r.email || '',
                r.phone || '',
                r.street || '',
                '',                                       // Street Address 2
                r.city || '',
                r.region || '',
                r.zip || '',
                r.birthday || '',
                '',                                       // Email Subscription Status
                memberStatus,
                r.expiration_date || r.rebilling_date || '',
                r.membership_type || ''
            ]
        };
    });

    output.sort((a, b) =>
        a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName));

    const content = [
        TEMPLATE_COLUMNS.join(','),
        ...output.map(o => o.values.map(escapeCSV).join(','))
    ].join('\n');

    const dateStr = new Date().toISOString().split('T')[0];
    return {
        ...result,
        content,
        fileName: `Square Member Import - ${dateStr}.csv`
    };
}

// Export the matching logic for testing under Node
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { parseCSV, parseJoinitReport, parseSquareExport, detectReportKind, buildImport };
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------

if (typeof document !== 'undefined') {
    const zones = {
        joinit: document.getElementById('joinitZone'),
        square: document.getElementById('squareZone')
    };
    const fileLabels = {
        joinit: document.getElementById('joinitFile'),
        square: document.getElementById('squareFile')
    };
    const fileInput = document.getElementById('fileInput');
    const generateBtn = document.getElementById('generateBtn');
    const downloadAgainBtn = document.getElementById('downloadAgainBtn');
    const statusMessage = document.getElementById('statusMessage');
    const resultsEl = document.getElementById('results');
    const statsEl = document.getElementById('stats');
    const reviewEl = document.getElementById('reviewSections');

    const loaded = { joinit: null, square: null };
    let lastResult = null;
    let pickingFor = null;

    const escapeHTML = s => String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function showStatus(message, isError = false) {
        statusMessage.textContent = message;
        statusMessage.className = `status-message show ${isError ? 'error' : 'success'}`;
    }

    function clearStatus() {
        statusMessage.className = 'status-message';
    }

    function refreshZones() {
        ['joinit', 'square'].forEach(kind => {
            const data = loaded[kind];
            zones[kind].classList.remove('error');
            zones[kind].classList.toggle('loaded', !!data);
            fileLabels[kind].textContent = data
                ? `✓ ${data.fileName} (${data.rows.length} ${kind === 'joinit' ? 'memberships' : 'customers'})`
                : '';
        });
        generateBtn.disabled = !(loaded.joinit && loaded.square);
    }

    function downloadFile(content, fileName) {
        const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        link.style.visibility = 'hidden';
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        URL.revokeObjectURL(url);
    }

    // Read a dropped file and slot it into the right step based on its headers,
    // whichever zone it was dropped on.
    function handleFile(file, droppedOn) {
        if (!file.name.toLowerCase().endsWith('.csv')) {
            showStatus('Please choose a CSV file.', true);
            return;
        }

        const reader = new FileReader();
        reader.onload = e => {
            const text = e.target.result;
            const kind = detectReportKind(text);
            if (!kind) {
                if (droppedOn) {
                    zones[droppedOn].classList.add('error');
                    fileLabels[droppedOn].textContent = `✗ ${file.name} isn't a JoinIt All Memberships Report or a Square customer export`;
                }
                showStatus(`Couldn't recognize ${file.name}. Use the JoinIt All Memberships Report and the Square customer export.`, true);
                return;
            }
            try {
                const rows = kind === 'joinit' ? parseJoinitReport(text) : parseSquareExport(text);
                loaded[kind] = { fileName: file.name, rows };
                lastResult = null;
                resultsEl.classList.remove('show');
                clearStatus();
                refreshZones();
            } catch (err) {
                console.error(err);
                showStatus(`Error reading ${file.name}: ${err.message}`, true);
            }
        };
        reader.onerror = () => showStatus(`Error reading ${file.name}.`, true);
        reader.readAsText(file);
    }

    function table(headers, rows) {
        if (rows.length === 0) return '<div class="section-note">None.</div>';
        return `<div class="table-wrap"><table>
            <thead><tr>${headers.map(h => `<th>${escapeHTML(h)}</th>`).join('')}</tr></thead>
            <tbody>${rows.map(r => `<tr>${r.map(cell =>
                typeof cell === 'object' && cell
                    ? `<td class="${cell.cls || ''}">${escapeHTML(cell.text)}</td>`
                    : `<td>${escapeHTML(cell)}</td>`
            ).join('')}</tr>`).join('')}</tbody>
        </table></div>`;
    }

    function section(title, count, note, body, open = false) {
        return `<details${open && count ? ' open' : ''}>
            <summary>${escapeHTML(title)} (${count})</summary>
            <div class="section-note">${note}</div>
            ${body}
        </details>`;
    }

    const memberName = r => `${r.first_name || ''} ${r.last_name || ''}`.trim();
    const customerName = r => `${r['First Name'] || ''} ${r['Last Name'] || ''}`.trim();
    const mono = text => ({ text, cls: 'mono' });

    function renderResults(result) {
        const { members, memberMatch, duplicates, combined } = result;
        const matchedCount = memberMatch.size;
        const newMembers = members.filter(m => !memberMatch.has(m.i));
        const emailOnly = members.filter(m => {
            const mm = memberMatch.get(m.i);
            return mm && mm.match.label === 'Email (name differs)';
        });
        const nameOnly = members.filter(m => {
            const mm = memberMatch.get(m.i);
            return mm && mm.match.label === 'Name only';
        });

        const methodCounts = {};
        memberMatch.forEach(({ match }) => {
            methodCounts[match.label] = (methodCounts[match.label] || 0) + 1;
        });

        statsEl.innerHTML = [
            { value: members.length, label: 'JoinIt members' },
            { value: matchedCount, label: 'Matched to Square' },
            { value: newMembers.length, label: 'New in Square', warn: newMembers.length > 0 },
            { value: duplicates.length, label: 'Square duplicates', warn: duplicates.length > 0 }
        ].map(s => `<div class="stat${s.warn ? ' warn' : ''}">
            <div class="stat-value">${s.value}</div>
            <div class="stat-label">${s.label}</div>
        </div>`).join('');

        const methodRows = Object.entries(methodCounts)
            .sort((a, b) => b[1] - a[1])
            .map(([label, count]) => [label, count]);

        reviewEl.innerHTML = [
            section(
                'New customers',
                newMembers.length,
                'No matching Square customer was found, so Square will create a new customer for each of these. ' +
                'If one of them is already in Square under a different email and name, update that customer in ' +
                'Square or JoinIt so they match, then run this again.',
                table(['Name', 'Email', 'Phone', 'Status'],
                    newMembers.map(m => [memberName(m.row), m.row.email, m.row.phone, m.row.status])),
                true
            ),
            section(
                'Square duplicates to merge',
                duplicates.length,
                'These Square customers also look like a JoinIt member, but another Square record was used for ' +
                'the import. They won\'t be updated. Merge each one into the kept record in Square ' +
                '(Customers &rarr; select both &rarr; Merge).',
                table(['Member', 'Duplicate ID', 'Dup. source', 'Dup. txns', 'Kept ID', 'Kept txns'],
                    duplicates.map(d => [
                        memberName(d.member.row),
                        mono(d.dup.id),
                        d.dup.row['Creation Source'],
                        d.dup.txCount,
                        mono(d.kept.id),
                        d.kept.txCount
                    ])),
                true
            ),
            section(
                'Multiple JoinIt memberships combined',
                combined.length,
                'These people have more than one JoinIt membership under the same email (or the same name, ' +
                'when there\'s no email). Only the kept membership goes to Square: Active first, then the latest expiration.',
                table(['Name', 'Email', 'Kept', 'Not imported'],
                    combined.map(g => [
                        memberName(g.kept),
                        g.kept.email,
                        `${g.kept.status} until ${g.kept.expiration_date || g.kept.rebilling_date || '?'}`,
                        g.dropped.map(d =>
                            `${memberName(d)}: ${d.status} until ${d.expiration_date || d.rebilling_date || '?'}`
                        ).join('; ')
                    ]))
            ),
            section(
                'Matched by email, but the name differs',
                emailOnly.length,
                'The email matches but the name doesn\'t. Square will take the JoinIt name, so check these ' +
                '(for example, a couple who share an email).',
                table(['JoinIt name', 'Square name', 'Email', 'Square ID'],
                    emailOnly.map(m => {
                        const c = memberMatch.get(m.i).c;
                        return [memberName(m.row), customerName(c.row), m.row.email, mono(c.id)];
                    }))
            ),
            section(
                'Matched by name only',
                nameOnly.length,
                'Matched by name because one side has no email. These are usually right.',
                table(['Name', 'JoinIt email', 'Square email', 'Square ID'],
                    nameOnly.map(m => {
                        const c = memberMatch.get(m.i).c;
                        return [memberName(m.row), m.row.email, c.row['Email Address'], mono(c.id)];
                    }))
            ),
            section(
                'How members were matched',
                matchedCount,
                'Reference ID is the JoinIt membership ID. This import writes it to Square, so future runs can match on it exactly.',
                table(['Method', 'Members'], methodRows)
            )
        ].join('');

        resultsEl.classList.add('show');
    }

    generateBtn.addEventListener('click', () => {
        if (!(loaded.joinit && loaded.square)) return;
        try {
            lastResult = buildImport(loaded.joinit.rows, loaded.square.rows);
            downloadFile(lastResult.content, lastResult.fileName);
            renderResults(lastResult);
            showStatus(`Created ${lastResult.fileName}. Review the sections below before you import it into Square.`);
        } catch (err) {
            console.error(err);
            showStatus(`Error building import: ${err.message}`, true);
        }
    });

    downloadAgainBtn.addEventListener('click', () => {
        if (lastResult) downloadFile(lastResult.content, lastResult.fileName);
    });

    Object.entries(zones).forEach(([kind, zone]) => {
        zone.addEventListener('click', () => {
            pickingFor = kind;
            fileInput.click();
        });
        zone.addEventListener('dragover', e => {
            e.preventDefault();
            zone.classList.add('drag-over');
        });
        zone.addEventListener('dragleave', e => {
            e.preventDefault();
            zone.classList.remove('drag-over');
        });
        zone.addEventListener('drop', e => {
            e.preventDefault();
            zone.classList.remove('drag-over');
            Array.from(e.dataTransfer.files).forEach(f => handleFile(f, kind));
        });
    });

    fileInput.addEventListener('change', e => {
        Array.from(e.target.files).forEach(f => handleFile(f, pickingFor));
        fileInput.value = '';
    });

    // Prevent the browser from opening files dropped outside a zone
    window.addEventListener('dragover', e => e.preventDefault());
    window.addEventListener('drop', e => e.preventDefault());
}
