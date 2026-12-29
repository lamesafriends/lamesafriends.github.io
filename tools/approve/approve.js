// Reimbursement Approvals — a lightweight, two-signature approval tool.
//
// What it does: lists reimbursement PDFs in a Google Drive "pending" folder,
// previews them in the browser, and lets two different authorized officers each
// burn a signature stamp into page 1 of the PDF and save it back to the same
// Drive file. A request is "Approved for Payment" after BOTH have signed.
// Once at least one officer has signed, the payment (check number or Zelle,
// plus the date paid) can be recorded; it is stamped beside the approvals and
// the file is renamed with the paid suffix.
//
// 100% client-side. Google Identity Services for auth, pdf-lib for stamping,
// and the Drive REST API (via fetch) for listing, downloading, and updating.
//
// Trust model (read this): the domain check below is a convenience, not a
// security boundary. Real enforcement comes from (1) an INTERNAL OAuth consent
// screen, so only @lamesalibrary.org accounts can authenticate at all, and
// (2) who the pending folder is shared with in Drive. The "two different
// signers" rule is enforced here but is permanently backed by the burned-in
// stamps and Drive's revision history (each save is a new revision under the
// signer's own account). See SETUP.md.

// ============================================================
//  CONFIG — fill in CLIENT_ID and PENDING_FOLDER_ID (see SETUP.md)
// ============================================================
const CONFIG = {
    // Google Cloud OAuth 2.0 Web Client ID.
    CLIENT_ID: '209839069549-10q198nue6h75g1bmcki4u1199qilv7n.apps.googleusercontent.com',

    // The Drive folder ID of 01_Pending/ (the part of the folder URL after /folders/).
    PENDING_FOLDER_ID: '1MvfScIezMxHt04PVPw8qEMoVS8-B4_ap',

    // Only accounts on this Workspace domain may approve. We don't list
    // individual approvers, so officer turnover needs no code change.
    ALLOWED_DOMAIN: 'lamesalibrary.org',

    // Signatures required before a request is fully approved.
    APPROVALS_REQUIRED: 2,

    // Appended to the filename (before .pdf) once fully approved.
    APPROVED_SUFFIX: '_APPROVED',

    // Replaces APPROVED_SUFFIX (or is appended) once the payment is recorded.
    PAID_SUFFIX: '_PAID',

    // Approvals needed before a payment can be recorded. Deliberately lower
    // than APPROVALS_REQUIRED: a second signature is not required to pay.
    APPROVALS_BEFORE_PAYMENT: 1,

    // Where the stamps land on page 1. corner: 'top-right' | 'top-left' |
    // 'bottom-right' | 'bottom-left'. Each signature draws its own box.
    // stack: 'horizontal' splits the page width into thirds: two approval
    // boxes, then the payment box. 'vertical' stacks boxW-wide boxes
    // above/below each other (toward the page interior).
    // boxW is used for the vertical stack and for files whose approvals were
    // stamped before the payment box existed (see stampLayout).
    STAMP: { corner: 'bottom-left', stack: 'horizontal', margin: 20, boxW: 240, boxH: 84, gap: 14 },
};

