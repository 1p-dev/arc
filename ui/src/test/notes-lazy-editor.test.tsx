import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotesPopover } from "@/components/notes/NotesPopover";
import { StickyLayer } from "@/components/notes/StickyLayer";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { NoteEntry, StickerEntry } from "@/contexts/useNotes";

/**
 * The notes surfaces load their rich editor lazily (#845): while the chunk
 * arrives each shows its frame as a placeholder, and opening the popover
 * starts the download before a note is chosen. The lazy components here never
 * resolve, so the placeholder is what renders.
 */

const mocks = vi.hoisted(() => ({
  notes: {} as Record<string, unknown>,
  preloadPopover: vi.fn(),
}));

vi.mock("@/contexts/useNotes", () => ({
  NOTES_STICKER_LIMIT: 5,
  useNotes: () => mocks.notes,
}));
vi.mock("@/components/notes/useStickerCapable", () => ({ useStickerCapable: () => true }));
vi.mock("@/components/notes/editor-chunks", async () => {
  const { lazy } = await import("react");
  const pending = () => lazy(() => new Promise<never>(() => {}));
  return {
    LazyNoteSticker: pending(),
    LazyNotesPopoverEditor: pending(),
    LazyNotesDrawerEditor: pending(),
    preloadNotesPopoverEditor: mocks.preloadPopover,
    preloadNotesDrawerEditor: vi.fn(),
  };
});

const note: NoteEntry = {
  id: "n1",
  modifiedAt: "2026-09-25T06:00:00Z",
  size: 5,
  content: "hello",
  preview: { first: "hello", second: "" },
};
const sticker: StickerEntry = { noteId: "n1", x: 120, y: 80, xPct: 0.1, yPct: 0.1, w: 260, h: 240, z: 4 };

beforeEach(() => {
  mocks.preloadPopover.mockReset();
  mocks.notes = {
    ready: true,
    notes: [note],
    openStickers: [sticker],
    applyViewport: vi.fn(),
    createNote: vi.fn(async () => "n1"),
    deleteNote: vi.fn(),
    undoDelete: vi.fn(),
    isPinned: () => false,
    pinSticker: vi.fn(() => true),
    unpinSticker: vi.fn(),
  };
});

describe("the notes' lazy editor", () => {
  it("stands a sticker's frame in its place and size while the editor loads", () => {
    render(<StickyLayer />);
    const placeholder = screen.getByRole("status", { name: "Loading note" });
    expect(placeholder.style.position).toBe("fixed");
    expect(placeholder.style.left).toBe("120px");
    expect(placeholder.style.top).toBe("80px");
    expect(placeholder.style.width).toBe("260px");
    expect(placeholder.style.height).toBe("240px");
    expect(placeholder.style.zIndex).toBe("34");
    expect(placeholder.className).toContain("bg-yellow-50");
  });

  it("starts the popover editor's download on opening, and holds its frame once a note is chosen", async () => {
    render(
      <TooltipProvider>
        <NotesPopover trigger={<button type="button">Notes</button>} />
      </TooltipProvider>,
    );
    expect(mocks.preloadPopover).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Notes" }));
    expect(mocks.preloadPopover).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByText("hello"));
    expect(await screen.findByRole("status", { name: "Loading note" })).toBeInTheDocument();
  });
});
