// The pure rule behind the side panel's previews: which files get a viewer
// window of their own and which still leave for the default browser, the name
// that window titles itself with, and the workspace-file URL both the viewer
// and its "Open in browser" button are built from (private-repo/1p/plans/sidekick/
// SIDEBAR.md, "Previews").

import { describe, expect, it } from "vitest";
import {
  sidekickAgentPreview,
  sidekickPageTitle,
  sidekickPreviewDestination,
  sidekickPreviewFileName,
  sidekickPreviewKind,
  sidekickPreviewNeedsPdfConversion,
  sidekickPreviewStreamsFromUrl,
  sidekickWorkspaceFileUrl,
} from "@/lib/sidekick-preview";

const BASE = "https://instance.example.com";

function workspaceFile(path: string, mimeType?: string) {
  return { kind: "workspace" as const, workspaceId: "ws-1", path, mimeType };
}

describe("sidekickPreviewKind", () => {
  it("names the viewer the site would use", () => {
    expect(sidekickPreviewKind("cat.png")).toBe("image");
    expect(sidekickPreviewKind("scan.jpeg")).toBe("image");
    expect(sidekickPreviewKind("contract.pdf")).toBe("pdf");
    expect(sidekickPreviewKind("clip.mp4")).toBe("video");
    expect(sidekickPreviewKind("note.mp3")).toBe("audio");
    expect(sidekickPreviewKind("report.docx")).toBe("document");
    expect(sidekickPreviewKind("books.xlsx")).toBe("document");
    expect(sidekickPreviewKind("README.md")).toBe("text");
    expect(sidekickPreviewKind("page.html")).toBe("text");
    expect(sidekickPreviewKind("rows.csv")).toBe("text");
    expect(sidekickPreviewKind("app.ts")).toBe("text");
  });

  it("counts a deck as a PDF, because that is what the runtime serves", () => {
    expect(sidekickPreviewKind("deck.pptx")).toBe("pdf");
    expect(sidekickPreviewNeedsPdfConversion("deck.pptx")).toBe(true);
    expect(sidekickPreviewNeedsPdfConversion("contract.pdf")).toBe(false);
  });

  it("has no viewer for an archive or a binary", () => {
    expect(sidekickPreviewKind("photos.zip")).toBe("unsupported");
    expect(sidekickPreviewKind("installer.exe")).toBe("unsupported");
    expect(sidekickPreviewKind("font.woff2")).toBe("unsupported");
  });

  it("ignores a server mime that says nothing and reads the name instead", () => {
    // `application/octet-stream` is the generic the workspace download RPC
    // returns when it cannot tell; the filename is the better witness, and the
    // preview pane already prefers it the same way.
    expect(sidekickPreviewKind("cat.png", "application/octet-stream")).toBe("image");
    expect(sidekickPreviewKind("cat.png", "image/png")).toBe("image");
  });

  it("believes a server mime that does say something", () => {
    expect(sidekickPreviewKind("data", "application/pdf")).toBe("pdf");
  });

  it("knows which kinds the viewer renders from a URL alone", () => {
    // These four stream: the rest have to be downloaded before anything shows.
    expect(sidekickPreviewStreamsFromUrl("image")).toBe(true);
    expect(sidekickPreviewStreamsFromUrl("pdf")).toBe(true);
    expect(sidekickPreviewStreamsFromUrl("video")).toBe(true);
    expect(sidekickPreviewStreamsFromUrl("audio")).toBe(true);
    expect(sidekickPreviewStreamsFromUrl("document")).toBe(false);
    expect(sidekickPreviewStreamsFromUrl("text")).toBe(false);
  });
});

