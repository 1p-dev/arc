/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Edits that were not saved used to go without a word when the person left the file. They are kept as a draft now: a
// line says so on leaving, and the file opens again with them (lib/file-tab-drafts.ts has the keeping itself).

const mocks = vi.hoisted(() => ({
  jobsApi: { downloadNamedWorkspaceFile: vi.fn(), uploadNamedWorkspaceFile: vi.fn() },
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("@/gateway/hooks", () => {
  const gateway = { httpBaseUrl: "https://gw.test", token: "t", signedUrl: async (u: string) => u };
  return { useGateway: () => gateway };
});
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ content }: { content: string }) => <div data-testid="file-viewer">{content}</div>,
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import { forgetFileDraftMemoryForTests } from "@/lib/file-tab-drafts";

const KEPT = "Not saved. Your changes are kept as a draft.";
const NOT_KEPT = "Not saved. Reloading Arc would lose your changes.";
const BACK = "Your unsaved changes are back";
/** Looks like a key to Arc, and is none. */
const KEY_LIKE = "k7".repeat(20);

/** The files on disk. */
let disk: Record<string, string>;

function Tab({ path, slot }: { path: string; slot: HTMLElement }) {
  return (
    <PanelControlsSlotProvider slot={slot}>
      <FilePreviewPane target={{ workspaceId: "ws1", path }} mode="wide" onClose={vi.fn()} onOpenPath={vi.fn()} />
    </PanelControlsSlotProvider>
  );
}

function newBand(): HTMLElement {
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  return slot;
}

function openTab(path = "todo.txt") {
  const slot = newBand();
  const container = document.body.appendChild(document.createElement("div"));
  const view = render(<Tab path={path} slot={slot} />, { container });
  const tab = within(container);
  return {
    ...view,
    band: within(slot),
    tab,
    show: (next: string) => view.rerender(<Tab path={next} slot={slot} />),
    field: (name = path) => tab.findByRole<HTMLTextAreaElement>("textbox", { name: `Edit ${name}` }),
  };
}

type OpenTab = ReturnType<typeof openTab>;

async function edit(at: OpenTab, text: string, name = "todo.txt") {
  await at.tab.findByTestId("file-viewer");
  fireEvent.click(at.band.getByRole("button", { name: `Edit ${name}` }));
  fireEvent.change(await at.field(name), { target: { value: text } });
}

/** Long enough for the line on leaving, which waits until every pane has gone. */
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const lines = () => mocks.toast.mock.calls.map(([line]) => line);

beforeEach(() => {
  disk = { "todo.txt": "hello", "other.txt": "other" };
  mocks.toast.mockClear();
  mocks.jobsApi.downloadNamedWorkspaceFile.mockImplementation(async (_ws: string, path: string) => ({
    contentBase64: btoa(disk[path]),
    mimeType: "text/plain",
  }));
  mocks.jobsApi.uploadNamedWorkspaceFile.mockReset();
  mocks.jobsApi.uploadNamedWorkspaceFile.mockImplementation(async (_ws: string, path: string, base64: string) => {
    disk[path] = atob(base64);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("leaving a file with unsaved edits", () => {
  it("says they are kept, and opens the file again with them, with Save and Discard in place of the band's", async () => {
    const first = openTab();
    await edit(first, "hello world");
    first.unmount();
    await settle();
    expect(lines()).toEqual([KEPT]);

    const again = openTab();
    expect((await again.field()).value).toBe("hello world");
    expect(again.tab.getByText(BACK)).toBeTruthy();
    expect(again.tab.queryByText("The file has changed since.")).toBeNull();
    expect(again.band.queryByRole("button", { name: "Save" })).toBeNull();
    expect(again.band.queryByRole("button", { name: "Cancel editing" })).toBeNull();
    // It opened by itself, so it leaves the focus where the person has it.
    expect(document.activeElement).toBe(document.body);

    await act(async () => void fireEvent.click(again.tab.getByRole("button", { name: "Save" })));
    expect(disk["todo.txt"]).toBe("hello world");
    expect(again.tab.getByTestId("file-viewer").textContent).toBe("hello world");
    expect(again.tab.queryByText(BACK)).toBeNull();
    again.unmount();
    await settle();
    expect(lines()).toEqual([KEPT]);
  });

  it("has them after a reload too, which shows no line", async () => {
    const first = openTab();
    await edit(first, "hello world");
    window.dispatchEvent(new Event("pagehide"));
    forgetFileDraftMemoryForTests();
    first.unmount();
    const again = openTab();
    expect((await again.field()).value).toBe("hello world");
    expect(lines()).toEqual([]);
  });

  it("says the same when another file takes the tab, and keeps each file's text its own", async () => {
    const at = openTab();
    await edit(at, "hello world");
    at.show("other.txt");
    expect((await at.tab.findByTestId("file-viewer")).textContent).toBe("other");
    await settle();
    expect(lines()).toEqual([KEPT]);
    at.show("todo.txt");
    expect((await at.field()).value).toBe("hello world");
  });

  it("says nothing without edits, or when the edits were undone", async () => {
    const at = openTab();
    await edit(at, "hello world");
    fireEvent.change(await at.field(), { target: { value: "hello" } });
    at.unmount();
    const again = openTab();
    await again.tab.findByTestId("file-viewer");
    again.unmount();
    await settle();
    expect(lines()).toEqual([]);
  });

  it("says nothing when the file is drawn again in the same step, as when the tabs change side", async () => {
    const slot = newBand();
    const view = render(<Tab key="right" path="todo.txt" slot={slot} />);
    fireEvent.click(await within(slot).findByRole("button", { name: "Edit todo.txt" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hello world" } });
    view.rerender(<Tab key="left" path="todo.txt" slot={slot} />);
    expect(((await screen.findByRole("textbox")) as HTMLTextAreaElement).value).toBe("hello world");
    await settle();
    expect(lines()).toEqual([]);
  });

  it("warns that a reload would lose them when they can't be stored, once for all the files left", async () => {
    const slots = [newBand(), newBand()];
    const view = render(
      <>
        <Tab path="todo.txt" slot={slots[0]} />
        <Tab path="other.txt" slot={slots[1]} />
      </>,
    );
    for (const [index, [name, text]] of [["todo.txt", KEY_LIKE], ["other.txt", "other words"]].entries()) {
      fireEvent.click(await within(slots[index]).findByRole("button", { name: `Edit ${name}` }));
      fireEvent.change(screen.getByRole("textbox", { name: `Edit ${name}` }), { target: { value: text } });
    }
    view.unmount();
    await settle();
    expect(lines()).toEqual([NOT_KEPT]);
    // Still there until the page is loaded again.
    expect((await openTab().field()).value).toBe(KEY_LIKE);
  });
});

describe("a draft that is back", () => {
  async function leaveWith(text: string) {
    const at = openTab();
    await edit(at, text);
    at.unmount();
  }

  it("asks before it is discarded, and then shows the file", async () => {
    await leaveWith("hello world");
    const at = openTab();
    await at.field();
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValue(true);
    fireEvent.click(at.tab.getByRole("button", { name: "Discard" }));
    expect(confirm).toHaveBeenCalledWith("Discard your changes to this file?");
    expect((await at.field()).value).toBe("hello world");

    fireEvent.click(at.tab.getByRole("button", { name: "Discard" }));
    expect((await at.tab.findByTestId("file-viewer")).textContent).toBe("hello");
    at.unmount();
    expect((await openTab().tab.findByTestId("file-viewer")).textContent).toBe("hello");
  });

  it("says when the file has changed since, and asks before saving over it", async () => {
    await leaveWith("hello world");
    disk["todo.txt"] = "hello from the agent";
    const at = openTab();
    await at.field();
    expect(at.tab.getByText("The file has changed since.")).toBeTruthy();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await act(async () => void fireEvent.click(at.tab.getByRole("button", { name: "Save" })));
    expect(confirm.mock.calls[0][0]).toContain("Save your version over it?");
    expect(disk["todo.txt"]).toBe("hello from the agent");
  });
});

describe("a save that is still running", () => {
  function holdTheSave() {
    let finish: (error?: Error) => void = () => undefined;
    mocks.jobsApi.uploadNamedWorkspaceFile.mockImplementation(
      (_ws: string, path: string, base64: string) =>
        new Promise<void>((resolve, reject) => {
          finish = (error) => {
            if (error) return reject(error);
            disk[path] = atob(base64);
            resolve();
          };
        }),
    );
    return (error?: Error) => act(async () => finish(error));
  }

  it("keeps the editor open with what was typed meanwhile", async () => {
    const finish = holdTheSave();
    const at = openTab();
    await edit(at, "hello world");
    fireEvent.click(at.band.getByRole("button", { name: "Save" }));
    fireEvent.change(await at.field(), { target: { value: "hello world, and more" } });
    await finish();
    expect(disk["todo.txt"]).toBe("hello world");
    expect((await at.field()).value).toBe("hello world, and more");
  });

  it.each([
    ["succeeds", undefined],
    ["fails", new Error("The disk is full.")],
  ])("leaves the editor open when the tab showed another file and came back, and the save then %s", async (_name, error) => {
    const finish = holdTheSave();
    const at = openTab();
    await edit(at, "hello world");
    fireEvent.click(at.band.getByRole("button", { name: "Save" }));
    at.show("other.txt");
    expect((await at.tab.findByTestId("file-viewer")).textContent).toBe("other");
    at.show("todo.txt");
    fireEvent.change(await at.field(), { target: { value: "hello world, and more" } });
    await finish(error);
    expect((await at.field()).value).toBe("hello world, and more");
    expect(at.tab.getByText(BACK)).toBeTruthy();
    // And its words are kept when it is left again.
    at.unmount();
    expect((await openTab().field()).value).toBe("hello world, and more");
  });

  it("shows no line for a file left meanwhile, unless the save fails", async () => {
    const finish = holdTheSave();
    const first = openTab();
    await edit(first, "hello world");
    fireEvent.click(first.band.getByRole("button", { name: "Save" }));
    first.unmount();
    await settle();
    await finish();
    await settle();
    expect(lines()).toEqual([]);

    const second = openTab();
    await edit(second, "hello again");
    fireEvent.click(second.band.getByRole("button", { name: "Save" }));
    second.unmount();
    await finish(new Error("The disk is full."));
    await waitFor(() => expect(lines()).toEqual([KEPT]));
    expect((await openTab().field()).value).toBe("hello again");
  });
});

it("keeps both texts when the same file is edited in two tabs of one page", async () => {
  const first = openTab();
  const second = openTab();
  await edit(first, "typed in the first");
  await edit(second, "typed in the second");
  first.unmount();
  second.unmount();
  await settle();
  expect(lines()).toEqual([KEPT]);

  const again = openTab();
  const shown = (await again.field()).value;
  await act(async () => void fireEvent.click(again.tab.getByRole("button", { name: "Save" })));
  // The other text is offered next, over a file that has changed since.
  fireEvent.click(again.band.getByRole("button", { name: "Edit todo.txt" }));
  expect([shown, (await again.field()).value].sort()).toEqual(["typed in the first", "typed in the second"]);
  expect(again.tab.getByText("The file has changed since.")).toBeTruthy();
});
