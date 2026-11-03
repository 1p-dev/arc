import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FileViewer from "@/components/workspace/FileViewer";
import { base64ByteLength } from "@/lib/file-mime";
import { fileKindLabel } from "@/lib/workspace-link-kind";

// A file with no viewer (a zip, an installer, any other binary) showed a crossed-out file and "Binary file --
// download to view.", with nothing to download it by (operator, 2026-11-03). It now shows the file's icon, name,
// kind and size, and a Download button.

const SIGNED = "https://mai.example/__jobs__/workspace-file?workspaceId=ws&path=a.zip&sig=abc";
// "PK" plus padding, as base64: 1,200 bytes.
const ZIP_BASE64 = btoa(`PK\u0003\u0004${"\u0000".repeat(1196)}`);

const saved: Array<{ href: string; download: string }> = [];
const blobs: Blob[] = [];

beforeEach(() => {
  saved.length = 0;
  blobs.length = 0;
  // jsdom has no object URLs and does not navigate; record each blob and each download link clicked.
  URL.createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return `blob:https://mai.example/${blobs.length}`;
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ href: this.href, download: this.download });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a file with no viewer shows a download card", () => {
  it("names a zip, its kind and size, with the archive icon, and no 'Binary file' line", () => {
    const { container } = render(<FileViewer content={ZIP_BASE64} mimeType="application/zip" fileName="exports/site.zip" />);
    expect(screen.getByText("site.zip")).toBeTruthy();
    expect(screen.getByText("ZIP archive · 1.2 KB")).toBeTruthy();
    expect(container.querySelector(".lucide-file-archive")).not.toBeNull();
    expect(screen.queryByText(/Binary file/)).toBeNull();
  });

  it("downloads the bytes it holds under the file's own name", async () => {
    render(<FileViewer content={ZIP_BASE64} mimeType="application/zip" fileName="exports/site.zip" />);
    fireEvent.click(screen.getByRole("button", { name: "Download site.zip" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].download).toBe("site.zip");
    expect(blobs[0].size).toBe(1200);
  });

  it("downloads from a direct link by the link itself, reading only one byte to learn the size", async () => {
    const fetchSpy = vi.fn(
      async () => new Response(new Uint8Array(1), { status: 206, headers: { "Content-Range": "bytes 0-0/52428800" } }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    render(<FileViewer content="" mimeType="application/zip" fileName="a.zip" directUrl={SIGNED} />);
    expect(await screen.findByText("ZIP archive · 50.0 MB")).toBeTruthy();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]).toMatchObject([SIGNED, { headers: { Range: "bytes=0-0" } }]);
    fireEvent.click(screen.getByRole("button", { name: "Download a.zip" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({ href: SIGNED, download: "a.zip" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("leaves the size out when the server does not say it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    render(<FileViewer content="" mimeType="application/zip" fileName="a.zip" directUrl={SIGNED} />);
    await waitFor(() => expect(screen.getByText("ZIP archive")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Download a.zip" })).toBeTruthy();
  });

  it("fetches a link that needs a token with it, and saves what came back", async () => {
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) =>
      (init?.headers as Record<string, string>).Range
        ? new Response(new Uint8Array(1), { status: 206, headers: { "Content-Range": "bytes 0-0/42" } })
        : new Response(new Uint8Array(42)),
    );
    vi.stubGlobal("fetch", fetchSpy);
    render(<FileViewer content="" mimeType="application/zip" fileName="a.zip" directUrl={SIGNED} directUrlToken="tok" />);
    expect(await screen.findByText("ZIP archive · 42 B")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Download a.zip" }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(fetchSpy).toHaveBeenLastCalledWith(SIGNED, { headers: { Authorization: "Bearer tok" } });
    expect(blobs[0].size).toBe(42);
  });

  it("gives any other binary the plain file icon", () => {
    const { container } = render(<FileViewer content={ZIP_BASE64} mimeType="application/octet-stream" fileName="weights.bin" />);
    expect(screen.getByText("BIN file · 1.2 KB")).toBeTruthy();
    expect(container.querySelector(".lucide-file-archive")).toBeNull();
    expect(screen.getByRole("button", { name: "Download weights.bin" })).toBeTruthy();
  });

  it("cannot offer a download when it has neither the bytes nor a link", () => {
    render(<FileViewer content="" mimeType="application/zip" fileName="a.zip" />);
    expect((screen.getByRole("button", { name: "Download a.zip" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the card's kind and size lines", () => {
  it.each([
    ["site.zip", "ZIP archive"],
    ["backup.tar.gz", "TAR.GZ archive"],
    ["dist/app.TAR.XZ", "TAR.XZ archive"],
    ["setup.dmg", "DMG archive"],
    ["pkg.deb", "DEB archive"],
    ["font.woff2", "WOFF2 file"],
    ["Makefile", "File"],
    [".env", "File"],
  ])("%s is a %s", (name, label) => {
    expect(fileKindLabel(name)).toBe(label);
  });

  it("counts a base64 body's bytes, padding and data: URLs included", () => {
    expect(base64ByteLength(btoa("a"))).toBe(1);
    expect(base64ByteLength(btoa("ab"))).toBe(2);
    expect(base64ByteLength(btoa("abc"))).toBe(3);
    expect(base64ByteLength(`data:application/zip;base64,${btoa("abcd")}`)).toBe(4);
    expect(base64ByteLength("")).toBeUndefined();
  });
});
