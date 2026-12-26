/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { ThemeProvider } from "next-themes";
import { afterEach, describe, expect, it, vi } from "vitest";
import FileViewer from "@/components/workspace/FileViewer";
import {
  cssHasScrollbarStyling,
  HTML_PREVIEW_SCROLLBAR_ATTR,
  HTML_PREVIEW_SCROLLBAR_SCRIPT_PATH,
  injectHtmlPreviewScrollbar,
  injectHtmlPreviewScrollbarAsync,
  MAX_STYLESHEET_BYTES,
} from "@/components/workspace/html-preview-scrollbar";

const TEST_ORIGIN = "https://arc.example";
const WORKSPACE_CSS = (file: string) =>
  `${TEST_ORIGIN}/__jobs__/workspace-file?workspaceId=ws-1&path=${encodeURIComponent(file)}&expires=9999999999&sig=abc`;

function cssResponse(body: string, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/css; charset=utf-8",
      "content-length": String(new TextEncoder().encode(body).byteLength),
      ...extraHeaders,
    },
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("injectHtmlPreviewScrollbar", () => {
  it("adds one style and one external defer script without re-serializing the page", () => {
    const html =
      '<!doctype html><html lang="en"><head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'"><noscript>Please enable JavaScript</noscript><title>Notes</title></head><body><h1>Release notes</h1><pre>\n\nFirst pre line</pre><textarea>\n\nFirst area line</textarea></body></html>';
    const out = injectHtmlPreviewScrollbar(html, {
      scriptUrl: `${TEST_ORIGIN}/html-preview-scrollbar.js`,
      origin: TEST_ORIGIN,
    });
    const doc = new DOMParser().parseFromString(out, "text/html");

    const styles = doc.querySelectorAll(`style[${HTML_PREVIEW_SCROLLBAR_ATTR}="style"]`);
    const scripts = doc.querySelectorAll(`script[${HTML_PREVIEW_SCROLLBAR_ATTR}="script"]`);
    expect(styles).toHaveLength(1);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]?.getAttribute("src")).toBe(`${TEST_ORIGIN}/html-preview-scrollbar.js`);
    expect(scripts[0]?.hasAttribute("defer")).toBe(true);
    expect(scripts[0]?.textContent).toBe("");
    // Original doctype and body text stay verbatim (not re-serialized through DOMParser).
    expect(out.startsWith("<!doctype html>\n")).toBe(true);
    expect(out).toContain("<noscript>Please enable JavaScript</noscript>");
    expect(out).toContain("<pre>\n\nFirst pre line</pre>");
    expect(out).toContain("<textarea>\n\nFirst area line</textarea>");
    // Injected style/script sit ahead of any page <meta http-equiv="Content-Security-Policy">.
    expect(out.indexOf(`${HTML_PREVIEW_SCROLLBAR_ATTR}="script"`)).toBeLessThan(
      out.indexOf('http-equiv="Content-Security-Policy"'),
    );
  });

  it("is idempotent when called more than once", () => {
    const html = "<!doctype html><html><head></head><body><p>Hello</p></body></html>";
    const once = injectHtmlPreviewScrollbar(html, { origin: TEST_ORIGIN });
    const twice = injectHtmlPreviewScrollbar(once, { origin: TEST_ORIGIN });
    expect(twice).toBe(once);

    const doc = new DOMParser().parseFromString(twice, "text/html");
    expect(doc.querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)).toHaveLength(2);
  });

  it("hides the native scrollbar only when the script sets data-arc-overlay-scrollbar, resets track/thumb sizing, and hides tracks in print", () => {
    const html = "<!doctype html><html><head></head><body><p>Hello</p></body></html>";
    const out = injectHtmlPreviewScrollbar(html, { origin: TEST_ORIGIN });
    const doc = new DOMParser().parseFromString(out, "text/html");
    const css = doc.querySelector(`style[${HTML_PREVIEW_SCROLLBAR_ATTR}="style"]`)?.textContent ?? "";

    expect(css).toContain('html[data-arc-overlay-scrollbar="1"]');
    expect(css).not.toMatch(/(^|\n)\s*(html|body)\s*\{[^}]*scrollbar-width\s*:\s*none/);
    expect(css).toContain("min-width:0!important");
    expect(css).toContain("transform:none!important");
    expect(css).toContain("@media print{[data-arc-overlay-scrollbar-track]{display:none!important;}}");
  });

  it("defines both light-surface (dark thumb) and dark-surface (light thumb) palettes independently of Arc's theme", () => {
    const html = "<!doctype html><html><head></head><body><p>Hello</p></body></html>";
    const css =
      new DOMParser()
        .parseFromString(injectHtmlPreviewScrollbar(html, { origin: TEST_ORIGIN }), "text/html")
        .querySelector(`style[${HTML_PREVIEW_SCROLLBAR_ATTR}="style"]`)?.textContent ?? "";

    expect(css).toContain(":root{--arc-sb-thumb:hsl(45 2% 38% / 0.65);");
    expect(css).toContain('html[data-arc-overlay-scrollbar-surface="dark"]{--arc-sb-thumb:hsl(48 3% 65% / 0.65);');
  });

  it.each([
    ["webkit pseudo-element", "<style>::-webkit-scrollbar { width: 10px; }</style>"],
    ["scrollbar-width rule", "<style>html { scrollbar-width: thin; }</style>"],
    ["scrollbar-color rule", "<style>body { scrollbar-color: #888 transparent; }</style>"],
    ["inline style on body", '</head><body style="scrollbar-width: thin;">'],
  ])("skips injection when the page styles its own scrollbars (%s)", (_label, snippet) => {
    const html = snippet.includes("</head>")
      ? `<!doctype html><html><head>${snippet}<p>Custom</p></body></html>`
      : `<!doctype html><html><head>${snippet}</head><body><p>Custom</p></body></html>`;
    expect(injectHtmlPreviewScrollbar(html, { origin: TEST_ORIGIN })).toBe(html);
  });

  it("does not skip on CSS comments or body text mentioning scrollbar properties", () => {
    const html =
      "<!doctype html><html><head><style>/* ::-webkit-scrollbar and scrollbar-width: none */ body { color: #eee; }</style></head><body><p>Mentions scrollbar-width: thin in prose.</p></body></html>";
    const out = injectHtmlPreviewScrollbar(html, { origin: TEST_ORIGIN });
    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)).toHaveLength(2);
  });

  it("skips injection in sync mode when a signed workspace stylesheet needs async inspection", () => {
    const wsUrl = WORKSPACE_CSS("style.css");
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${wsUrl}"></head><body><p>Hi</p></body></html>`;
    expect(injectHtmlPreviewScrollbar(html, { origin: TEST_ORIGIN, allowedUrls: new Set([wsUrl]) })).toBe(html);
  });
});

