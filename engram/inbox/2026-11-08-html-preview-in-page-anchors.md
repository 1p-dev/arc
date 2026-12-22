# HTML preview: in-page `#` links point at the frame (2026-11-08)

**Symptom.** In an HTML file previewed in a tab on dev-host, clicking `<a href="#footer">` showed "instance.example.com refused to connect" in the frame.

**Cause.** `HtmlPreview` in `ui/src/components/workspace/FileViewer.tsx` draws the page in a sandboxed `srcdoc` iframe (`sandbox="allow-scripts"`). A srcdoc document resolves relative URLs against the parent's base URL, so `#footer` became `https://instance.example.com/chat/...#footer`, a different document from `about:srcdoc`. The frame navigated to Player One, which sends `X-Frame-Options: DENY` and `frame-ancestors 'none'`.

**Why the usual fixes do not work.** A srcdoc frame inherits the parent's CSP: `script-src 'self' <hash>` blocks an injected inline click handler, and `base-uri 'none'` blocks `<base href>`.

**Fix.** `ui/src/components/workspace/html-preview-anchors.ts` (`pointInPageLinksAtFrame`) rewrites `a[href]` and `area[href]` values starting with `#` to `about:srcdoc#...`, applied in `HtmlPreview` after `rewriteHtmlAssets`. Not applied to the print / Download as PDF path (`useFileExportActions.ts`). Test: `ui/src/test/html-preview-anchors.test.ts`.

**Verification recipe.** A Playwright script served a parent page with dev-host's CSP and `X-Frame-Options: DENY`, a sandboxed srcdoc frame, and a link. Chromium: `#footer` landed on `chrome-error://chromewebdata/`; `about:srcdoc#footer` kept the same document (a marker on `window` survived) and scrolled the footer into view. Firefox was not installed on the dev box, so it is unverified there.

**Still open.** Links to another page (`about.html`) and external links still fail in the preview the same way (relative ones resolve against Player One; the sandbox has no `allow-popups`). The operator chose to fix only `#` links for now.
