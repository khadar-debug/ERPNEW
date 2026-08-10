/**
 * Rooman ERP — Server-side PDF generation for invoices & receipts.
 *
 * Renders the SAME visual layout the browser shows (openInvoice /
 * openReceiptByInstallmentId in frontend/legacy/index.html) to a real PDF using
 * headless Chrome via puppeteer-core. The produced Buffers are used for:
 *   • download endpoints (open in-browser + Save)  and
 *   • email attachments (invoice + receipt in one mail to the student).
 *
 * FINDING CHROME
 * puppeteer-core ships no browser, so a real Chrome must exist on the host. We
 * probe the usual install locations instead of hard-coding one, because a single
 * hard-coded path fails as a raw puppeteer "spawn ... ENOENT" that surfaces to
 * the user as a JSON blob in the PDF tab with no hint about what to do. Set
 * CHROME_PATH to override the probe.
 */

const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-core');
const { db } = require('./database');

// Ordered by preference: an explicit override first, then Google Chrome, then
// distro Chromium, then a browser puppeteer downloaded into its own cache.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.PUPPETEER_EXECUTABLE_PATH,
  '/usr/bin/google-chrome-stable',
  '/usr/bin/google-chrome',
  '/opt/google/chrome/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  // Windows dev machines
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean);

// Anything puppeteer itself installed under ~/.cache/puppeteer/chrome/<build>/…
function puppeteerCacheChrome() {
  const found = [];
  try {
    const root = path.join(process.env.HOME || '/root', '.cache', 'puppeteer', 'chrome');
    for (const build of fs.readdirSync(root)) {
      for (const rel of [
        ['chrome-linux64', 'chrome'],
        ['chrome-linux', 'chrome'],
        ['chrome-win64', 'chrome.exe']
      ]) {
        const p = path.join(root, build, ...rel);
        if (fs.existsSync(p)) found.push(p);
      }
    }
  } catch (e) { /* no cache dir — nothing to add */ }
  return found;
}

let _chromePath;
function chromePath() {
  if (_chromePath !== undefined) return _chromePath;
  for (const p of CHROME_CANDIDATES.concat(puppeteerCacheChrome())) {
    try { fs.accessSync(p, fs.constants.X_OK); _chromePath = p; return p; } catch (e) { /* try next */ }
  }
  _chromePath = null;
  return null;
}

// ─── Logo as a data URI (embedded so it renders without a live web request) ───
let _logoDataUri = null;
function logoDataUri() {
  if (_logoDataUri === null) {
    try {
      // lib/paths.js probes for the logo, because the flat copy keeps it at
      // public/logo.png and the nested one at frontend/legacy/logo.png. Resolving
      // it there is what lets this file be byte-identical in both layouts.
      const buf = fs.readFileSync(require('./lib/paths').LOGO);
      _logoDataUri = 'data:image/png;base64,' + buf.toString('base64');
    } catch (e) {
      _logoDataUri = ''; // no logo on file — templates fall back to empty img
    }
  }
  return _logoDataUri;
}

// ─── Shared headless-Chrome instance (launched lazily, reused) ────────────────
//
// MEMORY: the app instance has under 1 GB of RAM, and Chrome wants 150–300 MB
// per render. So renders are serialised (one page at a time, never concurrent)
// and the whole browser is shut down after a short idle period to hand the
// memory back. A PDF download is rare and a ~1 s cold start is cheaper than
// carrying Chrome resident and risking the OOM killer taking out node.
const IDLE_SHUTDOWN_MS = 60_000;
let _browserPromise = null;
let _idleTimer = null;

function armIdleShutdown() {
  if (_idleTimer) clearTimeout(_idleTimer);
  _idleTimer = setTimeout(() => {
    const p = _browserPromise;
    _browserPromise = null;
    _idleTimer = null;
    if (p) p.then(b => b.close()).catch(() => {});
  }, IDLE_SHUTDOWN_MS);
  if (_idleTimer.unref) _idleTimer.unref(); // never hold the process open
}