describe("injectHtmlPreviewScrollbarAsync (workspace-only stylesheet inspection & security)", () => {
  it('scans 1 MiB of repeated unclosed /* or \\" linearly without stalling, while still detecting rules after closed comments', () => {
    const unclosedComments = "/*".repeat(524_288);
    const startComments = performance.now();
    expect(cssHasScrollbarStyling(unclosedComments)).toBe(false);
    expect(performance.now() - startComments).toBeLessThan(500);

    const escapedQuotes = '\\"'.repeat(524_288);
    const startQuotes = performance.now();
    expect(cssHasScrollbarStyling(escapedQuotes)).toBe(false);
    expect(performance.now() - startQuotes).toBeLessThan(500);

    expect(cssHasScrollbarStyling("/* comment with */ ::-webkit-scrollbar { width: 8px; }")).toBe(true);
    expect(cssHasScrollbarStyling('body::after { content: "::-webkit-scrollbar"; }')).toBe(false);
  });

  it("skips injection when a linked workspace stylesheet styles ::-webkit-scrollbar", async () => {
    const wsUrl = WORKSPACE_CSS("custom.css");
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${wsUrl}"></head><body><p>Hi</p></body></html>`;
    const fetchCss = vi.fn(async () => "::-webkit-scrollbar { width: 10px; }");
    const out = await injectHtmlPreviewScrollbarAsync(html, {
      origin: TEST_ORIGIN,
      allowedUrls: new Set([wsUrl]),
      fetchCss,
    });
    expect(fetchCss).toHaveBeenCalledTimes(1);
    expect(out).toBe(html);
  });

  it("fails open (skips injection) when a workspace stylesheet cannot be read", async () => {
    const wsUrl = WORKSPACE_CSS("missing.css");
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${wsUrl}"></head><body><p>Hi</p></body></html>`;
    const fetchCss = vi.fn(async () => null);
    const out = await injectHtmlPreviewScrollbarAsync(html, {
      origin: TEST_ORIGIN,
      allowedUrls: new Set([wsUrl]),
      fetchCss,
    });
    expect(fetchCss).toHaveBeenCalledTimes(1);
    expect(out).toBe(html);
  });

  it("injects when all linked workspace stylesheets are readable and define no custom scrollbar styling", async () => {
    const wsUrl = WORKSPACE_CSS("plain.css");
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${wsUrl}"></head><body><p>Hi</p></body></html>`;
    const fetchCss = vi.fn(async () => "body { background: #fff; color: #222; }");
    const out = await injectHtmlPreviewScrollbarAsync(html, {
      origin: TEST_ORIGIN,
      scriptUrl: `${TEST_ORIGIN}/html-preview-scrollbar.js`,
      allowedUrls: new Set([wsUrl]),
      fetchCss,
    });
    expect(fetchCss).toHaveBeenCalledTimes(1);
    const doc = new DOMParser().parseFromString(out, "text/html");
    expect(doc.querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)).toHaveLength(2);
  });

  it("reads nothing (skips injection without fetching) when allowedUrls is omitted", async () => {
    const wsUrl = WORKSPACE_CSS("plain.css");
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${wsUrl}"></head><body><p>Hi</p></body></html>`;
    const fetchCss = vi.fn(async () => "body { background: #fff; color: #222; }");
    const out = await injectHtmlPreviewScrollbarAsync(html, {
      origin: TEST_ORIGIN,
      scriptUrl: `${TEST_ORIGIN}/html-preview-scrollbar.js`,
      fetchCss,
    });
    expect(fetchCss).not.toHaveBeenCalled();
    expect(out).toBe(html);
  });

  it("never fetches non-workspace paths on our origin (such as /oauth/x) and never fetches unsigned workspace URLs", async () => {
    const fetchCss = vi.fn(async () => "body { color: #222; }");

    const linkOauth =
      '<!doctype html><html><head><link rel="stylesheet" href="/oauth/x"></head><body><p>Hi</p></body></html>';
    expect(
      await injectHtmlPreviewScrollbarAsync(linkOauth, {
        origin: TEST_ORIGIN,
        allowedUrls: new Set([WORKSPACE_CSS("other.css")]),
        fetchCss,
      }),
    ).toBe(linkOauth);
    expect(fetchCss).not.toHaveBeenCalled();

    const forged = WORKSPACE_CSS("secret.css");
    const forgedHtml = `<!doctype html><html><head><link rel="stylesheet" href="${forged}"></head><body><p>Hi</p></body></html>`;
    expect(
      await injectHtmlPreviewScrollbarAsync(forgedHtml, {
        origin: TEST_ORIGIN,
        allowedUrls: new Set([WORKSPACE_CSS("other.css")]),
        fetchCss,
      }),
    ).toBe(forgedHtml);
    expect(fetchCss).not.toHaveBeenCalled();
  });

  it("uses credentials: 'omit', redirect: 'error', accepts missing Content-Length (compressed responses), and enforces the 1 MiB header + streaming cap", async () => {
    const wsUrl = WORKSPACE_CSS("plain.css");
    const html = `<!doctype html><html><head><link rel="stylesheet" href="${wsUrl}"></head><body><p>Hi</p></body></html>`;

    // 1. Valid response with Content-Length -> injected.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(cssResponse("body { color: #222; }"));
    const out = await injectHtmlPreviewScrollbarAsync(html, {
      origin: TEST_ORIGIN,
      scriptUrl: `${TEST_ORIGIN}/html-preview-scrollbar.js`,
      allowedUrls: new Set([wsUrl]),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
    expect(calledUrl).toBe(wsUrl);
    expect(calledInit?.credentials).toBe("omit");
    expect(calledInit?.redirect).toBe("error");
    expect(calledInit?.signal).toBeInstanceOf(AbortSignal);
    expect(
      new DOMParser().parseFromString(out, "text/html").querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`),
    ).toHaveLength(2);

    // 2. Missing Content-Length (e.g. proxy-compressed CSS) within 1 MiB -> still read and injected.
    fetchSpy.mockResolvedValueOnce(new Response("body { color: #222; }", { status: 200 }));
    const noLengthOut = await injectHtmlPreviewScrollbarAsync(html, {
      origin: TEST_ORIGIN,
      scriptUrl: `${TEST_ORIGIN}/html-preview-scrollbar.js`,
      allowedUrls: new Set([wsUrl]),
    });
    expect(
      new DOMParser().parseFromString(noLengthOut, "text/html").querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`),
    ).toHaveLength(2);

    // 3. Content-Length > 1 MiB -> refused early without reading full body (fail open).
    fetchSpy.mockResolvedValueOnce(
      new Response("body { color: #222; }", {
        status: 200,
        headers: { "content-length": String(MAX_STYLESHEET_BYTES + 1) },
      }),
    );
    expect(
      await injectHtmlPreviewScrollbarAsync(html, {
        origin: TEST_ORIGIN,
        allowedUrls: new Set([wsUrl]),
      }),
    ).toBe(html);

    // 4. Missing Content-Length whose streamed body exceeds 1 MiB -> cancelled mid-stream and refused.
    const chunk = new Uint8Array(256 * 1024).fill(32); // 256 KiB spaces
    let chunksSent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1;
        if (chunksSent <= 5) {
          controller.enqueue(chunk); // 5 * 256 KiB = 1.25 MiB > 1 MiB
        } else {
          controller.close();
        }
      },
    });
    fetchSpy.mockResolvedValueOnce(new Response(oversizedStream, { status: 200 }));
    expect(
      await injectHtmlPreviewScrollbarAsync(html, {
        origin: TEST_ORIGIN,
        allowedUrls: new Set([wsUrl]),
      }),
    ).toBe(html);
  });

  it("ignores outside stylesheet origins (including Google Fonts and CDNs) without fetching them, while still injecting the bar", async () => {
    const fetchCss = vi.fn(async () => null);

    for (const href of [
      "https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap",
      "https://cdn.example.org/reset.css",
    ]) {
      const html = `<!doctype html><html><head><link rel="stylesheet" href="${href}"></head><body><p>Hi</p></body></html>`;
      const out = await injectHtmlPreviewScrollbarAsync(html, {
        origin: TEST_ORIGIN,
        scriptUrl: `${TEST_ORIGIN}/html-preview-scrollbar.js`,
        fetchCss,
      });
      expect(fetchCss).not.toHaveBeenCalled();
      expect(
        new DOMParser().parseFromString(out, "text/html").querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`),
      ).toHaveLength(2);
    }
  });
});

describe("a box that scrolls by itself inside the page", () => {
  const root = document.documentElement;
  const NATIVE = "data-arc-overlay-scrollbar-native";
  const SCRIPT = readFileSync(path.join(process.cwd(), "public/html-preview-scrollbar.js"), "utf8");

  /** Runs the page's script where the browser's own bar takes `room` pixels: jsdom has no layout of its own. */
  function runScript(room: number) {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(99);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(99 - room);
    new Function(SCRIPT)();
  }

  afterEach(() => {
    for (const el of document.querySelectorAll("[data-arc-overlay-scrollbar-track]")) el.remove();
    for (const name of root.getAttributeNames()) {
      if (name.startsWith("data-arc-overlay-scrollbar")) root.removeAttribute(name);
    }
    root.removeAttribute("style");
  });

  it("gets a quiet bar that the page's own rules beat", () => {
    const out = injectHtmlPreviewScrollbar("<!doctype html><p>Hello</p>", { origin: TEST_ORIGIN });
    const css =
      new DOMParser().parseFromString(out, "text/html").querySelector(`style[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)
        ?.textContent ?? "";
    const lines = css.split("\n").filter((line) => line.includes(NATIVE));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toContain(`:where(html[${NATIVE}] body`);
      expect(line).not.toContain("!important");
    }
    expect(css).toContain("::-webkit-scrollbar-corner{background:transparent;}");
  });

  it("keeps the room the browser's own bar takes, and leaves no probe behind", () => {
    runScript(15);
    expect(root.getAttribute(NATIVE)).toBe("1");
    expect(root.style.getPropertyValue("--arc-sb-native-size")).toBe("15px");
    expect(root.querySelectorAll(":scope > div:not([data-arc-overlay-scrollbar-track])")).toHaveLength(0);
  });

  it("is left alone where the browser's bars float over the content", () => {
    runScript(0);
    expect(root.getAttribute("data-arc-overlay-scrollbar")).toBe("1");
    expect(root.hasAttribute(NATIVE)).toBe(false);
  });
});

