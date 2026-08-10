# PROJECT-STATE.md — running memory for Claude

**Purpose.** Read this file at the start of every session instead of re-reading the
whole conversation transcript. Update it at the end of every session.

**Never deploy this file.** `deploy-changes.sh` only uploads paths that appear in
its `MAP` (line 84+). This file has no MAP row and must never get one.

Last updated: 2026-08-05

---

## The project

Rooman ERP. Repo `/home/khadar-basha/shana-erp`, branch `devops`.
Express + PostgreSQL 18.3 on AWS RDS.

- DB: `sahana-erp-rds.cvpkcfi2aqhq.ap-south-1.rds.amazonaws.com`, db `erp`, user `postgres`
- Credentials live in the **root** `.env`, not `backend/.env`
- **One shared RDS database serves both local dev (`localhost:3001`) and production.**
  This is the single most important fact about this project. Any migration run
  locally hits production data immediately.

## Production instance

- EC2 `i-0fd5c7f32fc4bf271`, **t3.micro**, 2 vCPU, 908Mi RAM, 8GB root EBS
- `ap-south-1b`, Ubuntu 26.04, Node v24.18.0 (full-ICU)
- pm2 process `rooman-erp` (fork_mode), app on `localhost:3000`, served at `hub.rooman.com`
- SSH: `ssh -i ~/.ssh/sahana-erp ubuntu@hub.rooman.com`; SSM fallback `./scripts/ssm-run.sh`
- **Disk is 96% full (~331MB free).** Reclaimable but cleanup NOT authorised yet:
  `rooman-erp/backups` 158M / 118 dirs, `~/rooman-erp-backup-20260723-111600` 482M,
  two 42M backups, `/var/cache/apt` 103M, journal 38M, `/opt/google` 415M, 3 kernels.
- No OOM kills, 0 unstable restarts — the 140 pm2 restarts are deploys, not crashes.
  Instance size is not currently the problem; disk is.

## The two-copy trap

`/home/ubuntu/rooman-erp` contains **two** copies of the app:

- `routes/` + `public/`  ← "flat", this is what pm2 actually runs
- `backend/` + `frontend/legacy/` ← "nested", newer, NOT running

Every change must be written to **both**. That is why `deploy-changes.sh`'s MAP has
paired rows (one flat, one nested) for each file.

**There is a THIRD, stale copy one level up** — `/home/ubuntu/routes/` and
`/home/ubuntu/public/`, dated Jul 26 and running nothing. An SSH session lands in
`/home/ubuntu`, so a relative `md5sum routes/students.js` silently checks the dead copy and
reports a deploy that worked as a deploy that failed. **Always verify with absolute
`/home/ubuntu/rooman-erp/...` paths.** (pm2 cwd is `/home/ubuntu/rooman-erp`.)

## deploy-changes.sh

- Content-based, not patch-based: md5-compares the working tree against the server
  and uploads only differing files.
- Only files listed in `MAP` are considered. Six route files still have **no MAP row**
  and therefore cannot deploy: `approvals.js audit.js leaves.js syllabus.js tickets.js track.js`
- `middleware/audit.js` also has no MAP row. Both it and `routes/audit.js` need rows
  added (flat + nested) before the pending audit-log work can ship.
- `frontend/legacy/index.html` IS mapped, to two remote destinations
  (`public/index.html` and `frontend/legacy/index.html`), so one local edit covers both.
- Verify an index.html edit with: extract inline `<script>` blocks to a temp .js and run
  `node --check` — the deploy script's own `node --check` skips .html files.
- Flow: backup → install → `node --check` → pm2 restart → health check → auto-rollback
- `CHECK=1` runs an awk validator that requires exactly 3 tab-separated fields per
  non-empty MAP line. **No comments inside the MAP string.**
- `HOLD="path1 path2"` env var skips named files.

## Timezone knowledge (hard-won)

- `options: '-c timezone=Asia/Kolkata'` on the `pg` Pool rides in the connection
  startup packet and fixes ~97 `to_char(now(),...)` write sites at once.
  A `pool.on('connect')` query instead **races** with the opening query — don't.
- **psql connects directly and never receives the pool's `options`**, so psql sessions
  default to UTC. Always `SET TIME ZONE 'Asia/Kolkata';` at the top of a migration.
- `toISOString()` is always UTC regardless of `process.env.TZ`.
- Format discriminator: **19 chars = machine timestamp (shift it), 10 chars = business
  date (never shift), 5 chars = time of day, 24 chars = ISO-with-Z**.
- Naming boundary: `_at` columns + `users.last_login` are machine-stamped;
  `_date` / `date` are human business dates.
- psql does **not** interpolate `\set` variables inside dollar-quoted strings.
- `CREATE TABLE AS` does not copy constraints, so `backup_ist_shift.*` snapshots have
  no PK — read the live PK from `pg_constraint`.

## What is DONE and verified

1. `backend/db-adapter.js` — pool `options` timezone fix. Verified live:
   `pool session tz : Asia/Kolkata`.
2. `backend/lib/ist.js` (new) — `IST, todayIST, monthIST, nowIST, addDaysIST`.
   **Hard dependency of 11 route files**; shipping them without it = MODULE_NOT_FOUND.
3. Migration `0003` — shifted all machine timestamps UTC→IST. Ran before we knew the
   DB was shared with production, so production (old code) kept writing UTC afterwards.
4. `backend/migrations/tools/detect_utc_stragglers.sql` (new) — read-only detector,
   derives real PKs dynamically. **Currently returns 0.**
5. Migration `0004_correct_utc_stragglers.sql` — applied & committed. Corrected
   **45 values across 10 columns**, all exactly `+5:30`. Logged every row to
   `backup_ist_shift.straggler_fix_log`. Has a working `-- down:` section and a
   re-run guard.
6. Deploy of 48 files completed. Backup `backups/deploy-20260804-070503`.
   `node --check` passed, pm2 online, health 401/401, no module errors.
7. Markers now IST: `timestamps_shifted_to_ist = 2026-08-04 12:15:37`,
   `utc_stragglers_corrected = 2026-08-04 12:39:43`.
8. Business dates confirmed untouched: `invoice_date`, `invoices.due_date`,
   `installments.due_date`, `holidays.date` — all 0 differing.
9. **Delete removed from Fees & Dues → Payment History** (`frontend/legacy/index.html`,
   ~line 15172). Refund and the void/revise path remain; both leave an audit trail.
   `confirmDeletePayment()` still exists but is intentionally unreachable from the UI —
   if it is ever wanted back, re-add the button, don't rewrite the function.
   Deployed 2026-08-04, backup `backups/deploy-20260804-072245`. Verified on production:
   0 `onclick="confirmDeletePayment` occurrences, both index.html copies md5-identical.

## Edit Invoice ↔ Admission linkage — DONE and DEPLOYED (2026-08-04)

Asked for: Course / Total Fee / Installment Plan should live on **Edit Invoice** and be
**linked back** to the admission, and be removed from **Edit Admission**.

The Edit-Admission half was already done:
- Edit Admission freezes Course, Installment Plan, Total Fee, Admission Date on EDIT.
  UI: `applyStudentFormLocks()` (~13940) + note at ~4010. Server: `PUT /students/:id`
  returns 400 for **every** role, admin included.
- Edit Invoice modal (`doReissue()`, index.html ~12862) already had Course/Description,
  Base Fee, Invoice Due Date, Additional Discount + type, Apply GST, and an editable
  Installment Schedule; `POST /students/invoice/:no/reissue` already reconciled the real
  `installments` table in place.

### The governing principle (remember this)

`students.total_fee` (and `base_fee`, discounts, `gst_amount`, `gst_applied`) is a
**denormalised duplicate of the invoices**. It must always be **DERIVED — summed from all
live invoices — never accumulated**. Multi-course students hold several invoices, so
assigning one invoice's total is wrong. Verified: `Manish` = INV-2026-004 (₹20,000) +
INV-2026-021 (₹21,000) = ₹41,000 = `total_fee`, correct.
Live = `COALESCE(is_cancelled,0)=0`. A reissue voids the superseded revision, so filtering
cancelled rows yields exactly one row per invoice number.

### What was built

`syncStudentFeesFromInvoices(studentId)` in `backend/routes/students.js`, right after
`computeFeeBreakup` (~line 128). Sums the live invoices, re-derives all six fee columns,
and re-derives `fee_plan` from the live installment count. Four call sites (flat-copy
line numbers): **538** end of `POST /students` invoice creation, **641** in `/cancel`
(its SELECT now also fetches `student_id`), **745** in `/reissue` (response extended with
`student_total_fee` / `student_fee_plan`), **1060** the add-course path.

**The `schedTrustworthy` guard is load-bearing.** A plan is only re-derived when the live
schedule actually sums to the invoice total. Without it, Priya Menasinakai would have been
relabelled `full` → `3-installment` off a broken schedule. Both the JS helper and
migration 0005 carry this guard.

### Root cause of the revision-1 drift

`audit_logs` showed `POST students/bulk-import`, then `PUT students/:id` sending
`total_fee: 30000`, then a later invoiced admission hitting the `priorStudent` branch's
additive `total_fee = COALESCE(total_fee,0) + ?`. A hand-typed fee with no invoice behind
it plus a real invoiced fee = one real + one phantom. That additive UPDATE is **removed**;
the branch now only fills `batch_id` / `center_id` via `COALESCE`. Do not reintroduce it.

### Migration 0005 (applied & committed)

`backend/migrations/0005_resync_student_fees_from_invoices.sql` mirrors the helper exactly.
INSERT 0 5, UPDATE 5. Every old/new pair logged to
`backup_ist_shift.student_fee_resync_log`; `-- down:` replays the log verbatim then
truncates it (rollback does NOT undo the application-side fix). Re-run guard confirmed to
raise. `JOIN inv` is an INNER JOIN — no live invoice, no change (an uninvoiced student is
not evidence their fee is zero).

Corrected: Amogh Hiremath 60000→30000, Darshan Gowda M S 50000→20000,
Priya Menasinakai 50000→20000 (plan preserved by the guard), Sri Ram Kumar K 59000→29000,
SRINIVAS D Y 30000→20000. **Remaining drift: 0 rows.**

Deployed: backup `backups/deploy-20260804-074446`, pm2 restart #142, health 401/401, both
copies md5 `ca44e2668eaa9eacbd6aeeba8e29640e`, additive accumulate grep = 0.

### Two things left open on this

- **Priya Menasinakai (student 23) has a duplicate live installment.** inst 119 (#1,
  ₹10,000, overdue, no receipt) duplicates paid inst 122 — a voided payment's reopened
  slot never closed. Her schedule sums ₹30,000 against a ₹20,000 invoice. Deleting a
  financial row is the user's call, so it was reported, not fixed.
- **No end-to-end live Edit Invoice test.** Verified statically only; a real test burns an
  invoice number and mutates real financial records. Needs the user to do one edit, or to
  name a student I may use.

Note: `Nayana Rao` (student 37) and INV-2026-031 were the original proven revision-2 case.
Staff **deleted them from the live shared DB mid-session**. Not a bug — a reminder that
this database changes under you while you work.

## Per-course "+ Add Invoice" button — DONE and DEPLOYED (2026-08-04)

Request: on a student profile, a course card whose course has never been invoiced gets a
**+ Add Invoice** button on its heading row. Clicking it opens the fee fields from the
Students Add/Edit form with the **Course locked** to that card, and saving raises an
invoice against **that exact student record**. No button where an invoice exists.

User's four decisions (do not re-litigate these):
- **Duplicates → "Hide on duplicates".** Button shows only if the course has no live
  invoice *anywhere on that person*. Duplicate admissions get reported for merge/delete,
  not a button.
