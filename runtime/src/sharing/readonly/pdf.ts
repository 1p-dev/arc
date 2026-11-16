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
 * again of exactly those bytes. A name never makes a file a PDF. A LEAF.
 */

export const READONLY_PDF_TYPE = "application/pdf";

const PDF_MAGIC = "%PDF-";

/** Whether the bytes start as every PDF does. */
export function startsLikePdf(bytes: Buffer): boolean {
  return bytes.subarray(0, PDF_MAGIC.length).toString("latin1") === PDF_MAGIC;
}

/** Whether this stored file is a PDF the page may show in the browser's viewer. */
export function isViewablePdf(file: { mimeType: string } | undefined, bytes: Buffer): boolean {
  return file?.mimeType === READONLY_PDF_TYPE && startsLikePdf(bytes);
}
