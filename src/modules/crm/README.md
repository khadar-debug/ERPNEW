# crm

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `leads`, `lead_activities`, `lead_custom_fields`
From: `routes/leads.js` (918), `routes/enquiry.js` (44), `routes/track.js` (36)
— 998 lines

## Two public, unauthenticated surfaces

Both are mounted before auth on purpose and both must stay that way:

- `POST /api/enquiry` — the marketing site's contact form. Whatever fronts
  `apps/marketing` after its cutover has to keep this path reaching the backend.
- `GET /api/track/*` — email open/click pixel, UUID-only. No session, by design.

They are the module's only anonymous entry points and deserve their own
rate-limit policy, separate from the global `/api/` limiter.

## `email_tracking` does not exist

`routes/leads.js` and `routes/track.js` both query `email_tracking`. **No file in
the repo creates it.** It exists in production because someone made it by hand;
a fresh database errors on the first tracking pixel. Write the migration before
moving anything else in this module.
