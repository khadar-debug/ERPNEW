# How to see and test what changed (Stage 1 — send tracking)

Deployed 2026-08-04 10:15 IST. Live on hub.rooman.com.

---

## 0. First: why your screenshot showed nothing new

Two reasons.

**You were on the "All Installments" tab.** That tab lists *schedule slots* — money that is
due, mostly unpaid. An unpaid slot has no receipt number and no document, so there is nothing
that could have been emailed. Putting a "Not sent" badge there would look like a missing action
that somebody forgot to do. So that tab was deliberately left alone.

**Your browser is probably still running the old page.** `index.html` changed, and browsers cache
it hard. Press **Ctrl + Shift + R** on hub.rooman.com before looking for anything below. If the
badges do not appear after that, the cache is the first suspect, not the code.

---

## 1. Where to look

| Screen | Where the badge is |
|---|---|
| Fees & Dues → **All Invoices** | Status column, right after Active / VOID |
| Fees & Dues → **All Receipts** | Status column, right after Paid / VOID / REFUNDED |
| Fees & Dues → **Payment History** | Actions column, first thing in the row |
| Student profile → fee schedule | On **paid** rows only |
| Student profile → **Send to student** box | Inside the dropdown option text, e.g. `✓ sent 2026-08-04` |
| Fees & Dues → All Installments | **Nowhere — by design.** See above. |

Three possible badges:

- **grey "Not sent"** — nobody has received this. Safe to correct freely.
- **green "✓ Sent 2026-07-27"** — this exact document went to a customer on that date.
- **amber "✓ Issued"** — this revision was never emailed, but an *earlier revision of the same
  invoice number* was. The customer is holding a superseded copy. This is the state a reissue
  produces, and it is the whole reason the feature is not a simple yes/no flag.

---

## 2. Test A — the split (read-only, 2 minutes, zero risk)

Open **Fees & Dues → All Invoices**. There are 28 invoice rows. Every one of them should now
carry a badge, and the split should fall exactly on this morning's deployment:

**Should be green ✓ Sent** (created before tracking existed, so we assume the customer got them):

    INV-2026-013 Rev 1 (VOID)   ✓ Sent 2026-07-27
    INV-2026-013 Rev 2          ✓ Sent 2026-07-27
    INV-2026-020                ✓ Sent 2026-08-01
    INV-2026-023 · 024 · 025 · 026 · 028 · 029   ✓ Sent 2026-08-03

**Should be grey Not sent** — the 18 rows created today from 09:58 onward, after automatic
emailing was removed, so genuinely nobody has received them:

    INV-2026-032 through INV-2026-048
    (including both revisions of INV-2026-047)

**Should be green with your own address on it:**

    INV-2026-049                ✓ Sent 2026-08-04

If a row dated 2026-08-03 or earlier reads "Not sent", or a row created this afternoon reads
"Sent", tell me — that means the cutoff in the backfill was wrong.

Then open **All Receipts**. Of the 45 paid receipts, 40 should read Sent and 5 should read
Not sent. The unsent ones are REC-2026-029, REC-2026-055, REC-2026-059, REC-2026-060 and one
cancelled row.

---

## 3. Test B — hover the badges (read-only)

The badge is a summary; the tooltip is the evidence. Hover, don't click.

Hover a green badge on an **old** invoice (say INV-2026-024). It should say:

> First sent 2026-08-03 … · recipient not recorded (sent before this was tracked)

That wording matters. We do not know who those went to, and the system says so rather than
inventing an address. This is the honest part of the backfill.

Hover the green badge on **INV-2026-049**. It should name a real address and count the sends:

> First sent 2026-08-04 15:48:29 · to khadar@rooman.com · sent 2 times in total

Hover a **grey** badge. It should say corrections are free:

> No customer has received this. It can be corrected as often as needed without a revision
> number and without emailing anyone.

---

## 4. Test C — the live send already happened; verify it

You emailed INV-2026-049 + REC-2026-061 at 15:48 today. That is the real end-to-end proof, and
it recorded correctly:

- invoice INV-2026-049 → first sent 15:48:29, to khadar@rooman.com, **send_count 2**
- receipt REC-2026-061 → first sent 15:48:29, to khadar@rooman.com, **send_count 1**

