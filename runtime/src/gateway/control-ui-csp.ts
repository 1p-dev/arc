import { createHash } from "node:crypto";

/**
 * One scan in document order: an HTML comment, a `<style>` block, or a script.
 * Whichever starts first wins, so a `<script>` written inside a comment or a
 * stylesheet is consumed as part of that text and never read as a tag, which
 * is how the browser sees it too. Only the script alternative captures.
 *
 * A comment ends at `-->` or `--!>`, or at once for the empty `<!-->` and
 * `<!--->`; one left open runs to the end of the document. A style block left
 * open does the same.
 */
const INLINE_SCRIPT_SCAN =
  /<!--(?:-?>|[^]*?(?:--!?>|$))|<style(?:\s[^>]*)?>[^]*?(?:<\/style\s*>|$)|<script(?:\s[^>]*)?>([^]*?)<\/script>/gi;

/**
 * Compute SHA-256 CSP hashes for inline `<script>` blocks in an HTML string.
 * Only scripts without a `src` attribute are considered inline.
 *
 * Comments and style blocks are skipped rather than searched. The served
 * index.html has a comment that mentions an inline `<script>`, and a plain
 * `<script>...</script>` search started there: it hashed the comment's text
 * through to the next real `</script>`, the service-worker registration was
 * left out of the CSP, and the browser refused to run it (#846).
 */
export function computeInlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  const re = new RegExp(INLINE_SCRIPT_SCAN.source, INLINE_SCRIPT_SCAN.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    if (match[1] === undefined) {
      // A comment or a style block: text, not markup.
      continue;
    }
    const openTag = match[0].slice(0, match[0].indexOf(">") + 1);
    if (/\bsrc\s*=/i.test(openTag)) {
      continue;
    }
    const content = match[1];
    if (!content) {
      continue;
    }
    const hash = createHash("sha256").update(content, "utf8").digest("base64");
    hashes.push(`sha256-${hash}`);
  }
  return hashes;
}

/**
 * Frame ancestors an operator has added for the Sidekick presentations
 * (`ui.frameAncestors`, empty by default; the Sidekick extensions are built
 * in beside it, sidekick-extension-origins.ts). Values are origins the Control
 * UI may be framed by. Anything carrying a separator or whitespace is dropped
 * rather than escaped: a source with a `;` in it would end the directive and
 * start another one, and no legitimate origin contains one.
 */
export function sanitizeFrameAncestors(values: readonly string[] | undefined): string[] {
  if (!values?.length) {
    return [];
  }
  const clean: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }
    const trimmed = value.trim();
    if (!trimmed || /[\s;,]/u.test(trimmed)) {
      continue;
    }
    clean.push(trimmed);
  }
  return clean;
}

/**
 * The worker script the UI serves for the 3D viewer's CAD parser, OpenCascade's, at any version
 * (ui/src/components/workspace/viewers/model/o3dv-libs.ts, `O3DV_OCCT`). That one file and no other, so a library
 * added beside it later never inherits the worker's policy. The path is the bundle-relative one the gateway serves;
 * nginx matches the same file (runtime/scripts/generate-ui-nginx-policy.ts).
 */
export const WASM_WORKER_ASSET = /^assets\/3d\/occt-import-js@[0-9A-Za-z.+-]+\/dist\/occt-import-js-worker\.js$/;

export function isWasmWorkerAsset(relPath: string): boolean {
  return WASM_WORKER_ASSET.test(relPath);
}

/**
 * The policy a CAD parser's worker runs under, sent with the worker's own script: a dedicated worker started from a
 * URL takes its CSP from that response, not from the page. OpenCascade (occt-import-js) is Emscripten with embind,
 * which builds its call wrappers with `new Function`, so the worker needs 'unsafe-eval' as well as
 * 'wasm-unsafe-eval'. Nothing else: no frames, no images, scripts and fetches from this origin only. The page's own
 * policy keeps refusing eval (operator, 2026-10-27).
 */
export function buildWasmWorkerCspHeader(): string {
  return ["default-src 'none'", "script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'", "connect-src 'self'"].join("; ");
}

/**
 * The UI asset origin's value (control-ui-asset-origin.ts) is parsed here, beside the policy it goes into, so this
 * module keeps importing nothing of the runtime: the UI image's policy stage and the CSP gate's stand-in server
 * (ui/src/components/ui-cards/host/gates/serve-dist.mjs, under node --experimental-strip-types) load it alone.
 */
const DNS_HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export type UiAssetOriginParse = { ok: true; origin: string } | { ok: false; reason: string };

/**
 * An origin only: `https://host[:port]`, nothing after it, not even a slash.
 * The value goes into a CSP source list and into every asset URL of
 * index.html, so anything that is not exactly its own origin is refused rather
 * than tidied: a path would be dropped by the CSP and kept by the rewrite, and
 * the two would disagree.
 */