// Payment methods offered in the "Record payment" dialog.
const PAYMENT_METHODS = { check: 'Check', zelle: 'Zelle' };

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const SCOPES = [
    DRIVE_SCOPE,
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');

// ============================================================
//  Library availability guards
// ============================================================
const pdfLibReady = typeof PDFLib !== 'undefined';
const { PDFDocument, StandardFonts, rgb, degrees } = pdfLibReady ? PDFLib : {};

// ============================================================
//  State
// ============================================================
let accessToken = null;
let tokenExpiresAt = 0;        // epoch ms when the access token should be treated as expired
let currentUser = null;        // { email, name }
let forceConsent = false;      // force the full consent screen on the next sign-in (to (re)grant Drive)
let pendingAfterToken = null;   // callback to run when a re-minted token arrives (instead of enterApp)
let scopeReacquireTried = false;// true once we've silently re-minted the token for this load attempt
let tokenClient = null;
let files = [];                // listing from Drive
let selected = null;           // currently selected file object
let currentBlobUrl = null;     // active preview blob URL (revoke on switch)

// ============================================================
//  DOM
// ============================================================
const el = (id) => document.getElementById(id);
const landing = el('landing');
const app = el('app');
const signinBtn = el('signinBtn');
const deniedMsg = el('deniedMsg');
const userNameEl = el('userName');
const userEmailEl = el('userEmail');
const roleBadge = el('roleBadge');
const refreshBtn = el('refreshBtn');
const signoutBtn = el('signoutBtn');
const fileListEl = el('fileList');
const queueCount = el('queueCount');
const approvalNote = el('approvalNote');
const approveBtn = el('approveBtn');
const payBtn = el('payBtn');
const payDialog = el('payDialog');
const payForm = el('payForm');
const payFileName = el('payFileName');
const payCheckField = el('payCheckField');
const payCheckNumber = el('payCheckNumber');
const payZelleField = el('payZelleField');
const payZelleRef = el('payZelleRef');
const payDate = el('payDate');
const inlineStatus = el('inlineStatus');
const viewer = el('viewer');

// ============================================================
//  Startup
// ============================================================
if (!pdfLibReady) {
    showDenied('The PDF library (pdf-lib) could not be loaded. Check your connection and reload the page.');
    signinBtn.disabled = true;
}

if (CONFIG.CLIENT_ID.startsWith('YOUR_') || CONFIG.PENDING_FOLDER_ID.startsWith('YOUR_')) {
    showDenied('This tool is not configured yet. Set CLIENT_ID and PENDING_FOLDER_ID in approve.js (see SETUP.md).');
    signinBtn.disabled = true;
}

signinBtn.addEventListener('click', beginSignIn);
refreshBtn.addEventListener('click', () => loadQueue());
signoutBtn.addEventListener('click', signOut);
approveBtn.addEventListener('click', onApprove);
payBtn.addEventListener('click', openPayDialog);
payForm.addEventListener('change', syncPayMethodFields);
payDialog.addEventListener('close', onPayDialogClose);

// Resume a prior session after a page refresh without re-signing in, using the
// stored token if it's still valid. If not, the sign-in button takes over.
if (!signinBtn.disabled) restoreSession();

// ============================================================
//  Auth (Google Identity Services — OAuth token flow)
// ============================================================
function ensureTokenClient() {
    if (tokenClient) return;
    if (typeof google === 'undefined' || !google.accounts?.oauth2) {
        showDenied('Google Sign-In failed to load. Reload the page and try again.');
        return;
    }
    tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: CONFIG.CLIENT_ID,
        scope: SCOPES,
        callback: onToken,
        error_callback: onTokenError,
    });
}

function beginSignIn() {
    clearDenied();
    scopeReacquireTried = false;
    ensureTokenClient();
    if (!tokenClient) return;
    // Normally prompt:'' — Google shows consent for a first-time grant and
    // skips it for a returning user. We only force the full consent screen when
    // a Drive call told us the scope was missing; that forced screen is the
    // all-or-nothing re-grant that fixes Google's granular-consent case.
    const prompt = forceConsent ? 'consent' : '';
    forceConsent = false;
    // hint pre-selects the account on repeat sign-ins, skipping the chooser.
    tokenClient.requestAccessToken({ prompt, hint: currentUser?.email });
}

// GIS calls this (instead of the normal callback) for non-OAuth failures such
// as a blocked or closed popup. We keep the messages specific so the user knows
// the one-time fix: allow popups for this site.
function onTokenError(err) {
    const after = pendingAfterToken;
    pendingAfterToken = null;
    const type = err && err.type;
    if (type === 'popup_failed_to_open') {
        if (after) { needDriveConsent(); return; }
        showDenied('Your browser blocked the Google sign-in window. Please allow pop-ups for this site, then click “Sign in with Google” again. (You only need to allow it once.)');
    } else if (type === 'popup_closed') {
        if (!after) showDenied('The sign-in window was closed before finishing. Click “Sign in with Google” to try again.');
    } else {
        if (!after) showDenied('Sign-in could not be completed. Please try again.');
    }
}

async function onToken(resp) {
    // A pending callback means this token was re-minted to pick up a freshly
    // granted scope (see reacquireToken), not a fresh sign-in.
    const after = pendingAfterToken;
    pendingAfterToken = null;

    if (resp.error) {
        if (after) { needDriveConsent(); return; }
        showDenied('Sign-in was cancelled or failed. Please try again.');
        return;
    }

    accessToken = resp.access_token;
    // Google returns the lifetime in seconds (~1 hour). Keep a 60s safety
    // buffer so we never try to reuse a token that's about to expire.
    tokenExpiresAt = Date.now() + ((Number(resp.expires_in) || 3600) - 60) * 1000;

    // Re-minted token: identity is already known; just save and resume.
    if (after) { saveSession(); after(); return; }

    // Identify the user from the verified userinfo endpoint.
    try {
        const info = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: 'Bearer ' + accessToken },
        }).then(r => r.ok ? r.json() : Promise.reject(new Error('userinfo ' + r.status)));

        const email = (info.email || '').toLowerCase();
        const domain = email.split('@')[1] || '';
        if (domain !== CONFIG.ALLOWED_DOMAIN) {
            accessToken = null;
            clearSession();
            showDenied(`Access is limited to @${CONFIG.ALLOWED_DOMAIN} accounts. You are signed in as ${email || 'an unknown account'}.`);
            return;
        }
        currentUser = { email, name: info.name || email };
    } catch (err) {
        console.error(err);
        accessToken = null;
        showDenied('Could not verify your account. Please try again.');
        return;
    }

    saveSession();
    enterApp();
}