- **Placement → right side of the heading row**, next to the batch badge.
- **Field locks → Course only.** Centre and Batch pre-fill from the record but stay
  editable.
- **Fee handling → both.** Total Fee is the final payable AND the form exposes Centre
  Discount / Additional Discount / Apply GST.

### Backend — `backend/routes/students.js`

- `invoicedCourseNames(userId)` — every live course name the PERSON has been invoiced for,
  lowercased, read across ALL their student records. Parses `course_items` JSON, falls back
  to `course_name`, splits on `+`. Mirrors `_liveCourseNames()` in the UI.
- `POST /students/:id/course-invoice` (`canSaveAdmission`, now ~line 656). Why a new
  endpoint and not `POST /students` in add-invoice mode: **that path reuses the person's
  OLDEST record** (`ORDER BY id ASC LIMIT 1`), so it cannot target the clicked card.
  - **409 on an already-invoiced course** — a hidden button is a courtesy, not a control.
  - `computeFeeBreakup()` for centre/manual discount + GST; rejects base ≤ 0 and net ≤ 0.
  - Custom schedule must equal `fb.total`; otherwise the schedule is derived as equal
    monthly slots with the **last slot absorbing the rounding remainder**, so it always
    reconciles.
  - Writes `course_items = [{name, fee: fb.base}]`, numbers installments after
    `MAX(installment_number)`, upserts `enrollments ON CONFLICT (student_id,batch_id)`,
    `COALESCE`-updates the student's batch/centre, then calls
    `syncStudentFeesFromInvoices(sid)` — the 5th call site of that helper.
  - **Deliberately NOT replicated:** the admission path's 3% surcharge on 6-installment
    *schedules* that never reaches the *invoice*, which leaves the schedule unable to
    reconcile.

### Frontend — `frontend/legacy/index.html`

- `_invoicedCourseMap(records)` → Map(lowercased course name → invoice number) across all
  live invoices on the person.
- `_courseInvoiceState(rec, map)` → `{billable}` (show button), `{dupOf}` (amber
  "⚠ Already billed on INV-…"), or `{}` (nothing).
- `openCourseInvoiceModal(studentId, courseName)` — own overlay with `ci-`-prefixed ids;
  fetches `/students/:id`, `/batches`, `/settings/centers`, `/settings/courses` in
  parallel; local `breakup()` mirrors `computeFeeBreakup`; `fillBatches()` filters by
  course_id + centre but keeps centre-less batches; non-custom plans show a hint and let
  the server derive the schedule; custom requires the tally to match Net Payable. On
  success re-opens the profile and calls `loadStudents()`.
- Gated on `canAddCourse()`. Rendered in both the multi-record path and the
  `showHeader:false` single-record path.
- **Escaping gotcha (bit me once):** the course name is a JS string inside an HTML
  attribute, so it needs BOTH escapes — backslash/quote for the JS literal, then `esc()`
  for the attribute. `esc()` handles `& < > "` but **not** `'`.

