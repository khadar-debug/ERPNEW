/**
 * File downloads (receipts, invoices, certificates, exports).
 *
 * WHY THIS EXISTS
 *
 * The legacy app opens PDFs like this (index.html, fees + students screens):
 *
 *   window.open(API + '/fees/receipt/' + id + '/pdf?token=' + encodeURIComponent(token))
 *
 * That puts a live JWT in a URL. URLs land in browser history, server access
 * logs, and the Referer header of anything the PDF viewer loads. It works, but
 * it leaks credentials into places that are hard to clean up.
 *
 * Here we fetch with the Authorization header instead and hand the browser a
 * blob. Same file, same filename, no token in the URL.
 *
 * BEHAVIOUR NOTE: the legacy version streams and can start rendering a large
 * PDF before it finishes downloading. The blob approach buffers the whole file
 * first, so a very large export feels slower to start. For the receipt and
 * invoice sizes this app produces (single pages) the difference is not
 * perceptible, but if a bulk export is ever added, revisit this.
 *
 * This file lives in shared/api rather than shared/lib because it is HTTP
 * transport: it is one of the few places allowed to call fetch directly (see
 * the override in .eslintrc.cjs). api() cannot be reused here because it
 * assumes a JSON response body.
 */
import { API_BASE } from './client';
import { getToken } from './session';

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  // RFC 5987 form first: filename*=UTF-8''name.pdf
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) return decodeURIComponent(star[1].trim());
  const plain = /filename="?([^"';]+)"?/i.exec(header);
  return plain?.[1]?.trim() || fallback;
}

async function fetchBlob(path: string): Promise<{ blob: Blob; filename: string }> {
  const token = getToken();
  const res = await fetch(API_BASE + path, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });

  if (!res.ok) {
    // The API returns JSON errors even on binary endpoints, so try to surface
    // the real message rather than a bare status code.
    let message = res.statusText;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* non-JSON body — keep the status text */
    }
    throw new Error(message);
  }

  const blob = await res.blob();
  const filename = filenameFromDisposition(
    res.headers.get('Content-Disposition'),
    path.split('/').pop() || 'download',
  );
  return { blob, filename };
}

/** Saves the file to disk. Equivalent to the legacy `?dl=1` links. */
export async function downloadFile(path: string, suggestedName?: string): Promise<void> {
  const { blob, filename } = await fetchBlob(path);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedName || filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking immediately can cancel the download in Firefox; one tick is enough.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Opens the file in a new tab. Equivalent to the legacy window.open() links.
 *
 * The tab is opened synchronously BEFORE the fetch, because popup blockers
 * only allow window.open() during a user gesture. Opening it after an await
 * gets silently blocked in Chrome and Safari.
 */
export async function openFile(path: string): Promise<void> {
  const tab = window.open('', '_blank');
  try {
    const { blob } = await fetchBlob(path);
    const url = URL.createObjectURL(blob);
    if (tab) {
      tab.location.href = url;
    } else {
      // Popup was blocked anyway — fall back to saving it.
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      a.click();
    }
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    tab?.close();
    throw err;
  }
}
