/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A text file in a tab can be edited and saved there (operator, 2026-10-13;
// private-repo/1p/plans/panels/ ruling 33): Edit, Save and Cancel are on the band, Ctrl or
// Cmd + S saves and keeps editing, Save on the band saves and returns to the
// file, the tab tells the agent through onSaved, and a change on disk while
// editing is held, not loaded over the draft, and asked about.

const mocks = vi.hoisted(() => ({
  jobsApi: {
    downloadNamedWorkspaceFile: vi.fn(async () => ({ contentBase64: btoa("hello"), mimeType: "text/plain" })),
    uploadNamedWorkspaceFile: vi.fn(async () => undefined),
  },
  eventHandler: undefined as ((event: Record<string, unknown>) => void) | undefined,
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://gw.test", token: "t", signedUrl: async (u: string) => u }) }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: Record<string, unknown>) => void) => {
    mocks.eventHandler = handler;
  },
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="file-viewer">{content}</div>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";

function renderInTab(onSaved = vi.fn(), path = "notes/todo.txt") {
  const slot = document.createElement("div");
  slot.setAttribute("data-testid", "band");
  document.body.appendChild(slot);
  render(
    <PanelControlsSlotProvider slot={slot}>
      <FilePreviewPane target={{ workspaceId: "ws1", path }} mode="wide" onClose={vi.fn()} onOpenPath={vi.fn()} onSaved={onSaved} />
    </PanelControlsSlotProvider>,
  );
  return { band: () => within(slot), onSaved };
}

beforeEach(() => {
  mocks.jobsApi.uploadNamedWorkspaceFile.mockClear();
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("editing a file in its tab", () => {
  it("edits, saves with Ctrl+S through the workspace write, tells the tab, and keeps editing", async () => {
    const { band, onSaved } = renderInTab();
    await screen.findByTestId("file-viewer");
    fireEvent.click(band().getByRole("button", { name: "Edit todo.txt" }));
    const field = screen.getByRole("textbox", { name: "Edit todo.txt" });
    expect((field as HTMLTextAreaElement).value).toBe("hello");
    fireEvent.change(field, { target: { value: "hello world" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "s", ctrlKey: true });
    });
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", "notes/todo.txt", btoa("hello world"));
    expect(onSaved).toHaveBeenCalledWith("notes/todo.txt");
    expect(screen.getByRole("textbox", { name: "Edit todo.txt" })).toBe(field);
  });

  it("saves with Save on the band and returns to the file, showing what was saved", async () => {
    const { band, onSaved } = renderInTab();
    await screen.findByTestId("file-viewer");
    fireEvent.click(band().getByRole("button", { name: "Edit todo.txt" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit todo.txt" }), { target: { value: "hello world" } });
    await act(async () => {
      fireEvent.click(band().getByRole("button", { name: /^Save/ }));
    });
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", "notes/todo.txt", btoa("hello world"));
    expect(onSaved).toHaveBeenCalledWith("notes/todo.txt");
    expect(screen.getByTestId("file-viewer").textContent).toBe("hello world");
  });

  it("holds a change on disk while editing and asks before saving over it", async () => {
    const { band } = renderInTab();
    await screen.findByTestId("file-viewer");
    fireEvent.click(band().getByRole("button", { name: "Edit todo.txt" }));
    // Someone else's write: the bytes on disk are no longer the ones the editor started from.
    mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValueOnce({ contentBase64: btoa("hello from the agent"), mimeType: "text/plain" });
    act(() => mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: "ws1", payload: { paths: ["notes/todo.txt"] } }));
    await waitFor(() => expect(band().getByRole("status").textContent).toBe("Changed on disk"));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => {
      fireEvent.click(band().getByRole("button", { name: /^Save/ }));
    });
    expect(confirm).toHaveBeenCalled();
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).not.toHaveBeenCalled();
  });

  it("does not take its own save of a CR LF file for someone else's change", async () => {
    mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValueOnce({ contentBase64: btoa("one\r\ntwo\r\n"), mimeType: "text/plain" });
    const { band } = renderInTab();
    await screen.findByTestId("file-viewer");
    fireEvent.click(band().getByRole("button", { name: "Edit todo.txt" }));
    const field = screen.getByRole("textbox", { name: "Edit todo.txt" });
    fireEvent.change(field, { target: { value: "one\ntwo\nthree\n" } });
    await act(async () => {
      fireEvent.keyDown(field, { key: "s", ctrlKey: true });
    });
    const saved = btoa("one\r\ntwo\r\nthree\r\n");
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", "notes/todo.txt", saved);

    mocks.jobsApi.downloadNamedWorkspaceFile.mockClear();
    mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValueOnce({ contentBase64: saved, mimeType: "text/plain" });
    await act(async () => mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: "ws1", payload: { paths: ["notes/todo.txt"] } }));
    expect(mocks.jobsApi.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(band().queryByRole("status")).toBeNull();
  });
});

describe("an HTML file's View and Source switch (operator, 2026-10-13)", () => {
  const page = "<h1>Hello</h1>";
  beforeEach(() => {
    mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa(page), mimeType: "text/html" });
  });

  it("runs the page in View, edits it in Source, shows the unsaved draft running, and saves telling the tab", async () => {
    const { band, onSaved } = renderInTab(vi.fn(), "site/index.html");
    await screen.findByTestId("file-viewer");
    // No bare pencil for a page: the switch says what each side is.
    expect(band().queryByRole("button", { name: "Edit index.html" })).toBeNull();
    expect(band().getByRole("button", { name: "View" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(band().getByRole("button", { name: "Source" }));
    expect(band().getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true");
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "<h1>Hello world</h1>" } });

    // View before saving: the page runs the draft, and the band says it is not saved.
    fireEvent.click(band().getByRole("button", { name: "View" }));
    expect(screen.getByTestId("file-viewer").textContent).toBe("<h1>Hello world</h1>");
    expect(band().getByText("Not saved yet")).toBeTruthy();
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(band().getByRole("button", { name: /^Save/ }));
    });
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", "site/index.html", btoa("<h1>Hello world</h1>"));
    expect(onSaved).toHaveBeenCalledWith("site/index.html");
    expect(screen.getByTestId("file-viewer").textContent).toBe("<h1>Hello world</h1>");
    expect(band().getByRole("button", { name: "View" }).getAttribute("aria-pressed")).toBe("true");
    expect(band().queryByRole("button", { name: /^Save/ })).toBeNull();
  });

  it("leaves the editor when View is chosen with nothing changed", async () => {
    const { band } = renderInTab(vi.fn(), "site/index.html");
    await screen.findByTestId("file-viewer");
    fireEvent.click(band().getByRole("button", { name: "Source" }));
    expect(band().getByRole("button", { name: /^Save/ })).toBeTruthy();
    fireEvent.click(band().getByRole("button", { name: "View" }));
    expect(band().queryByRole("button", { name: /^Save/ })).toBeNull();
    expect(screen.getByTestId("file-viewer").textContent).toBe(page);
  });
});