The counts differ because the first email carried both documents and the second carried the
invoice alone. Note that **first sent stayed put** on the second send and only "last sent" and
the count moved — the first time a customer saw it is the fact that matters, and it is not
overwritten.

To confirm in the UI: open **Admin → Sent Mails**. Both messages should be there, tagged
`invoice-receipt`. That tag is new too — before today every invoice email landed in that log
with a blank module, so you could not filter the log down to document sends.

---

## 5. Test D — a fresh send, safely

⚠️ **Read this before pressing Email Invoice on anybody.**

The Send box emails **the student's own login address**, and there is no field to redirect it.
Twenty-six of the twenty-seven students have real Gmail addresses on file (amruthap637@gmail.com,
hemanthj1095@gmail.com, and so on). Pressing Email Invoice on any of them delivers a real email
to a real person immediately. There is no confirmation step and no undo.

The one safe target is your own test record: **Khadar Basha — KH2608027**, whose login is
khadar@rooman.com. That is what you already used.

To watch a badge flip from grey to green with your own eyes, the clean way is:

1. Create a throwaway student with **khadar@rooman.com** as the email (or edit KH2608027's
   schedule to add a fresh installment and pay it, producing a new unsent receipt).
2. Note the new invoice reads grey **Not sent** in All Invoices.
3. Open the student profile → **Send to student** → pick the invoice → **✉ Email Invoice**.
4. Reload. The badge should be green **✓ Sent 2026-08-04**, the tooltip should name
   khadar@rooman.com, and the dropdown option itself should now end in `✓ sent 2026-08-04`.
5. Admin → Sent Mails should show it, tagged `invoice-receipt`.

If the mail fails to go out, the badge must **stay grey**. That is deliberate: a document nobody
received is still a draft. Worth testing if you want to be thorough — temporarily break the SMTP
password, try a send, confirm the error and confirm the badge did not move.

---

## 6. Test E — the amber "✓ Issued" state

This is the state the whole design exists for, and you cannot see it without a reissue.

Take **INV-2026-049** — already sent, and it is your own record, so it is safe.

1. Open it and void / reissue it the normal way.
2. Rev 1 goes VOID and keeps its green **✓ Sent** badge. Correct — the customer really did get it.
3. Rev 2 is brand new and has never been emailed. It must read amber **✓ Issued**, *not* grey
   Not sent, and its tooltip must mention the customer holding a **superseded copy**.

**If Rev 2 ever reads "Not sent", stop and tell me.** It would mean the system thinks a
replacement for a document that is sitting in a customer's inbox is a free-to-edit draft. That
is the single most dangerous failure this feature can have, and it is what the automated test
guards.

---

## 7. The automated checks

From the project folder:

    node scripts/test-sent-tracking.js      # 25 checks, all must pass
    node scripts/test-no-auto-email.js      # 19 — nothing emails by itself
    node scripts/test-send-row.js           # 23 — the Send box
    node scripts/check-inline-js.js         # index.html + invoice-view.html parse

`test-sent-tracking.js` reads the real shipped code — the badge function is pulled straight out
of `index.html` and the SQL rules are asserted against the actual route files — so it fails if
somebody simplifies the per-number check into a per-row one later.

---

## 8. What has NOT changed yet

Stage 1 only tells you the truth. It does not yet act on it. So while testing, do not expect:

- **editing an unsent invoice to become quiet.** It still asks for a reason and still bumps the
  revision number, exactly as before. Making an unsent invoice silently editable — overwriting
  in place at Rev 1, logging each field change to the audit log instead — is **Stage 2**.
- **a resend prompt after correcting a sent invoice.** Also Stage 2.
- **a "Send now / Not yet" question after saving an admission.** That is **Stage 3**.
- **a badge inside the invoice viewer popup.** Deferred on purpose: that popup runs in its own
  window with its own copy of the code and cannot reach the badge function, so it needs a
  duplicate plus a drift test. It is bundled into Stage 2 because the Edit button lives there.

The point of shipping this first is that Stage 2's rules are only safe if "has the customer got
this?" is already answered correctly and visibly. If the answer on screen is wrong today, Stage 2
would automate the wrong thing.