// ---- Session persistence --------------------------------------------------
// The OAuth access token lives only in memory, so a page refresh would
// normally force a new sign-in. We stash it (with its expiry and the verified
// user) in sessionStorage so a refresh resumes instantly. sessionStorage is
// scoped to this tab and cleared when the browser is closed; the token is
// short-lived (~1 hour) and, once it expires, the first Drive call returns 401
// and we prompt a fresh sign-in. (Switch to localStorage below if you want the
// session to also survive closing and reopening the browser.)
const SESSION_KEY = 'folmlApprovalsSession';

function saveSession() {
    try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify({
            token: accessToken,
            expiresAt: tokenExpiresAt,
            user: currentUser,
        }));
    } catch (_) { /* storage unavailable (private mode) — just skip */ }
}

function clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (_) {}
}

// Returns true if a still-valid session was restored.
function restoreSession() {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); }
    catch (_) { return false; }

    if (!saved || !saved.token || !saved.user) return false;
    if (!saved.expiresAt || Date.now() >= saved.expiresAt) { clearSession(); return false; }

    accessToken = saved.token;
    tokenExpiresAt = saved.expiresAt;
    currentUser = saved.user;
    enterApp();
    return true;
}

function enterApp() {
    userNameEl.textContent = currentUser.name;
    userEmailEl.textContent = currentUser.email;
    // Everyone who reaches here is domain-verified and may approve.
    roleBadge.textContent = 'Approver';
    roleBadge.className = 'badge approver';

    landing.classList.remove('show');
    landing.style.display = 'none';
    app.classList.add('show');

    loadQueue();
}

function signOut() {
    if (accessToken && google?.accounts?.oauth2) {
        google.accounts.oauth2.revoke(accessToken, () => {});
    }
    accessToken = null;
    tokenExpiresAt = 0;
    currentUser = null;
    files = [];
    selected = null;
    clearSession();
    clearPreview();
    app.classList.remove('show');
    landing.style.display = '';
    landing.classList.add('show');
    clearDenied();
}

// ============================================================
//  Drive API
// ============================================================
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

// Wraps fetch with the bearer token and surfaces 401s so the caller can
// prompt a re-auth instead of failing silently.
async function driveFetch(url, opts = {}) {
    const headers = Object.assign({ Authorization: 'Bearer ' + accessToken }, opts.headers || {});
    const resp = await fetch(url, Object.assign({}, opts, { headers }));
    if (resp.status === 401) {
        accessToken = null;
        throw new DriveAuthError();
    }
    return resp;
}

class DriveAuthError extends Error {
    constructor() { super('Your session expired.'); this.name = 'DriveAuthError'; }
}

// True when a 403 is because the access token is missing the Drive scope
// ("Request had insufficient authentication scopes"), as opposed to the folder
// not being shared with the user ("insufficient file permissions").
async function is403ScopeIssue(resp) {
    try {
        const j = await resp.clone().json();
        const msg = j?.error?.message || '';
        const reason = j?.error?.errors?.[0]?.reason || '';
        return /authentication scope/i.test(msg) || /ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(j?.error?.status || '') || reason === 'insufficientPermissions';
    } catch (_) {
        return false;
    }
}

// Silently re-request a token to pick up a just-granted scope, then resume.
// No prompt — the consent is already recorded, so Google returns a fresh,
// full-scope token without any UI.
function reacquireToken() {
    ensureTokenClient();
    if (!tokenClient) { needDriveConsent(); return; }
    pendingAfterToken = () => loadQueue();
    try {
        tokenClient.requestAccessToken({ prompt: '', hint: currentUser?.email });
    } catch (_) {
        pendingAfterToken = null;
        needDriveConsent();
    }
}

// Drive access wasn't granted. Drop back to the landing screen and make the
// next sign-in force the full consent screen so the user can grant it.
function needDriveConsent() {
    forceConsent = true;
    accessToken = null;
    tokenExpiresAt = 0;
    clearSession();
    app.classList.remove('show');
    landing.style.display = '';
    landing.classList.add('show');
    showDenied('This tool needs permission to open your reimbursement files in Google Drive. Please click “Sign in with Google” again and allow access to Google Drive (leave the Drive box checked).');
}

