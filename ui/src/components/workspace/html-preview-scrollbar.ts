/**
 * Gives sandboxed HTML file previews (`HtmlPreview` in FileViewer.tsx) the same thin, fading overlay scrollbar as Arc's
 * chat (`OverlayScrollbar.tsx`), while keeping `sandbox="allow-scripts"` and Arc's strict CSP (no `'unsafe-inline'` in
 * `script-src`) completely unchanged.
 *
 * How it stays safe, accurate, and fail-open:
 * - Parses the HTML only to inspect it, then prepends `<style>` + `<script src="/html-preview-scrollbar.js" defer>`
 *   directly into the original HTML string (right after any leading `<!doctype ...>`). Never re-serializes the page,
 *   so `<noscript>` in `<head>` and leading newlines in `<pre>` / `<textarea>` stay untouched.
 * - Defines both palettes (dark thumb on light/unstyled pages, light thumb when the runtime script sets
 *   `data-arc-overlay-scrollbar-surface="dark"`). Arc's theme is never baked into `srcDoc`, so switching Arc's theme
 *   never rebuilds or remounts the preview.
 * - Hides the native scrollbar only when `html[data-arc-overlay-scrollbar="1"]` is set by the script after setup
 *   succeeds. If the script fails to load or declines to activate, the native scrollbar stays visible and usable.
 * - Gives a box that scrolls by itself a quiet bar in the room the browser's own bar takes, so nothing in the page moves.
 *   Only where that bar takes room: a `::-webkit-scrollbar` rule would make a floating one (macOS, phones) take some.
 * - Inspects inline `<style>`, inline `style=""` on `html`/`body`, and linked workspace stylesheets that Arc itself
 *   signed for this page (`allowedUrls`, on `window.location.origin` with exact path `/__jobs__/workspace-file`),
 *   fetched with `credentials: "omit"`, `redirect: "error"`, a short timeout, and a 1 MiB header + streaming cap.
 *   Never fetches any other same-origin address (blocking injection instead so hostile HTML cannot trigger signed-in
 *   GETs such as `/oauth/*`), and ignores outside origins (including Google Fonts) and `data:` URLs.
 * - Strips CSS comments and strings in one O(n) forward pass so crafted inputs (e.g. 1 MiB of unclosed `/*` or `\"`)
 *   never stall the UI thread.
 */

export const HTML_PREVIEW_SCROLLBAR_SCRIPT_PATH = "/html-preview-scrollbar.js";
export const HTML_PREVIEW_SCROLLBAR_ATTR = "data-arc-preview-scrollbar";
export const WORKSPACE_FILE_STYLESHEET_PATH = "/__jobs__/workspace-file";
export const MAX_STYLESHEET_BYTES = 1024 * 1024; // 1 MiB

/**
 * The bar of a box inside the page. `scrollbar-width` and `scrollbar-color` would keep the browser's arrows, so those two
 * are for browsers without `::-webkit-scrollbar` only. One mid grey, since a box can be dark on a light page and the other
 * way round. `:where` and no `!important`: whatever the page or a box says about its own bar wins. On screen only, so
 * print is left as it was.
 */
function innerBoxCss(): string[] {
  const boxes = `:where(html[data-arc-overlay-scrollbar-native] body *)`;
  return [
    `@media screen{`,
    `${boxes}::-webkit-scrollbar{width:var(--arc-sb-native-size);height:var(--arc-sb-native-size);}`,
    `${boxes}::-webkit-scrollbar-track,${boxes}::-webkit-scrollbar-corner{background:transparent;}`,
    `${boxes}::-webkit-scrollbar-thumb{min-width:24px;min-height:24px;border:calc(var(--arc-sb-native-size) / 3) solid transparent;border-radius:9999px;background:hsl(46 3% 52% / 0.8) content-box;}`,
    `${boxes}::-webkit-scrollbar-thumb:hover{background-color:hsl(46 3% 52%);}`,
    `@supports not selector(::-webkit-scrollbar){:where(html[data-arc-overlay-scrollbar-native] body>*){scrollbar-color:hsl(46 3% 52% / 0.8) transparent;}}`,
    `}`,
  ];
}

