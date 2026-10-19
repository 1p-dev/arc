/** The contract of the Chromium render (`chromium-pdf.runtime.ts`), apart from it so its callers need not load it. */

export type PdfAsset = { body: Buffer; contentType: string };

export type PaperSize = "a4" | "letter";

export type HtmlPdfInput = {
  html: string;
  executablePath: string;
  workDir: string;
  /** The document's own assets: an absolute URL in, its bytes out, or null to refuse it. */
  resolveAsset: (url: URL) => Promise<PdfAsset | null>;
  maxAssets: number;
  maxAssetBytesTotal: number;
  paper: PaperSize;
  signal: AbortSignal;
};
