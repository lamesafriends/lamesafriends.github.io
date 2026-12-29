# Reimbursement Approvals — Setup

A static, client-side tool for two-signature approval of reimbursement PDFs
stored in Google Drive. It lists the PDFs in a "pending" folder, previews each
one, and lets two different `@lamesalibrary.org` officers each burn a signature
stamp into page 1 and save it back to the same Drive file. A request is only
**Approved for Payment** after both have signed.

Only two values must be filled in — `CLIENT_ID` and `PENDING_FOLDER_ID` at the
top of `approve.js`.

---

## 1. Get the pending folder ID

Open the `01_Pending/` folder in Google Drive. The ID is the part of the URL
after `/folders/`:

```
https://drive.google.com/drive/folders/1AbCdEf...XyZ
                                        └──── this ────┘
```

Paste it into `CONFIG.PENDING_FOLDER_ID` in `approve.js`.

> The tool sends `supportsAllDrives=true` on every call, so the folder can live
> in either My Drive or a Shared Drive.

## 2. Create the Google Cloud project + OAuth client

1. Go to <https://console.cloud.google.com/> and create (or pick) a project
   owned by the `lamesalibrary.org` Workspace.
2. **APIs & Services → Library →** enable the **Google Drive API**.
3. **APIs & Services → OAuth consent screen:**
   - User type: **Internal.** This is the real security boundary — only
     `@lamesalibrary.org` accounts can authenticate. (The domain check in
     `approve.js` is just a friendly message; Internal is what enforces it.)
   - Add the scopes: `.../auth/drive`, `.../auth/userinfo.email`,
     `.../auth/userinfo.profile`.
4. **APIs & Services → Credentials → Create Credentials → OAuth client ID:**
   - Application type: **Web application.**
   - **Authorized JavaScript origins:** add the site origin(s) the tool is
     served from, e.g. `https://lamesafriends.org` (and
     `http://localhost:4000` if you test locally with Jekyll). Origins only —
     no path, no trailing slash.
   - Create, then copy the **Client ID** into `CONFIG.CLIENT_ID` in `approve.js`.

## 3. Share the pending folder

Make sure the officers who will approve have **Editor** access to the
`01_Pending/` folder (so the app can rename files and save new revisions).
Access to the app is controlled entirely by Drive sharing + the Internal
consent screen — there is no list of approver emails to maintain, so officer
turnover needs no code change.

## 4. Deploy

The tool is three static files (`index.html`, `approve.js`, `logo.png`) served
from `/tools/approve/`. No build step. Confirm the deployed origin matches an
Authorized JavaScript origin from step 2.

---

## How approval state is tracked

Each signature is recorded two ways:

- **Burned into the PDF** — a stamp box on page 1 (`APPROVAL 1 OF 2`, then
  `APPROVED FOR PAYMENT` on the second). This survives downloads, ZIP backups,
  and handoffs.
- **Drive file metadata** (`appProperties`) — the signer's name, email, and
  timestamp per slot. This is what the queue reads to show
  *Needs approval → 1 of 2 signed → Approved*, without parsing every PDF.

Saving uses a single multipart `PATCH` that overwrites the PDF bytes **and**
updates the metadata (and appends `_APPROVED` to the filename on the final
signature) in one request. The file ID never changes, so Drive's **revision
history** keeps an airtight audit trail — each revision is attributed to the
Workspace account that made it.

**Two different signers** is enforced in the app: the Approve button is disabled
for anyone who already signed a given request. Because the second approval
re-downloads the latest bytes before stamping, a stale queue can't cause a lost
signature.

## Recording the payment

Once a request has at least one approval (`CONFIG.APPROVALS_BEFORE_PAYMENT`;
the second signature is not required), a **Record payment…** button appears.
It opens a dialog for the method (**Check** or **Zelle**), the check number
(or an optional Zelle confirmation number), and the **date paid** — which
defaults to today but can be set to an earlier date.

Saving burns a blue **PAID** stamp into the last third of the stamp row and
stores `payment_method`, `payment_ref`, `payment_date`, and who recorded it in
`appProperties`. The filename's `_APPROVED` suffix is replaced with `_PAID`
(or `_PAID` is appended if the file was paid on one approval). A payment can be
recorded only once per file; a second officer can still add their approval
afterwards.

Files whose approvals were stamped before the payment box existed used wider
approval boxes, so their PAID stamp goes in a second row above the approvals
instead of beside them.

## Tuning the stamp

`CONFIG.STAMP` in `approve.js` controls placement: `corner`
(`bottom-left` default, or `top-left` / `top-right` / `bottom-right`), `stack`
(`horizontal` places the second signature beside the first — the default — or
`vertical` to stack it), `margin`, box `boxH`, and the `gap` between stamps.
In the horizontal layout the row is split into thirds of the page width (two
approvals, then the payment); `boxW` applies to the vertical layout and to
older files. Page
rotation is handled best-effort; the generated reimbursement cover sheets are
portrait, which is the common case.
