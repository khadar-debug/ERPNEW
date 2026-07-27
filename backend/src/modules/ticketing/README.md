# ticketing

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `tickets`, `ticket_attachments`, `ticket_escalations`, `ticket_followups`,
`external_tickets`, `external_ticket_attachments`, `external_ticket_emails`
From: `routes/tickets.js` (332), `routes/external-tickets.js` (218) — 550 lines

## Two distinct surfaces in one module

Internal tickets (authenticated, role-scoped) and external tickets (API-key
submission from outside systems, plus IMAP email ingestion). They share the
escalation machinery, which is why they are one module — but the external
surface authenticates completely differently and should get its own
`api/routes/` file and its own rate limit.

## Separate scaling unit

IMAP ingestion (`imapflow` + `mailparser`) is a long-running poll, not a request
handler. It belongs in `workers/imap-ingest.worker.js` inside this module — same
codebase, separate process, separate restart policy. Do not let it share a
lifecycle with the HTTP server.

`middleware/ticket-ladder.js` (138) is escalation resolution — it is
`workflow`'s domain, called from here.