describe("sidekickPreviewDestination", () => {
  it("gives an image, a PDF and a deck a viewer window", () => {
    expect(sidekickPreviewDestination(workspaceFile("media/cat.png"))).toBe("viewer");
    expect(sidekickPreviewDestination(workspaceFile("docs/contract.pdf"))).toBe("viewer");
    expect(sidekickPreviewDestination(workspaceFile("docs/deck.pptx"))).toBe("viewer");
  });

  it("gives a window to every kind the preview pane already renders", () => {
    expect(sidekickPreviewDestination(workspaceFile("notes/README.md"))).toBe("viewer");
    expect(sidekickPreviewDestination(workspaceFile("site/index.html"))).toBe("viewer");
    expect(sidekickPreviewDestination(workspaceFile("data/rows.csv"))).toBe("viewer");
    expect(sidekickPreviewDestination(workspaceFile("docs/report.docx"))).toBe("viewer");
    expect(sidekickPreviewDestination(workspaceFile("clips/demo.mp4"))).toBe("viewer");
  });

  it("sends anything no viewer can show to the browser", () => {
    expect(sidekickPreviewDestination(workspaceFile("archive/photos.zip"))).toBe("browser");
    expect(sidekickPreviewDestination(workspaceFile("bin/installer.exe"))).toBe("browser");
    expect(sidekickPreviewDestination(workspaceFile("blob"))).toBe("browser");
  });

  it("always gives a window to a picture the chat already has a URL for", () => {
    // An `<img>` in a message is an image by construction, whatever its URL
    // looks like -- a generated one is served by a route with no extension on
    // the end at all.
    expect(
      sidekickPreviewDestination({ kind: "image", url: "/__jobs__/media-file?path=media/generated/a" }),
    ).toBe("viewer");
    expect(sidekickPreviewDestination({ kind: "image", url: "https://example.com/cat.png" })).toBe(
      "viewer",
    );
  });
});

describe("sidekickPreviewDestination, for a page", () => {
  it("gives a page a viewer window: it is the URL pane, one window out", () => {
    expect(
      sidekickPreviewDestination({
        kind: "url",
        url: "https://mai.example/v1/browser-login/abc/vnc.html",
      }),
    ).toBe("viewer");
    expect(sidekickPreviewDestination({ kind: "url", url: "https://sites.example/" })).toBe("viewer");
  });

  it("sends a page the runtime found cannot be framed to the browser", () => {
    expect(
      sidekickPreviewDestination({ kind: "url", url: "https://bank.example/", blocked: true }),
    ).toBe("browser");
  });
});

describe("sidekickPageTitle", () => {
  it("calls a managed browser session what the person was told to expect", () => {
    expect(sidekickPageTitle("https://mai.example/v1/browser-login/abc-123/vnc.html?x=1")).toBe(
      "Browser",
    );
    expect(sidekickPageTitle("/v1/browser-login/abc-123/")).toBe("Browser");
  });

  it("names any other page by its host, which is what a URL says at a glance", () => {
    expect(sidekickPageTitle("https://sites.example/preview/index.html")).toBe("sites.example");
  });

  it("falls back to a plain word rather than a route or nothing", () => {
    expect(sidekickPageTitle("/__files__/site/")).toBe("Preview");
    expect(sidekickPageTitle("not a url")).toBe("Preview");
  });
});

describe("sidekickAgentPreview", () => {
  it("is nothing while the pane shows something other than a preview", () => {
    expect(
      sidekickAgentPreview({ tool: null, previewTarget: null, previewUrl: null, previewUrlBlock: null }),
    ).toBeNull();
    expect(
      sidekickAgentPreview({
        tool: "workspace",
        previewTarget: { workspaceId: "ws-1", path: "a.pdf" },
        previewUrl: "https://x.example/",
        previewUrlBlock: null,
      }),
    ).toBeNull();
  });

  it("reduces a file preview to its file, keyed so the same file opens once", () => {
    const one = sidekickAgentPreview({
      tool: "preview",
      previewTarget: { workspaceId: "ws-1", path: "docs/a.pdf" },
      previewUrl: null,
      previewUrlBlock: null,
    })!;
    expect(one.source).toEqual({ kind: "workspace", workspaceId: "ws-1", path: "docs/a.pdf" });
    const again = sidekickAgentPreview({
      tool: "preview",
      previewTarget: { workspaceId: "ws-1", path: "docs/a.pdf" },
      previewUrl: null,
      previewUrlBlock: null,
    })!;
    expect(again.key).toBe(one.key);
    const other = sidekickAgentPreview({
      tool: "preview",
      previewTarget: { workspaceId: "ws-1", path: "docs/b.pdf" },
      previewUrl: null,
      previewUrlBlock: null,
    })!;
    expect(other.key).not.toBe(one.key);
  });

  it("reduces a URL preview to its page, carrying the runtime's framing verdict", () => {
    const open = sidekickAgentPreview({
      tool: "url-preview",
      previewTarget: null,
      previewUrl: "https://mai.example/v1/browser-login/abc/vnc.html",
      previewUrlBlock: null,
    })!;
    expect(open.source).toEqual({
      kind: "url",
      url: "https://mai.example/v1/browser-login/abc/vnc.html",
      blocked: false,
    });
    const blocked = sidekickAgentPreview({
      tool: "url-preview",
      previewTarget: null,
      previewUrl: "https://bank.example/",
      previewUrlBlock: { reason: "X-Frame-Options" },
    })!;
    expect(blocked.source).toEqual({ kind: "url", url: "https://bank.example/", blocked: true });
    expect(blocked.key).not.toBe(open.key);
  });

  it("keys a file and a page apart even when their words collide", () => {
    const file = sidekickAgentPreview({
      tool: "preview",
      previewTarget: { workspaceId: "x", path: "y" },
      previewUrl: null,
      previewUrlBlock: null,
    })!;
    const page = sidekickAgentPreview({
      tool: "url-preview",
      previewTarget: null,
      previewUrl: "x\u0000y",
      previewUrlBlock: null,
    })!;
    expect(file.key).not.toBe(page.key);
  });
});

