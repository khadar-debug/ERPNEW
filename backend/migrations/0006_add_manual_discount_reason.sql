-- 0006 — why an Additional Discount was given
--
-- Additional Discount (invoices.manual_discount_amount) is the per-case discount a
-- staff member types in by hand. Until now the AMOUNT was recorded and the REASON was
-- not, so a discounted invoice carried no justification: nobody could tell an
-- online-mode concession from a package deal from a one-off favour, and no report could
-- group discounts by why they were granted.
--
-- Two columns, deliberately split:
--
--   manual_discount_reason  a short controlled value, so it can be grouped and counted.
--                           One of: 'online-mode' | 'package-course' | 'hybrid-mode' |
--                           'other'. NOT a free-text label — the UI shows the label,
--                           the database stores the slug, so renaming "Online mode" in
--                           the dropdown later does not orphan historic rows.
--
--   manual_discount_note    free text, and ONLY meaningful when reason = 'other'.
--                           Kept in its own column rather than overloading the reason
--                           column with arbitrary text, which would destroy the ability
--                           to group. The API requires it when reason = 'other'.
--
-- Both are nullable and both are NULL when there is no discount. Existing discounted
-- invoices keep NULL: their reason genuinely is not known, and inventing one
-- ('other', say) would be a fabricated financial record. A report over these columns
-- must therefore treat NULL as "recorded before this was captured", not as "no reason".
--
-- WHY ONLY `invoices`, AND NOT `students`
-- students.manual_discount_amount is a DERIVED mirror of the invoices — it is the SUM
-- across all of a student's live invoices, recomputed by syncStudentFeesFromInvoices().
-- A single reason column on `students` could not represent a person holding two
-- invoices discounted for two different reasons, and any value written there would be
-- overwritten or contradicted by the next resync. The invoice is the row that owns the
-- discount, so the reason lives there and nowhere else.
--
-- The API validates (backend/routes/students.js):
--   • a reason is REQUIRED whenever the computed manual discount is greater than zero
--   • the note is REQUIRED when the reason is 'other'
--   • both are cleared to NULL when the discount is zero, so a reason cannot be left
--     behind on an invoice that no longer has a discount
--
-- Deliberately NOT enforced as a CHECK constraint. The rule is "required only when the
-- amount is above zero", and the historic rows above violate it; a table-level CHECK
-- would either reject them or need a NOT VALID escape hatch that no longer checks the
-- thing it claims to. Validation sits in the one code path that writes discounts.
--
-- The reason is stored and shown inside the ERP only. It is NOT printed on the
-- student's invoice or receipt PDF, which continue to show "Additional Discount − ₹X"
-- exactly as before.
--
-- Keep in sync with backend/database.js's boot-time statement list by hand (there is
-- still no migration runner — see backend/migrations/README.md). Note that
-- database.js is NOT in deploy-changes.sh's MAP, so its copy of these ALTERs does not
-- ship; this file applied against the shared RDS instance is what actually creates the
-- columns, and because local and production share ONE database, applying it once
-- covers both.
--
-- Re-running is safe: both statements are IF NOT EXISTS. Verify with:
--
--     \d invoices     -- expect manual_discount_reason and manual_discount_note

BEGIN;

ALTER TABLE invoices ADD COLUMN IF NOT EXISTS manual_discount_reason TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS manual_discount_note TEXT;

COMMIT;

-- down: the columns hold the only record of why each discount was granted, so
-- dropping them destroys data that exists nowhere else. Reversing this migration is
-- therefore a deliberate act, not a rollback step — run these by hand only if you
-- have decided that record is not wanted:
--
--   BEGIN;
--   ALTER TABLE invoices DROP COLUMN IF EXISTS manual_discount_reason;
--   ALTER TABLE invoices DROP COLUMN IF EXISTS manual_discount_note;
--   COMMIT;
