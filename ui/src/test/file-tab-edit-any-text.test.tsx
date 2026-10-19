/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Any text file can be edited in its tab, not only the kinds a MIME list knew
// (operator, 2026-10-16: "it should be able to edit any text based files").
// Whether a file is text is read from its bytes: UTF-8 with no NUL near the
// start. A Dockerfile, a .gitignore or a lock file is text whatever the server
// calls it; an archive or an office document is not, and keeps its viewer.

const mocks = vi.hoisted(() => ({
  jobsApi: {
    downloadNamedWorkspaceFile: vi.fn(async (): Promise<{ contentBase64: string; mimeType: string }> => ({ contentBase64: "", mimeType: "" })),
    uploadNamedWorkspaceFile: vi.fn(async () => undefined),
  },
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://gw.test", token: "t", signedUrl: async (u: string) => u }) }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ content, mimeType }: { content: string; mimeType: string }) => (
    <div data-testid="file-viewer" data-mime={mimeType}>
      {content}
    </div>
  ),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import { decodeDownloadedFile, encodeTextFile, MAX_EDITABLE_TEXT_BYTES } from "@/lib/file-mime";

/** Base64 of raw bytes, as the workspace download returns them. */
function base64Of(bytes: Uint8Array | string): string {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  let binary = "";
  for (const byte of raw) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The file as the runtime serves it: its bytes and the MIME `extensionMime` gives its name. */
function serve(bytes: Uint8Array | string, mimeType: string) {
  mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: base64Of(bytes), mimeType });
}

function renderInTab(path: string) {
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  const onSaved = vi.fn();
  render(
    <PanelControlsSlotProvider slot={slot}>
      <FilePreviewPane target={{ workspaceId: "ws1", path }} mode="wide" onClose={vi.fn()} onOpenPath={vi.fn()} onSaved={onSaved} />
    </PanelControlsSlotProvider>,
  );
  return { band: within(slot), onSaved };
}

/** Open the editor, type, save with Ctrl+S, and check the bytes written back. The editor stays open; its band is returned. */
async function editAndSave(path: string, before: string, after: string) {
  const name = path.split("/").pop() ?? path;
  const { band, onSaved } = renderInTab(path);
  await screen.findByTestId("file-viewer");
  fireEvent.click(band.getByRole("button", { name: `Edit ${name}` }));
  const field = screen.getByRole("textbox");
  expect((field as HTMLTextAreaElement).value).toBe(before);
  fireEvent.change(field, { target: { value: after } });
  await act(async () => {
    fireEvent.keyDown(field, { key: "s", ctrlKey: true });
  });
  expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", path, base64Of(after));
  expect(onSaved).toHaveBeenCalledWith(path);
  return band;
}

beforeEach(() => {
  mocks.jobsApi.uploadNamedWorkspaceFile.mockClear();
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("a text file of any kind is edited in its tab", () => {
  it("edits a TypeScript file", async () => {
    serve("export const answer = 42;\n", "application/typescript");
    await editAndSave("src/app.ts", "export const answer = 42;\n", "export const answer = 43;\n");
  });

  it("edits a module TypeScript file, which the mime library takes for an MPEG video", async () => {
    serve("export {};\n", "application/octet-stream");
    await editAndSave("src/index.mts", "export {};\n", "export const x = 1;\n");
  });

  it("edits a stylesheet", async () => {
    serve("body { color: red; }\n", "text/css");
    await editAndSave("site/styles.css", "body { color: red; }\n", "body { color: blue; }\n");
  });

  it("edits a Dockerfile, which has no extension and is served as octet-stream", async () => {
    serve("FROM node:22\nRUN npm ci\n", "application/octet-stream");
    const band = await editAndSave("Dockerfile", "FROM node:22\nRUN npm ci\n", "FROM node:24\nRUN npm ci\n");
    // Saved, so leaving the editor asks nothing and shows the file as it now is.
    fireEvent.click(band.getByRole("button", { name: "Cancel editing" }));
    expect(screen.getByTestId("file-viewer").dataset.mime).toBe("text/plain");
    expect(screen.getByTestId("file-viewer").textContent).toBe("FROM node:24\nRUN npm ci\n");
  });

  it.each([
    ["Makefile", "build:\n\tnpm run build\n"],
    [".gitignore", "node_modules/\ndist/\n"],
    ["config/.env", "PORT=3000\n"],
    ["yarn.lock", "# yarn lockfile v1\n"],
    ["deploy/nginx.conf", "server { listen 80; }\n"],
    ["settings.ini", "[core]\nname = ü-umlaut\n"],
    ["logs/run.log", "started\n"],
    ["gradle.properties", "org.gradle.jvmargs=-Xmx2g\n"],
    ["styles/theme.scss", "$brand: #f00;\n"],
  ])("offers Edit on %s and shows it as text", async (path, text) => {
    serve(text, "application/octet-stream");
    const name = path.split("/").pop() ?? path;
    const { band } = renderInTab(path);
    const viewer = await screen.findByTestId("file-viewer");
    expect(viewer.textContent).toBe(text);
    expect(band.getByRole("button", { name: `Edit ${name}` })).toBeTruthy();
  });
});

describe("a binary file is not offered for editing and keeps its viewer", () => {
  it("leaves an unknown binary alone", async () => {
    serve(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00]), "application/octet-stream");
    const { band } = renderInTab("bin/tool");
    await screen.findByTestId("file-viewer");
    expect(band.queryByRole("button", { name: "Edit tool" })).toBeNull();
    expect(band.getByRole("button", { name: "Download tool" })).toBeTruthy();
  });

  it("leaves a Word document to its viewer, bytes untouched", async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00]);
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    serve(zip, docxMime);
    const { band } = renderInTab("docs/report.docx");
    const viewer = await screen.findByTestId("file-viewer");
    expect(viewer.dataset.mime).toBe(docxMime);
    expect(viewer.textContent).toBe(base64Of(zip));
    expect(band.queryByRole("button", { name: "Edit report.docx" })).toBeNull();
  });

  it("does not offer to edit binary bytes behind a text name", async () => {
    // An MPEG transport stream is a .ts too; the server calls every .ts TypeScript. It shows as it always did.
    serve(new Uint8Array([0x47, 0x40, 0x00, 0x10, 0x00, 0x00, 0xb0, 0x0d]), "application/typescript");
    const { band } = renderInTab("video/clip.ts");
    const viewer = await screen.findByTestId("file-viewer");
    expect(band.queryByRole("button", { name: "Edit clip.ts" })).toBeNull();
    expect(viewer.dataset.mime).toBe("application/typescript");
  });

  it("keeps a spreadsheet's own viewer when its bytes are text", async () => {
    // Exports often write an HTML table or TSV under .xls; the spreadsheet viewer reads those, so they stay its own.
    const tsv = "name\tqty\nbolts\t4\n";
    serve(tsv, "application/vnd.ms-excel");
    const { band } = renderInTab("exports/stock.xls");
    const viewer = await screen.findByTestId("file-viewer");
    expect(viewer.dataset.mime).toBe("application/vnd.ms-excel");
    expect(viewer.textContent).toBe(base64Of(tsv));
    expect(band.queryByRole("button", { name: "Edit stock.xls" })).toBeNull();
  });

  it("still shows a Markdown file with a stray NUL as Markdown, but read-only", async () => {
    serve("# Notes\n\u0000\nmore\n", "text/markdown");
    const { band } = renderInTab("notes/broken.md");
    const viewer = await screen.findByTestId("file-viewer");
    expect(viewer.dataset.mime).toBe("text/markdown");
    expect(viewer.textContent).toContain("# Notes");
    expect(band.queryByRole("button", { name: "Edit broken.md" })).toBeNull();
  });

  it("streams a picture to its viewer without downloading it or offering Edit", async () => {
    mocks.jobsApi.downloadNamedWorkspaceFile.mockClear();
    const { band } = renderInTab("images/logo.png");
    const viewer = await screen.findByTestId("file-viewer");
    expect(viewer.dataset.mime).toBe("image/png");
    expect(mocks.jobsApi.downloadNamedWorkspaceFile).not.toHaveBeenCalled();
    expect(band.queryByRole("button", { name: "Edit logo.png" })).toBeNull();
  });

  it("shows a text file in an old 8-bit encoding but does not offer to save it as UTF-8", async () => {
    // "café" in Windows-1252: the é is one byte that UTF-8 cannot read, so a save would replace it.
    serve(new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]), "text/plain");
    const { band } = renderInTab("notes/legacy.txt");
    const viewer = await screen.findByTestId("file-viewer");
    expect(viewer.dataset.mime).toBe("text/plain");
    expect(viewer.textContent?.startsWith("caf")).toBe(true);
    expect(band.queryByRole("button", { name: "Edit legacy.txt" })).toBeNull();
  });
});