// Matches ui/src/index.css `--muted-foreground` in light (`45 2% 38%` -> dark thumb on light pages) and dark
// (`48 3% 65%` -> light thumb on dark pages), with the same 65% / 80% / 100% opacities used by `OverlayScrollbar.tsx`.
// Resets min/max/transform/inset on tracks and thumbs so page-wide rules like `div { min-width: 300px }` cannot deform
// the grab zone or thumb. The script sets the thumb's place and length inline, with `!important` to beat this reset.
const OVERLAY_SCROLLBAR_CSS = [
  `:root{--arc-sb-thumb:hsl(45 2% 38% / 0.65);--arc-sb-thumb-hover:hsl(45 2% 38% / 0.8);--arc-sb-thumb-active:hsl(45 2% 38%);}`,
  `html[data-arc-overlay-scrollbar-surface="dark"]{--arc-sb-thumb:hsl(48 3% 65% / 0.65);--arc-sb-thumb-hover:hsl(48 3% 65% / 0.8);--arc-sb-thumb-active:hsl(48 3% 65%);}`,
  `html[data-arc-overlay-scrollbar="1"],html[data-arc-overlay-scrollbar="1"] body{scrollbar-width:none!important;-ms-overflow-style:none!important;}`,
  `html[data-arc-overlay-scrollbar="1"]::-webkit-scrollbar,html[data-arc-overlay-scrollbar="1"] body::-webkit-scrollbar{display:none!important;width:0!important;height:0!important;}`,
  `[data-arc-overlay-scrollbar-track]{position:fixed!important;inset:auto!important;z-index:2147483647!important;cursor:grab!important;touch-action:none!important;user-select:none!important;-webkit-user-select:none!important;opacity:0!important;pointer-events:none!important;transition:opacity 300ms ease!important;background:transparent!important;margin:0!important;padding:0!important;border:0!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;transform:none!important;box-sizing:border-box!important;}`,
  `[data-arc-overlay-scrollbar-track][data-visible="1"]{opacity:1!important;pointer-events:auto!important;}`,
  `[data-arc-overlay-scrollbar-track][data-dragging="1"]{cursor:grabbing!important;}`,
  `[data-arc-overlay-scrollbar-track="y"]{top:4px!important;bottom:4px!important;right:0!important;width:8px!important;height:auto!important;}`,
  `[data-arc-overlay-scrollbar-track="x"]{left:4px!important;right:4px!important;bottom:0!important;height:8px!important;width:auto!important;}`,
  `[data-arc-overlay-scrollbar-thumb]{position:absolute!important;inset:auto!important;border-radius:9999px!important;background:var(--arc-sb-thumb)!important;transition:background-color 300ms ease!important;pointer-events:none!important;margin:0!important;padding:0!important;border:0!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;transform:none!important;box-sizing:border-box!important;}`,
  `[data-arc-overlay-scrollbar-track="y"]>[data-arc-overlay-scrollbar-thumb]{right:2px!important;width:4px!important;}`,
  `[data-arc-overlay-scrollbar-track="x"]>[data-arc-overlay-scrollbar-thumb]{bottom:2px!important;height:4px!important;}`,
  `[data-arc-overlay-scrollbar-track]:hover>[data-arc-overlay-scrollbar-thumb]{background:var(--arc-sb-thumb-hover)!important;}`,
  `[data-arc-overlay-scrollbar-track][data-dragging="1"]>[data-arc-overlay-scrollbar-thumb]{background:var(--arc-sb-thumb-active)!important;}`,
  `@media print{[data-arc-overlay-scrollbar-track]{display:none!important;}}`,
  ...innerBoxCss(),
].join("\n");

