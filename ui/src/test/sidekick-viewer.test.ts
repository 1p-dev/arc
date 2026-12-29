// The URL of a native viewer window (private-repo/1p/plans/sidekick/sections/24-side-panel.md,
// "Previews"). The panel builds it synchronously from a click and the window
// reads it back on the other side, so the two directions have to hold in: what
// the panel writes, the window resolves, and a query that names nothing
// showable is nothing rather than a guess.

import { describe, expect, it } from "vitest";
import { buildSidekickViewerUrl, parseSidekickViewerQuery } from "@/lib/sidekick-viewer";

const PANEL_SEARCH =
  "?presentation=sidebar&surface=sidekick-desktop&os=macOS&osVersion=15.2&app=Sidekick&appVersion=1.2.3";

function query(url: string): URLSearchParams {
  return new URLSearchParams(url.split("?")[1] ?? "");
}

function roundTrip(url: string) {
  return parseSidekickViewerQuery(`?${url.split("?")[1] ?? ""}`);
}

describe("buildSidekickViewerUrl", () => {
  it("puts a workspace file on the one path the companion watches for", () => {
    const url = buildSidekickViewerUrl({
      kind: "workspace",
      workspaceId: "ws-1",
      path: "docs/2026/contract.pdf",
    })!;
    expect(url.split("?")[0]).toBe("/sidekick/view");
    const params = query(url);
    expect(params.get("kind")).toBe("workspace");
    expect(params.get("workspaceId")).toBe("ws-1");
    expect(params.get("path")).toBe("docs/2026/contract.pdf");
    // The name is on the URL so the native window can title itself before the
    // page has asked the gateway for anything.
    expect(params.get("name")).toBe("contract.pdf");
    expect(params.get("presentation")).toBe("viewer");
  });

  it("carries a declared media type, for a file whose name says nothing", () => {
    const url = buildSidekickViewerUrl({
      kind: "workspace",
      workspaceId: "ws-1",
      path: "blob",
      mimeType: "application/pdf",
    })!;
    expect(query(url).get("mime")).toBe("application/pdf");
  });

  it("puts a picture the chat already has a URL for in `src`", () => {
    const url = buildSidekickViewerUrl({
      kind: "image",
      url: "/__jobs__/media-file?path=media/generated/cat.png",
    })!;
    const params = query(url);
    expect(params.get("kind")).toBe("image");
    expect(params.get("src")).toBe("/__jobs__/media-file?path=media/generated/cat.png");
    expect(params.get("name")).toBe("cat.png");
  });

  it("puts a page in `src` too, titled for the window before it has loaded", () => {
    const url = buildSidekickViewerUrl({
      kind: "url",
      url: "https://instance.example/v1/browser-login/abc123/vnc.html?autoconnect=1",
    })!;
    const params = query(url);
    expect(params.get("kind")).toBe("url");
    expect(params.get("src")).toBe(
      "https://instance.example/v1/browser-login/abc123/vnc.html?autoconnect=1",
    );
    // A managed browser session is "Browser"; the noVNC route's own last
    // segment would title the window "vnc.html".
    expect(params.get("name")).toBe("Browser");
    expect(params.get("presentation")).toBe("viewer");
  });

  it("never opens a window onto a page the runtime said cannot be framed", () => {
    expect(
      buildSidekickViewerUrl({ kind: "url", url: "https://blocked.example/", blocked: true }),
    ).toBeNull();
    expect(buildSidekickViewerUrl({ kind: "url", url: "" })).toBeNull();
  });

  it("never carries a signed URL -- only identifiers the window can sign itself", () => {
    // This is the whole reason the panel can open the window synchronously
    // from the click: signing would be an awaited round trip in between, which
    // is what a popup blocker and the companion's new-window rule both refuse.
    const url = buildSidekickViewerUrl({ kind: "workspace", workspaceId: "ws-1", path: "a.pdf" })!;
    expect(url).not.toMatch(/sig=|expires=|token=/);
  });

  it("replaces the panel's presentation and carries its surface and environment", () => {
    const url = buildSidekickViewerUrl(
      { kind: "workspace", workspaceId: "ws-1", path: "a.md" },
      PANEL_SEARCH,
    )!;
    const params = query(url);
    // The window is a viewer, not a second panel.
    expect(params.get("presentation")).toBe("viewer");
    expect(params.getAll("presentation")).toHaveLength(1);
    expect(params.get("surface")).toBe("sidekick-desktop");
    expect(params.get("os")).toBe("macOS");
    expect(params.get("appVersion")).toBe("1.2.3");
  });

  it("gives nothing back for a source that names nothing", () => {
    expect(buildSidekickViewerUrl({ kind: "workspace", workspaceId: "", path: "a.md" })).toBeNull();
    expect(buildSidekickViewerUrl({ kind: "workspace", workspaceId: "ws-1", path: "" })).toBeNull();
    expect(buildSidekickViewerUrl({ kind: "image", url: "" })).toBeNull();
  });

  it("always uses /sidekick/view even when passed a retired Easy Rider surface query", () => {
    const url = buildSidekickViewerUrl(
      { kind: "image", url: "https://cdn.example/a.png" },
      "?presentation=sidebar&surface=rider-desktop&os=macOS",
    )!;
    expect(url.split("?")[0]).toBe("/sidekick/view");
  });
});

