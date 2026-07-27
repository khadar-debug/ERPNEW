# @shana/marketing

The four public pages — landing, programs, contact, referral. No auth, no API
except the enquiry form, no shared state with the ERP.

## Why this is a separate app

They are already separate in every way that matters. They have their own
stylesheet (`marketing.css`, not `styles.css`), their own fonts, and none of
the ERP's JavaScript. Keeping them in `public/` means the marketing site is
redeployed every time a batch-scheduling bug is fixed, and a mistake in the
ERP build can take down the front door.

## Status: scaffold only — the pages have NOT been moved yet

`src/pages/` is deliberately empty. The live copies are still the ones in the
repo root:

| Source of truth (still serving production) | Lines |
| ------------------------------------------ | ----- |
| `public/landing.html`                       | 258   |
| `public/programs.html`                      | 193   |
| `public/contact.html`                       | 213   |
| `public/referral.html`                      | 149   |
| `public/marketing.css`                      | 140   |

They were not copied here on purpose. Two working copies of the same page, both
buildable, is how the two silently drift — someone edits the root copy because
that is what production serves, and this directory rots into a stale fork. One
source of truth until the cutover, then exactly one again.

## Cutover, as a single commit

1. `git mv` the five files above into `src/pages/` and `src/styles/`.
2. Delete the `marketingPages` map in `server.js` (the block around L183-197)
   that maps `/`, `/home`, `/landing`, `/programs`, `/enquiry` and
   `/referral-program` to those files.
3. Point those six routes at this app's build output, or put the marketing
   container in front and let it proxy `/api` and `/app` to the monolith.
4. Verify `/` no longer falls through to the SPA shell — `index: false` on the
   static handler is what stops that today, and it must keep doing so.

Step 2 is a backend change. Nothing here works until it happens, which is why
this is a scaffold and not a half-migration.

## Enquiry form

`contact.html` posts to `/api/enquiry` (`routes/enquiry.js`, unauthenticated by
design). Whatever fronts these pages after the cutover has to keep that path
reaching the backend, or the form silently stops submitting.