describe("decodeDownloadedFile reads text from the bytes, not the name", () => {
  const plainUtf8 = { encoding: "utf-8", bom: false, crlf: false };

  it("keeps a text MIME and names unnamed text plain", () => {
    expect(decodeDownloadedFile(base64Of("a { }"), "text/css")).toEqual({ content: "a { }", mimeType: "text/css", format: plainUtf8 });
    expect(decodeDownloadedFile(base64Of("FROM x"), "application/octet-stream")).toEqual({ content: "FROM x", mimeType: "text/plain", format: plainUtf8 });
    expect(decodeDownloadedFile("", "application/octet-stream")).toEqual({ content: "", mimeType: "text/plain", format: plainUtf8 });
  });

  it("reads UTF-16 with its mark as text, but not UTF-32 that starts with the same bytes", () => {
    const utf16 = new Uint8Array([0xff, 0xfe, 0x68, 0x00, 0x69, 0x00]);
    expect(decodeDownloadedFile(base64Of(utf16), "text/plain")).toEqual({
      content: "hi",
      mimeType: "text/plain",
      format: { encoding: "utf-16le", bom: true, crlf: false },
    });
    const utf32 = new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x68, 0x00, 0x00, 0x00]);
    expect(decodeDownloadedFile(base64Of(utf32), "application/octet-stream").format).toBeNull();
  });

  it("leaves binary bytes as base64, and a viewer's format with its viewer even when empty", () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    expect(decodeDownloadedFile(base64Of(png), "application/octet-stream")).toEqual({
      content: base64Of(png),
      mimeType: "application/octet-stream",
      format: null,
    });
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    expect(decodeDownloadedFile("", docx)).toEqual({ content: "", mimeType: docx, format: null });
    // A NUL past the first chunk is text that happens to hold one; a NUL inside it is binary.
    const late = new Uint8Array(9000).fill(0x61);
    late[8500] = 0;
    expect(decodeDownloadedFile(base64Of(late), "application/octet-stream").format).not.toBeNull();
    late[10] = 0;
    expect(decodeDownloadedFile(base64Of(late), "application/octet-stream").format).toBeNull();
  });

  it("shows text over the size cap read-only", () => {
    const big = decodeDownloadedFile(base64Of("a".repeat(MAX_EDITABLE_TEXT_BYTES + 1)), "text/plain");
    expect(big.content.length).toBe(MAX_EDITABLE_TEXT_BYTES + 1);
    expect(big.format).toBeNull();
    expect(decodeDownloadedFile(base64Of("a".repeat(MAX_EDITABLE_TEXT_BYTES)), "text/plain").format).not.toBeNull();
  });

  it.each([
    ["plain UTF-8", new TextEncoder().encode("const a = 1;\n")],
    ["UTF-8 with a byte-order mark", new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("a,b\n1,2\n")])],
    ["UTF-16 little-endian", new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x0d, 0x00, 0x0a, 0x00, 0xe9, 0x00])],
    ["UTF-16 big-endian", new Uint8Array([0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a, 0xd8, 0x3d, 0xde, 0x00])],
    ["CRLF line ends", new TextEncoder().encode("one\r\ntwo\r\n")],
  ])("saves %s back byte for byte when nothing was changed", (_label, bytes) => {
    const file = decodeDownloadedFile(base64Of(bytes), "text/plain");
    expect(file.format).not.toBeNull();
    expect(encodeTextFile(file.content, file.format!)).toBe(base64Of(bytes));
  });

  it("puts a CRLF file's line ends back after a text box hands back LF", () => {
    const file = decodeDownloadedFile(base64Of("one\r\ntwo\r\n"), "text/plain");
    expect(encodeTextFile("one\ntwo\nthree\n", file.format!)).toBe(base64Of("one\r\ntwo\r\nthree\r\n"));
  });
});

