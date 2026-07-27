# document

**Empty — nothing has moved.** Shape: copy `../audit/`.

Owns: no tables — stateless renderer
From: `pdf-docs.js` (370), `lib/s3.js` (42) — 412 lines

## Scale-out candidate #2

Owns the Puppeteer pool. Right now `pdf-docs.js` launches headless Chrome inside
the API process, so a burst of invoice downloads competes for memory with every
other request. Chrome is expected at `/usr/bin/google-chrome-stable`
(`CHROME_PATH`), which also makes the API image heavier than it needs to be.

Bounded concurrency and a pool are the point of extracting this. Renderers:
PDF (puppeteer-core), DOCX (`docx`), XLSX (`xlsx`).

Storage adapter (`lib/s3.js`) lives here. Note the split today: `public/uploads/`
is served statically, root `uploads/` is served through authenticated
`res.sendFile` endpoints. That distinction is deliberate and must survive —
user documents and profile photos are not public objects.