Deployed twice: `backups/deploy-20260804-080319` (pm2 #143) and
`backups/deploy-20260804-080449` (pm2 #144, the escaping fix). Health 401/401 both times,
all four remote copies md5-identical, `POST /:id/course-invoice` confirmed in the live
router stack (21 routes). Inline `<script>` blocks extracted and `node --check`ed, because
`deploy-changes.sh` does not syntax-check .html.

### Consequences to remember

- **The button currently appears nowhere**, and that is correct, not broken. A DB-wide
  query found **exactly one** record with no live invoice — Vishal Prajapati record 26 —
  and it is a duplicate, so under "Hide on duplicates" it shows the amber note instead.
- **Known limitation:** the button is per *record*, not per *course*. A record holding
  several courses renders them on one "Courses: A, B" line, so a course unbilled *within*
  an already-invoiced record gets no button. Fixing that needs per-course rows on the card
  and an API field listing enrolled courses.
- **Duplicate admission to resolve (reported, not fixed):** Vishal Prajapati record 26 /
  VI2607013 — admitted 29-Jul, ₹30,000 typed, **no invoice and no installments at all** —
  is an abandoned first attempt at the *same course and same batch* as record 36 (03-Aug,
  ₹29,000, INV-2026-028, four paid installments totalling ₹29,000). Its phantom ₹30,000
  inflates his profile's Combined Total Fee to ₹59,000 when only ₹29,000 is real. Delete
  or merge is the user's call.

## Additional Discount reason — DONE and DEPLOYED (2026-08-04)

The ask, with a screenshot of the Admissions form: an "additional discount type" dropdown
(online mode / package course / Hybrid mode / other: specify) with a second field that
appears once "other" is picked. **Naming collision worth remembering:** what the user
calls a *type* is a *reason*; a dropdown literally named `adm-manual-discount-type`
already existed for percent-vs-₹, so the new one is named `…-mdisc-reason` throughout.

### The four decisions the user gave — do not re-litigate these

1. **All 3 discount places** — Admissions form, "+ Add Invoice" modal (`ci-`), Revise/Edit
   Invoice modal (`ri-`). Those are the *only* three forms in the app that can set a
   manual discount; the add-course path hardcodes zero discounts.
2. **The specify box appears only for "Other"**.
3. **Required whenever the discount is > 0** — saving is blocked without it.
4. **Store, don't print** — visible inside the ERP for reporting; the student's
   invoice/receipt still shows only "Additional Discount − ₹X".

### Schema — migration 0006, applied to RDS

`invoices.manual_discount_reason TEXT` + `invoices.manual_discount_note TEXT`, both
nullable. Reasoning is written out at length in
`backend/migrations/0006_add_manual_discount_reason.sql`; the parts that matter later:

- **Slugs are stored, labels are shown.** Renaming "Online mode" in the dropdown later
  must not orphan historic rows.
- **`invoices` only, never `students`.** `students.manual_discount_amount` is a DERIVED
  SUM over the live invoices, recomputed by `syncStudentFeesFromInvoices()`. One reason
  column there could not represent a person holding two invoices discounted for two
  different reasons, and the next resync would contradict whatever was written.
- **The 20 pre-existing discounted invoices keep NULL.** Their reason genuinely is not
  known; writing `'other'` would be a fabricated financial record. Any report over these
  columns must read NULL as "recorded before this was captured", NOT as "no reason".
- **No CHECK constraint**, deliberately: the rule is conditional ("required only when the
  amount > 0") and those 20 historic rows violate it, so a table CHECK would either
  reject them or need a `NOT VALID` escape hatch that no longer checks what it claims to.
- `backend/database.js` and `backend/schema.sql` were updated for source fidelity, but
  **database.js is not in the deploy MAP**, so this migration file is what actually
  created the columns. Local and production share ONE database, so applying it once
  covered both.

### Backend — `backend/routes/students.js`

`DISCOUNT_REASONS` (slug → label) plus one validator, `resolveDiscountReason()`, which
normalises the slug (trim/lowercase/`[\s_]+`→`-`), returns `{reason:null,note:null}` when
the amount is not > 0, and otherwise demands a known slug and — for `'other'` — a
non-empty note capped at 300 chars. Three call sites: `POST /students`,
`POST /:id/course-invoice`, `POST /invoice/:invoiceNumber/reissue`.

Two subtleties:
- In `POST /students` the check runs **before** the discount-ceiling/approval block, so a
  missing reason cannot leave a half-created admission behind.
- Reissue **inherits** the cancelled invoice's reason when the key is `undefined`. Sending
  an empty string is different from sending nothing: empty means actively cleared.

All three invoice INSERTs gained the two columns; the add-course INSERT (hardcoded zero
discounts) correctly did not.

### Frontend — `frontend/legacy/index.html`

Main script: `DISCOUNT_REASONS`, `discountReasonOptionsHtml()`, `toggleDiscountNote()`
(reveals for `'other'` and **clears the note on the way out**), `readDiscountReason()`,
`discountReasonLabel()`. `readDiscountReason` is handed the *computed* discount amount —
10% of a zero fee is a zero discount, and demanding a reason for it would block no-fee
admissions.

**THE TRAP — `renderInvoiceViewer(cfg)` (~line 12654).** Its source is stringified via
`renderInvoiceViewer.toString()` into `window.__invoiceViewerSrc` and executed inside the
separate `invoice-view.html` popup document. **It can reach nothing from the parent page
scope.** I first wrote the `ri-` modal calling the parent's `esc`,
`discountReasonOptionsHtml`, `toggleDiscountNote` and `readDiscountReason` — all four
would have thrown ReferenceError in the popup and silently broken Edit/Reissue Invoice.
The viewer therefore carries deliberate local copies (`DISC_REASONS`, `attrEsc`,
`discReasonOptions`, `discReasonLabel`, `toggleDiscNote`, `readDiscReason`). **These two
lists must be kept in step** — `scripts/test-discount-reason-drift.js` evaluates both
literals straight out of the shipped file, plus the server's whitelist, and fails if they
disagree (7/7 passing). Run it after touching either list.

"Store, don't print" is satisfied by reusing the popup's existing
`@media print { .no-print { display:none } }`: the reason renders as a `no-print` row in
the invoice table, so it shows on screen but vanishes from print and Save-as-PDF.
`backend/pdf-docs.js` is untouched, so the emailed PDF never carries it.
`GET /students/invoice/:invoiceNumber` uses `SELECT inv.*`, so the columns arrived free.

### Verification and deploy

Column/placeholder parity on all four invoice INSERTs (18/18, 18/18, 21/21, 16/16);
`node --check` on students.js; inline `<script>` parse check on index.html because
`deploy-changes.sh` cannot syntax-check .html; a self-containment scan of the injected
viewer; server-side validator 14/14, shared client helpers 20/20, drift guard 7/7 — all
run against source *extracted from the shipped files*, not retyped.
Deployed `backups/deploy-20260804-083444`, pm2 restart #145, health 401/401, all four
remote copies md5-identical (`students.js` f6ba7a8e, `index.html` 26ee14d7).

### Consequences to remember

- The dropdown is **required only above zero**, so existing zero-discount flows are
  untouched and no historic row was rewritten.
- Reports grouping by `manual_discount_reason` must handle NULL as "unrecorded"; there
  are 20 such invoices.
- Not yet exercised end-to-end against live data — a real save through each of the three
  forms still wants a human pass (see Other open items).

## No automatic customer emails — DONE and DEPLOYED (2026-08-04)

The ask: *"while creating a student or creating the admission or converting lead to
admission dont trigger the email automatically for both credentials and invoice and
receipt. give seperate buttons to send credentials and separate buton for sending invoice
and reciept. if they want they can send if they dont want let them not send."*

**All three of those phrasings are ONE code path.** Converting a lead just pre-fills the
Admissions form (`convertLeadToAdmission` → `openAdmissionModal`) and saves through
`saveAdmissionAPI` → `POST /students`. There is no separate conversion endpoint to fix.

### The five automatic senders that existed, and what happened to each

| Where | What it sent | Now |
|---|---|---|
| `POST /students` | welcome credentials to the student | removed |
| `POST /students` | student's login details to the guardian | removed |
| `POST /students/bulk-import` | credentials, once per imported row | removed |
| `PUT /fees/installments/:id/pay` | `notifyPaymentReceived` — email **and WhatsApp** | removed |
| `saveAdmissionAPI` (frontend) | `POST /students/email-docs`, invoice + receipt PDFs | removed |

The payment one was not in the original ask and was found by tracing: the "record first
payment" checkbox on the admission form calls `/pay`, so admitting a student fired a
"Payment Received" mail too. The user chose **silent everywhere**, so ordinary fee
collection from the Fees screen no longer notifies either — one rule, not two.

**`POST /fees/installments/:id/verify-payment` IS STILL AUTOMATIC ON PURPOSE.** That is
the *student* paying online via Razorpay, sitting in front of the result waiting for
confirmation. Withholding it would look like the money vanished. There is a comment in
the file saying so, and `scripts/test-no-auto-email.js` asserts it still fires — if that
assertion ever fails, somebody "consistency-fixed" it.

### The four decisions the user gave — do not re-litigate these

1. **Silent everywhere** for the payment notification, not just at admission.
2. **Send Credentials resets the password** to `student123` and sets
   `must_change_password=1`.
3. **Buttons live in one row on the student profile** — not as a prompt after saving.
4. **Bulk import is silenced too.**

### Why the credentials button resets the password

`users.password_hash` is bcrypt and cannot be read back, and **nothing records whether a
student has changed their password since admission** (`POST /students` inserts the user
without touching `must_change_password`, so 0 means "never asked", not "unchanged"). An
email asserting "your password is student123" would therefore be a guess. The button
instead *makes the statement true*: fresh hash + `must_change_password=1`, so the mail is
accurate and the student is forced to choose their own password at first sign-in.

The cost is real and the UI says so before sending: pressing this for a student already
using the portal invalidates the password they were using. `uiConfirm` spells that out
with an explicit "Reset & Send" button. Accurate email over convenient email.

### `POST /students/:id/send-credentials`

Guarded by **`canSaveAdmission`**, i.e. exactly the people who could already cause this
email by creating the admission — not narrowed to admin (that would take a job
counsellors already do away from them), not opened wider (it rewrites a credential).

Order of operations matters: it **checks that a send is possible before resetting**, so a
student is never left locked out of a password nobody was told about. If every send then
fails it returns 502 but says `password_reset: true` and repeats the new password in the
error text, because the old one really has stopped working.

Sends to the student's own inbox and, separately, to `students.parent_email` (the guardian
gets the *student's* login, not an account). An `@rooman.local` address is one we
generated for a student who gave no email — it is a valid login with no inbox, so it is
never attempted. 400 when there is neither a student inbox nor a guardian one.

### The Send block on the profile — `_renderSendRow` / `_wireSendRow`

Sits directly under the identity summary in `openStudentModalAPI`, in **both** the
single-record and multi-course branches. Three sends: Credentials, Email Invoice, Email
Receipt.

- **The document dropdowns name the exact document.** A person with three courses has
  three invoices, so a button labelled only "Email Invoice" would be a guess. Built from
  every sibling record's `invoices` / `installments`.
- **Cancelled invoices and voided receipts are excluded.** Re-sending one would contradict
  the live document the customer already holds. Invoices are also deduped by number so a
  reissued invoice offers only its surviving revision.
- **Credentials stay enabled when only the guardian has an inbox; the documents do not** —
  `/email-docs` delivers to the student's own address only.
- Handlers are attached in `_wireSendRow` after the markup exists, not as inline
  `onclick`, because the student's name goes into the confirmation text and quoting a name
  like O'Brien inside an attribute inside a JS string is how this file has been bitten
  before.
- **Drift risk that is now tested:** the document button ids are *built*
  (`'sv-send-' + kind`), so markup and wiring agree only while `docPicker()` and
  `wireDoc()` are called with the same kind strings. Rename one and you get a button that
  renders perfectly and does nothing, with no error. `test-no-auto-email.js` compares the
  two call sites.

Saving an admission now toasts "Invoice … raised. No email was sent — use the Send buttons
on the profile" (new `.toast.info` style in styles.css — a neutral notice, not a warning,
because nothing went wrong). Staff used to the automatic send would otherwise assume the
documents went out.

### New scripts (dev-only, deliberately NOT in the deploy MAP)

- `scripts/test-no-auto-email.js` — 19 assertions. A **regression guard, not a behaviour
  test**, because the failure mode is someone helpfully re-adding a `notify.…` call to a
  create path: nothing would break, the server would boot, and customers would silently
  start receiving mail again. It slices each route handler out of the shipped source,
  strips comments (so a comment *describing* a removed send is not mistaken for one), and
  asserts the absence.
- `scripts/test-send-row.js` — 23 assertions on `_renderSendRow` extracted from the
  shipped index.html, covering cancelled/voided exclusion, reissue dedupe, placeholder
  addresses, guardian-only, multi-course, nothing-billed-yet, and HTML escaping.
- `scripts/check-inline-js.js` — parses index.html's inline `<script>` with `vm.Script`.
  Generalises the check that has to be run by hand every time, since `deploy-changes.sh`
  runs `node --check` on .js only and a syntax error in the .html passes the deploy AND
  the health check (the server is fine; the browser is not).
- `scripts/test-discount-reason-drift.js` — from the previous feature, 7 assertions.

### `deploy-changes.sh` health check fixed (worth knowing)

The first attempt at this deploy **rolled itself back on healthy code.** The script did
`sleep 6` then treated a single curl `000` as "APP DOWN". Boot runs the whole
`ALTER TABLE … IF NOT EXISTS` list against RDS before it listens, and on a busy instance
that exceeded 6s. Verified afterwards that the rollback was clean — all four files were
byte-identical to their pre-deploy hashes — and that the app was in fact serving user
traffic throughout.

The check now **polls for up to 60s** and only rolls back if nothing ever answers. A false
rollback is not a safe default: it reverts correct code and restarts a live app a second
time for nothing. The re-deploy passed on attempt 1.

### Verification and deploy

`node --check` on students.js and fees.js; `check-inline-js.js` clean on index.html and
invoice-view.html; 19/19 no-auto-email; 23/23 send-row; new requires (`bcryptjs`,
`lib/base-url`) confirmed resolvable. Deployed
`backups/deploy-20260804-090614`, pm2 restart #148, health 401/401 on the first attempt,
**all eight** remote copies md5-identical (students.js d19c3435, fees.js 1687479b,
index.html 79a9777e, styles.css 2c7dc3f0), `send-credentials` confirmed present in the
flat `routes/students.js` that pm2 actually runs.

### Consequences to remember

- **No customer email now leaves the system on its own except the Razorpay
  self-service confirmation and the refund notice.** If a user reports "the student never
  got their invoice", the answer is almost always that nobody pressed the button.
- **Sending credentials logs the student out** in effect. Expect support questions.
- Not yet exercised against live data — pressing Send Credentials on a real student
  rewrites their password, so it needs the user's say-so on whom to test with.

## Edit Invoice — course fixed, fee editable, plan control — DONE and DEPLOYED (2026-08-05)

Triggered by a screenshot of the Edit Invoice modal holding the junk course value "CDNW":
*"while editing the invoice y course fee is not fetching autmatically and y dropdown is not
showing"* → *"allow edit invoice not the course. make it fix."* → *"now while creating the
invoice we have have given install ment plan for the total fee. in the same way we need to
do"* → and finally, after seeing the finished locked form, *"allow user to edit the fee"*.

### The settled rules — do not re-litigate these

1. **The course NAME is fixed.** No text box, no dropdown. A typeable course box is how
   "CDNW" replaced a real course name. `#ri-course` is `type="hidden"` in edit mode, and
   the names in the save payload come from `cl.lines`, never read back out of the DOM.
2. **The FEE is editable, one box per course.** This reversed an earlier decision — the
   fees were locked until the user said "allow user to edit the fee" (twice).
3. **The boxes OPEN on the fees the invoice recorded, never on master fees.** INV-2026-013
   bills AI Foundation at ₹21,000 against a ₹30,000 master, so fetching masters would move
   the total by ₹9,000 just by opening the form. The master is consulted only to ANNOTATE
   the difference in amber text.
4. **One invoice can cover several courses** (tick three at admission → ONE invoice + ONE
   schedule). All lines show with their fees and a total, not glued as "A + B + C".
5. **Edit Invoice has the creation form's plan control** (Full / 3 / 6 / Custom) plus
   "Re-split remaining", which rebalances **unpaid rows only** — paid rows have receipts.
6. **Reissue Corrected Invoice is untouched.** That flow exists to correct a wrong COURSE,
   so it keeps its free-text course field and its typeable base fee, and gets no plan
   control. Every markup change is inside `if(editing){…}`.

### Two shapes, because the data has two shapes

`courseLines(inv)` decides. Where `course_items` is trustworthy → one `[data-cfee]` box per
course, base fee hidden and computed as their SUM. Where the split was never stored (an
older reissue flattened it) → courses listed name-only with ONE visible editable
`#ri-base`, plus an amber note saying the fee can only be corrected as one total. Exactly
one `#ri-base` is emitted either way, so `getElementById` stays unambiguous.

### The live data-loss bug found on the way

Every reissue was flattening `course_items` into one glued line. Already permanently
damaged: **INV-2026-013** `[{AI Foundation,21000},{Professional in Cyber Security
Expert,30000}]` → `[{"AI Foundation + Professional in Cyber Security Expert",51000}]`, and
**INV-2026-050** the same way. **Unreconstructable**, because a course's billed fee is not
its master fee. Fixed by carrying items forward when the course name is unchanged and the
lines still sum to the new base.

### Backend — `backend/routes/students.js`

- `validateCourseItems(courseItems, base, origItems)` — extracted as a top-level function
  specifically so the suite can EXECUTE it. Returns `{items}` or `{error}`. Refuses: not an
  array / empty, an unnamed line, a NaN or negative fee (`Math.round(Number(undefined))` is
  NaN and would poison the sum), lines that do not equal `Math.round(base)`, and any change
  to the SET of course names when the original had a readable split (order-, case- and
  padding-insensitive). A rejected split is a **400, never a silent fallback** — falling
  back is what flattened the courses.
- `POST /invoice/:invoiceNumber/reissue` destructures `course_items` and prefers it over the
  carry-forward. `course_items === undefined` leaves Reissue behaving exactly as before.

### Proof

`scripts/test-invoice-edit-course-plan.js` 139 assertions,
`scripts/mutate-invoice-edit-course-plan.js` 86 mutations all caught. `courseLines`,
`feeBoxItems`, `syncCourseFees`, the plan helpers and `validateCourseItems` are all
EXECUTED, not regex-matched. `scripts/verify-invoice-course-lines.js` (read-only, one
SELECT) runs the shipped `courseLines` over all 32 real invoice rows and adds a **round
trip**: open Edit Invoice, save without touching a fee, and the server must accept it —
0 rejected, 0 threw, 0 empty, 0 wrong total, and every itemised invoice's lines already sum
to its base fee.

### Verified in a real browser before deploy

Not just tests. Opened `invoice-view.html?n=INV-2026-032` on localhost, read the modal DOM:
name `Professional in Cyber Security Expert`, box `30000`, total `₹30,000`, hidden
`ri-course` correct. Live proof the name renders — the user twice reported it "missing".

**The likely cause of that report, worth remembering:** `invoice-view.html` caches
`renderInvoiceViewer`'s source in **that tab's sessionStorage** (`invoiceViewerSrc`). On
reload it only refreshes from `window.opener.__invoiceViewerSrc` if the ERP tab that opened
it still exists; otherwise it re-runs the cached copy. **A long-lived invoice tab replays
pre-change code.** Tell the user to close the invoice tab and reopen it from the ERP (Fees →
invoice number) rather than reloading.

### Still open on this

- The course name renders as plain text with no field styling. Offered to give it a proper
  greyed read-only field look; the user pushed to production before answering.
- INV-2026-032's stored `fee_plan` is `custom` while its rows are a clean 3×₹10,000, so the
  document heading says CUSTOM and the form's dropdown says "3 Installments". Self-heals on
  the next save, since `newPlan` is derived from the rows.

### Local server note

`node backend/server.js` needs **node 20+** on this machine
(`~/.nvm/versions/node/v20.20.2/bin/node`). System node is v18.19.1 and `pdf-parse` needs
`process.getBuiltinModule`, so syllabus.js throws on require under 18.

## In-place receipt EDIT — DONE and DEPLOYED (2026-08-05)

**This section supersedes "Edit removed from Payment History" below.** That entry says
`openEditPaymentModal()` is UNREACHABLE. It is reachable again — but from the receipt
viewer, admin-only, and it now writes a revision trail, which is exactly the objection
that got it removed from Payment History. **Payment History itself is unchanged**: no Edit
button there, and `confirmDeletePayment()` is still unreachable. The comment on those rows
was updated to say so.

### The requirement, as the user stated it

> *"edit button is not showing in the reciept Y?"* /
> *"if you add dont allow to chnage the contact detail."* /
> *"now payment details he can edit. and once the ammount is changed then what will hapen to invoice?"* /
> *"if the mail is send then we need to maintain the rev1,rev2...etc if not no"* /
> *"dont touch the cancel and reissue let it be same as like now / now only change in edit everything in place"* /
> *"you need to make sure that it will not effect to any existed changes"*

AskUserQuestion answers: amount **is** editable in the Edit form; the receipt number **does
not** change on an edit; unsent receipts log who and when **silently**.

### The design decision that matters — in place, NOT a new row

The invoice revision path inserts a new row and stamps the old one `is_cancelled=1`. Copying
that here would have re-imported the bug fixed the same morning (see "Edited invoices no
longer report as CANCELLED"): a *corrected* document showing up under the red
"⚠ Cancelled documents" notice. An in-place edit writes **no** cancellation flag and inserts
**no** row, so a corrected receipt is *structurally incapable* of landing in the cancelled
bucket. That is the whole reason for the shape of this feature.

### The rules

- **Admin only**, on both routes (`requireRole('admin')`).
- **Editable:** payment mode, reference/UTR, payment date, amount. Nothing else.
- **Never editable from here:** name, contact, address. The form has no such fields.
- **`receipt_number` and `student_id` are never in the UPDATE.** Locked by test and mutation.
- **Revisions are gated on delivery.** `receiptChainSent(installmentId)` (migration 0007 +
  `backend/lib/doc-sends.js`) walks `cancels_installment_id` in BOTH directions, bounded at
  200, so a receipt that replaced an emailed one counts as sent. If sent: the CURRENT values
  are snapshotted into `installment_revisions` **under the revision they belonged to**, then
  `revision` is bumped. If not sent: `edited_at`/`edited_by` are stamped and nothing else —
  the silent log the user asked for. `edited_at`/`edited_by` are stamped on EVERY edit.
- **One clock read per edit.** The row and the snapshot share ONE `stamp` from
  `to_char(now(),'YYYY-MM-DD HH24:MI:SS')`, so history can never disagree with the row.
- **No phantom revisions.** Only genuinely differing fields reach `sets[]`; `paid_date` is
  compared on `.slice(0,10)` so a stored time is not mistaken for a change; an
  otherwise-unchanged save returns `Nothing to update`.
- **Nothing is emailed.** The endpoint returns `email_sent: false`. Consistent with the
  "no automatic senders" rule.
- **Cancel / Reissue untouched**, per the explicit instruction. Still draws a fresh receipt
  number and links `cancels_installment_id`. There is a test asserting this did not move.

### The answer to "what happens to the invoice when the amount changes"

**Nothing needs to happen.** `amount_paid` is derived, not stored:
`SUM(amount) FROM installments WHERE student_id=? AND status='paid' AND COALESCE(is_cancelled,0)=0`
— **per student, not per invoice.** There is no field to synchronise. The Edit form says this
in plain words so the admin is not guessing.

### The asymmetric overpayment guard — and the defect the suite caught pre-deploy

**Only an INCREASE is guarded.** A student can already be over-collected without anyone
mistyping anything: void or reduce an invoice after the money came in, and total billed drops
below total paid. Testing the resulting total alone would then refuse a **reduction** too —
the one edit that repairs the situation. The guard would lock the books in the broken state
it exists to prevent.

The first version did exactly that (`others + newAmt > billed`, direction-blind). The
regression suite found it **before deploy**. Fixed to `if (billed > 0 && newAmt > oldAmt)`,
locked by two mutations. Measured against production: **zero students are currently
over-collected**, so this is insurance, not an active bug.

### Files (3 logical files, 6 md5 lines — the deploy surface)

| file | old md5 | new md5 |
|---|---|---|
| `routes/fees.js` + `backend/routes/fees.js` | `c88b7e0f` | `16710423` |
| `pdf-docs.js` + `backend/pdf-docs.js` | `c37a6e17` | `477698cb` |
| `public/index.html` + `frontend/legacy/index.html` | `f2213959` | `894aa092` |

- `backend/routes/fees.js` — `PUT /installments/:id/payment-details` (the in-place edit) and
  `GET /installments/:id/revisions` (admin, LEFT JOIN users for `edited_by_name`,
  ORDER BY revision ASC). Refusals: 404, not-paid, refunded, and cancelled → *"This receipt
  is cancelled. Use Reissue Receipt to issue a corrected one."*
- `backend/pdf-docs.js` — `renderReceiptHtml(i)`'s `No:` line now carries `(Rev N)` when
  `Number(i.revision) > 1`, so the **emailed PDF cannot disagree with the screen**.
  (Nearly shipped as `Number(r.revision)` — the function's parameter is `i`, not `r`. Caught
  by reading the signature; a mutation now locks the variable name.)
- `frontend/legacy/index.html` — `#receipt-edit-btn` in the receipt footer beside Cancel;
  visibility `(!isCancelled && i.status === 'paid' && Number(i.is_refunded) !== 1 && isStaff)`;
  `editReceiptFromModal()`; `_loadReceiptRevisions(id)`; `openEditPaymentModal(id, row, onSaved)`
  rewritten with five fields `#ep-mode #ep-ref #ep-date #ep-amount #ep-reason`.

### Frontend details worth not re-deriving

- **`Rev N` is blank at Rev 1.** `revNum > 1` gates the label, which is why deploying this
  changed the appearance of exactly **zero** existing receipts.
- **The history panel sits OUTSIDE `receipt-print-area`** (`<div id="receipt-revisions">`
  after the print area closes), so an audit trail never prints on the customer's receipt.
  A test proves this *structurally* by counting `<div`/`</div>`, not positionally, and bans
  writes to `receipt-print-area').innerHTML`.
- `_loadReceiptRevisions` is admin/Rev>1 only, **not awaited**, and re-checks
  `Number(_currentReceiptId) !== Number(id)` before writing, so a slow response cannot staple
  one receipt's history under another's. It swallows its own errors — an audit panel must
  never block or bury the receipt — and `esc(...)` every field. **The helper is `esc(`, not
  `_esc(`** (line ~6865); `_attrEsc(` is a different function.
- The delivery note in the form is **definite only when provable**: `!!i.first_sent_at` →
  names Rev N and Rev N+1; otherwise the softer "if this receipt has already reached the
  student…". Do not make it assertive; the payload does not always carry send state.
- `dismiss` also calls `onSaved`, so Cancel returns the user to the receipt they came from.

### Migration 0008 — and the fact that migrations are NEVER deployed

`backend/migrations/0008_receipt_in_place_revisions.sql` adds `revision INTEGER DEFAULT 1`,
`edited_at TEXT`, `edited_by INTEGER REFERENCES users(id)`, backfills `revision = 1`, and
creates `installment_revisions` (+ index on `(installment_id, revision)`).

**`backend/database.js`, `schema.sql` and `migrations/` have NO MAP entry and are never
deployed.** Production's `database.js` has 70 self-heal ALTERs but not this one, so the
schema change had to be **applied by hand**. The boot self-heal added to `database.js` serves
fresh installs and local dev only.

**Ordering used, and it is the safe direction:** migration applied FIRST, code deployed
after. Additive DDL is invisible to the running old code (`SELECT i.*` just returns columns
the old frontend ignores). Deploying code first would 500 every edit attempt.

`installments` exists in **two** schemas — `public` (live) and `backup_ist_shift` (a stale
20-column snapshot from migration 0003). `search_path` is `"$user", public`. Before running
the DDL: `current_schema()` = `public`, no `postgres` schema exists, `'installments'::regclass`
resolves to public. After: public went 24 → 27 columns, `installment_revisions` created in
`public`, all 63 rows at revision 1, 0 NULLs, and `backup_ist_shift.installments` **still 20
columns**.

### Measured impact on live data (before touching anything)

63 installments · 45 paid · **43 editable** · 2 cancelled · 0 refunded · 40 already emailed ·
**0 over-collected students**. All 63 sit at `revision = 1`, where the label renders blank —
**nothing existing changed appearance**. 40 of the 43 editable receipts are already emailed,
so their first correction cuts Rev 2; the other 3 get a silent stamp only.

### Proof — three independent layers

1. **`scripts/test-receipt-in-place-edit.js`, 113 assertions.** Loads the **real shipped
   router** by intercepting `Module._load` and swapping only its dependencies — it does not
   slice source. Covers admin-only, the never-written columns, all four writable fields,
   sent-vs-unsent, no-phantom-revisions, every refusal, the guard *and its asymmetry*, that
   nothing is emailed, that Cancel/Reissue still works, plus the button predicate and
   `revLabel` **extracted and executed**, the `ep-*` ids as an exact whitelist, and the PDF
   marker.
2. **`scripts/mutate-receipt-in-place-edit.js`, 66 mutations, 66 caught.** Mutates all three
   files, backs up and restores in a `finally`, requires **exactly-once** anchors, separates
   parse-breakers via `parsesOk(target)`, and ends on `all sources restored: true`.
3. **`/tmp/verify-edit.js`, 49 checks against a REAL Postgres** with 0008 applied, driving the
   real handler with `../lib/doc-sends` loaded **for real** (only `../database` swapped),
   because `receiptChainSent` is the gate under test. Fixtures: unsent, emailed, and
   emailed-then-cancelled-then-replaced (the chain case). Throwaway; not in the repo.

**Project-wide after this work: 10 suites / 358 assertions green, 3 mutation harnesses /
128 mutations all caught, `check-inline-js.js` clean.**

### Six mutations that were NOT caught on the first harness run

Each was a real weakness in the tests, not in the product. Worth remembering as a checklist:

1. Revision assertions read the **response**, which recomputes `cur+1` independently — a
   wrong *written* value hid. Fixed by asserting the `set` map built from the actual SQL.
2. A **constant clock stub** made "reads the clock once" *equivalent* to reading it twice.
   Fixed by returning a distinct value on every call.
3. The overpayment-message assertion passed **for the wrong reason** — `otherPaid: 0` made
   the computed maximum coincide with the billed total. Fixed with `otherPaid: 5000`.
4. The history-panel test was **positional**, and the mutant's replacement still contained the
   literal. Replaced with the structural div-balance test.
5. Escaping was checked as "does `esc(` appear anywhere". Fixed by naming all five fields.
6. Same root cause as 1.

Also: three of my own test bugs, all from **regexes matching my own new prose comments**
(`stripComments()` now runs on those scans) or counting footer buttons as form fields. And two
**broken mutation anchors** — `'Receipt not found'` appears 6× and
`const nextReceiptNumber()` call appears 3× (lines 158/222/802); the latter needed a
three-line anchor. **The harness's exactly-once check is what surfaced both** — keep it.

### Deploy and verification (2026-08-05)

`backups/deploy-20260805-061112`, pm2 restart #157, `node --check` passed, health `401/401`
after 1 attempt. All six remote md5s verified with **absolute** `/home/ubuntu/rooman-erp/...`
paths (the three-copy trap). No stray third copy of `fees.js` or `pdf-docs.js`.
`GET /login` serves 1,258,888 bytes = the local file exactly. Both new routes answer **401,
not 404**, so they are registered. Post-deploy DB: 63 rows all at revision 1, 0 edits,
0 snapshots, 43 editable, 2 cancelled. App log clean apart from the pre-existing
`express-rate-limit` trust-proxy warning.

## Edit removed from Payment History — DONE and DEPLOYED (2026-08-04)

Request, verbatim: *"in payment history remove the edit"* (with a screenshot of Fees & Dues
→ Payment History showing `View Receipt · ✎ Edit · ↵ Refund` on each row).

Removed the `✎ Edit` button from the live-payment branch of the Payment History rows in
`frontend/legacy/index.html` (~line 15801), along with the now-unused
`const canEditPay = canRevise` above it. `canRevise` itself stays — the VOID branch still
uses it for "↺ Record Revised Payment".

**Partly superseded on 2026-08-05** — see "In-place receipt EDIT" above. Payment History is
still Edit-free, but `openEditPaymentModal()` is no longer unreachable: it is now reached from
the receipt viewer, admin-only, with a revision trail. The "no trail" objection below is what
that trail answers.

`openEditPaymentModal()` was **kept, not deleted**, and marked UNREACHABLE in its header
comment, matching how `confirmDeletePayment()` was already handled. It is the reference for
what a correction has to write, and the void/revise path is the intended replacement.

Why the button was worth removing rather than just hiding behind a permission: it changed a
receipt's payment mode / reference / date **in place**, on a document the customer already
holds, with no reissue. The paper and the database could disagree with nothing to show it
had happened. Refund and void/revise both leave a trail; that comment now sits on the rows
so the reasoning survives.

Deployed `backups/deploy-20260804-091610`, pm2 restart #149, health `401/401` after 1
attempt, both remote copies `ba94c3c0`. Verified on the flat `public/index.html` that the
only two remaining mentions of `openEditPaymentModal` are the comment and the declaration —
no `onclick`. `check-inline-js.js` clean.

Note: rows in the other fee tabs were left alone; only Payment History was asked about.

## Draft-until-sent invoices — STAGE 1 (send tracking) DONE and DEPLOYED (2026-08-04)

Built in three stages because each depends on the last. **Stage 1 is deployed. Stages 2 and 3
are NOT built.**

- **Stage 1 — DONE:** record and show whether a document has reached the customer.
- **Stage 2 — NOT BUILT:** the draft-mode edit path (overwrite in place, no revision bump,
  audit each field change) versus the issued-mode ceremony.
- **Stage 3 — NOT BUILT:** the Send now / Not yet prompt after saving an admission.

### Stage 1, what shipped

`backend/migrations/0007_track_document_sends.sql` — APPLIED to the shared RDS instance
(covers local + production). Four columns on BOTH `invoices` and `installments`:
`first_sent_at`, `first_sent_to`, `last_sent_at`, `send_count`. Mirrored by hand into
`backend/database.js`'s boot ALTER list as convention requires (that file has no MAP row, so
its copy does not ship — the migration is what created the columns).

Result of the backfill: **invoices 9 sent / 18 unsent, installments 39 sent / 22 unsent.**

The backfill cutoff is the exact deploy that removed the automatic sends,
`2026-08-04 09:06:14`. `invoices.created_at` carries a time so this is precise, not a
whole-day guess. Reading the data first turned out to matter: **18 of the 27 invoices were
created by real users after 09:06 this morning**, all genuinely unsent, so a cruder
"everything historic is sent" rule would have been wrong about two thirds of the table.

The backfill is **deliberately over-inclusive** for pre-cutoff rows because the two errors are
not symmetrical: a false "sent" costs an unnecessary reason and revision (annoying, never
dangerous); a false "unsent" permits a silent unrecorded edit to a document the customer is
holding. `first_sent_to` gets the sentinel `'(not recorded - sent before tracking existed)'`
rather than a made-up address — a report must read that as "sent before tracking", not as a
recipient, and it also makes the guessed rows identifiable if the rule is ever reversed.

`backend/lib/doc-sends.js` — NEW shared module, `markDocumentSent` / `invoiceNumberSent` /
`receiptChainSent`. Shared rather than inline in both routes so the answer cannot come out
differently on two screens. **MAP rows added for both `lib/doc-sends.js` and
`backend/lib/doc-sends.js`** — same dependency shape as `lib/base-url.js`; without both,
routes/students.js throws MODULE_NOT_FOUND the first time Send is pressed. Verified on
production that `require('./lib/doc-sends')` resolves and exports all three.

**THE RULE THAT MUST NOT BE SIMPLIFIED:** sent-ness is read PER INVOICE NUMBER via
`EXISTS (SELECT 1 FROM invoices x WHERE x.invoice_number = inv.invoice_number AND
x.first_sent_at IS NOT NULL)`, never as a single-row `first_sent_at IS NOT NULL`. Writes stamp
ONLY the row actually emailed — the honest record of which revision the customer holds — so
reads must aggregate. The tempting "copy the stamp onto every row sharing the number" would
make reads a one-column check but breaks silently the first time an insert path forgets to
propagate. An aggregate cannot be forgotten. Receipts differ: a corrected receipt takes a
fresh number, so a row IS its own document; `receiptChainSent` walks
`cancels_installment_id` both ways, **bounded at 200** because that column has no constraint
preventing a cycle and an unbounded walk would hang a request rather than fail it.

`POST /students/email-docs` now stamps on success only (a failed send leaves the document a
draft, which is correct — nobody saw it), inside try/catch so a stamping failure cannot report
a delivered email as failed, and passes `{ module: 'invoice-receipt' }`. **That last one fixed
a real gap:** every document send was previously logged to `sent_emails` with `module` NULL,
indistinguishable from any other mail, so Sent Mails could not filter to them.

`_sentBadge(doc)` in index.html — ONE badge used on All Invoices, All Receipts, Payment
History, and the profile schedule. **Three states, not two:** `Not sent` (draft, free to
correct), `✓ Sent <date>` (this row went out; tooltip carries recipient, total count, and the
last send if different), and `✓ Issued` — the number was emailed under a DIFFERENT revision,
so the customer holds a superseded copy. That third state is the whole reason it is not a
boolean, and it is exactly what a reissue produces. Unpaid installments get NO badge: a slot
with no receipt number is not a document, and "Not sent" on it would imply a missing action.

The Send row's dropdowns mark already-sent documents inside the OPTION TEXT (`✓ sent
2026-08-04`), not beside the select — a `<select>` collapses to one line, so a badge outside it
would describe whichever option happened to be selected, useless for choosing between them.

`scripts/test-sent-tracking.js` (25/25). The load-bearing assertion is *"a fresh revision of
an ALREADY-SENT number reads as Issued, not Not sent"* — a per-row check passes every casual
test and fails exactly there. Also asserts `number_sent === 'false'` is not truthy (a string
boolean through a bare check reads as sent, the dangerous direction), the sentinel is not shown
as an address, the chain walk stays bounded, stamping happens only inside `if (sent)`, the
module tag is present, and both MAP rows exist.

Deployed `backups/deploy-20260804-101535`, pm2 restart #150, health `401/401` after 1 attempt,
all 8 remote copies md5-identical (doc-sends `253a1ebe`, students.js `1aa9e227`, fees.js
`c88b7e0f`, index.html `8ed29d9c`). Other suites still green: no-auto-email 19/19, send-row
23/23, discount-drift 7/7, inline-JS clean on both HTML files.

### Deliberately deferred to stage 2

The invoice VIEWER popup shows no sent badge yet. `renderInvoiceViewer` is stringified via
`.toString()` into `invoice-view.html` and cannot reach `_sentBadge` in the parent scope, so it
needs a local duplicate — exactly the drift trap this file warns about elsewhere. Since the
Edit Invoice button lives in that popup and stage 2 changes what it does, the duplicate and its
drift test belong there, together.

## Draft-until-sent invoices — REQUIREMENT AGREED (2026-08-04)

Request, verbatim: *"now while creating the student or admission or convert student i could
have created the invoice and recipts. now i will get an option whethere i will send mail or
not. if i wont send mail then i can edit or cancel the invoices how many times i want but i
dont want trigger mail. now once user sends mail then i have to maintain the record that
sent recipt and incvoice."*

The user asked for the requirement to be explained back before any code was written, then
did not understand the three trade-off questions and asked again in plain terms. The second
explanation used a concrete Monday-morning walkthrough (₹30,000 → ₹25,000, three fixes, then
the PDF arriving stamped "Rev 4"). That landed. **Explain trade-offs as a story with real
numbers, not as an abstraction.**

### The agreed rule

An invoice has TWO LIVES divided by the FIRST EMAIL.

Before the first email it is a draft in all but name:
- edit fee / course / discount / schedule freely, any number of times
- the number NEVER gains a revision — the student's first copy reads plain `INV-2026-034`
- nothing is emailed at any point
- but EVERY edit is written to `audit_logs` (who, field, old → new), so "who dropped this
  fee on Monday?" is still answerable internally. The history exists; it just does not
  follow the document out of the building.

After the first email:
- correcting demands a reason, warns first, voids the old row, issues Rev 2 / Rev 3 —
  i.e. exactly the ceremony that exists today
- and prompts to send the corrected copy

**The sent-ness attaches to the invoice NUMBER, not to the row.** Voiding Rev 1 and creating
Rev 2 does NOT restore the pre-send freedom. Rev 2 is a correction the moment it exists,
even though nobody has received it. Confirmed explicitly by the user.

Receipts follow the same two lives; the only difference is the existing convention that a
corrected receipt takes a FRESH NUMBER rather than a revision.

### The three decisions (AskUserQuestion, all "Recommended")

| Question | Answer |
|---|---|
| Editing before send | **Stay Rev 1, log changes internally** — not "keep revisions", not "no history" |
| Void after send → free again? | **No — a correction from now on**, rule lives on the number |
| Send choice at save time | **Ask right after saving** (Send now / Not yet), profile buttons stay |

Note the third REVERSES this morning's "Student profile, one row / no prompt after saving"
decision. The profile Send row stays; a prompt is added on top of it.

### Known hole, told to the user up front

The system can only record what IT sent. A PDF downloaded and mailed from someone's own
Outlook, or printed and handed over at the front desk, leaves the invoice reading "not sent"
and still silently editable. Not closable in code. Flagged deliberately so it is not
discovered in three months.

### What exists already vs what is missing

Already true: no auto email anywhere (see the section above); manual Send buttons on the
profile; `sent_emails` central log written by `notifications.sendEmail()` with an admin
Sent Mails page over it.

Missing, and therefore the build list:
1. Per-document sent state. `sent_emails` records the MESSAGE but has NO structured link to
   the invoice — the number survives only as free text in the subject. Worse,
   `email-docs` calls `notify.sendEmail(to, subject, html, attachments)` with **no opts at
   all**, so `module` is NULL for every document send and Sent Mails cannot even filter to
   them.
2. A draft-mode edit path: overwrite in place, no revision bump, audit each field change.
   Must stamp all rows sharing the number, since sent-ness is per number.
3. The post-save Send now / Not yet prompt.
4. Sent / Not-sent indication on the invoice + receipt rows and the profile, so the state is
   visible before someone edits.

### Void / reissue as it actually works today (verified by reading, 2026-08-04)

- Invoice cancel (`POST /students/invoice/:invoiceNumber/cancel`, admin only, reason
  mandatory): sets `is_cancelled=1` + `cancelled_reason` + `cancelled_at` on the LATEST
  revision. Row never deleted.
- Invoice reissue (`POST …/reissue`, admin only, refuses unless already cancelled): inserts
  a NEW row with the **same `invoice_number`**, `revision = prev + 1`, `cancels_invoice_id`
  → the row it replaces. One number = a stack of revisions, exactly one with
  `is_cancelled=0`. Repeatable indefinitely.
- **Stale comment found:** the header above `/reissue` (students.js ~line 848) says it
  issues "a corrected invoice with a NEW number". It does not — line ~909 is
  `const invNo = orig.invoice_number;`. Harmless today, misleading to the next reader.
  Not yet fixed.
- Receipt cancel (`POST /fees/installments/:id/cancel`, admin only, reason mandatory):
  `is_cancelled=1` but **keeps `status='paid'`**, so it survives as an audit artifact while
  dropping out of every collected-total.
- Receipt revise (`POST /fees/installments/:id/revise`, admin only): new row, **fresh
  receipt number** (no revision column on installments), `cancels_installment_id` back-link,
  and walks that chain to the ROOT so all corrections share ONE `installment_number` —
  otherwise one payment corrected twice looks like three installments.
- All of cancel / reissue / revise already return `email_sent: false` and send nothing.

## What is PENDING — the original Audit Log request

From a Settings → Audit Log screenshot. Three asks; only the timestamps are fixed.

Decisions already given by the user:
- Timezone scope: "best fix and use indian time" ✅ done
- Operation detail: "Correct + plain sentence"
- User column: "Name, with email underneath"
- The 6 test audit rows: "Keep them"

Work remaining:

1. **Store the acting user's name.** `req.user.name` is in the JWT but never stored.
   - `backend/schema.sql:332-343` — `audit_logs` has no `user_name` column
   - `backend/middleware/audit.js` — logs `req.method` as `action`, `resource` =
     first URL segment, `resourceId` = second
   - `backend/routes/audit.js` — `SELECT * FROM audit_logs`, no join to `users`;
     needs a join to resolve names for pre-existing rows
2. **Descriptive Operation text** from the **full URL**, not method + first segment:
   - `POST students/email-docs` → "Emailed invoice INV-2026-034 to <student>",
     not "Created student (email-docs)"
   - `PUT fees/installments` → must read as recording a payment
   - `POST students/39` with a `label` body → must read as a document upload
   - Name the record rather than showing `#38`
3. **Name with email underneath** in the table:
   `frontend/legacy/index.html:10684-10751` — `AUDIT_VERB`, `AUDIT_RESOURCE`,
   `auditResourceLabel()`, `auditOperation(a)`, `loadAuditLog()`.
   Header is `<th>Date</th><th>Time</th><th>User</th><th>Role</th><th>Operation</th>`,
   currently renders `esc(a.user_email)`. Rows at 10737-10746.
4. **Add MAP rows for `routes/audit.js` AND `middleware/audit.js`** (flat + nested) before
   redeploying, or the change silently will not ship.

This is the next thing to pick up.

## Testing stage 1 (2026-08-04, after "how can i see the differnce" / "give me step by step and remove that file")

The user asked to be walked through seeing the difference, attaching a screenshot of the
**All Installments** tab — which is exactly the one tab that got NO badge (unpaid slots are
not documents). I first wrote this up as `TESTING-STAGE1.md`; the user then said
*"give me step by step and remove that file"*, so it was deleted and delivered in chat
instead. **Lesson: this user wants numbered steps in the conversation, not a document to
go and read.** Don't create side documents unless asked — PROJECT-STATE.md is the only file.
The facts below are kept because they are the test data.

Real state at the time of writing, queried live, so the guide names actual rows:

- **28 invoice rows: 10 sent, 18 not sent.** Sent = INV-2026-013 Rev 1+2 (27 Jul), 020
  (1 Aug), 023/024/025/026/028/029 (3 Aug), plus 049. Not sent = 032 … 048, including both
  revisions of 047. The split falls exactly on the 09:06:14 deploy cutoff.
- **45 paid receipts: 40 sent, 5 not.** Unsent live ones: REC-2026-029, 055, 059, 060.
- **The user already ran the live end-to-end test at 15:48 today** and it recorded correctly:
  INV-2026-049 first_sent 15:48:29 → khadar@rooman.com, **send_count 2**; REC-2026-061 same
  time, **send_count 1** (first mail carried both docs, second carried the invoice alone).
  `first_sent_at` correctly did NOT move on the second send. Both rows in `sent_emails`
  (ids 75, 76) carry `module = 'invoice-receipt'` — the new tag works.

**SAFETY FINDING worth remembering: there is no way to redirect a document email.**
`_renderSendRow` sends to `s.user_email` only; no override field exists. `students.email` and
`students.parent_email` are **NULL for all 27 students** — the addresses live in `users.email`
and they are **real Gmail addresses** (amruthap637@, hemanthj1095@, sankethr00@, …). Pressing
✉ Email Invoice on any student delivers to a real person instantly, no confirm, no undo. The
only safe test target is **Khadar Basha / KH2608027 / student 51**, whose login is
khadar@rooman.com. Any future "test a send" instruction must say this.

Also noted for later: `students.name` does not exist (it is `student_code` + a join to
`users.name`), and `sent_emails` uses `to_email` / `created_at`, not `recipient` / `sent_at`.

## FIXED: custom-plan students could not be edited at all (2026-08-04, deployed)

Reported as *"i am trying to add him inside a batch it is showing me the error y fee payment
is already done. y i am not able to add him inside the batch"* — Ankit Gupta (id 30,
MR2608017, fee_plan `custom`, total_fee 26000, batch_id NULL), whose fees were already paid.
Error toast: **"Each custom installment needs an amount"**.

Nothing to do with fees or with batches. `saveStudentAPI()` validated the custom-installment
schedule whenever `fee_plan === 'custom'`, on BOTH paths. But the schedule editor is
deliberately hidden on Edit — `applyStudentFormLocks()` (index.html ~14101) and
`onStudentFeePlanChange()` (~14264) both hide it, because `PUT /students/:id` neither sends
nor reads `custom_installments` (verified: it is not in the route's destructure at
students.js:1230). So on Edit `#as-custom-rows` was empty, `!rows.length` fired, and the
save returned before the PUT was ever made. **Batch assignment was collateral damage** — the
whole save was refused, on a hidden field, with a message about a schedule that already
existed and was already paid.

Scale: **21 of 27 students are on `custom`** (5 `full`, 1 `3-installment`). Every one of them
was uneditable. The five custom students who DO have a batch (ids 21, 22, 24, 25, 36 → batch 8)
got it at creation time, not via Edit.

Second failure mode, same cause: the Edit path never cleared `#as-custom-rows` (only the Add
path did, ~14396). Open Add Student → type a schedule → cancel → Edit somebody else, and
those stale amounts were validated against the *other* student's Total Fee, so the error
became "must add up to the Total Fee" instead. That is why the message was inconsistent
between attempts.

Fix, both in `frontend/legacy/index.html`:
1. `if(!editId && fee_plan === 'custom')` — validate only what is actually sent
   (`custom_installments` goes out on POST only).
2. The Edit branch of `openStudentFormAPI()` now clears `#as-custom-rows`.

Deliberately NOT relaxed: `total_fee`, `admission_date` and `fee_plan` stay frozen on Edit
for every role, enforced server-side via `_frozen.push(...)` at students.js ~1266. Two
assertions in the new test suite keep them frozen so this fix cannot drift into
"let Edit do anything".

`scripts/test-student-edit-guard.js` — NEW, 13/13. Mutation-tested: removing the `!editId`
gate makes assertion 1 fail. The first version of assertion 2 was vacuous (it matched an
unrelated earlier `!editId` in the same function); tightened to anchor on the gate itself.

Deployed `backups/deploy-20260804-104727`, pm2 restart #151, health 401/401 after 1 attempt.
Both remote copies md5 `0b7e128b`, identical to local. Suites after: new 13/13,
sent-tracking 25/25, send-row 23/23, no-auto-email 19/19, check-inline-js OK.

## FIXED: Add Course & Raise Invoice offered courses the student already held (2026-08-04, deployed)

Reported on Khadar Basha (id 51, KH2608027), who holds **CCNA + CCNP-ENCOR** on INV-2026-049
(`course_items` `[{"CCNA":10000},{"CCNP-ENCOR":15000}]`, total 22500). The course list in
"Add Course & Raise Invoice" showed all 12 courses mapped to his centre, both held ones
freely tickable.

`renderAdmCourses()` (index.html ~5340) had no idea who the student was. It is shared with
**New Admission**, where nothing is enrolled, and nobody wired the add-invoice case in. The
Edit Student list has done this correctly for ages via `_stuEnrolledNames = _liveCourseNames(s)`
with an "Enrolled" badge — the admission modal just never got the same treatment.

Not a data risk: `POST /students` ~line 460-488 already returns **409 "This student is
already enrolled in: X. Please pick a different course."**, computed from the invoices'
`course_name` / `course_items` (not `batch_id`, which is unreliable for a multi-course
student). But it only fires after the whole form is filled in and the button pressed.

Fix, all in `frontend/legacy/index.html`:
- new `_admEnrolledNames` module var, filled from the existing `_liveCourseNames(st)`
- `renderAdmCourses()` greys held courses, `disabled`, `cursor:not-allowed`, an
  "Already enrolled" pill and a tooltip about double-billing
- **NOT pre-ticked**, unlike the Edit Student list. There a tick means "holds this"; here it
  means "add and bill this", so a pre-tick would land in `getAdmCourseItems()`, inflate the
  Course Fee, write itself into `course_items` and then get 409'd anyway.
- `openAdmissionModal()` now clears `_admEnrolledNames` AND `_admInvoiceStudent`
- **ORDER MATTERS AND IS THE EASY THING TO BREAK.** `openAddInvoice()` used to set
  `_admInvoiceStudent` BEFORE `await openAdmissionModal()` and got away with it only because
  the reset did not clear it. Now that the reset does, both assignments moved after it —
  otherwise the greying silently does not happen, or the banner naming the student vanishes.
  Two assertions compare string indexes to pin this down.
- added an `else { renderAdmCourses(); }` for a student with no `center_id`, where
  `onAdmCenterChange()` never runs and the markers would never be applied.

`scripts/test-add-course-enrolled.js` — NEW, 14/14. Also verified by actually RUNNING the
extracted `renderAdmCourses()` against Khadar's real course list in a stub DOM: CCNA and
CCNP-ENCOR came back BLOCKED + badged (including from the deliberately messy input
`' ccnp-encor '`), Cyber Security and AI for ALL tickable, and with an empty enrolled list
all four were tickable — i.e. New Admission is unaffected.

Deployed `backups/deploy-20260804-105827`, pm2 restart #152, health 401/401 after 1 attempt.
Both remote copies md5 `7be00bdc`, identical to local. All six suites green: add-course 14,
student-edit-guard 13, sent-tracking 25, send-row 23, no-auto-email 19, discount-drift 7.

## Post-deploy verification of both 2026-08-04 fixes (real production use, not just tests)

Checked after the user asked "did it break anything?". Nothing did, and both fixes are
proven by actual use rather than by the suites alone:

- `PUT /api/students/51` → **200** at 16:22. Khadar Basha (custom plan) is now in batch
  **C-2026-002** (batch_id 10). Previously impossible.
- `PUT /api/students/30` → **200** at 16:29. Ankit Gupta — the reported case — is now in
  batch **PICS-2026-004** (batch_id 12).
- Custom-plan students with a batch went **5 → 7**.
- `POST /api/students` → **201** at 16:32 raised **INV-2026-052 'Cyber Security'** for
  student 53, who already held **INV-2026-051 'AI Foundation'** — Add Course & Raise Invoice
  working on a genuinely different course, second invoice on the same student record.
- Every recent `POST`/`PUT /api/students` returned 200/201. No 409, no 500.
- pm2 online, 0 unstable restarts. The ONLY error-log entries remain the pre-existing
  `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` express-rate-limit warnings.

Regression paths checked by reading, not assumed:
- `_admMode` is reset by `_setAdmMode('new')` at the END of `openAdmissionModal()`, so
  "+ New Admission" after an Add Course is clean.
- The submit path (`~12621`) uses `_admMode` only to pick the toast wording and never reads
  `_admInvoiceStudent`, so nulling that reference on reset is safe.
- Convert-lead (`~17885`) goes through `openAdmissionModal()` → mode 'new', enrolled list
  empty → nothing greyed, which is right for a new person.
- The `let _admEnrolledNames` declaration sits BELOW `openAdmissionModal()` in source order.
  No TDZ problem: both are top-level, so the declaration has executed long before any click.
- Frozen fields still frozen — `total_fee` / `admission_date` / `fee_plan` unchanged on the
  Edit path, asserted server-side and by two tests.

## DONE: email + phone validation on all three creation paths (2026-08-04, deployed)

Request: *"for creating admision and converting lead to admision and creating student
applay the regex where it will check existing email and phone number."*

Before this there was **no** email regex, **no** phone regex and **no** duplicate check on
any of the three. `saveAdmissionAPI()`'s entire identity test was `if (!name || !email)` —
present, not valid. Live proof it mattered: **lead #51 (Sanvi Sinha) was saved with the
email `sanvisinha098@gmail`** — no dot, no TLD, no inbox. A human caught it at admission
time (student SA2608023 carries the correct `.com`), but nothing in the software would have.

### The three paths, and why there are only two functions

| Path | Function | Checks run? |
|---|---|---|
| New Admission | `saveAdmissionAPI()` | yes |
| Convert Lead → Admission | `convertLeadToAdmission()` prefills, then `saveAdmissionAPI()` | yes |
| Add / Edit Student | `saveStudentAPI()` | yes (edit too) |
| Add Course & Raise Invoice | `saveAdmissionAPI()` in `add-invoice` mode | **deliberately skipped** |

`convertLeadToAdmission()` has no POST of its own — it fills `adm-name` / `adm-phone` /
`adm-email` and returns. A test asserts that, and asserts only two functions POST
`/students` at all, so a third unchecked way in would fail the suite.

### The design tension, and how it was settled

`POST /students` **deliberately reuses** the users row when the email matches
(`reusedStudent = true`). That reuse *is* "Add Course & Raise Invoice" — it is how a second
invoice hangs on one student instead of spawning a twin. So a blanket "reject duplicate
email" would have broken the feature fixed an hour earlier the same day.

Settled as: **email blocks, phone only warns.**

- **Email blocks** because `users.email` is UNIQUE and reuse is only correct when it was
  *asked for*. Typing an existing student's address into a blank New Admission form looks
  like creating a person and silently does something else — a fresh invoice and schedule on
  somebody else's record. So it stops, names the student and code, and points at the
  "Add Course & Raise Invoice" button that actually does the job.
- **Phone only warns** (`uiConfirm`, proceedable). No unique constraint and there should not
  be one: siblings enrol on a parent's number, and 3 students already carry a
  `parent_phone`. Only duplicate phone on file is the known-bad Vishal pair.
- **Add-invoice mode skips both entirely.** `_setAdmMode()` HIDES `adm-row-name-phone` and
  `adm-row-email-dob`, so those values were never typed — `openAddInvoice()` read them off
  the student's own record. Checking them asks "is this email taken?" about the very
  student being attached to; the answer is always yes. It would also make Vishal
  unbillable, because his stored number fails the mobile check.

### The regexes, chosen against real data, not by taste

    IDENTITY_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/
    IDENTITY_PHONE_RE = /^[6-9]\d{9}$/

All **29 student and 21 lead phone numbers are already exactly 10 bare digits starting
6–9**, and all 29 student emails are well-formed, so both are strict with zero false
rejections on live data. Checked before choosing them.

- The email regex requires a letters-only TLD, so `sanvisinha098@gmail` and `a@b.c` fail
  while `stu.9876543210@rooman.local` (the auto-generated login) passes.
- `saveStudentAPI`'s old private guardian regex `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` accepted
  `x@gmail`. Replaced with the shared constant so the two cannot drift.
- `normalizeMobile()` strips punctuation and ONE `+91` / leading `0`, but only when exactly
  ten digits remain. A 13-digit `0919876543210` is therefore left alone and fails the
  format check — deliberate. Guessing which digits were noise could store a number that
  reaches a stranger; asking the admin to retype cannot.

### `GET /students/lookup-identity?email=&phone=&exclude_student_id=`

New, `requirePerm('view_students')` (it returns names and addresses).

- **MUST stay above `router.get('/:id')`.** Express matches in order; `/:id` would swallow
  it, `parseInt('lookup-identity')` gives NaN, the query returns nothing and the duplicate
  check would silently *always pass*. A test asserts the index ordering.
- Uses `findUserByEmail()`, **not** a bare `LOWER(email)=LOWER(?)`, so Gmail dot and `+tag`
  variants are caught. `vishaldsrymec@gmail.com` correctly resolves to VI2607013. A
  stricter compare would report "no clash" and then POST would reuse the account anyway —
  the check has to model the behaviour it warns about.
- Phones compared as digits on **both** sides via `REGEXP_REPLACE`, so a stored
  `+91 98765 43210` still matches a typed `9876543210`.
- Reports a matching **non-student** account separately (`non_student_role`). Real case:
  **`sapna@rooman.net` is a live coordinator login AND lead #2.** Converting that lead
  would have attached a student admission to a staff account. 17 of 45 users are non-student.

### The bug this nearly shipped, and the rule it produced

First version excluded only the edited **row** (`s.id <> ?`). **One users row can own
several students rows** — Vishal Prajapati really sits on 26 (VI2607013) and 36
(VI2608023), both on user 600. So opening *either* Vishal and pressing Save would have
reported "that email is already registered to Vishal Prajapati" and refused.

That is the batch-assignment bug all over again: **an edit made impossible by a check
written for creates.** Fixed by resolving `exclude_student_id` to its `user_id` and
excluding the whole account, for both email and phone. Verified against both rows.

**Rule for this codebase: any "is this already taken?" check must exclude by ACCOUNT, not
by row, and must be tested on the edit path before it ships.**

### Server-side, cannot be clicked past

`body('phone')` and `body('parent_phone')` get a `customSanitizer` (strip to bare digits,
drop one `+91`/`0`) **followed by** `.matches(/^[6-9]\d{9}$/)`. Order matters — sanitising
after the check does nothing, and without the sanitizer a legitimate `+91 98765 43210` is
rejected. Verified end-to-end: five malformed payloads all returned 400 and the student
count stayed at 29, so every rejection happens before any write.

`gmail_remove_dots: false` stays as it is — turning it on rewrites the address *before* the
returning-student lookup, which is what once made every dotted-Gmail student spawn a
duplicate record instead of a second invoice.

The frontend clash check **fails open**: a network error returns `true` and the save
proceeds. It is a convenience that catches mistakes early; the guards that cannot be
clicked past are the UNIQUE index on `users.email` and the duplicate-course 409. A blip
must not make admissions unsaveable.

### Tests — `scripts/test-identity-validation.js`, 46 checks

The validators are **executed**, not pattern-matched: the regexes and both helper functions
are pulled out of the shipped `index.html` and run via `new Function`, so the suite asserts
that `sanvisinha098@gmail` is actually rejected rather than that some characters are present.

Mutation-tested. Seven mutations, all now caught — including one that initially was **not**:
deleting the `phone` sanitizer left `POST /students normalises the phone` passing, because
`/body\('phone'\)[\s\S]{0,300}?customSanitizer/` ran past the end of the phone chain and
matched **parent_phone's** sanitizer. Fixed by slicing each validator chain out at the next
`body('` before testing it.

**That is the second time this project has shipped an assertion that matched a neighbouring
block instead of the one it named** (the first was an unrelated earlier `!editId`). Standing
rule: a regex spanning `[\s\S]{0,N}` must be anchored so it cannot cross into the next
sibling block — and every new suite gets mutation-tested before it is trusted.

All 8 suites green: identity 46, add-course-enrolled 14, student-edit-guard 13,
sent-tracking 25, no-auto-email 19, send-row 23, discount-reason-drift 7, check-inline-js.

### Verification (not just tests)

Route mounted in a minimal Express app against the **real shared database** with a real
admin JWT — the full local server will not boot in this sandbox (`pdf-parse` needs
`process.getBuiltinModule`, absent on Node 18 here; unrelated to any of this). 9 scenarios
all correct, including both Vishal rows silent on edit, Sapna flagged as a coordinator, and
`GET /lookup-identity` returning `{email_match, phone_matches}` rather than `/:id`'s 404.

Production after deploy: all four copies md5 `4b2ccbab` / `424e628d` matching local, pm2
online, 0 unstable restarts, and the only errors in 400 log lines are the 34 pre-existing
`X-Forwarded-For` rate-limit warnings.

### A THIRD stale copy exists — verification trap

Checking md5s over SSH without absolute paths read **`/home/ubuntu/routes/students.js` and
`/home/ubuntu/public/index.html`** — leftovers dated **Jul 26**, one directory above the
app. They reported a mismatch and `lookup-identity` absent, which looked like a failed
deploy. pm2's cwd is `/home/ubuntu/rooman-erp`. **Always md5 with absolute
`/home/ubuntu/rooman-erp/...` paths.** The two-copy trap is really a three-copy trap.

## Create a student with NO invoice — DONE and DEPLOYED (2026-08-04)

Request: *"if i didnt select the installment type it should show me the wrning that invoice is
not generated for this candidate pls select the install ment type and also add the record
payment as well (if it is needed use the same template which is used by the add admission) /
if user wants to create student with out invoice allow user to create student. / now dont don
any thing and make sure you are not breaking any other functionality existed."*

**The old behaviour was a silent lie.** `POST /students` did `const plan = fee_plan ||
'3-installment'`, so leaving the Installment Plan blank did not mean "no plan" — it silently
invented a three-slot schedule and raised an invoice for it. The admin never asked for that
and was never told.

Four things shipped:

1. **Warning on create.** Blank plan on Add Student now opens a `uiConfirm` — "no invoice will
   be generated", the ₹ Total Fee that will still be saved, and the way back ("+ Add Invoice").
   Buttons are *Create without invoice* / *Go back and select a plan*; Cancel focuses the plan
   select and **returns**.
2. **Unbilled creates are allowed.** Opt-in `skip_invoice` flag: `const plan = skipInvoice ? ''
   : (fee_plan || '3-installment')`, the installment gate gained `&& plan`, the invoice gate
   gained `!skipInvoice`, and the response reports `invoice_skipped`.
3. **Record-payment block on Add Student**, structurally identical to the `adm-*` block. It is
   *stricter* than the admission flow: the payment is scoped to **this** admission's invoice
   number, so a returning student's older course cannot be paid by accident.
4. **"Not invoiced" marker** so a fee with nothing billed cannot be forgotten — new
   `live_invoice_count` (`COALESCE(is_cancelled,0)=0`, the same predicate the fee sync uses, so
   the count and the fee columns can never disagree), a badge on both the Students and
   Admissions lists, and a profile banner.

**WHY IT IS OPT-IN.** `skip_invoice` is sent by exactly one caller. The Admissions form, the
bulk importer and any API client keep the old default byte-for-byte. A blank plan *without* the
flag still becomes 3-installment plus an invoice — deliberately preserved, and asserted.

**The gating hazard, again.** The warning is `if(!editId && !fee_plan)`. Ungated it would make
every no-plan student permanently unsaveable — exactly the bug that hit 21 of 27 custom-plan
students (see the custom-plan section above). That mutation is in the harness.

**Two bugs found and fixed along the way, both in `syncStudentFeesFromInvoices`:**

- It only ever *relabelled* a stored plan that made a false claim about the row count; it never
  *adopted* one when nothing was stored. So billing an unbilled student later left `fee_plan`
  null and the plan cell read `--` forever. Now gated on `planUnset || (expected != null &&
  expected !== inst.length)`. A stored `custom`/`no-fee` still stands untouched — the 22
  irregular-schedule records must not be rewritten.
- The derivation demanded **exactly equal** installments, but every schedule builder in the
  file gives the last slot the rounding remainder (₹25,000 over 3 is 8333/8333/8334). So a
  perfectly ordinary 3-installment schedule was labelled `custom`. The test now mirrors the
  builders: `round(total/n)` everywhere, last slot carries the difference.

**Impact measured against live data before deploying**: 29 students, 28 with a live invoice, 0
of those with a blank plan, and **0 would be labelled differently by the new derivation**. The
fix is inert on existing rows and only affects records created from here on.

**One record will show the new badge**: #26 Vishal Prajapati, VI2607013, ₹30,000, zero live
invoices — the already-known phantom duplicate of #36. Expected, not new. The *profile* banner
is suppressed for it via `!opts.dupOf` so it cannot contradict the "Already billed on INV-…"
chip.

Three layers of verification, all green:
- `scripts/test-no-plan-no-invoice.js` — 47 static assertions.
- `scripts/mutate-no-plan-no-invoice.js` — 36 mutations, **36 caught, 0 missed, 0 broken**.
  Each anchor must appear exactly once or it is reported BROKEN (this caught a real false
  green: the Students-list badge anchor is a substring of the Admissions-list one).
- `scripts/verify-no-plan-no-invoice.js` — **26 FUNCTIONAL assertions against a throwaway
  Postgres**, because "the code says the right thing" and "the code does the right thing" are
  different claims. Refuses to run unless `DB_HOST` is localhost. Signs a real admin JWT, so
  the actual auth and permission middleware run. Run it:
  ```
  docker run -d --name erp-verify -e POSTGRES_PASSWORD=verify -e POSTGRES_DB=erpverify \
    -p 55432:5432 postgres:15
  DB_SSL=false DB_HOST=127.0.0.1 DB_PORT=55432 DB_NAME=erpverify DB_USER=postgres \
    DB_PASSWORD=verify JWT_SECRET="verify-only-throwaway-secret-0123456789abcdef" \
    node scripts/verify-no-plan-no-invoice.js
  ```
  Two gotchas it works around: `backend/server.js` will not load here (`syllabus.js` →
  `pdf-parse` → `process.getBuiltinModule` needs Node 20+), so it mounts only the students
  router; and `DB_SSL=false` is required because `db-adapter.js:31` defaults SSL on.

All 8 suites still pass (194 assertions total).

## Edited invoices no longer report as CANCELLED — DONE and DEPLOYED (2026-08-04)

Reported as: *"i have clicked on the invoice… when i click on the edit after editing the
invoice is getting cancled instead edit"*, then *"now dont show the edited one under the
canceld ok?"*

**The edit was never broken.** INV-2026-049 came out as Rev 1 (superseded, ₹22,500) plus Rev 2
(live, ₹22,500), the paid ₹12,500 installment and its receipt intact. Editing an issued invoice
is a cancel-and-reissue by design — `doReissue` chains `/cancel` then `/reissue` because the
backend refuses a reissue unless the original is cancelled (400), and the corrected copy takes
the SAME number with `revision + 1`. An issued tax invoice must not be silently rewritten.

**The bug was the label.** `_renderStudentCourseSection` collected cancelled invoices with a
flat `filter(v => Number(v.is_cancelled) === 1)` and called all of them "Cancelled invoices" in
a red, force-open `⚠ Cancelled documents` notice, printing the *correction* reason the admin
typed under a column headed "Reason". One flag, two unrelated meanings:

- **SUPERSEDED** — a later revision of the number exists. An edit left this behind. Fine.
- **VOIDED** — the last revision of the number, cancelled. The only thing worth a warning.

Measured in production at the time: **7 rows displayed as "cancelled invoice" across 4 student
records, all 7 superseded, and not one invoice genuinely cancelled anywhere.** Manish's profile
claimed "4 cancelled invoices" while holding none.

Now split. `_isSuperseded` (see the follow-up below for its final form) partitions into
`_revInvs` and `_cInvs`. Superseded revisions render in a new neutral,
collapsed `↺ Revision history — N earlier versions replaced by a correction` block that states
plainly "nothing here was cancelled", labels the reason "Reason for correction", shows the hop
(`Rev 1 → Rev 2`) resolved via the explicit `cancels_invoice_id` link rather than by guessing
`revision + 1` (a number edited twice is a chain, not a pair), and keeps a View button so the
audit trail stays reachable. The red notice is unchanged and now fires only on a real void.

**A row with no invoice number is never superseded.** Nothing can be proven to have replaced
it, so it stays in the red notice. Errs toward showing the warning. This guard is load-bearing
and the harness proves it: the mutation that deletes it fails the suite.

Verification — `scripts/test-cancelled-vs-revised.js` (51 assertions) and
`scripts/mutate-cancelled-vs-revised.js` (**26 caught, 0 missed, 0 broken**). The suite does
not merely grep: it slices the partition and the block builder out of index.html and **executes
them**, so the assertions run the shipped code against the real production row shapes
(INV-2026-049's single edit, INV-2026-051's two-hop chain, a genuine void, a mixed record, a
fully voided chain, blank/whitespace numbers, and reasons containing `<img onerror>` and
quotes). Two findings from writing it, both worth remembering:

- An `[\s\S]{0,2200}` span from `Revision history` reached into the red block, which also
  renders an `openInvoice()` button — so the audit-trail assertion passed even with the
  revision button deleted. Spans are now bounded by slicing `revSrc` at `let cancelledBlock`.
  This is the project's standing regex rule biting again; it will keep biting.
- Anchors holding verbatim source with escaped quotes must use `String.raw`. Hand-escaping one
  produced a `ReferenceError`, and a subtler slip would have silently stopped matching.

The harness also fails a mutation that merely breaks the parse, rather than scoring it as
caught — a mutation that cannot be evaluated proves nothing either way.

### FOLLOW-UP: edit, then cancel — counted one cancellation as two (fixed, deployed same day)

Reported immediately after the above shipped: *"first i have edited and now i have canceled both
are showing as canceled… dont show any it will update did i asked you to show?"* — the profile
read **"⚠ 2 cancelled invoices"** for a single cancellation.

**My bug, not a new backend one.** The first fix asked *"does this number still have a LIVE
revision?"* That is right for a plain edit and wrong the moment the **final** revision is
cancelled: then no row of that number has a live sibling, so every row fell into `_cInvs` —
including the Rev 1 that the earlier edit had already replaced. The miscount grows with the
edit history; a twice-edited then cancelled invoice would have read "3 cancelled".

The right question is **"does a LATER revision of this number exist?"** — live or cancelled,
it does not matter. A cancellation happens to an invoice **NUMBER**, and only its last revision
can carry that; every copy before it was replaced by an edit.

```js
const _isSuperseded = v => !!_invNum(v) && (s.invoices||[]).some(x =>
  _invNum(x) === _invNum(v) && (Number(x.revision)||1) > (Number(v.revision)||1));
```

`_liveInvNums` is gone entirely. Note `(Number(...)||1)` on both sides: a NULL revision means
Rev 1, and without the default `NaN > NaN` is false, which silently reclassifies. Two cancelled
rows at the *same* revision cannot be ordered, so neither supersedes the other and both stay in
the warning — a tie proves nothing about which replaced which.

**The revision block's wording changed too.** It used to say the correction "is the live one
shown above". In this exact case that is a lie: the replacement is in the red notice below. It
now says each row "was replaced by a corrected version under the same number", which is true
whether or not that version survived. A mutation restoring the old sentence is caught.

**Two collapsibles, deliberately separate** (*"make the colopsable seperate field"*): the grey
`↺ Revision history` block and the red `⚠ Cancelled documents` block build their own `<details>`
and are rendered as siblings. A single block would put edits back under the red heading by
construction, so the suite asserts the separation directly.

**Measured against live data before deploying** (`_isSuperseded` old vs new over all 14 invoice
rows of the 4 students holding any cancellation): **exactly one row changes bucket** — student
51 Khadar Basha, INV-2026-049 Rev 1, RED → history, turning that heading from "2 cancelled" into
"1 cancelled". Nothing moves *into* the red notice on any record. That is precisely the row
reported, and no collateral movement.

One test from the first round asserted the *wrong* behaviour as correct — `'a fully voided chain
reports every row as cancelled'` on the exact fixture that reproduced this defect. It is now
`'editing then cancelling reports exactly ONE cancellation, not two'`. A suite can be 40-for-40
green and still be certifying a bug; that fixture existed, passed, and encoded the defect.

A second lesson: the blank-number mutation initially came back **NOT CAUGHT** because the
fixture had both rows at Rev 1, so the guard was never reached. Coverage now includes a blank
number facing a *higher* revision. A guard is only proven by a case that actually reaches it.

## SCHEMA DRIFT — `schema.sql` cannot build a working database (found 2026-08-04)

Found while standing up the throwaway Postgres above. **Pre-existing, not caused by any of my
changes, and not yet fixed** — it does not affect production, which was migrated by hand.

- **`students.guardian_name` is written by `POST /students` and `PUT /:id` but is created by
  neither `backend/schema.sql` nor `backend/database.js`.** It exists in production only,
  evidently added by hand. A fresh environment built from the repo gets
  `column "guardian_name" of relation "students" does not exist` on the first student create.
- `backend/schema.sql` also lags `database.js` generally: migrations 0003/0004/0005 fail on a
  fresh `schema.sql` load because `approval_requests` and `is_cancelled` are only created by
  `database.js` at boot.

Net effect: the repo cannot reproduce production. Worth fixing before anyone onboards or a
staging environment is built.

## Other open items

- **Nothing is committed to git.** (Where earlier notes say a migration was "committed"
  they mean the psql transaction, not git.) `git status` shows ~27 modified files plus
  untracked `PROJECT-STATE.md`, `backend/lib/ist.js`, `backend/lib/paths.js`, migrations
  `0002`–`0008`, and the new `scripts/test-receipt-in-place-edit.js` /
  `scripts/mutate-receipt-in-place-edit.js`. The tree mixes my timestamp + fee-resync work with someone else's
  `lib/paths.js` / CI refactor. Asked about splitting commits several times; no answer.
  Default: commit only when asked. Production is deployed regardless — `deploy-changes.sh`
  uploads from the working tree, not from git.
- Pre-existing `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` express-rate-limit warning in the
  error log. Predates this deploy. Not investigated.
- Deferred, never answered: adding a post-edit prompt after a *receipt* revision so the
  "Your Revised Payment Receipt" wording is reachable. **More relevant now** — the in-place
  edit deliberately sends nothing, so a corrected receipt only reaches the student if
  somebody presses Send.
- Opening an archived Rev 1 **invoice** still shows a CANCELLED watermark. Flagged to the
  user, deferred. (Receipts do not have this problem — the in-place edit writes no
  cancellation flag at all.)
- Production disk cleanup — flagged, not authorised.

## Working style the user has asked for

- Less deliberation, more momentum. Direct quotes: *"push all the changes dont take the
  headache push"* and *"dont see the whole convesation you wasting the credits"*.
- Don't re-read transcripts. Read this file.
- Bash cwd is unreliable between calls — use absolute paths or `cd` every time.
- Migration convention: `NNNN_verb_subject.sql`, applied by hand via psql, must include
  a `-- down:` section. No runner exists.
