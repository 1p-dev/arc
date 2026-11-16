/**
 * A PDF on the read page, shown in the reader's own browser viewer (Frank,
 * 2026-11-16: "just add a simple pdf viewer even, it's not too heavy - if
 * you're receiving a shared thing then you have to assume the sharer is
 * trusted at this point").
 *
 * The browser's viewer will not run in a sandboxed response, so a PDF is the
 * one file the route serves inline without `sandbox` (`route.ts`). It does so
 * only for a VERIFIED PDF: the take stored it as one from its bytes
 * (`snapshot-media.ts`), and the bytes about to be sent start `%PDF-`, asked
 * again of exactly those bytes. A name never makes a file a PDF.
 *
 * A PDF is masked by its bytes (`maskPdfBytes`), never as text: each stored
 * secret's exact UTF-8 bytes become as many `*`, so every offset in the file
 * still holds and the viewer still opens it, and binary streams are left as
 * they are. A secret inside a compressed stream (most PDFs compress their
 * pages) or in another encoding is not found; the skills say so.
 */

import { orderScrubValues } from "../../vault/exact-scrub.js";

export const READONLY_PDF_TYPE = "application/pdf";

/** What a masked secret's bytes become: one `*` for each byte, so the file keeps its length. */
const PDF_MASK_BYTE = 0x2a;

const PDF_MAGIC = "%PDF-";

/** Whether the bytes start as every PDF does. */
export function startsLikePdf(bytes: Buffer): boolean {
  return bytes.subarray(0, PDF_MAGIC.length).toString("latin1") === PDF_MAGIC;
}

/**
 * The PDF's bytes with each stored secret's exact bytes replaced by as many
 * `*`, longest first (the text mask's order, `vault/exact-scrub.ts`), so a
 * secret that holds another is replaced whole. A new buffer; the input is not changed.
 */
export function maskPdfBytes(bytes: Buffer, values: readonly string[]): Buffer {
  const masked = Buffer.from(bytes);
  for (const value of orderScrubValues(values)) {
    const needle = Buffer.from(value, "utf8");
    for (let at = masked.indexOf(needle); at !== -1; at = masked.indexOf(needle, at + needle.length)) {
      masked.fill(PDF_MASK_BYTE, at, at + needle.length);
    }
  }
  return masked;
}

/** Whether this stored file is a PDF the page may show in the browser's viewer. */
export function isViewablePdf(file: { mimeType: string } | undefined, bytes: Buffer): boolean {
  return file?.mimeType === READONLY_PDF_TYPE && startsLikePdf(bytes);
}