describe("parseSidekickViewerQuery", () => {
  it("reads back exactly what the panel wrote, for a workspace file", () => {
    const url = buildSidekickViewerUrl({
      kind: "workspace",
      workspaceId: "ws 1",
      path: "a b/c&d.pdf",
      mimeType: "application/pdf",
    })!;
    expect(roundTrip(url)).toEqual({
      source: {
        kind: "workspace",
        workspaceId: "ws 1",
        path: "a b/c&d.pdf",
        mimeType: "application/pdf",
      },
      name: "c&d.pdf",
    });
  });

  it("reads back exactly what the panel wrote, for a picture", () => {
    const url = buildSidekickViewerUrl({
      kind: "image",
      url: "https://instance.example.com/__jobs__/media-file?path=media/generated/cat.png",
      fileName: "Sales Q3",
    })!;
    expect(roundTrip(url)).toEqual({
      source: {
        kind: "image",
        url: "https://instance.example.com/__jobs__/media-file?path=media/generated/cat.png",
        fileName: "Sales Q3",
      },
      name: "Sales Q3",
    });
  });

  it("reads back exactly what the panel wrote, for a page", () => {
    const item = roundTrip(
      buildSidekickViewerUrl({ kind: "url", url: "https://sites.example/preview/?x=1#top" })!,
    )!;
    expect(item.source).toEqual({
      kind: "url",
      url: "https://sites.example/preview/?x=1#top",
      title: "sites.example",
    });
    expect(item.name).toBe("sites.example");
  });

  it("names an unnamed workspace file from its own path", () => {
    const item = parseSidekickViewerQuery("?kind=workspace&workspaceId=ws-1&path=docs/report.docx");
    expect(item?.name).toBe("report.docx");
    expect(item?.source).toEqual({
      kind: "workspace",
      workspaceId: "ws-1",
      path: "docs/report.docx",
      mimeType: undefined,
    });
  });

  it("is nothing when the query names nothing showable", () => {
    // Better an empty window that says so than a viewer pointed at "".
    expect(parseSidekickViewerQuery("")).toBeNull();
    expect(parseSidekickViewerQuery("?presentation=viewer")).toBeNull();
    expect(parseSidekickViewerQuery("?kind=workspace&workspaceId=ws-1")).toBeNull();
    expect(parseSidekickViewerQuery("?kind=workspace&path=a.md")).toBeNull();
    expect(parseSidekickViewerQuery("?kind=image")).toBeNull();
    expect(parseSidekickViewerQuery("?kind=page&src=https://example.com")).toBeNull();
  });
});