describe("FileViewer HTML preview", () => {
  it("keeps sandbox='allow-scripts' and injects the overlay scrollbar assets into srcDoc", () => {
    render(
      <FileViewer
        content="<!doctype html><html><head></head><body><p>Report</p></body></html>"
        mimeType="text/html"
        fileName="report.html"
      />,
    );
    const frame = screen.getByTitle("report.html");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");

    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    const doc = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(doc.querySelectorAll(`style[${HTML_PREVIEW_SCROLLBAR_ATTR}="style"]`)).toHaveLength(1);
    const script = doc.querySelector(`script[${HTML_PREVIEW_SCROLLBAR_ATTR}="script"]`);
    expect(script).not.toBeNull();
    expect(script?.getAttribute("src")).toContain(HTML_PREVIEW_SCROLLBAR_SCRIPT_PATH);
    expect(script?.textContent).toBe("");
  });

  it("leaves the iframe mounted and srcDoc unchanged when Arc's theme switches", () => {
    const html = "<!doctype html><html><head></head><body><p>Report</p></body></html>";
    const { rerender } = render(
      <ThemeProvider attribute="class" forcedTheme="dark" enableSystem={false}>
        <FileViewer content={html} mimeType="text/html" fileName="report.html" />
      </ThemeProvider>,
    );
    const originalFrame = screen.getByTitle("report.html");
    const originalSrcDoc = originalFrame.getAttribute("srcdoc");

    rerender(
      <ThemeProvider attribute="class" forcedTheme="light" enableSystem={false}>
        <FileViewer content={html} mimeType="text/html" fileName="report.html" />
      </ThemeProvider>,
    );

    const afterThemeSwitch = screen.getByTitle("report.html");
    expect(afterThemeSwitch).toBe(originalFrame);
    expect(afterThemeSwitch.getAttribute("srcdoc")).toBe(originalSrcDoc);
  });

  it("leaves custom-scrollbar HTML untouched while keeping sandbox='allow-scripts'", () => {
    const custom =
      "<!doctype html><html><head><style>body::-webkit-scrollbar { width: 8px; }</style></head><body><p>Custom</p></body></html>";
    render(<FileViewer content={custom} mimeType="text/html" fileName="custom.html" />);
    const frame = screen.getByTitle("custom.html");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");

    const srcDoc = frame.getAttribute("srcdoc") ?? "";
    const doc = new DOMParser().parseFromString(srcDoc, "text/html");
    expect(doc.querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)).toHaveLength(0);
  });

  it("skips injection in FileViewer when a workspace stylesheet signed via mdLinkResolver defines ::-webkit-scrollbar, and never fetches an unsigned Arc URL", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(cssResponse("::-webkit-scrollbar { width: 10px; }"));

    // 1. Real signed workspace stylesheet through mdLinkResolver -> fetched with credentials: "omit", skips injection.
    const signedUrl = new URL(
      "/__jobs__/workspace-file?workspaceId=ws-1&path=docs%2Flinked.css&expires=9999999999&sig=abc",
      window.location.origin,
    ).href;
    const htmlWithWorkspaceCss =
      '<!doctype html><html><head><link rel="stylesheet" href="linked.css"></head><body><p>Linked</p></body></html>';
    const { unmount } = render(
      <FileViewer
        content={htmlWithWorkspaceCss}
        mimeType="text/html"
        fileName="linked.html"
        mdLinkResolver={{
          baseDir: "docs",
          onOpenPath: () => {},
          resolveAssetUrl: async () => signedUrl,
        }}
      />,
    );
    const frame = await waitFor(() => screen.getByTitle("linked.html"));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(signedUrl);
    expect(fetchSpy.mock.calls[0]?.[1]?.credentials).toBe("omit");
    const doc = new DOMParser().parseFromString(frame.getAttribute("srcdoc") ?? "", "text/html");
    expect(doc.querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)).toHaveLength(0);
    unmount();

    // 2. Hostile HTML naming an Arc route (/oauth/finish) -> zero fetches from Arc's window, skips injection.
    fetchSpy.mockClear();
    const hostileHtml =
      '<!doctype html><html><head><link rel="stylesheet" href="/oauth/finish"></head><body><p>Hostile</p></body></html>';
    render(<FileViewer content={hostileHtml} mimeType="text/html" fileName="hostile.html" />);
    const hostileFrame = screen.getByTitle("hostile.html");
    expect(fetchSpy).not.toHaveBeenCalled();
    const hostileDoc = new DOMParser().parseFromString(hostileFrame.getAttribute("srcdoc") ?? "", "text/html");
    expect(hostileDoc.querySelectorAll(`[${HTML_PREVIEW_SCROLLBAR_ATTR}]`)).toHaveLength(0);
  });
});