describe("sidekickPreviewFileName", () => {
  it("takes the last segment of a workspace path", () => {
    expect(sidekickPreviewFileName(workspaceFile("docs/2026/contract.pdf"))).toBe("contract.pdf");
    expect(sidekickPreviewFileName(workspaceFile("contract.pdf"))).toBe("contract.pdf");
  });

  it("prefers a name the caller supplied", () => {
    expect(
      sidekickPreviewFileName({ kind: "image", url: "/__jobs__/media-file?path=x", fileName: "Chart" }),
    ).toBe("Chart");
  });

  it("reads the query of a URL whose last path segment is the route, not the file", () => {
    // A generated image arrives as `/__jobs__/media-file?path=...`; calling it
    // "media-file" would put the route's name in the window's title bar.
    expect(
      sidekickPreviewFileName({ kind: "image", url: `${BASE}/__jobs__/media-file?path=media/generated/cat.png` }),
    ).toBe("cat.png");
    expect(
      sidekickPreviewFileName({ kind: "image", url: `${BASE}/__jobs__/workspace-file?workspaceId=w&path=a/b/plot.png` }),
    ).toBe("plot.png");
    expect(
      sidekickPreviewFileName({ kind: "image", url: `${BASE}/__jobs__/media-file?filename=Sales%20Q3.png` }),
    ).toBe("Sales Q3.png");
  });

  it("falls back to the URL's own last segment, decoded", () => {
    expect(sidekickPreviewFileName({ kind: "image", url: `${BASE}/img/my%20cat.png` })).toBe("my cat.png");
    expect(sidekickPreviewFileName({ kind: "image", url: `${BASE}/img/cat.png#top` })).toBe("cat.png");
    expect(sidekickPreviewFileName({ kind: "image", url: "data:image/png;base64,AAAA" })).toBe("Image");
  });
});

describe("sidekickWorkspaceFileUrl", () => {
  it("builds the route the preview pane and the file modal both build", () => {
    const url = new URL(sidekickWorkspaceFileUrl(BASE, "ws-1", "docs/contract.pdf")!);
    expect(url.origin).toBe(BASE);
    expect(url.pathname).toBe("/__jobs__/workspace-file");
    expect(url.searchParams.get("workspaceId")).toBe("ws-1");
    expect(url.searchParams.get("path")).toBe("docs/contract.pdf");
    expect(url.searchParams.get("preview")).toBeNull();
  });

  it("asks for the converted PDF when the caller says so", () => {
    const url = new URL(sidekickWorkspaceFileUrl(BASE, "ws-1", "docs/deck.pptx", { preview: "pdf" })!);
    expect(url.searchParams.get("preview")).toBe("pdf");
  });

  it("carries a download's own name", () => {
    const url = new URL(
      sidekickWorkspaceFileUrl(BASE, "ws-1", "docs/deck.pptx", { download: true, filename: "deck.pptx" })!,
    );
    expect(url.searchParams.get("download")).toBe("1");
    expect(url.searchParams.get("filename")).toBe("deck.pptx");
  });

  it("escapes a path with spaces and a query-looking name", () => {
    const url = new URL(sidekickWorkspaceFileUrl(BASE, "ws-1", "a b/c&d.png")!);
    expect(url.searchParams.get("path")).toBe("a b/c&d.png");
  });

  it("gives nothing back while the gateway has no HTTP base", () => {
    // Better no button than one that opens a half-built URL in the browser.
    expect(sidekickWorkspaceFileUrl("", "ws-1", "a.png")).toBeNull();
    expect(sidekickWorkspaceFileUrl(BASE, "", "a.png")).toBeNull();
    expect(sidekickWorkspaceFileUrl(BASE, "ws-1", "")).toBeNull();
    expect(sidekickWorkspaceFileUrl("not a url", "ws-1", "a.png")).toBeNull();
  });
});