const CUSTOM_SCROLLBAR_CSS_RE = /::-webkit-scrollbar(?:\b|-)|(?:^|[;{\s])scrollbar-(?:width|color)\s*:/i;
const MAX_FETCHED_SHEETS = 16;
const CSS_FETCH_TIMEOUT_MS = 3000;

export type CssFetcher = (url: string) => Promise<string | null>;

type StylesheetDecision = { kind: "fetch"; url: string } | { kind: "ignore" } | { kind: "block" };

type PreparePlan =
  | { kind: "unchanged" }
  | { kind: "inject"; scriptUrl: string }
  | { kind: "fetch"; urls: string[]; scriptUrl: string };

/**
 * Strips CSS comments and quoted strings in one O(n) forward pass.
 * An unclosed `/*` runs to EOF; an unclosed quoted string ends at an unescaped newline or EOF.
 */
function stripCssCommentsAndStrings(css: string): string {
  const len = css.length;
  const out: string[] = [];
  let i = 0;
  let chunkStart = 0;

  while (i < len) {
    const ch = css.charCodeAt(i);

    // Block comment: /* ... */ (unclosed runs to EOF)
    if (ch === 47 /* '/' */ && i + 1 < len && css.charCodeAt(i + 1) === 42 /* '*' */) {
      if (i > chunkStart) {
        out.push(css.slice(chunkStart, i));
      }
      out.push(" ");
      i += 2;
      while (i < len) {
        if (css.charCodeAt(i) === 42 /* '*' */ && i + 1 < len && css.charCodeAt(i + 1) === 47 /* '/' */) {
          i += 2;
          break;
        }
        i += 1;
      }
      chunkStart = i;
      continue;
    }

    // Quoted string literal: "..." or '...' (unclosed ends at newline/EOF)
    if (ch === 34 /* '"' */ || ch === 39 /* "'" */) {
      const quote = ch;
      if (i > chunkStart) {
        out.push(css.slice(chunkStart, i));
      }
      out.push(" ");
      i += 1;
      while (i < len) {
        const c = css.charCodeAt(i);
        if (c === 92 /* '\\' */) {
          i += i + 1 < len ? 2 : 1;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === 10 /* '\n' */ || c === 13 /* '\r' */) {
          break;
        }
        i += 1;
      }
      chunkStart = i;
      continue;
    }

    i += 1;
  }

  if (chunkStart === 0) {
    return css;
  }
  if (chunkStart < len) {
    out.push(css.slice(chunkStart));
  }
  return out.join("");
}

export function cssHasScrollbarStyling(css: string): boolean {
  return CUSTOM_SCROLLBAR_CSS_RE.test(stripCssCommentsAndStrings(css));
}

function currentSelfOrigin(override?: string): string | null {
  if (override) {
    try {
      return new URL(override).origin;
    } catch {
      return null;
    }
  }
  if (
    typeof window !== "undefined" &&
    typeof window.location?.origin === "string" &&
    /^https?:/i.test(window.location.origin)
  ) {
    return window.location.origin;
  }
  return null;
}

/** Whether the parsed document already defines its own scrollbar styling in `<style>` blocks or inline styles. */
export function pageStylesOwnScrollbars(doc: Document): boolean {
  for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
    if (styleEl.hasAttribute(HTML_PREVIEW_SCROLLBAR_ATTR)) {
      continue;
    }
    if (cssHasScrollbarStyling(styleEl.textContent ?? "")) {
      return true;
    }
  }
  for (const el of Array.from(doc.querySelectorAll("html[style], body[style]"))) {
    const inline = el.getAttribute("style") ?? "";
    if (cssHasScrollbarStyling(inline)) {
      return true;
    }
  }
  return false;
}

function collectLinkedStylesheets(doc: Document): string[] {
  const links: string[] = [];
  for (const link of Array.from(doc.querySelectorAll("link[href]"))) {
    const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!rel.includes("stylesheet")) {
      continue;
    }
    const href = (link.getAttribute("href") ?? "").trim();
    if (href) {
      links.push(href);
    }
  }
  return links;
}

/**
 * Classifies one `<link rel="stylesheet">` URL against the Control UI's origin and the set of URLs Arc itself signed:
 * - Same origin + exact path `/__jobs__/workspace-file` + present in `allowedUrls`: fetch with `credentials: "omit"`,
 *   `redirect: "error"`, timeout, and 1 MiB cap. A missing `allowedUrls` means "read nothing".
 * - Same origin + anything else (e.g. `/oauth/*` or unsigned URLs): NEVER fetch, block injection.
 * - Any other origin (including Google Fonts) or `data:`: ignore (never fetched).
 */
function classifyStylesheetUrl(
  rawHref: string,
  selfOrigin: string | null,
  allowedUrls?: ReadonlySet<string>,
): StylesheetDecision {
  const trimmed = rawHref.trim();
  if (!trimmed || /^data:/i.test(trimmed)) {
    return { kind: "ignore" };
  }
  let parsed: URL;
  try {
    const base = selfOrigin ? `${selfOrigin}/` : undefined;
    parsed = base ? new URL(trimmed, base) : new URL(trimmed);
  } catch {
    return { kind: "block" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { kind: "ignore" };
  }
  if (selfOrigin && parsed.origin === selfOrigin) {
    const normalizedHref = parsed.hash ? parsed.href.slice(0, -parsed.hash.length) : parsed.href;
    if (parsed.pathname === WORKSPACE_FILE_STYLESHEET_PATH && Boolean(allowedUrls?.has(normalizedHref))) {
      return { kind: "fetch", url: normalizedHref };
    }
    return { kind: "block" };
  }
  return { kind: "ignore" };
}

function resolveScriptUrl(override?: string): string {
  if (override) {
    return override;
  }
  const selfOrigin = currentSelfOrigin();
  if (selfOrigin) {
    return new URL(HTML_PREVIEW_SCROLLBAR_SCRIPT_PATH, selfOrigin).href;
  }
  return HTML_PREVIEW_SCROLLBAR_SCRIPT_PATH;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  const rawLength = res.headers.get("content-length");
  if (rawLength !== null) {
    if (!/^\d+$/.test(rawLength.trim())) {
      void res.body?.cancel();
      return null;
    }
    const declaredBytes = Number.parseInt(rawLength.trim(), 10);
    if (!Number.isFinite(declaredBytes) || declaredBytes < 0 || declaredBytes > maxBytes) {
      void res.body?.cancel();
      return null;
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            void reader.cancel();
            return null;
          }
          chunks.push(value);
        }
      }
    } catch {
      return null;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8").decode(merged);
  }

  const text = await res.text();
  return new TextEncoder().encode(text).byteLength > maxBytes ? null : text;
}