describe("the file's own format survives an edit in the tab", () => {
  it("saves an Excel CSV with its byte-order mark and CRLF line ends", async () => {
    const mark = [0xef, 0xbb, 0xbf];
    serve(new Uint8Array([...mark, ...new TextEncoder().encode("a,b\r\n1,2\r\n")]), "text/csv");
    const { band, onSaved } = renderInTab("exports/data.csv");
    await screen.findByTestId("file-viewer");
    fireEvent.click(band.getByRole("button", { name: "Edit data.csv" }));
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "a,b\n1,2\n3,4\n" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "s", ctrlKey: true });
    });
    const expected = base64Of(new Uint8Array([...mark, ...new TextEncoder().encode("a,b\r\n1,2\r\n3,4\r\n")]));
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", "exports/data.csv", expected);
    expect(onSaved).toHaveBeenCalledWith("exports/data.csv");
  });
});

describe("a pane that moves to another file starts from nothing", () => {
  it("never offers the last file's text for editing under the next file's name", async () => {
    serve("first file\n", "text/plain");
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    const band = within(slot);
    const pane = (path: string): ReactNode => (
      <PanelControlsSlotProvider slot={slot}>
        <FilePreviewPane target={{ workspaceId: "ws1", path }} mode="wide" onClose={vi.fn()} onOpenPath={vi.fn()} />
      </PanelControlsSlotProvider>
    );
    const { rerender } = render(pane("notes/a.txt"));
    expect((await screen.findByTestId("file-viewer")).textContent).toBe("first file\n");
    expect(band.getByRole("button", { name: "Edit a.txt" })).toBeTruthy();

    // The next file is still downloading: Files tab stepping in place, as its previous and next buttons do.
    mocks.jobsApi.downloadNamedWorkspaceFile.mockReturnValue(new Promise(() => undefined));
    rerender(pane("notes/b.txt"));
    expect(band.queryByRole("button", { name: "Edit b.txt" })).toBeNull();
    expect(screen.queryByText("first file")).toBeNull();
  });
});
