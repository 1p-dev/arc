/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A Markdown file edited in its tab through the real rich editor. Given a text with carriage returns the editor
 * rewrote the Markdown of every block on save: `*` lists became `-`, `__bold__` became `**bold**`, tables were laid
 * out again, and a file of mixed line ends was saved all in LF.
 */

const mocks = vi.hoisted(() => ({
  jobsApi: {
    downloadNamedWorkspaceFile: vi.fn(async (): Promise<{ contentBase64: string; mimeType: string }> => ({ contentBase64: "", mimeType: "" })),
    uploadNamedWorkspaceFile: vi.fn(async (_workspaceId: string, _path: string, _contentBase64: string) => undefined),
  },
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://gw.test", token: "t", signedUrl: async (u: string) => u }) }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="file-viewer">{content}</div>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import { base64ToBytes } from "@/lib/file-mime";

const PLAN = "# Plan\n\n* star one\n* star two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n__bold__ text\n\nLast\n";
const CRLF_PLAN = PLAN.replace(/\n/g, "\r\n");
const MIXED_PLAN = PLAN.replace("# Plan\n", "# Plan\r\n").replace("star one\n", "star one\r\n");

function base64Of(text: string): string {
  return btoa(Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join(""));
}

/** The text of each save, in order, byte-order mark included. */
function saves(): string[] {
  return mocks.jobsApi.uploadNamedWorkspaceFile.mock.calls.map(([, , contentBase64]) =>
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(base64ToBytes(contentBase64)),
  );
}

/** Opens plan.md holding `text` in its tab and starts editing it in the rich editor. */
async function openInRichEditor(text: string) {
  mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: base64Of(text), mimeType: "text/markdown" });
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  render(
    <PanelControlsSlotProvider slot={slot}>
      <FilePreviewPane target={{ workspaceId: "ws1", path: "plan.md" }} mode="wide" onClose={vi.fn()} onOpenPath={vi.fn()} />
    </PanelControlsSlotProvider>,
  );
  await screen.findByTestId("file-viewer");
  const band = within(slot);
  await edit(band);
  return band;
}

type Band = ReturnType<typeof within>;

async function edit(band: Band) {
  fireEvent.click(band.getByRole("button", { name: "Edit plan.md" }));
  await screen.findByTitle("Horizontal rule", {}, { timeout: 10_000 });
  // The editor focuses itself a moment after it is drawn; an edit before that leaves its timer looking for a block that
  // is gone, an uncaught error that fails the run.
  await waitFor(() => expect(document.activeElement).toBe(document.querySelector("[data-slate-editor]")));
}

async function addRule(count: number) {
  fireEvent.mouseDown(screen.getByTitle("Horizontal rule"));
  await waitFor(() => expect(document.querySelectorAll("[data-slate-editor] hr")).toHaveLength(count));
}

/** Save on the band, which goes back to the reading view. */
async function save(band: Band) {
  await act(async () => {
    fireEvent.click(band.getByRole("button", { name: "Save" }));
  });
  await screen.findByTestId("file-viewer");
}

beforeEach(() => {
  mocks.jobsApi.uploadNamedWorkspaceFile.mockClear();
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("one edit in a Markdown file's tab leaves the rest of the file as it was", () => {
  it.each([
    ["LF", PLAN],
    ["CR LF", CRLF_PLAN],
    ["mixed line ends", MIXED_PLAN],
    ["a byte-order mark and CR LF", `\uFEFF${CRLF_PLAN}`],
  ])("%s, over two saves", async (_label, text) => {
    const band = await openInRichEditor(text);
    // The rules go in after the last block; everything up to there is the file's own.
    const kept = text.trimEnd();
    await addRule(1);
    await save(band);
    await edit(band);
    await addRule(2);
    await save(band);

    expect(saves()).toHaveLength(2);
    for (const saved of saves()) expect(saved.slice(0, kept.length)).toBe(kept);
    expect(saves()[1].length).toBeGreaterThan(saves()[0].length);
  });
});

describe("a CR LF file opened for editing and not changed", () => {
  it("leaves the editor without asking to discard anything, and saves nothing", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const band = await openInRichEditor(CRLF_PLAN);
    fireEvent.click(band.getByRole("button", { name: "Cancel editing" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(await screen.findByTestId("file-viewer")).toBeTruthy();
    expect(saves()).toEqual([]);
  });

  it("is written back byte for byte by a save", async () => {
    await save(await openInRichEditor(MIXED_PLAN));
    expect(saves()).toEqual([MIXED_PLAN]);
  });
});