export function parseUiAssetOrigin(raw: string): UiAssetOriginParse {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "not https" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "carries credentials" };
  }
  // The URL parser takes `;`, `,` and quotes in a host (`https://a.com;x` is an origin to it), and each of those
  // would end or split a CSP source list. Only a DNS name of letters, digits, hyphens and dots is an asset origin.
  if (!DNS_HOSTNAME.test(url.hostname)) {
    return { ok: false, reason: "host is not a plain DNS name" };
  }
  if (value !== url.origin) {
    return { ok: false, reason: "not an origin alone (no path, query, trailing slash or upper case)" };
  }
  return { ok: true, origin: url.origin };
}

export function buildControlUiCspHeader(opts?: {
  inlineScriptHashes?: string[];
  frameAncestors?: readonly string[];
  /**
   * The origin the UI's `/assets/*` files are served from, when it is in use (control-ui-asset-origin.ts): an
   * origin alone, already checked by `parseUiAssetOrigin`. It joins, as `<origin>/assets/` (a source ending in a
   * slash matches that path and below, so nothing else on the host is allowed), every directive an asset file loads
   * under:
   * scripts and module chunks, stylesheets, fonts, `fetch`es of an asset (Plyr's icon sprite, a wasm or JSON
   * file) and imported media. img-src already allows any https source. Workers are not listed: worker-src is
   * unset, so it falls back to script-src, and a browser refuses a worker script from another origin anyway,
   * which is why the UI starts one through a blob: shim (ui/src/lib/module-worker.ts) that blob: already allows.
   */
  assetOrigin?: string | null;
}): string {
  const hashes = opts?.inlineScriptHashes;
  const scriptSrc = hashes?.length ? `script-src 'self' ${hashes.map((h) => `'${h}'`).join(" ")}` : "script-src 'self'";
  const frameAncestors = sanitizeFrameAncestors(opts?.frameAncestors);
  // Parsed again here, the one place the value becomes policy: a source with a `;` or a space in it would end the
  // directive and start another.
  const asset = opts?.assetOrigin && parseUiAssetOrigin(opts.assetOrigin).ok ? ` ${opts.assetOrigin}/assets/` : "";
  return [
    "default-src 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
    // Default is 'none': nothing may frame the Control UI. Only the Sidekick
    // presentation routes are framed at all, by the Sidekick extensions and any
    // origin an operator adds, which is where the caller passes
    // frameAncestors (control-ui.ts).
    frameAncestors.length ? `frame-ancestors ${frameAncestors.join(" ")}` : "frame-ancestors 'none'",
    // What the UI may frame: its own origin, blob: for documents built from
    // bytes in the page, such as a PDF preview (FileViewer's PdfViewer), and
    // any https page, because a tab beside the chat shows the page the agent
    // or the person opened there in a frame (private-repo/1p/plans/panels/; operator ruling
    // 2026-10-13, which replaced the 2026-09-26 "no other origins" that had
    // left every outside page saying "This content is blocked"). Not http:: an https page
    // may not frame one anyway (mixed content). This says what the UI may
    // frame, not what may frame the UI: frame-ancestors below is unchanged,
    // and a framed page is its own origin with no reach into Player One's.
    "frame-src 'self' blob: https:",
    // blob: AudioWorklet processors are loaded with
    // audioWorklet.addModule(URL.createObjectURL(...)), which blob: covers on
    // its own (ui/src/components/voice/wsClient.ts).
    // Hashes: SHA-256 hashes for the inline scripts actually present.
    //
    // No 'unsafe-inline': it never protected the UI. index.html carries an
    // inline script, so the document always takes the hashed branch, where
    // CSP3 ignores 'unsafe-inline' outright -- production already relies on
    // hash pinning (see the comment in ui/index.html). On the no-hash branch it
    // was live but unnecessary: that branch serves avatars, redirects, 404s and
    // bundled assets, none of which execute inline script, and bundle code runs
    // under 'self'. The srcdoc rationale it carried does not apply either;
    // nothing in the served UI uses srcdoc.
    //
    // 'wasm-unsafe-eval' lets the page compile WebAssembly, and nothing more:
    // it does not allow eval or new Function. The 3D model viewer decodes
    // compressed glTF with the Draco decoder's WebAssembly on the page, served
    // from this origin under assets/3d/ (ui/src/components/workspace/viewers/
    // model/o3dv-libs.ts; operator, 2026-10-27). Its CAD parser also needs
    // eval, so it runs in a worker under buildWasmWorkerCspHeader instead.
    `${scriptSrc}${asset} blob: 'wasm-unsafe-eval'`,
    `style-src 'self'${asset} 'unsafe-inline' https://fonts.googleapis.com`,
    "img-src 'self' data: https: blob:",
    `font-src 'self'${asset} https://fonts.gstatic.com`,
    `connect-src 'self'${asset} ws: wss: blob:`,
    // media-src: file viewer renders video/audio using blob URLs
    `media-src 'self'${asset} blob:`,
  ].join("; ");
}
