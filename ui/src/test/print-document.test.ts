/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFilePrintDocument, type FileExportSource } from "@/components/right-panel/useFileExportActions";
import { PRINT_PAGE_RULES } from "@/lib/print-document";
import { printDocument } from "@/lib/print-frame";

/**
 * The print view (print-document.ts, markdown-print.tsx, print-frame.ts): the
 * file's own content in a document of its own, with the print stylesheet and
 * none of the app around it.
 */

function source(overrides: Partial<FileExportSource>): FileExportSource {
  return {
    workspaceId: "ws-1",
    path: "docs/notes.md",
    fileName: "notes.md",
    mimeType: "text/markdown",
    content: "",
    assets: {
      baseDir: "docs",
      resolveAssetUrl: async (path) => `https://gateway.example/__jobs__/workspace-file?path=${encodeURIComponent(path)}&sig=s`,
    },
    ready: true,
    downloadOriginal: () => {},
    ...overrides,
  };
}

/** The app as it stands while a file is previewed: chrome around the preview, and its stylesheet. */
function mountAppChrome(): void {
  document.head.innerHTML = '<style>.prose { color: rgb(1, 2, 3); } html, body { height: 100%; overflow: hidden; }</style>';
  document.body.innerHTML = [
    '<nav data-testid="app-sidebar">Sidebar chats</nav>',
    '<div data-panels-band="">Tabs beside the chat</div>',
    '<div class="prose"><h1>On-screen preview</h1></div>',
  ].join("");
}

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("the print view of a Markdown file", () => {
  it("holds the rendered document in the preview's styles and none of the app's chrome", async () => {
    mountAppChrome();
    const html = await buildFilePrintDocument(
      "markdown",
      source({ content: "---\ntitle: Hidden metadata\n---\n# Quarterly notes\n\nA **bold** claim.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n" }),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("article.prose h1")?.textContent).toBe("Quarterly notes");
    expect(doc.querySelector("article.prose strong")?.textContent).toBe("bold");
    expect(doc.querySelector("article.prose table")).not.toBeNull();
    expect(html).not.toContain("Hidden metadata");
    expect(html).not.toContain("Sidebar chats");
    expect(html).not.toContain("Tabs beside the chat");
    expect(html).not.toContain("On-screen preview");
    expect(doc.querySelector("nav, [data-panels-band]")).toBeNull();
    // The app's own rules come along, with the shell's viewport box undone for paper.
    const styles = Array.from(doc.querySelectorAll("style")).map((style) => style.textContent ?? "").join("\n");
    expect(styles).toContain("rgb(1, 2, 3)");
    expect(styles).toContain("@page");
    expect(styles).toContain("break-inside: avoid");
    expect(styles).toContain("overflow: visible !important");
  });

  it("draws a relative picture from its signed link and prints a link to another workspace file as text", async () => {
    const html = await buildFilePrintDocument(
      "markdown",
      source({ content: "![chart](./img/chart.png)\n\n[the plan](./plan.md) and [the site](https://example.com)\n" }),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("img")?.getAttribute("src")).toBe(
      "https://gateway.example/__jobs__/workspace-file?path=docs%2Fimg%2Fchart.png&sig=s",
    );
    expect(doc.querySelector('a[href="https://example.com"]')?.textContent).toBe("the site");
    expect(doc.querySelector('a[href*="plan.md"]')).toBeNull();
    expect(doc.body.textContent).toContain("the plan");
  });

  it("prints a picture it cannot resolve as its alt text", async () => {
    const html = await buildFilePrintDocument(
      "markdown",
      source({
        content: "![the missing chart](./gone.png)\n",
        assets: { baseDir: "", resolveAssetUrl: async () => Promise.reject(new Error("no")) },
      }),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.body.textContent).toContain("the missing chart");
  });
});

describe("the print view of other files", () => {
  it("prints a text or code file's characters exactly, markup included", async () => {
    const html = await buildFilePrintDocument(
      "text",
      source({ fileName: "main.ts", mimeType: "text/x-typescript", content: 'const tag = "<script>alert(1)</script>";' }),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("pre.p1-print-text")?.textContent).toBe('const tag = "<script>alert(1)</script>";');
    expect(doc.querySelector("script")).toBeNull();
  });

  it("prints an HTML file as its own page, with the page rules added and its own styles kept", async () => {
    const html = await buildFilePrintDocument(
      "html",
      source({
        fileName: "page.html",
        mimeType: "text/html",
        content: '<!DOCTYPE html><html><head><style>body { background: navy; }</style></head><body><p>Report</p><img src="logo.png"></body></html>',
      }),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("p")?.textContent).toBe("Report");
    expect(doc.querySelector("#p1-print-style")?.textContent).toBe(PRINT_PAGE_RULES);
    expect(html).toContain("background: navy");
    // The page's own white-paper rule is not forced on an HTML page.
    expect(html).not.toContain("background: white");
    expect(doc.querySelector("img")?.getAttribute("src")).toContain("path=docs%2Flogo.png");
  });

  it("prints a picture from the link it is shown from", async () => {
    const html = await buildFilePrintDocument(
      "image",
      source({ fileName: "photo.png", mimeType: "image/png", directUrl: "https://gateway.example/photo?sig=s&x=1" }),
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector("img.p1-print-image")?.getAttribute("src")).toBe("https://gateway.example/photo?sig=s&x=1");
    expect(doc.querySelector("img")?.getAttribute("alt")).toBe("photo.png");
  });
});

describe("printDocument", () => {
  it("prints from a hidden frame that runs no script, and removes the frame once the dialog has closed", async () => {
    const printing = printDocument(
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="https://elsewhere.example/a.css"></head><body><p>Hello</p></body></html>',
      "notes.md",
      ["https://gateway.example"],
    );
    const frame = document.querySelector<HTMLIFrameElement>("iframe[data-print-frame]");
    expect(frame).not.toBeNull();
    expect(frame?.getAttribute("sandbox")).toBe("allow-same-origin allow-modals");
    expect(frame?.srcdoc).toContain("<p>Hello</p>");
    // Nothing loads but the document's own assets: the policy comes first in the head, before anything that loads.
    const printed = new DOMParser().parseFromString(frame!.srcdoc, "text/html");
    const policy = printed.head.firstElementChild;
    expect(policy?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    const directives = policy?.getAttribute("content") ?? "";
    expect(directives).toContain("default-src 'none'");
    expect(directives).toContain("img-src 'self' data: blob: https://gateway.example");
    expect(directives).not.toContain("elsewhere.example");
    expect(directives).not.toContain("script-src");
    const print = vi.fn();
    const win = frame!.contentWindow!;
    Object.defineProperty(win, "print", { value: print, configurable: true });
    Object.defineProperty(win, "focus", { value: vi.fn(), configurable: true });
    frame!.dispatchEvent(new Event("load"));
    await printing;
    expect(print).toHaveBeenCalledTimes(1);
    win.dispatchEvent(new Event("afterprint"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector("iframe[data-print-frame]")).toBeNull();
  });
});