async function getBrowser() {
  if (_browserPromise) {
    const b = await _browserPromise.catch(() => null);
    if (b && b.isConnected()) return b;
    _browserPromise = null;
  }
  const exe = chromePath();
  if (!exe) {
    throw new Error(
      'PDF generation is unavailable: no Chrome installed on the server. ' +
      'Install it (Ubuntu: apt-get install -y google-chrome-stable from the Google repo, ' +
      'or npx puppeteer browsers install chrome) or set CHROME_PATH to an existing binary.'
    );
  }
  _browserPromise = puppeteer.launch({
    executablePath: exe,
    headless: 'new',
    args: [
      '--no-sandbox', '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',          // /dev/shm is tiny on EC2; use /tmp instead
      '--font-render-hinting=none',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--mute-audio'
    ]
  });
  return _browserPromise;
}

// One render at a time. Each call queues behind the previous one, so two people
// clicking Download at the same moment cannot put two Chrome pages in memory.
let _renderQueue = Promise.resolve();
async function htmlToPdf(html) {
  const run = async () => {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setContent(html, { waitUntil: 'networkidle0' });
      return await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '12mm', bottom: '12mm', left: '10mm', right: '10mm' }
      });
    } finally {
      await page.close().catch(() => {});
      armIdleShutdown();
    }
  };
  const result = _renderQueue.then(run, run);
  // Keep the chain alive regardless of this render's outcome.
  _renderQueue = result.then(() => {}, () => {});
  return result;
}

// ─── Small formatting helpers (mirror the client versions) ────────────────────
const rup2 = n => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const rup0 = n => '₹' + Math.round(Number(n || 0)).toLocaleString('en-IN');
function fmtDate(d) {
  if (!d) return '—';
  const dt = new Date(d);
  return isNaN(dt) ? String(d) : dt.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });
}
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function numberToWords(num) {
  if (num === 0) return 'Zero';
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  function convert(n) {
    if (n < 20) return ones[n];
    if (n < 100) return tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : '');
    if (n < 1000) return ones[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' and ' + convert(n % 100) : '');
    if (n < 100000) return convert(Math.floor(n / 1000)) + ' Thousand' + (n % 1000 ? ' ' + convert(n % 1000) : '');
    return convert(Math.floor(n / 100000)) + ' Lakh' + (n % 100000 ? ' ' + convert(n % 100000) : '');
  }
  return convert(num);
}

