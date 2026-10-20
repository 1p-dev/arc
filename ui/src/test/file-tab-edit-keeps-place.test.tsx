/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeLayout, LINE, scrollerAround, topInView } from "./helpers/fake-block-layout";

// Editing a file in its tab keeps the reader where they were (operator, 2026-10-19: "when editing, or starting to
// edit, a document in the preview window, the page jumps to the start of the document. It should stay where they
// are"). The reading view and the editors lay the file out differently, so the place is passed as the text at the
// top of the view, not as pixels. jsdom has no layout: fake-block-layout stacks every element by a fixed rule, the
// same for every view, which is enough to say which text is at the top of a view.

const mocks = vi.hoisted(() => ({
  jobsApi: {
    downloadNamedWorkspaceFile: vi.fn(async (): Promise<{ contentBase64: string; mimeType: string }> => ({ contentBase64: "", mimeType: "" })),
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
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
// The rich editor the tab asks for with a lazy import (FileTabEditor.tsx), loaded with the file's other imports. Its
// first load transforms and runs the editor's whole module graph: under a second here, but on a loaded battery runner
// (run 39448764806) it outlasted both rich-editor cases, past twenty seconds, so each failed at the Suspense fallback
// waiting for the editor; imports have no such budget. The tab still asks for the chunk itself through lazyWithRetry,
// which now finds it in the module cache.
import "@/components/right-panel/FileTabRichEditor";

function base64Of(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function serve(text: string, mimeType: string) {
  mocks.jobsApi.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: base64Of(text), mimeType });
}

function renderInTab(path: string, refreshNonce = 0) {
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  const pane = (nonce: number) => (
    <PanelControlsSlotProvider slot={slot}>
      <FilePreviewPane target={{ workspaceId: "ws1", path }} mode="wide" refreshNonce={nonce} onClose={vi.fn()} onOpenPath={vi.fn()} onSaved={vi.fn()} />
    </PanelControlsSlotProvider>
  );
  const view = render(pane(refreshNonce));
  return { band: within(slot), rerender: (nonce: number) => view.rerender(pane(nonce)) };
}

/** A hundred numbered lines, one per fake line box. */
const LINES = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
const lineStart = (n: number) => LINES.indexOf(`line ${n}\n`);

/** The reading view of the hundred lines: the text in a block of its own. */
const findLinesView = () => screen.findByText("line 1 line 2", { exact: false, selector: "pre" });

/** Sixty short paragraphs, one fake line box each in the reading view and in the rich editor. */
const PARAGRAPHS = Array.from({ length: 60 }, (_, i) => (i === 29 ? "Paragraph 30 has **bold** words." : `Paragraph ${i + 1}.`)).join("\n\n");

/** Scroll the reading view so that `el` is the first thing in view. */
function scrollReadingTo(el: Element) {
  const scroller = scrollerAround(el);
  act(() => {
    scroller.scrollTop = topInView(el) + scroller.scrollTop;
  });
}

/**
 * The rich editor, once it has drawn the paragraphs. Drawing it builds the editor's plugins and parses the Markdown:
 * about half a second here, and several times that on a starved core, where findBy's 1 s default ran out with the
 * Suspense fallback still on screen. How fast the editor draws is not what these cases test, so the wait has room.
 */
const findRichEditor = () => screen.findByText("bold", { selector: "[data-slate-editor] *" }, { timeout: 10_000 });

/** The block in the rich editor holding `text`. */
function editorBlock(text: string): HTMLElement {
  const editable = document.querySelector("[data-slate-editor]");
  const block = Array.from(editable?.children ?? []).find((el) => el.textContent?.includes(text));
  if (!(block instanceof HTMLElement)) throw new Error(`no editor block holds ${text}`);
  return block;
}

/** The text of the editor block the caret is in. */
function caretBlockText(): string | null {
  const node = window.getSelection()?.anchorNode;
  const el = node instanceof Element ? node : node?.parentElement;
  return el?.closest("[data-slate-editor] > [data-slate-node='element']")?.textContent ?? null;
}

let uninstallLayout: () => void;

beforeEach(() => {
  uninstallLayout = installFakeLayout();
  mocks.jobsApi.uploadNamedWorkspaceFile.mockClear();
});
afterEach(() => {
  uninstallLayout();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("starting to edit keeps the reader's place", () => {
  it("opens a text file's editor at the line that was at the top of the view, with the caret on it", async () => {
    serve(LINES, "text/plain");
    const { band } = renderInTab("notes/lines.txt");
    const reading = await findLinesView();
    act(() => {
      scrollerAround(reading).scrollTop = 40 * LINE;
    });
    fireEvent.click(band.getByRole("button", { name: "Edit lines.txt" }));
    const field = screen.getByRole("textbox", { name: "Edit lines.txt" }) as HTMLTextAreaElement;
    expect(scrollerAround(field).scrollTop).toBe(40 * LINE);
    expect(field.selectionStart).toBe(lineStart(41));
    expect(document.activeElement).toBe(field);
  });

  it("opens a Markdown file's rich editor at the block that was at the top of the view, with the caret in it", async () => {
    serve(PARAGRAPHS, "text/markdown");
    const { band } = renderInTab("notes/paragraphs.md");
    scrollReadingTo(await screen.findByText("Paragraph 30 has", { exact: false }));
    fireEvent.click(band.getByRole("button", { name: "Edit paragraphs.md" }));
    await findRichEditor();
    // Past the editor's old focus-on-mount timer, which put the caret, and the view, at the start of the document.
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
    expect(topInView(editorBlock("Paragraph 30 has"))).toBe(0);
    expect(caretBlockText()).toBe("Paragraph 30 has bold words.");
  });

  it("opens the editor with the caret where the reader double-clicked a text file", async () => {
    serve(LINES, "text/plain");
    renderInTab("notes/lines.txt");
    const reading = await findLinesView();
    act(() => {
      scrollerAround(reading).scrollTop = 30 * LINE;
    });
    // A double-click selects the word under the pointer; jsdom has no caret-from-point, so the selection says where.
    const text = reading.firstChild as Text;
    const clicked = lineStart(42) + "line ".length;
    window.getSelection()?.setBaseAndExtent(text, clicked, text, clicked + 2);
    fireEvent.doubleClick(reading, { clientY: 11 * LINE + 5 });
    const field = screen.getByRole("textbox", { name: "Edit lines.txt" }) as HTMLTextAreaElement;
    expect(field.selectionStart).toBe(clicked);
    // The clicked line stays at the height it was clicked at.
    expect(scrollerAround(field).scrollTop).toBe(30 * LINE);
  });

  it("puts the caret on the double-clicked word of a Markdown paragraph in the rich editor", async () => {
    serve(PARAGRAPHS, "text/markdown");
    renderInTab("notes/paragraphs.md");
    const paragraph = await screen.findByText("Paragraph 30 has", { exact: false });
    scrollReadingTo(paragraph);
    const words = Array.from(paragraph.childNodes).find((node) => node.textContent === " words.") as Text;
    window.getSelection()?.setBaseAndExtent(words, 1, words, 6);
    fireEvent.doubleClick(paragraph, { clientY: 5 });
    await findRichEditor();
    await act(() => new Promise((resolve) => setTimeout(resolve, 120)));
    const selection = window.getSelection();
    expect(selection?.anchorNode?.textContent).toBe(" words.");
    expect(selection?.anchorOffset).toBe(1);
    // The clicked word is kept at the height it was clicked at, so its block starts at most a block's height above
    // the top of the view (the editor draws the paragraph three fake lines tall, the reading view one).
    expect(Math.abs(topInView(editorBlock("Paragraph 30 has")))).toBeLessThan(3 * LINE);
  });
});

describe("saving and the file changing while editing leave the view alone", () => {
  async function editLines() {
    serve(LINES, "text/plain");
    const tab = renderInTab("notes/lines.txt");
    await findLinesView();
    fireEvent.click(tab.band.getByRole("button", { name: "Edit lines.txt" }));
    const field = screen.getByRole("textbox", { name: "Edit lines.txt" }) as HTMLTextAreaElement;
    const scroller = scrollerAround(field);
    act(() => {
      scroller.scrollTop = 60 * LINE;
      field.setSelectionRange(lineStart(65), lineStart(65));
    });
    return { ...tab, field, scroller };
  }

  it("Ctrl+S saves and keeps the editor open, scrolled and with the caret where they were", async () => {
    const { field, scroller } = await editLines();
    await act(async () => {
      fireEvent.keyDown(field, { key: "s", ctrlKey: true });
    });
    expect(mocks.jobsApi.uploadNamedWorkspaceFile).toHaveBeenCalledWith("ws1", "notes/lines.txt", base64Of(LINES));
    expect(screen.getByRole("textbox", { name: "Edit lines.txt" })).toBe(field);
    expect(scroller.scrollTop).toBe(60 * LINE);
    expect(field.selectionStart).toBe(lineStart(65));
  });

  it("does not take the save's own echo from disk for someone else's change", async () => {
    const { band, field } = await editLines();
    await act(async () => {
      fireEvent.keyDown(field, { key: "s", ctrlKey: true });
    });
    await act(async () => {
      mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: "ws1", payload: { paths: ["notes/lines.txt"] } });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByRole("textbox", { name: "Edit lines.txt" })).toBe(field);
    expect(band.queryByText("Changed on disk")).toBeNull();
  });

  it("leaves the scroll and the caret alone when the file changes on disk or the tab is reloaded", async () => {
    const { band, field, scroller, rerender } = await editLines();
    serve(`${LINES}\nline 101`, "text/plain");
    await act(async () => {
      mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: "ws1", payload: { paths: ["notes/lines.txt"] } });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await waitFor(() => expect(band.getByText("Changed on disk")).toBeTruthy());
    await act(async () => {
      rerender(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByRole("textbox", { name: "Edit lines.txt" })).toBe(field);
    expect(scroller.scrollTop).toBe(60 * LINE);
    expect(field.selectionStart).toBe(lineStart(65));
  });

  it("Save on the band returns to the reading view at the line that was at the top of the editor", async () => {
    const { band } = await editLines();
    await act(async () => {
      fireEvent.click(band.getByRole("button", { name: /^Save/ }));
    });
    const reading = await findLinesView();
    expect(scrollerAround(reading).scrollTop).toBe(60 * LINE);
  });

  it("Cancel returns to the reading view at the line that was at the top of the editor", async () => {
    const { band } = await editLines();
    fireEvent.click(band.getByRole("button", { name: "Cancel editing" }));
    const reading = await findLinesView();
    expect(scrollerAround(reading).scrollTop).toBe(60 * LINE);
  });
});

describe("other moments the place used to be lost", () => {
  it("keeps the block at the top when switching between the rich editor and the raw Markdown", async () => {
    serve(PARAGRAPHS, "text/markdown");
    const { band } = renderInTab("notes/paragraphs.md");
    scrollReadingTo(await screen.findByText("Paragraph 30 has", { exact: false }));
    fireEvent.click(band.getByRole("button", { name: "Edit paragraphs.md" }));
    await findRichEditor();
    fireEvent.click(screen.getByTitle("Raw markdown"));
    const field = screen.getByRole("textbox", { name: "Edit paragraphs.md" }) as HTMLTextAreaElement;
    // Each paragraph and the blank line after it are two lines of the raw text: paragraph 30 starts on line 59.
    expect(scrollerAround(field).scrollTop).toBe(58 * LINE);
    fireEvent.click(screen.getByTitle("Rich editor"));
    await findRichEditor();
    expect(topInView(editorBlock("Paragraph 30 has"))).toBe(0);
  });

  it("keeps the reading place when the tab is refreshed", async () => {
    serve(LINES, "text/plain");
    const { band } = renderInTab("notes/lines.txt");
    const reading = await findLinesView();
    act(() => {
      scrollerAround(reading).scrollTop = 25 * LINE;
    });
    await act(async () => {
      fireEvent.click(band.getByRole("button", { name: "Refresh preview" }));
    });
    const again = await findLinesView();
    expect(scrollerAround(again).scrollTop).toBe(25 * LINE);
  });
});