async function loadQueue() {
    setQueueMessage('Loading…');
    approveBtn.disabled = true;
    payBtn.hidden = true;
    try {
        const q = encodeURIComponent(
            `'${CONFIG.PENDING_FOLDER_ID}' in parents and mimeType='application/pdf' and trashed=false`
        );
        const fields = encodeURIComponent(
            'files(id,name,createdTime,modifiedTime,size,appProperties)'
        );
        const url = `${DRIVE}/files?q=${q}&fields=${fields}` +
            '&supportsAllDrives=true&includeItemsFromAllDrives=true' +
            '&pageSize=200&orderBy=name';

        const resp = await driveFetch(url);
        if (resp.status === 403) {
            // Two very different 403s: the token lacks the Drive scope (fixable
            // by re-granting — this is the granular-consent case), versus the
            // folder simply isn't shared with this account (fixable in Drive).
            if (await is403ScopeIssue(resp)) {
                // Google often mints the first token *before* a freshly consented
                // sensitive scope (Drive) is attached. Silently re-mint once —
                // the grant is already complete, so this needs no popup — then
                // retry. Only if that still fails do we ask the user to re-grant.
                if (!scopeReacquireTried) {
                    scopeReacquireTried = true;
                    setQueueMessage('Finishing Drive authorization…');
                    reacquireToken();
                } else {
                    needDriveConsent();
                }
            } else {
                setQueueMessage('Access denied to the pending folder (403). Make sure the folder is shared with your account.', true);
            }
            return;
        }
        if (!resp.ok) {
            setQueueMessage(`Could not load files (${resp.status}).`, true);
            return;
        }
        scopeReacquireTried = false; // success — reset for future load attempts
        const data = await resp.json();
        files = (data.files || []).map(f => Object.assign(f, { state: approvalState(f) }));

        // Needs-approval first, then partials, then approved, then paid;
        // alphabetical within.
        const rank = { needs: 0, partial: 1, done: 2, paid: 3 };
        files.sort((a, b) =>
            (rank[a.state.kind] - rank[b.state.kind]) || a.name.localeCompare(b.name)
        );

        // Keep the open request selected (with fresh state) across a refresh.
        if (selected) selected = files.find(f => f.id === selected.id) || null;
        if (!selected) clearPreview();

        renderQueue();
        updateApproveButton();
    } catch (err) {
        if (err instanceof DriveAuthError) {
            promptReauth();
        } else {
            console.error(err);
            setQueueMessage('Something went wrong loading the queue.', true);
        }
    }
}

// Derive approval state from appProperties (the fast, readable source of UI
// truth; the burned stamps + Drive revisions are the permanent record).
function approvalState(f) {
    const p = f.appProperties || {};
    const signers = [];
    for (let i = 1; i <= CONFIG.APPROVALS_REQUIRED; i++) {
        const email = p[`approval${i}_email`];
        if (email) {
            signers.push({ email: email.toLowerCase(), name: p[`approval${i}_name`] || email, time: p[`approval${i}_time`] || '' });
        }
    }
    const payment = p.payment_method ? {
        method: p.payment_method,
        ref: p.payment_ref || '',
        date: p.payment_date || '',
    } : null;

    let kind = 'needs';
    if (payment) kind = 'paid';
    else if (signers.length >= CONFIG.APPROVALS_REQUIRED) kind = 'done';
    else if (signers.length > 0) kind = 'partial';
    return { kind, signers, payment };
}

// "Check #1234" / "Zelle #ABC123" / "Zelle"
function paymentLabel(pay) {
    const method = PAYMENT_METHODS[pay.method] || pay.method;
    return pay.ref ? `${method} #${pay.ref}` : method;
}

function renderQueue() {
    fileListEl.innerHTML = '';
    const pending = files.filter(f => f.state.kind !== 'done' && f.state.kind !== 'paid').length;
    queueCount.textContent = `${pending} pending`;

    if (files.length === 0) {
        fileListEl.innerHTML = '<li class="empty-note">No PDFs in the pending folder.</li>';
        return;
    }

    for (const f of files) {
        const li = document.createElement('li');
        li.className = 'file-item' + (selected && selected.id === f.id ? ' active' : '');
        li.addEventListener('click', () => selectFile(f));

        const name = document.createElement('div');
        name.className = 'fname';
        name.textContent = f.name;

        const meta = document.createElement('div');
        meta.className = 'fmeta';
        meta.textContent = formatDateTime(f.createdTime);

        const badge = document.createElement('span');
        const s = f.state;
        if (s.kind === 'paid') { badge.className = 'status-badge paid'; badge.textContent = `Paid · ${paymentLabel(s.payment)}`; }
        else if (s.kind === 'done') { badge.className = 'status-badge done'; badge.textContent = 'Approved'; }
        else if (s.kind === 'partial') { badge.className = 'status-badge partial'; badge.textContent = `1 of ${CONFIG.APPROVALS_REQUIRED} signed`; }
        else { badge.className = 'status-badge needs'; badge.textContent = 'Needs approval'; }

        li.appendChild(name);
        li.appendChild(meta);
        li.appendChild(badge);
        fileListEl.appendChild(li);
    }
}

function setQueueMessage(msg, isError) {
    fileListEl.innerHTML = `<li class="empty-note" style="${isError ? 'color:#c62828' : ''}">${msg}</li>`;
    queueCount.textContent = '';
}