// ─── INVOICE ──────────────────────────────────────────────────────────────────
async function getInvoiceData(invoiceNumber) {
  const inv = await db.prepare(`
    SELECT inv.*, u.name AS student_name, s.student_code, s.phone AS student_phone, s.admission_date,
      u.email AS student_email,
      ctr.name AS center_name, ctr.code AS center_code, ctr.city AS center_city, ctr.state AS center_state,
      ctr.bank_name, ctr.bank_account_name, ctr.bank_account_number, ctr.bank_ifsc, ctr.bank_upi
    FROM invoices inv
    JOIN students s ON inv.student_id = s.id
    JOIN users u ON s.user_id = u.id
    LEFT JOIN centers ctr ON inv.center_id = ctr.id
    WHERE inv.invoice_number = ?
    ORDER BY inv.revision DESC, inv.id DESC LIMIT 1`).get(invoiceNumber);
  if (!inv) return null;
  inv.installments = await db.prepare('SELECT id, installment_number, amount, due_date, status, is_cancelled, cancelled_reason, cancels_installment_id, receipt_number, invoice_id FROM installments WHERE student_id=? ORDER BY installment_number, id').all(inv.student_id);
  // ── Invoice CHAIN ── mirrors routes/students.js: every revision of this number plus
  // (recursively) the invoices this number replaced via cancels_invoice_id. Valid rows
  // of an UNRELATED invoice (separate course invoice) do not belong on this PDF.
  const chainIds = new Set([Number(inv.id)]);
  {
    const seenNumbers = new Set();
    const queue = [inv.invoice_number];
    let guard = 0;
    while (queue.length && guard++ < 50) {
      const num = queue.shift();
      if (num == null || seenNumbers.has(num)) continue;
      seenNumbers.add(num);
      const rows = await db.prepare('SELECT id, cancels_invoice_id FROM invoices WHERE student_id=? AND invoice_number=?').all(inv.student_id, num);
      for (const r of rows) {
        chainIds.add(Number(r.id));
        if (r.cancels_invoice_id != null) {
          chainIds.add(Number(r.cancels_invoice_id));
          const parent = await db.prepare('SELECT invoice_number FROM invoices WHERE id=?').get(r.cancels_invoice_id);
          if (parent && parent.invoice_number) queue.push(parent.invoice_number);
        }
      }
    }
  }
  // A LIVE invoice must not carry the corpse of a DIFFERENT invoice's schedule — this
  // PDF is what gets emailed to the student. Rule (mirrors the on-screen viewer in
  // index.html renderInvoiceViewer):
  //   • live (non-cancelled) rows show when they belong to this invoice's CHAIN or
  //     are legacy rows with no invoice_id — a VALID paid receipt whose own invoice
  //     was cancelled-and-reissued into this one is carried-forward credit and keeps
  //     appearing; a valid row of an UNRELATED invoice is hidden;
  //   • VOID rows belonging to THIS invoice stay (its own audit trail — a receipt
  //     cancelled while the invoice lives on);
  //   • VOID rows belonging to ANOTHER invoice are dropped, even if once paid — a
  //     cancelled receipt on a cancelled invoice carries nothing to a reissue;
  //   • legacy VOID rows with no invoice_id keep the old cascade-stamp heuristic
  //     (paid rows kept, unpaid rows stamped by another number dropped).
  // A fully-cancelled number keeps everything struck-through as before.
  if (Number(inv.is_cancelled) !== 1) {
    const ownStamp = `Invoice ${inv.invoice_number || ''} cancelled:`;
    inv.installments = inv.installments.filter(r => {
      if (Number(r.is_cancelled) !== 1) return r.invoice_id == null || chainIds.has(Number(r.invoice_id));
      if (r.invoice_id != null) return Number(r.invoice_id) === Number(inv.id);
      if (r.status === 'paid') return true;
      const why = String(r.cancelled_reason || '');
      return !(why.startsWith('Invoice ') && !why.startsWith(ownStamp));
    });
  }
  return inv;
}

