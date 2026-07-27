# notification

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: `notification_templates`
From: `notifications.js` (462)

## Event consumer, not a request handler

This is the module that most wants the event bus. Today `notifications.js` is
called synchronously from inside request handlers, which means a WATI timeout
makes a user-facing save slow, and a WhatsApp failure can surface as a failed
enrolment. Neither should be true.

Channels: email (nodemailer/SMTP), WhatsApp (WATI), SMS (Exotel). Each becomes
`channels/*.channel.js` behind one interface, with retry and dead-letter in
`domain/`.

Until the bus exists, an outbox table in this module's `db/migrations/` gets
most of the benefit: the request commits the row, a worker sends it. That is
the smallest change that stops a third-party outage from breaking a save.