// ============================================================
//  Selection + preview
// ============================================================
async function selectFile(f) {
    selected = f;
    renderQueue(); // refresh active highlight
    updateApproveButton();
    clearInlineStatus();

    // Show a spinner while downloading.
    clearPreview();
    viewer.innerHTML = '<div class="spinner"></div>';

    try {
        const bytes = await downloadPdf(f.id);
        showPreview(bytes);
    } catch (err) {
        if (err instanceof DriveAuthError) { promptReauth(); return; }
        console.error(err);
        viewer.innerHTML = '<div class="placeholder">Could not load this PDF.</div>';
    }
}

async function downloadPdf(fileId) {
    const url = `${DRIVE}/files/${fileId}?alt=media&supportsAllDrives=true`;
    const resp = await driveFetch(url);
    if (!resp.ok) throw new Error('download failed ' + resp.status);
    return await resp.arrayBuffer();
}

function showPreview(bytes) {
    clearPreview();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    currentBlobUrl = URL.createObjectURL(blob);
    const iframe = document.createElement('iframe');
    iframe.title = 'PDF preview';
    iframe.src = currentBlobUrl;
    viewer.innerHTML = '';
    viewer.appendChild(iframe);
}

function clearPreview() {
    if (currentBlobUrl) { URL.revokeObjectURL(currentBlobUrl); currentBlobUrl = null; }
    viewer.innerHTML = '<div class="placeholder">Select a request from the list to review it.</div>';
}

// Decide whether the current user may approve the selected file, and label
// the button accordingly.
function updateApproveButton() {
    if (!selected) {
        approveBtn.disabled = true;
        approveBtn.textContent = 'Approve';
        payBtn.hidden = true;
        return;
    }
    const s = selected.state;
    const req = CONFIG.APPROVALS_REQUIRED;
    const alreadySigned = s.signers.some(x => x.email === currentUser.email);

    // Payment can be recorded once there is at least one approval, and only once.
    payBtn.hidden = !!s.payment || s.signers.length < CONFIG.APPROVALS_BEFORE_PAYMENT;
    payBtn.disabled = false;

    if (s.signers.length >= req) {
        approveBtn.disabled = true;
        approveBtn.textContent = 'Fully approved';
    } else if (alreadySigned) {
        approveBtn.disabled = true;
        approveBtn.textContent = 'You already signed';
    } else if (s.signers.length === req - 1) {
        approveBtn.disabled = false;
        approveBtn.textContent = `Add final approval (${s.signers.length + 1} of ${req})`;
    } else {
        approveBtn.disabled = false;
        approveBtn.textContent = `Approve (${s.signers.length + 1} of ${req})`;
    }
}

// ============================================================
//  Approve + stamp + save
// ============================================================
async function onApprove() {
    if (!selected || !pdfLibReady) return;
    const file = selected;
    const s = file.state;

    // Guard against double-signing (e.g. a stale list after someone else signed).
    if (s.signers.some(x => x.email === currentUser.email)) {
        showInlineStatus('error', 'You have already signed this request.');
        return;
    }
    if (s.signers.length >= CONFIG.APPROVALS_REQUIRED) {
        showInlineStatus('error', 'This request is already fully approved.');
        return;
    }

    const slot = s.signers.length + 1;   // 1-based signature slot
    const note = approvalNote.value.trim();
    const now = new Date();
    const layout = stampLayout(file);

    approveBtn.disabled = true;
    payBtn.disabled = true;
    const prevLabel = approveBtn.textContent;
    approveBtn.textContent = 'Stamping…';
    showInlineStatus('info', 'Downloading, stamping, and saving back to Drive…');

    try {
        // Reload the freshest bytes so we stamp on top of any earlier signature.
        const bytes = await downloadPdf(file.id);
        const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });

        await drawStamp(pdfDoc, {
            layout,
            slot,
            total: CONFIG.APPROVALS_REQUIRED,
            name: currentUser.name,
            email: currentUser.email,
            when: now,
            note,
        });

        const stampedBytes = await pdfDoc.save();

        // Build updated metadata: record this signer, and (if this completes
        // the set) append the approved suffix to the filename.
        const appProperties = {
            [`approval${slot}_email`]: currentUser.email,
            [`approval${slot}_name`]: currentUser.name,
            [`approval${slot}_time`]: now.toISOString(),
            stamp_layout: layout,
        };
        const completes = slot >= CONFIG.APPROVALS_REQUIRED;
        const metadata = { appProperties };
        // A paid file keeps its paid name even if the last approval comes later.
        if (completes && !s.payment) metadata.name = approvedName(file.name);

        await saveRevision(file.id, metadata, stampedBytes);

        // Update local state and UI without a full reload.
        file.appProperties = Object.assign({}, file.appProperties, appProperties);
        if (metadata.name) file.name = metadata.name;
        file.state = approvalState(file);
        selected = file;

        renderQueue();
        updateApproveButton();
        approvalNote.value = '';
        showPreview(stampedBytes);

        showInlineStatus('success', completes
            ? 'Approved for payment — both signatures recorded and saved to Drive.'
            : `Your approval (${slot} of ${CONFIG.APPROVALS_REQUIRED}) is recorded. The payment can now be recorded; a second officer can still sign.`);
    } catch (err) {
        if (err instanceof DriveAuthError) { promptReauth(); return; }
        console.error(err);
        approveBtn.disabled = false;
        approveBtn.textContent = prevLabel;
        payBtn.disabled = false;
        showInlineStatus('error', 'Could not save the approval: ' + (err.message || err));
    }
}