function renderInvoiceHtml(inv) {
  const courseLabel = esc(inv.course_name || 'Course Fee');
  // Per-course charge lines when stored on the invoice; otherwise one combined line.
  let invItems = [];
  try { invItems = inv.course_items ? (typeof inv.course_items === 'string' ? JSON.parse(inv.course_items) : inv.course_items) : []; } catch (e) { invItems = []; }
  if (!Array.isArray(invItems)) invItems = [];
  const chargeRows = (invItems.length
    ? invItems.map(it => `<tr><td style="padding:7px 10px;border:1px solid #e5e7eb">${esc(it.name || 'Course')}</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right">${rup2(it.fee)}</td></tr>`).join('')
      + (invItems.length > 1 ? `<tr><td style="padding:7px 10px;border:1px solid #e5e7eb;font-weight:600">Courses Subtotal</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:600">${rup2(inv.base_fee)}</td></tr>` : '')
    : `<tr><td style="padding:7px 10px;border:1px solid #e5e7eb">${courseLabel}</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right">${rup2(inv.base_fee)}</td></tr>`);
  // Collapse each cancel-and-reissue CHAIN to a single logical installment. A
  // correction row links to the row it replaces via cancels_installment_id, so one
  // payment corrected N times spans N+1 physical rows. Follow the chain to its root,
  // group by root, keep one representative (LIVE row if any, else latest voided), and
  // number the survivors 1..N in schedule order so nothing stacks as a duplicate.
  const insts = (function (items) {
    const list = (items || []).slice();
    const byId = {};
    list.forEach(it => { byId[it.id] = it; });
    const rootOf = (it) => {
      let cur = it, guard = 0;
      while (cur && cur.cancels_installment_id != null && byId[cur.cancels_installment_id] && guard < 1000) { cur = byId[cur.cancels_installment_id]; guard++; }
      return cur ? cur.id : it.id;
    };
    const groups = {};
    list.forEach(it => { const r = rootOf(it); (groups[r] = groups[r] || { root: Number(r) || 0, rows: [] }).rows.push(it); });
    const reps = Object.keys(groups).map(k => {
      const g = groups[k];
      const live = g.rows.filter(x => Number(x.is_cancelled) !== 1);
      const pool = live.length ? live : g.rows;
      const rep = pool.slice().sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0))[pool.length - 1];
      rep._rootId = g.root; return rep;
    });
    reps.sort((a, b) => (a._rootId || 0) - (b._rootId || 0));
    reps.forEach((it, idx) => { it._displayNum = idx + 1; });
    return reps;
  })(inv.installments);
  const instRows = insts.map(i => {
    const cancelled = Number(i.is_cancelled) === 1;
    const strike = cancelled ? 'text-decoration:line-through;color:#9ca3af;' : '';
    const statusCell = cancelled ? '<span style="color:#dc2626;font-weight:700">VOID</span>' : esc(i.status || 'pending');
    const rcptCell = (i.status === 'paid' && i.receipt_number) ? `<span style="color:#4f46e5;font-weight:600">${esc(i.receipt_number)}</span>` : '<span style="color:#9ca3af">—</span>';
    return `
      <tr>
        <td style="padding:7px 10px;border:1px solid #e5e7eb;${strike}">Installment ${i._displayNum}</td>
        <td style="padding:7px 10px;border:1px solid #e5e7eb;${strike}">${fmtDate(i.due_date)}</td>
        <td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right;${strike}">${rup2(i.amount)}</td>
        <td style="padding:7px 10px;border:1px solid #e5e7eb;text-transform:capitalize">${statusCell}</td>
        <td style="padding:7px 10px;border:1px solid #e5e7eb">${rcptCell}</td>
      </tr>`;
  }).join('') || `<tr><td colspan="5" style="padding:8px;border:1px solid #e5e7eb;text-align:center;color:#9ca3af">Full payment — no installments</td></tr>`;

  const bankRows = [];
  if (inv.bank_name) bankRows.push(['Bank Name', inv.bank_name]);
  if (inv.bank_account_name) bankRows.push(['Account Name', inv.bank_account_name]);
  if (inv.bank_account_number) bankRows.push(['Account Number', inv.bank_account_number]);
  if (inv.bank_ifsc) bankRows.push(['IFSC Code', inv.bank_ifsc]);
  if (inv.bank_upi) bankRows.push(['UPI ID', inv.bank_upi]);
  const bankHtml = bankRows.length
    ? bankRows.map(([k, v]) => `<div style="display:flex;gap:8px;padding:1px 0"><span style="color:#6b7280;min-width:130px">${k}:</span><span style="font-weight:600">${esc(v)}</span></div>`).join('')
    : '<div style="color:#9ca3af;font-style:italic">No bank details on file for this center.</div>';

  const logo = logoDataUri();
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Invoice ${esc(inv.invoice_number)}</title>
  <style>
    body { font-family: Georgia, 'Times New Roman', serif; color:#1f2937; margin:0; padding:0; background:#fff }
    .sheet { max-width:760px; margin:0 auto; background:#fff; border:1px solid #d1d5db; border-radius:8px; overflow:hidden }
    .hdr { background:#1e1b4b; color:#fff; padding:20px 26px; display:flex; justify-content:space-between; align-items:flex-start }
    table { border-collapse:collapse; width:100% }
  </style></head><body>
  <div class="sheet">
    <div class="hdr">
      <div>
        <div style="background:#fff;padding:7px 12px;border-radius:6px;display:inline-block"><img src="${logo}" alt="Rooman Technologies" style="height:36px;display:block"></div>
        <div style="font-size:12px;opacity:.8;margin-top:6px">${esc(inv.center_name ? inv.center_name : 'Rooman Technologies')}${inv.center_city ? ', ' + esc(inv.center_city) : ''}${inv.center_state ? ', ' + esc(inv.center_state) : ''}</div>
        <div style="font-size:12px;opacity:.8;margin-top:2px">www.rooman.net &nbsp;|&nbsp; accounts@rooman.net</div>
      </div>
      <div style="text-align:right">
        <div style="font-size:24px;font-weight:800;letter-spacing:3px">INVOICE</div>
        <div style="font-size:12px;opacity:.85;margin-top:6px">No: <b>${esc(inv.invoice_number)}</b>${Number(inv.revision) > 1 ? ` <span style="opacity:.9">(Rev ${Number(inv.revision)})</span>` : ''}</div>
        <div style="font-size:12px;opacity:.85">Date: ${fmtDate(inv.invoice_date)}</div>
      </div>
    </div>

    <div style="padding:18px 26px;border-bottom:1px solid #e5e7eb">
      <div style="font-size:11px;color:#6b7280;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:6px">Bill To</div>
      <div style="font-size:15px;font-weight:700">${esc(inv.student_name || '')}</div>
      <div style="font-size:13px;color:#374151;margin-top:2px">Student ID: ${esc(inv.student_code || '—')}${inv.student_phone ? ' &nbsp;·&nbsp; ' + esc(inv.student_phone) : ''}</div>
      <div style="font-size:13px;color:#374151">Course Enrolled: ${courseLabel}</div>
    </div>

    <div style="padding:18px 26px">
      <div style="font-size:11px;color:#6b7280;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Itemized Charges</div>
      <table style="font-size:13px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:left">Description</th>
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:right">Amount</th>
        </tr></thead>
        <tbody>
          ${chargeRows}
          ${Number(inv.center_discount_amount) > 0 ? `<tr><td style="padding:7px 10px;border:1px solid #e5e7eb;color:#dc2626">Center Discount</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right;color:#dc2626">− ${rup2(inv.center_discount_amount)}</td></tr>` : ''}
          ${Number(inv.manual_discount_amount) > 0 ? `<tr><td style="padding:7px 10px;border:1px solid #e5e7eb;color:#dc2626">Additional Discount</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right;color:#dc2626">− ${rup2(inv.manual_discount_amount)}</td></tr>` : ''}
          <tr><td style="padding:7px 10px;border:1px solid #e5e7eb;font-weight:600">Taxable Amount</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:600">${rup2(inv.taxable_amount)}</td></tr>
          ${Number(inv.gst_applied) ? `<tr><td style="padding:7px 10px;border:1px solid #e5e7eb">GST (18%)</td><td style="padding:7px 10px;border:1px solid #e5e7eb;text-align:right">${rup2(inv.gst_amount)}</td></tr>` : ''}
          <tr style="background:#eef2ff"><td style="padding:9px 10px;border:1px solid #e5e7eb;font-weight:800;color:#1e1b4b">TOTAL PAYABLE</td><td style="padding:9px 10px;border:1px solid #e5e7eb;text-align:right;font-weight:800;color:#4f46e5;font-size:15px">${rup2(inv.total)}</td></tr>
        </tbody>
      </table>
    </div>

    <div style="padding:0 26px 18px">
      <div style="font-size:11px;color:#6b7280;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Installment Schedule (${esc(inv.fee_plan || '—')})</div>
      <table style="font-size:13px">
        <thead><tr style="background:#f9fafb">
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:left">Installment</th>
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:left">Due Date</th>
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:right">Amount</th>
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:left">Status</th>
          <th style="padding:8px 10px;border:1px solid #e5e7eb;text-align:left">Receipt No</th>
        </tr></thead>
        <tbody>${instRows}</tbody>
      </table>
    </div>

    <div style="padding:0 26px 18px;display:grid;grid-template-columns:1fr 1fr;gap:20px">
      <div>
        <div style="font-size:11px;color:#6b7280;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Payment Instructions</div>
        <div style="font-size:12px;line-height:1.7">${bankHtml}</div>
      </div>
      <div>
        <div style="font-size:11px;color:#6b7280;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Terms &amp; Conditions</div>
        <div style="font-size:11px;color:#4b5563;line-height:1.6">
          • Installments must be paid on or before their due dates.<br>
          • Fees are non-refundable after the course commences.<br>
          • Please share the payment reference with accounts@rooman.net.
        </div>
      </div>
    </div>

    <div style="padding:12px 26px;background:#f9fafb;border-top:1px solid #e5e7eb;font-size:11px;color:#6b7280;font-style:italic">
      This is a computer-generated invoice and does not require a physical signature.
    </div>
  </div>
  </body></html>`;
}

async function buildInvoicePdf(invoiceNumber) {
  const inv = await getInvoiceData(invoiceNumber);
  if (!inv) return null;
  const buffer = await htmlToPdf(renderInvoiceHtml(inv));
  return { buffer, inv, filename: `Invoice-${inv.invoice_number}.pdf` };
}

// ─── RECEIPT ────────────────────────────────────────────────────────────────
async function getReceiptData(installmentId) {
  const row = await db.prepare(`
    SELECT i.*,
      u.name as student_name, s.student_code, s.phone as student_phone,
      u.email as student_email,
      b.name as batch_name, b.mode as batch_mode,
      co.name as course_name, co.duration_months,
      ctr.name as center_name,
      (SELECT SUM(amount) FROM installments WHERE student_id=i.student_id AND status='paid') as total_paid,
      (SELECT SUM(amount) FROM installments WHERE student_id=i.student_id AND status IN ('pending','overdue')) as total_due,
      (SELECT COUNT(*) FROM installments WHERE student_id=i.student_id AND status IN ('pending','overdue')) as installments_remaining
    FROM installments i
    JOIN students s ON i.student_id=s.id
    JOIN users u ON s.user_id=u.id
    LEFT JOIN batches b ON s.batch_id=b.id
    LEFT JOIN courses co ON b.course_id=co.id
    LEFT JOIN centers ctr ON s.center_id=ctr.id
    WHERE i.id=?`).get(installmentId);
  if (!row) return row;
  // At admission time a batch (and thus its course) isn't assigned yet, so the
  // real "what was this fee for" lives on the student's invoice — pull the
  // combined course name and per-course fee items. Prefer the invoice this
  // installment is explicitly linked to (invoice_id); fall back to the student
  // record's latest invoice for legacy rows that were never stamped.
  try {
    let inv = null;
    if (row.invoice_id != null) {
      inv = await db.prepare(
        "SELECT invoice_number, course_name, course_items FROM invoices WHERE id=?"
      ).get(row.invoice_id);
    }
    if (!inv) {
      inv = await db.prepare(
        "SELECT invoice_number, course_name, course_items FROM invoices WHERE student_id=? ORDER BY COALESCE(is_cancelled,0) ASC, id DESC LIMIT 1"
      ).get(row.student_id);
    }
    if (inv) {
      if (!row.course_name && inv.course_name) row.course_name = inv.course_name;
      row.invoice_course_name = inv.course_name || null;
      row.course_items = inv.course_items || null;
      row.invoice_number = inv.invoice_number || null;
    }
  } catch (e) { /* non-fatal: receipt still renders without the course list */ }
  return row;
}

function renderReceiptHtml(i) {
  const recNum = i.receipt_number || ('REC-2026-' + String(i.id).padStart(4, '0'));
  const paidDate = fmtDate(i.paid_date || new Date());
  // Courses this fee covers (from the invoice) — shown as context. The amount
  // paid stays a single installment figure; a payment isn't split per course.
  let recItems = [];
  try { recItems = i.course_items ? (typeof i.course_items === 'string' ? JSON.parse(i.course_items) : i.course_items) : []; } catch (e) { recItems = []; }
  if (!Array.isArray(recItems)) recItems = [];
  const courseDisplay = i.invoice_course_name || i.course_name || (recItems.length ? recItems.map(x => x.name).join(' + ') : '--');
  const coursesBlock = recItems.length ? `
    <div style="padding:14px 20px;border-bottom:1px solid #e5e7eb">
      <div style="font-size:11px;font-weight:700;color:#1e1b4b;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">Courses Enrolled</div>
      <table style="border-collapse:collapse;width:100%;font-size:12px">
        <thead><tr style="background:#f9fafb"><th style="padding:6px 8px;border:1px solid #e5e7eb;text-align:left">Course</th><th style="padding:6px 8px;border:1px solid #e5e7eb;text-align:right">Course Fee</th></tr></thead>
        <tbody>${recItems.map(x => `<tr><td style="padding:6px 8px;border:1px solid #e5e7eb">${esc(x.name || 'Course')}</td><td style="padding:6px 8px;border:1px solid #e5e7eb;text-align:right">\u20b9${Math.round(Number(x.fee)||0).toLocaleString('en-IN')}</td></tr>`).join('')}</tbody>
      </table>
    </div>` : '';
  const amtNum = Math.round(i.amount || 0);
  const amtWords = numberToWords(amtNum);
  const amtFmt = '₹' + amtNum.toLocaleString('en-IN');
  const totalPaid = Math.round(i.total_paid || 0);
  const totalDue = Math.round(i.total_due || 0);
  const instsLeft = i.installments_remaining || 0;
  const mode = (i.payment_mode || 'cash');
  const logo = logoDataUri();
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt ${esc(recNum)}</title>
  <style>body{font-family:Georgia,serif;margin:0;padding:0;background:#fff;color:#1f2937}</style></head><body>
  <div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;border:2px solid #1e1b4b;border-radius:8px;overflow:hidden">
    <div style="background:#1e1b4b;color:#fff;padding:16px 20px;display:flex;justify-content:space-between;align-items:center">
      <div>
        <div style="background:#fff;padding:6px 10px;border-radius:6px;display:inline-block"><img src="${logo}" alt="Rooman Technologies" style="height:32px;display:block"></div>
        <div style="font-size:11px;opacity:0.75;margin-top:6px">www.rooman.net &nbsp;|&nbsp; receipt@rooman.net</div>
      </div>
      <div style="text-align:right;font-size:11px;opacity:0.75">
        <div>GSTIN: 29AAACR1234F1Z5</div>
        <div>Electronic City, Bangalore — 560100</div>
      </div>
    </div>
    <div style="background:#f0f0ff;padding:12px 20px;display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #1e1b4b">
      <div style="font-size:18px;font-weight:800;color:#1e1b4b;letter-spacing:2px">PAYMENT RECEIPT</div>
      <div style="text-align:right">
        <!-- A corrected receipt keeps its number, so the revision is the ONLY thing on the
             page distinguishing the copy the student is holding from the one that replaced
             it. It has to be on the PDF and not just the web view: the PDF is what gets
             emailed, and a screen that says Rev 2 beside a document that says nothing is
             the paper-vs-database disagreement this whole path exists to prevent.
             Suppressed at Rev 1 — the great majority of receipts, never corrected, where a
             revision marker would only raise a question that has no answer. Same rule and
             same wording as the invoice header above. -->
        <div style="font-size:13px;font-weight:700">No: <span style="color:#4f46e5">${esc(recNum)}</span>${Number(i.revision) > 1 ? ` <span style="color:#6b7280;font-weight:600">(Rev ${Number(i.revision)})</span>` : ''}</div>
        <div style="font-size:12px;color:#6b7280">Date: ${paidDate}</div>
      </div>
    </div>
    <div style="padding:16px 20px;border-bottom:1px solid #e5e7eb">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;font-size:13px">
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Received From</div><div style="font-weight:700;margin-top:2px">${esc(i.student_name || '--')}</div></div>
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Student ID</div><div style="margin-top:2px">${esc(i.student_code || '--')}</div></div>
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Center</div><div style="margin-top:2px">${esc(i.center_name || 'Rooman Technologies')}</div></div>
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Contact</div><div style="margin-top:2px">${esc(i.student_phone || i.student_email || '--')}</div></div>
      </div>
    </div>
    <div style="padding:16px 20px;border-bottom:1px solid #e5e7eb;background:#fffef0">
      <div style="font-size:11px;font-weight:700;color:#1e1b4b;text-transform:uppercase;letter-spacing:1px;margin-bottom:12px">Payment Details</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;font-size:13px;margin-bottom:14px">
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Invoice No</div><div style="margin-top:2px">${esc(i.invoice_number || '--')}</div></div>
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Payment Mode</div><div style="margin-top:2px">${esc(mode.charAt(0).toUpperCase() + mode.slice(1))}</div></div>
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Reference No</div><div style="margin-top:2px">${esc(i.reference_number || '—')}</div></div>
        <div><div style="font-size:11px;color:#6b7280;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Payment Date</div><div style="margin-top:2px">${paidDate}</div></div>
      </div>
      <div style="background:#fff;border:2px solid #1e1b4b;border-radius:6px;padding:12px 16px;display:flex;justify-content:space-between;align-items:center">
        <div style="font-size:14px;font-weight:700;color:#1e1b4b;text-transform:uppercase;letter-spacing:1px">Amount Paid</div>
        <div style="font-size:26px;font-weight:800;color:#4f46e5">${amtFmt}</div>
      </div>
    </div>
    <div style="padding:10px 20px;border-bottom:1px solid #e5e7eb;font-size:12px;font-style:italic;color:#374151;background:#f9fafb">
      <strong>Amount in Words:</strong> ${amtWords} Rupees Only
    </div>
    <div style="padding:14px 20px;display:flex;justify-content:space-between;align-items:flex-end">
      <div style="font-size:11px;color:#6b7280;font-style:italic">This is a computer-generated receipt.<br>No physical signature required.</div>
      <div style="text-align:center">
        <div style="width:80px;height:70px;border:1px dashed #9ca3af;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:9px;color:#9ca3af;margin-bottom:4px">OFFICIAL<br>SEAL</div>
        <div style="font-size:11px;font-weight:600;color:#374151">Authorized Signatory</div>
        <div style="font-size:10px;color:#6b7280">Rooman Technologies Pvt. Ltd.</div>
      </div>
    </div>
  </div>
  </body></html>`;
}

async function buildReceiptPdf(installmentId) {
  const r = await getReceiptData(installmentId);
  if (!r || !r.receipt_number) {
    // still allow rendering if payment recorded but receipt_number missing
    if (!r) return null;
  }
  const buffer = await htmlToPdf(renderReceiptHtml(r));
  const recNum = r.receipt_number || ('REC-' + installmentId);
  return { buffer, receipt: r, filename: `Receipt-${recNum}.pdf` };
}

module.exports = {
  buildInvoicePdf,
  buildReceiptPdf,
  getInvoiceData,
  getReceiptData,
  renderInvoiceHtml,
  renderReceiptHtml,
  htmlToPdf
};
