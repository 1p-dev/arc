/** @vitest-environment jsdom */

/**
 * The notes take no room for a scroll bar, so a list or a note that grows past its box doesn't get narrower. jsdom has
 * no layout: these pin the shared quiet scroller, whose native bar is hidden, in every place the notes scroll.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorBody } from "@/components/notes/EditorBody";
import { NotesDrawer } from "@/components/notes/NotesDrawer";
import { NotesDrawerEditor } from "@/components/notes/NotesDrawerEditor";
import { NotesPopover } from "@/components/notes/NotesPopover";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { NoteEntry } from "@/contexts/useNotes";

const mocks = vi.hoisted(() => ({ notes: {} as Record<string, unknown>, focus: vi.fn() }));

vi.mock("@/contexts/useNotes", () => ({ NOTES_STICKER_LIMIT: 5, useNotes: () => mocks.notes }));
vi.mock("@/components/notes/useStickerCapable", () => ({ useStickerCapable: () => false }));
vi.mock("@/components/notes/editor-chunks", () => ({
  LazyNotesPopoverEditor: () => null,
  LazyNotesDrawerEditor: () => null,
  preloadNotesPopoverEditor: vi.fn(),
  preloadNotesDrawerEditor: vi.fn(),
}));
vi.mock("@/components/MarkdownEditor", () => ({ MarkdownEditor: ({ value }: { value: string }) => <p>{value}</p> }));
vi.mock("platejs/react", () => ({ useEditorRef: () => ({ tf: { focus: mocks.focus } }) }));

const NOTE: NoteEntry = {
  id: "n1",
  modifiedAt: "2026-06-10T06:00:00Z",
  size: 5,
  content: "Ask for the key",
  preview: { first: "Ask for the key", second: "" },
};

beforeEach(() => {
  mocks.focus.mockReset();
  mocks.notes = { notes: [NOTE], createNote: vi.fn(), deleteNote: vi.fn(), undoDelete: vi.fn(), isPinned: () => false, pinSticker: vi.fn(), unpinSticker: vi.fn(), saveNote: vi.fn(), deleteIfEmpty: vi.fn() };
});
afterEach(cleanup);

function expectQuietScrollerAround(element: HTMLElement) {
  const scroller = element.closest<HTMLElement>(".overflow-y-auto");
  expect(scroller).not.toBeNull();
  expect(scroller).toHaveClass("scrollbar-none");
  expect(scroller?.parentElement).toHaveClass("relative");
  return scroller!;
}

describe("the notes' scrollers", () => {
  it("hide the native bar in the pop-over's list, which keeps its height", async () => {
    render(
      <TooltipProvider>
        <NotesPopover trigger={<button type="button">Notes</button>} />
      </TooltipProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    const scroller = expectQuietScrollerAround(await screen.findByText("Ask for the key"));
    expect(scroller.parentElement).toHaveClass("h-[min(22rem,calc(100vh-14rem))]");
  });

  it("hide it in the drawer's list", async () => {
    render(<NotesDrawer open onOpenChange={() => {}} />);
    expectQuietScrollerAround(await screen.findByText("Ask for the key"));
  });

  it("hide it in the drawer's open note", () => {
    render(<NotesDrawerEditor note={NOTE} pinned={false} onBack={() => {}} onDelete={() => {}} />);
    expect(expectQuietScrollerAround(screen.getByText("Ask for the key"))).toHaveClass("px-4", "py-3");
  });

  it("hide it in the pop-over's open note and a sticker, and a press beside the text still starts writing", () => {
    render(
      <EditorBody className="h-40 flex-none">
        <p>Ask for the key</p>
      </EditorBody>,
    );
    const scroller = expectQuietScrollerAround(screen.getByText("Ask for the key"));
    expect(scroller.parentElement).toHaveClass("h-40", "flex-none");
    expect(scroller.parentElement).not.toHaveClass("flex-1");
    fireEvent.mouseDown(scroller);
    expect(mocks.focus).toHaveBeenCalledWith({ edge: "end" });
  });
});