// Single multipart PATCH: update metadata (appProperties, maybe name) AND
// overwrite the PDF bytes in one request. Preserves the file ID and creates a
// new Drive revision under the signer's account.
async function saveRevision(fileId, metadata, pdfBytes) {
    const boundary = 'approvalboundary' + Math.random().toString(36).slice(2);
    const enc = new TextEncoder();

    const head = enc.encode(
        `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify(metadata) + '\r\n' +
        `--${boundary}\r\n` +
        'Content-Type: application/pdf\r\n\r\n'
    );
    const tail = enc.encode(`\r\n--${boundary}--`);

    const body = new Blob([head, pdfBytes, tail], {
        type: `multipart/related; boundary=${boundary}`,
    });

    const url = `${UPLOAD}/files/${fileId}?uploadType=multipart&supportsAllDrives=true` +
        '&fields=id,name,appProperties';

    const resp = await driveFetch(url, {
        method: 'PATCH',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
    });
    if (resp.status === 403) throw new Error('permission denied (403) — you may not have edit access to this file.');
    if (!resp.ok) throw new Error('save failed (' + resp.status + ')');
    return await resp.json();
}

function approvedName(name) {
    if (name.includes(CONFIG.APPROVED_SUFFIX)) return name;
    return name.replace(/\.pdf$/i, '') + CONFIG.APPROVED_SUFFIX + '.pdf';
}

// PAID replaces APPROVED in the filename (or is appended if the file was paid
// on a single approval and never got the approved suffix).
function paidName(name) {
    if (name.includes(CONFIG.PAID_SUFFIX)) return name;
    const base = name.replace(/\.pdf$/i, '').split(CONFIG.APPROVED_SUFFIX).join('');
    return base + CONFIG.PAID_SUFFIX + '.pdf';
}

// ============================================================
//  Record payment (dialog + stamp + save)
// ============================================================
function localIsoDate(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function openPayDialog() {
    if (!selected || !pdfLibReady) return;
    payForm.reset();
    payFileName.textContent = selected.name;
    const today = localIsoDate(new Date());
    payDate.value = today;   // defaults to today; pick an earlier date if needed
    payDate.max = today;
    syncPayMethodFields();
    payDialog.returnValue = '';
    payDialog.showModal();
}

// Show only the reference field for the chosen method. The hidden one is
// disabled so it is neither validated nor required.
function syncPayMethodFields() {
    const isCheck = payForm.elements.payMethod.value === 'check';
    payCheckField.hidden = !isCheck;
    payCheckNumber.disabled = !isCheck;
    payZelleField.hidden = isCheck;
    payZelleRef.disabled = isCheck;
}

// The form uses method="dialog", so a valid submit closes the dialog with the
// submit button's value; Cancel and Esc close it with anything else.
function onPayDialogClose() {
    if (payDialog.returnValue !== 'save') return;
    const method = payForm.elements.payMethod.value;
    const ref = (method === 'check' ? payCheckNumber.value : payZelleRef.value).trim();
    recordPayment(selected, { method, ref, date: payDate.value });
}

async function recordPayment(file, pay) {
    if (!file || !pdfLibReady) return;
    const now = new Date();

    payBtn.disabled = true;
    approveBtn.disabled = true;
    showInlineStatus('info', 'Downloading, stamping the payment, and saving back to Drive…');

    try {
        // Re-read the file's state first so a stale list can't stamp a second
        // payment, or miss an approval someone else just added.
        const metaResp = await driveFetch(
            `${DRIVE}/files/${file.id}?fields=name,appProperties&supportsAllDrives=true`);
        if (!metaResp.ok) throw new Error('could not re-check the file (' + metaResp.status + ')');
        const fresh = await metaResp.json();
        file.name = fresh.name;
        file.appProperties = fresh.appProperties || {};
        file.state = approvalState(file);

        if (file.state.payment) {
            renderQueue();
            updateApproveButton();
            showInlineStatus('error', `A payment is already recorded for this request (${paymentLabel(file.state.payment)}).`);
            return;
        }
        if (file.state.signers.length < CONFIG.APPROVALS_BEFORE_PAYMENT) {
            renderQueue();
            updateApproveButton();
            showInlineStatus('error', 'This request needs an approval before a payment can be recorded.');
            return;
        }

        const bytes = await downloadPdf(file.id);
        const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });

        await drawPaymentStamp(pdfDoc, {
            layout: stampLayout(file),
            method: pay.method,
            ref: pay.ref,
            date: pay.date,
            name: currentUser.name,
            when: now,
        });

        const stampedBytes = await pdfDoc.save();

        const appProperties = {
            payment_method: pay.method,
            payment_ref: pay.ref,
            payment_date: pay.date,
            payment_by_email: currentUser.email,
            payment_by_name: currentUser.name,
            payment_time: now.toISOString(),
        };
        const metadata = { appProperties, name: paidName(file.name) };

        await saveRevision(file.id, metadata, stampedBytes);

        file.appProperties = Object.assign({}, file.appProperties, appProperties);
        file.name = metadata.name;
        file.state = approvalState(file);

        renderQueue();
        if (selected === file) {
            updateApproveButton();
            showPreview(stampedBytes);
        }
        showInlineStatus('success', `Payment recorded — ${paymentLabel(pay)}, paid ${formatIsoDate(pay.date)}. Saved to Drive.`);
    } catch (err) {
        if (err instanceof DriveAuthError) { promptReauth(); return; }
        console.error(err);
        updateApproveButton();
        showInlineStatus('error', 'Could not save the payment: ' + (err.message || err));
    }
}

// ============================================================
//  PDF stamping (pdf-lib)
// ============================================================
// Which geometry a file's stamps use. 'thirds' is the current layout (two
// approval boxes + a payment box across the page). 'legacy' is for files whose
// approvals were stamped with the older, wider boxes: their remaining stamps
// must line up with what is already burned into the PDF.
function stampLayout(file) {
    const p = file.appProperties || {};
    if (p.stamp_layout) return p.stamp_layout;
    return p.approval1_email ? 'legacy' : 'thirds';
}

// Work out where box number `index` goes on the page (0 and 1 are the
// approvals, 2 is the payment). Returns { placed, boxW, boxH }.
function placeStamp(page, index, layout) {
    const { boxH, margin, gap, corner } = CONFIG.STAMP;
    const horizontal = (CONFIG.STAMP.stack || 'horizontal') === 'horizontal';
    const rotation = page.getRotation().angle % 360;

    // Work in the page's visible coordinate space, accounting for rotation so
    // the stamp lands in the chosen visual corner regardless of orientation.
    const { width, height } = page.getSize();
    const landscape = rotation === 90 || rotation === 270;
    const visW = landscape ? height : width;
    const visH = landscape ? width : height;

    // Box 0 sits in the corner; later boxes step away from it — rightward/
    // upward from a left corner, leftward/downward from a right corner.
    let boxW = CONFIG.STAMP.boxW;
    let xOff = 0, yOff = 0;
    if (!horizontal) {
        yOff = index * (boxH + gap);
    } else if (layout === 'legacy') {
        // Old approvals are two wide boxes side by side with no room for a
        // third, so the payment box starts a second row.
        if (index < 2) xOff = index * (boxW + gap);
        else yOff = boxH + gap;
    } else {
        // Three equal boxes across the page: approvals take two thirds, the
        // payment takes the last third.
        boxW = Math.min(boxW, (visW - 2 * margin - 2 * gap) / 3);
        xOff = index * (boxW + gap);
    }

    const top = corner.startsWith('top');
    const right = corner.endsWith('right');
    const vx = right ? visW - margin - boxW - xOff : margin + xOff;
    const vy = top ? visH - margin - boxH - yOff : margin + yOff;

    // Map visual (vx,vy) back to the page's raw coordinate system + rotation.
    const placed = toPageSpace(vx, vy, boxW, boxH, rotation, width, height);
    return { placed, boxW, boxH };
}

async function drawStamp(pdfDoc, info) {
    const page = pdfDoc.getPages()[0];
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const box = placeStamp(page, info.slot - 1, info.layout);
    const maxW = box.boxW - 20;
    const green = rgb(0.17, 0.55, 0.23);
    const ink = rgb(0.13, 0.13, 0.13);
    const sub = rgb(0.35, 0.35, 0.35);

    const header = info.slot >= info.total
        ? 'APPROVED FOR PAYMENT'
        : `APPROVAL ${info.slot} OF ${info.total}`;

    const lines = [
        [18, truncate(header, bold, 11, maxW), 11, bold, green],
        [34, truncate(info.name, bold, 10, maxW), 10, bold, ink],
        [47, truncate(info.email, font, 8.5, maxW), 8.5, font, sub],
        [60, formatStampTime(info.when), 8.5, font, sub],
    ];
    if (info.note) lines.push([73, truncate('Note: ' + info.note, font, 8, maxW), 8, font, sub]);
    lines.push([box.boxH - 6, `Signature ${info.slot} of ${info.total}`, 7, font, rgb(0.55, 0.55, 0.55)]);

    drawBoxAt(page, box, green, lines);
}

async function drawPaymentStamp(pdfDoc, info) {
    const page = pdfDoc.getPages()[0];
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

    const box = placeStamp(page, 2, info.layout);
    const maxW = box.boxW - 20;
    const blue = rgb(0.08, 0.36, 0.67);
    const ink = rgb(0.13, 0.13, 0.13);
    const sub = rgb(0.35, 0.35, 0.35);

    drawBoxAt(page, box, blue, [
        [18, 'PAID', 11, bold, blue],
        [34, truncate(paymentLabel(info), bold, 10, maxW), 10, bold, ink],
        [47, 'Date paid: ' + formatIsoDate(info.date), 8.5, font, sub],
        [60, truncate('Recorded by ' + info.name, font, 8.5, maxW), 8.5, font, sub],
        [box.boxH - 6, 'Recorded ' + formatStampTime(info.when), 7, font, rgb(0.55, 0.55, 0.55)],
    ]);
}

// Translate a visual-space box into raw page coordinates for a given rotation.
// Returns { x, y, rotate } where (x,y) is the box origin to pass to pdf-lib and
// rotate is the text/box rotation in degrees.
function toPageSpace(vx, vy, w, h, rotation, pageW, pageH) {
    switch (rotation) {
        case 90:
            // visual x->, y^ maps onto a page rotated 90deg clockwise
            return { x: vy, y: vx, rotate: 90 };
        case 180:
            return { x: pageW - vx - w, y: pageH - vy - h, rotate: 180 };
        case 270:
            return { x: pageW - vy - h, y: pageH - vx - w, rotate: 270 };
        default:
            return { x: vx, y: vy, rotate: 0 };
    }
}

// Draw one bordered stamp box. `lines` is a list of
// [distance from box top, text, size, font, color].
function drawBoxAt(page, box, borderColor, lines) {
    const { placed, boxW, boxH } = box;
    const rot = placed.rotate;

    // For rotated pages, pdf-lib draws the rectangle from the origin and
    // extends along the rotated axes; we pass rotate so width/height track the
    // visual box. The origin computed in toPageSpace is the visual bottom-left.
    page.drawRectangle({
        x: placed.x, y: placed.y,
        width: boxW, height: boxH,
        borderColor, borderWidth: 1.5,
        color: rgb(1, 1, 1),
        rotate: degrees(rot),
    });

    // Text is positioned relative to the box using a local (lx along width,
    // ly up from the box bottom) frame, then projected into page space so it
    // rotates with the box.
    for (const [fromTop, text, size, f, color] of lines) {
        const p = projectInBox(box, 10, boxH - fromTop);
        page.drawText(text, { x: p.x, y: p.y, size, font: f, color, rotate: degrees(rot) });
    }
}

// Project a point (lx from box left, ly from box bottom) into page coordinates,
// consistent with the box origin and rotation.
function projectInBox(box, lx, ly) {
    const { placed, boxW, boxH } = box;
    switch (placed.rotate) {
        case 90:  return { x: placed.x + ly, y: placed.y + lx };
        case 180: return { x: placed.x + (boxW - lx), y: placed.y + (boxH - ly) };
        case 270: return { x: placed.x + (boxH - ly), y: placed.y + (boxW - lx) };
        default:  return { x: placed.x + lx, y: placed.y + ly };
    }
}

function truncate(text, font, size, maxWidth) {
    text = String(text || '');
    if (font.widthOfTextAtSize(text, size) <= maxWidth) return text;
    const ell = '…';
    let lo = 0, hi = text.length;
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (font.widthOfTextAtSize(text.slice(0, mid) + ell, size) <= maxWidth) lo = mid;
        else hi = mid - 1;
    }
    return text.slice(0, lo) + ell;
}

// ============================================================
//  Helpers / UI
// ============================================================
function promptReauth() {
    clearSession();
    tokenExpiresAt = 0;
    showInlineStatus('error', 'Your session expired. Please sign in again.');
    showDenied('Your session expired. Please sign in again.');
    app.classList.remove('show');
    landing.style.display = '';
    landing.classList.add('show');
}

function showDenied(msg) { deniedMsg.textContent = msg; deniedMsg.classList.add('show'); }
function clearDenied() { deniedMsg.textContent = ''; deniedMsg.classList.remove('show'); }

function showInlineStatus(type, msg) {
    inlineStatus.className = 'inline-status show ' + type;
    inlineStatus.textContent = msg;
}
function clearInlineStatus() { inlineStatus.className = 'inline-status'; inlineStatus.textContent = ''; }

function formatDateTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatStampTime(d) {
    const date = d.toLocaleDateString('en-US', { year: 'numeric', month: '2-digit', day: '2-digit' });
    const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `${date} ${time}`;
}

// 'YYYY-MM-DD' (from the date picker) -> 'MM/DD/YYYY', without going through
// Date so the day can't shift across time zones.
function formatIsoDate(iso) {
    const [y, m, d] = String(iso || '').split('-');
    return y && m && d ? `${m}/${d}/${y}` : String(iso || '');
}