async function defaultFetchCss(url: string): Promise<string | null> {
  if (typeof fetch !== "function") {
    return null;
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), CSS_FETCH_TIMEOUT_MS) : null;
  try {
    const res = await fetch(url, {
      credentials: "omit",
      redirect: "error",
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    return await readBoundedText(res, MAX_STYLESHEET_BYTES);
  } catch {
    return null;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Prepends the style and defer script without re-serializing `html`, keeping `<noscript>` in `<head>` and leading blank
 * lines in `<pre>`/`<textarea>` verbatim, while placing both ahead of any `<meta http-equiv="Content-Security-Policy">`.
 */
function insertScrollbarMarkup(html: string, scriptUrl: string): string {
  const snippet = `<style ${HTML_PREVIEW_SCROLLBAR_ATTR}="style">${OVERLAY_SCROLLBAR_CSS}</style><script ${HTML_PREVIEW_SCROLLBAR_ATTR}="script" src="${escapeHtmlAttr(scriptUrl)}" defer></script>`;
  const doctypeMatch = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const afterDoctype = doctypeMatch[0].length;
    return `${html.slice(0, afterDoctype)}\n${snippet}\n${html.slice(afterDoctype)}`;
  }
  return `${snippet}\n${html}`;
}

/** Shared inspection step used by both sync and async injection entry points. */
function planScrollbarInjection(
  html: string,
  opts?: { scriptUrl?: string; origin?: string; allowedUrls?: ReadonlySet<string> },
): PreparePlan {
  if (typeof DOMParser === "undefined") {
    return { kind: "unchanged" };
  }
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (doc.querySelector(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)) {
    return { kind: "unchanged" };
  }
  if (pageStylesOwnScrollbars(doc)) {
    return { kind: "unchanged" };
  }

  const selfOrigin = currentSelfOrigin(opts?.origin);
  const toFetch: string[] = [];
  const seen = new Set<string>();
  for (const raw of collectLinkedStylesheets(doc)) {
    const decision = classifyStylesheetUrl(raw, selfOrigin, opts?.allowedUrls);
    if (decision.kind === "block") {
      return { kind: "unchanged" };
    }
    if (decision.kind === "fetch" && !seen.has(decision.url)) {
      seen.add(decision.url);
      toFetch.push(decision.url);
    }
  }

  const scriptUrl = resolveScriptUrl(opts?.scriptUrl);
  if (toFetch.length === 0) {
    return { kind: "inject", scriptUrl };
  }
  if (toFetch.length > MAX_FETCHED_SHEETS) {
    return { kind: "unchanged" };
  }
  return { kind: "fetch", urls: toFetch, scriptUrl };
}

/**
 * Synchronous injection for HTML without signed workspace stylesheets to fetch (or when inline/same-origin rules opt out).
 * Parses only to inspect; never re-serializes the original HTML.
 */
export function injectHtmlPreviewScrollbar(
  html: string,
  opts?: { scriptUrl?: string; origin?: string; allowedUrls?: ReadonlySet<string> },
): string {
  const plan = planScrollbarInjection(html, opts);
  if (plan.kind !== "inject") {
    return html;
  }
  return insertScrollbarMarkup(html, plan.scriptUrl);
}

/**
 * Async injection that inspects linked workspace stylesheets signed by Arc itself (`allowedUrls`), with
 * `credentials: "omit"`, `redirect: "error"`, a short timeout, and a 1 MiB header + streaming cap. Never fetches any
 * other path on our origin (opting out instead), and ignores outside origins and `data:` URLs.
 */
export async function injectHtmlPreviewScrollbarAsync(
  html: string,
  opts?: { scriptUrl?: string; origin?: string; allowedUrls?: ReadonlySet<string>; fetchCss?: CssFetcher },
): Promise<string> {
  const plan = planScrollbarInjection(html, opts);
  if (plan.kind === "unchanged") {
    return html;
  }
  if (plan.kind === "inject") {
    return insertScrollbarMarkup(html, plan.scriptUrl);
  }

  const fetchCss = opts?.fetchCss ?? defaultFetchCss;
  const results = await Promise.all(plan.urls.map((url) => fetchCss(url).catch(() => null)));
  for (const css of results) {
    if (css === null || cssHasScrollbarStyling(css)) {
      return html;
    }
  }
  return insertScrollbarMarkup(html, plan.scriptUrl);
}
