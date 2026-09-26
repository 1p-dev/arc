/**
 * Whether this browser shows a PDF inside a frame.
 *
 * - iOS and iPadOS: every browser there is WebKit, which puts at most a static
 *   first page in a frame, and often nothing at all.
 * - Android: Chrome has no built-in PDF viewer, so a framed PDF stays blank.
 * - `navigator.pdfViewerEnabled` is false where the browser has no inline
 *   viewer at all. iOS reports true, because it does show a PDF it navigates
 *   to, just not one in a frame, so it is recognised by platform as well.
 *
 * Where this is false, a PDF is offered as a card with Open and Download
 * (#872): opening it in its own tab reaches the phone's full PDF viewer.
 */
export interface PdfCapabilityNavigator {
  userAgent: string;
  maxTouchPoints?: number;
  pdfViewerEnabled?: boolean;
}

export function canShowPdfInFrame(nav: PdfCapabilityNavigator = navigator): boolean {
  if (nav.pdfViewerEnabled === false) return false;
  const ua = nav.userAgent;
  if (/\b(iPhone|iPad|iPod)\b/.test(ua)) return false;
  // iPadOS asks for desktop sites with a Mac user agent; the touch screen gives it away.
  if (/\bMacintosh\b/.test(ua) && (nav.maxTouchPoints ?? 0) > 1) return false;
  if (/\bAndroid\b/.test(ua)) return false;
  return true;
}

/**
 * The name a PDF is saved under. A PowerPoint preview is the deck rendered to
 * PDF, so `deck.pptx` downloads as `deck.pdf`.
 */
export function pdfDownloadName(fileName: string | undefined): string {
  const name = fileName?.split("/").pop()?.trim() || "document";
  if (/\.pdf$/i.test(name)) return name;
  return `${name.replace(/\.[^.]+$/, "")}.pdf`;
}
