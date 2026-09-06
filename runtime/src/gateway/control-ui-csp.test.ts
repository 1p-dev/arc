import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildControlUiCspHeader, computeInlineScriptHashes, sanitizeFrameAncestors } from "./control-ui-csp.js";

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

  it("falls back to script-src self plus blob when hashes array is empty", () => {
    const csp = buildControlUiCspHeader({ inlineScriptHashes: [] });
    // blob: is required, not a loosening: the voice client loads its
    // AudioWorklet with addModule(URL.createObjectURL(...)) and worklet scripts
    // are governed by script-src (ui/src/components/voice/wsClient.ts).
    expect(csp).toContain("script-src 'self' blob:");
    // The part that matters stays pinned: no inline execution on this branch.
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });
});

describe("frame ancestors", () => {
  // Default stays 'none'. An operator opens one origin for the compact
  // presentation only (planning/easy-rider/EXTENSION.md); control-ui.ts is what
  // decides that a given request is that route.
  it("keeps 'none' when nothing is configured", () => {
    expect(buildControlUiCspHeader({ frameAncestors: [] })).toContain("frame-ancestors 'none'");
    expect(buildControlUiCspHeader()).toContain("frame-ancestors 'none'");
  });

  it("lists the configured origins instead of 'none'", () => {
    const csp = buildControlUiCspHeader({
      frameAncestors: ["chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb", "https://rider.example.com"],
    });
    expect(csp).toContain(
      "frame-ancestors chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb https://rider.example.com",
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
});
