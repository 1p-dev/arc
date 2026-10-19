/**
 * The print view of a previewed file (operator, 2026-10-19: "download as pdf
 * in the md menu ... and possibly a print button"): one standalone HTML
 * document holding the file's own content and nothing of the app around it.
 * Print hands it to the browser in a hidden frame (print-frame.ts); "Download
 * as PDF" sends the same document to the runtime, which renders it with
 * Chromium, so the two come out the same.
 *
 * A Markdown file carries the app's own stylesheets, so it prints in the
 * preview's styles (the `prose` typography), always in the light theme. An
 * HTML file keeps its own styles. Every document gets the page rules below:
 * page margins, and page breaks kept out of code blocks, pictures, table rows
 * and quotes where the page allows.
 */

/**
 * The page rules every print view gets, an HTML file's own page included:
 * margins, breaks kept out of blocks, wide things fitted to the page, and
 * backgrounds printed (a code block's dark ground carries its light text).
 */
export const PRINT_PAGE_RULES = `
@page { margin: 16mm 14mm; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
pre, img, svg, figure, blockquote, tr { break-inside: avoid; }
pre[data-print-long] { break-inside: auto; }
h1, h2, h3, h4, h5, h6 { break-after: avoid; }
img, svg, video { max-width: 100%; height: auto; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; }
`;

/**
 * The documents built here also get white paper, and the app shell's own page
 * rules undone: its html and body are a viewport-high box that hides its
 * overflow (index.css), which would print one page and cut the rest.
 */
const PRINT_DOCUMENT_RULES = `
html, body { height: auto !important; overflow: visible !important; padding: 0 !important; background: white !important; }
body { margin: 0; }
.p1-print-text { margin: 0; break-inside: auto; font: 9.5pt/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; color: black; }
.p1-print-image { display: block; margin: 0 auto; max-height: 260mm; object-fit: contain; }
`;

/**
 * Past this many lines a code block is let break across pages. Kept whole, a
 * block longer than what is left of a page moves to the next one, and one
 * longer than a page left most of a page blank before it and broke anyway
 * (seen in the first PDF of a long code block, 2026-10-19).
 */
const LONG_BLOCK_LINES = 30;

/** Mark the code blocks under `root` that may break across pages (`pre[data-print-long]`). */
export function markLongBlocks(root: ParentNode): void {
  for (const pre of Array.from(root.querySelectorAll("pre"))) {
    if ((pre.textContent ?? "").split("\n").length > LONG_BLOCK_LINES) pre.setAttribute("data-print-long", "");
  }
}

/** The id of the print stylesheet, so a document is never given it twice. */
const PRINT_STYLE_ID = "p1-print-style";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The app's styles as a print view carries them: the rules it can read, and links to the sheets it cannot (the web fonts). */
export type PageStyles = { css: string; links: string[] };

export function collectPageStyles(doc: Document = document): PageStyles {
  const rules: string[] = [];
  const links: string[] = [];
  for (const sheet of Array.from(doc.styleSheets)) {
    try {
      for (const rule of Array.from(sheet.cssRules)) rules.push(rule.cssText);
    } catch {
      // A cross-origin sheet (Google Fonts) cannot be read; the print view links it instead.
      if (sheet.href) links.push(sheet.href);
    }
  }
  return { css: rules.join("\n"), links };
}

/** A whole print document around `body`: the app's styles when given, then the print stylesheet. */
export function buildPrintDocument({ title, body, styles }: { title: string; body: string; styles?: PageStyles }): string {
  const links = (styles?.links ?? []).map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}">`).join("");
  // `</style` inside a rule would end the element early; a stylesheet never needs the sequence.
  const css = styles ? `<style>${styles.css.replace(/<\/style/gi, "<\\/style")}</style>` : "";
  return [
    "<!DOCTYPE html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    links,
    css,
    `<style id="${PRINT_STYLE_ID}">${PRINT_PAGE_RULES}${PRINT_DOCUMENT_RULES}</style>`,
    "</head><body>",
    body,
    "</body></html>",
  ].join("");
}

/** A text or code file: its characters exactly, wrapped at the page edge. */
export function textPrintBody(text: string): string {
  return `<pre class="p1-print-text">${escapeHtml(text)}</pre>`;
}

/** A picture, as large as the page allows. */
export function imagePrintBody(src: string, alt: string): string {
  return `<img class="p1-print-image" src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`;
}

/**
 * An HTML file's own page with the page rules added, its styles otherwise
 * untouched (its own background and colours print as they show). Scripts stay
 * in the markup but never run: the print frame and the runtime's renderer both
 * run with scripts off.
 */
export function withPrintStylesheet(html: string): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  markLongBlocks(doc);
  if (!doc.getElementById(PRINT_STYLE_ID)) {
    const style = doc.createElement("style");
    style.id = PRINT_STYLE_ID;
    style.textContent = PRINT_PAGE_RULES;
    doc.head.appendChild(style);
  }
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

/**
 * The content policy of the print frame (print-frame.ts). An agent can write
 * the file being printed, and the frame shares the app's origin, so nothing in
 * it may reach out: no script, and loads only from the app's own origin, the
 * runtime's (the signed workspace links the view draws its pictures, styles
 * and frames from), `data:` and the web fonts the app's styles name. A picture
 * on another site prints as it would in the PDF, which has no network at all,
 * and printing sends no beacon (adversarial review, 2026-10-20).
 */
export function printContentPolicy(assetOrigins: readonly string[]): string {
  const assets = assetOrigins.join(" ");
  return [
    "default-src 'none'",
    `img-src 'self' data: blob: ${assets}`,
    `media-src 'self' ${assets}`,
    `style-src 'self' 'unsafe-inline' ${assets} https://fonts.googleapis.com`,
    `font-src 'self' data: ${assets} https://fonts.gstatic.com`,
    `frame-src ${assets || "'none'"}`,
  ]
    .map((directive) => directive.trim())
    .join("; ");
}

/** The print document with its content policy first in its head, before anything that loads. */
export function withPrintContentPolicy(html: string, assetOrigins: readonly string[]): string {
  if (typeof DOMParser === "undefined") return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const meta = doc.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = printContentPolicy(assetOrigins);
  doc.head.insertBefore(meta, doc.head.firstChild);
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

