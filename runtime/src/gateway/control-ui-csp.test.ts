import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildControlUiCspHeader,
  buildWasmWorkerCspHeader,
  computeInlineScriptHashes,
  isWasmWorkerAsset,
  sanitizeFrameAncestors,
} from "./control-ui-csp.js";

describe("buildControlUiCspHeader", () => {
  it("blocks inline scripts while allowing inline styles", () => {
    const csp = buildControlUiCspHeader();
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
  });

  it("allows Google Fonts for style and font loading", () => {
    const csp = buildControlUiCspHeader();
    expect(csp).toContain("https://fonts.googleapis.com");
    expect(csp).toContain("font-src 'self' https://fonts.gstatic.com");
  });

  it("includes inline script hashes in script-src when provided", () => {
    const csp = buildControlUiCspHeader({
      inlineScriptHashes: ["sha256-abc123"],
    });
    expect(csp).toContain("script-src 'self' 'sha256-abc123'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it("includes multiple inline script hashes", () => {
    const csp = buildControlUiCspHeader({
      inlineScriptHashes: ["sha256-aaa", "sha256-bbb"],
    });
    expect(csp).toContain("script-src 'self' 'sha256-aaa' 'sha256-bbb'");
  });

  it("frames its own origin, blob: documents and any https page, and nothing over plain http or other schemes", () => {
    const csp = buildControlUiCspHeader();
    const frameSrc = csp.split("; ").filter((d) => d.startsWith("frame-src"));
    // Exactly one: a PDF built from bytes in the page is framed as a blob:
    // (FileViewer's PdfViewer); a page tab beside the chat frames the https
    // page it shows (private-repo/1p/plans/panels/, ruling of 2026-10-13), which also covers
    // the provider help video's Vimeo player (ProviderHelpVideo).
    expect(frameSrc).toEqual(["frame-src 'self' blob: https:"]);
    expect(frameSrc[0]).not.toMatch(/\bhttp:|\*|data:/);
    // Adding frame-src must not loosen who may frame the UI itself.
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("child-src");
  });

  it("falls back to script-src self plus blob when hashes array is empty", () => {
    const csp = buildControlUiCspHeader({ inlineScriptHashes: [] });
    // blob: is required, not a loosening: the voice client loads its
    // AudioWorklet with addModule(URL.createObjectURL(...)) and worklet scripts
    // are governed by script-src (ui/src/components/voice/wsClient.ts).
    expect(csp).toContain("script-src 'self' blob:");
    // The part that matters stays pinned: no inline execution on this branch.
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  it("lets the page compile WebAssembly for the 3D viewer's CAD parsers, and still allows no eval", () => {
    for (const csp of [buildControlUiCspHeader(), buildControlUiCspHeader({ inlineScriptHashes: ["sha256-aaa"] })]) {
      const scriptSrc = csp.split("; ").find((d) => d.startsWith("script-src")) ?? "";
      expect(scriptSrc).toContain("'wasm-unsafe-eval'");
      // 'wasm-unsafe-eval' is the narrow keyword; 'unsafe-eval' would allow eval and new Function as well.
      expect(scriptSrc).not.toMatch(/'unsafe-eval'/);
      // The parsers are served from the UI's own origin: no CDN joins script-src.
      expect(scriptSrc).not.toMatch(/https?:|\*/);
    }
  });
});

describe("the 3D viewer's CAD worker policy", () => {
  it("allows the eval its parser needs and nothing the worker does not use", () => {
    const csp = buildWasmWorkerCspHeader();
    expect(csp).toBe("default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'");
    expect(csp).not.toMatch(/https?:|\*|blob:|data:/);
  });

  it("is for a worker script under assets/3d/ and nothing else", () => {
    expect(isWasmWorkerAsset("assets/3d/occt-import-js@0.0.22/dist/occt-import-js-worker.js")).toBe(true);
    for (const relPath of [
      "assets/3d/occt-import-js@0.0.22/dist/occt-import-js.js",
      "assets/3d/occt-import-js@0.0.22/dist/occt-import-js.wasm",
      "assets/3d/x-worker.js",
      "assets/3d/draco3d@1.5.7/draco-worker.js",
      "assets/3d/occt-import-js@0.0.22/dist/other-worker.js",
      "assets/3d/occt-import-js@0.0.22/occt-import-js-worker.js",
      "assets/3d/occt-import-js@0.0.22/x/dist/occt-import-js-worker.js",
      "assets/pdf-worker.js",
      "assets/3d/x/y-worker.js.map",
      "index.html",
    ]) {
      expect(isWasmWorkerAsset(relPath), relPath).toBe(false);
    }
  });

  it("names the worker the UI serves (o3dv-libs.ts), so the two cannot drift apart", () => {
    const table = readFileSync(
      fileURLToPath(new URL("../../../ui/src/components/workspace/viewers/model/o3dv-libs.ts", import.meta.url)),
      "utf8",
    );
    const occt = /export const O3DV_OCCT[^=]*=\s*\{\s*pkg: "([^"]+)",\s*version: "([^"]+)",\s*worker: "([^"]+)"/u.exec(
      table,
    );
    expect(occt).not.toBeNull();
    const [, pkg, version, worker] = occt ?? [];
    expect(isWasmWorkerAsset(`assets/3d/${pkg}@${version}/${worker}`)).toBe(true);
  });
});

describe("frame ancestors", () => {
  // Default stays 'none'. An operator opens one origin for the compact
  // presentation only (private-repo/1p/plans/sidekick/sections/30-extension.md); control-ui.ts is what
  // decides that a given request is that route.
  it("keeps 'none' when nothing is configured", () => {
    expect(buildControlUiCspHeader({ frameAncestors: [] })).toContain("frame-ancestors 'none'");
    expect(buildControlUiCspHeader()).toContain("frame-ancestors 'none'");
  });

  it("lists the configured origins instead of 'none'", () => {
    const csp = buildControlUiCspHeader({
      frameAncestors: ["chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb", "https://sidekick.example.com"],
    });
    expect(csp).toContain(
      "frame-ancestors chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb https://sidekick.example.com",
    );
    expect(csp).not.toContain("frame-ancestors 'none'");
  });

  it("drops a value that could end the directive and start another", () => {
    // A source carrying ';' would inject a whole directive; no real origin has
    // one, so it is dropped rather than escaped.
    expect(
      sanitizeFrameAncestors([
        "https://ok.example.com",
        "https://evil.example.com; script-src *",
        "https://two words.example.com",
        "  ",
        "https://comma.example.com,https://other.example.com",
      ]),
    ).toEqual(["https://ok.example.com"]);
  });

  it("falls back to 'none' when every configured value was dropped", () => {
    expect(buildControlUiCspHeader({ frameAncestors: ["  ", "a; b"] })).toContain("frame-ancestors 'none'");
  });
});

describe("computeInlineScriptHashes", () => {
  it("returns empty for HTML without scripts", () => {
    expect(computeInlineScriptHashes("<html><body>hi</body></html>")).toEqual([]);
  });

  it("hashes inline script content", () => {
    const content = "alert(1)";
    const expected = createHash("sha256").update(content, "utf8").digest("base64");
    const hashes = computeInlineScriptHashes(`<html><script>${content}</script></html>`);
    expect(hashes).toEqual([`sha256-${expected}`]);
  });

  it("skips scripts with src attribute", () => {
    const hashes = computeInlineScriptHashes('<html><script src="/app.js"></script></html>');
    expect(hashes).toEqual([]);
  });

  it("hashes only inline scripts when mixed with external", () => {
    const inlineContent = "console.log('init')";
    const expected = createHash("sha256").update(inlineContent, "utf8").digest("base64");
    const html = [
      "<html><head>",
      `<script>${inlineContent}</script>`,
      '<script type="module" src="/app.js"></script>',
      "</head></html>",
    ].join("");
    const hashes = computeInlineScriptHashes(html);
    expect(hashes).toEqual([`sha256-${expected}`]);
  });

  it("handles multiline inline scripts", () => {
    const content = "\n  var x = 1;\n  console.log(x);\n";
    const expected = createHash("sha256").update(content, "utf8").digest("base64");
    const hashes = computeInlineScriptHashes(`<script>${content}</script>`);
    expect(hashes).toEqual([`sha256-${expected}`]);
  });

  it("skips empty inline scripts", () => {
    expect(computeInlineScriptHashes("<script></script>")).toEqual([]);
  });

  // #846: a comment mentioning an inline <script> was read as a script, and
  // its text, up to the next real </script>, was hashed in place of the real
  // script, which the CSP then blocked.
  const sha = (content: string) => `sha256-${createHash("sha256").update(content, "utf8").digest("base64")}`;

  it("does not read a <script> mentioned inside an HTML comment as a script", () => {
    const html = [
      "<body>",
      "<!-- This used to be an inline <script> here, but the CSP blocked it. -->",
      "<script>register()</script>",
      "</body>",
    ].join("\n");
    expect(computeInlineScriptHashes(html)).toEqual([sha("register()")]);
  });

  it("skips a commented-out script entirely", () => {
    expect(computeInlineScriptHashes("<!-- <script>old()</script> --><script>current()</script>")).toEqual([
      sha("current()"),
    ]);
  });

  it("treats an unclosed comment as running to the end, as the browser does", () => {
    expect(computeInlineScriptHashes("<script>a()</script><!-- <script>b()</script>")).toEqual([sha("a()")]);
  });

  it("ends a comment at the empty and the --!> forms", () => {
    expect(computeInlineScriptHashes("<!--><script>a()</script><!--->x<!-- y --!><script>b()</script>")).toEqual([
      sha("a()"),
      sha("b()"),
    ]);
  });

  it("does not read a <script> mentioned inside a style block as a script", () => {
    const html = "<style>/* never an inline <script> here */ .a { color: red }</style><script>ok()</script>";
    expect(computeInlineScriptHashes(html)).toEqual([sha("ok()")]);
  });

  it("pins the served index.html's real inline scripts, and nothing from its comments", () => {
    const html = readFileSync(fileURLToPath(new URL("../../../ui/index.html", import.meta.url)), "utf8");
    // The service-worker registration is the file's only inline script today,
    // cut out here by plain string search rather than by the extractor. A new
    // inline script belongs in this expectation too.
    const at = html.indexOf("navigator.serviceWorker.register");
    expect(at).toBeGreaterThan(0);
    const open = html.lastIndexOf("<script>", at) + "<script>".length;
    const registration = html.slice(open, html.indexOf("</script>", at));
    // The fixture this guards: the file really does mention <script> in a comment.
    expect(html).toMatch(/<!--(?:(?!-->)[^])*<script>(?:(?!-->)[^])*-->/);

    expect(computeInlineScriptHashes(html)).toEqual([sha(registration)]);
  });
});
