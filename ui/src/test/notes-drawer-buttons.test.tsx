/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotesDrawer } from "@/components/notes/NotesDrawer";

const note = { id: "n1", modifiedAt: "2026-01-05T09:00:00Z", size: 5, content: "Seeds", preview: { first: "Seeds", second: "" } };

vi.mock("@/contexts/useNotes", () => ({
  NOTES_STICKER_LIMIT: 5,
  useNotes: () => ({ notes: [note], isPinned: () => false, saveNote: vi.fn(async () => {}), deleteIfEmpty: vi.fn(async () => false) }),
}));
vi.mock("@/components/notes/useStickerCapable", () => ({ useStickerCapable: () => false }));

afterEach(cleanup);

// jsdom has no layout, so this reads the classes that give each button its place: the cross 44px wide, 4px from the
// drawer's edge, and the header ending 48px from it.
describe("an open note in the phone's drawer", () => {
  it("keeps More clear of the drawer's cross, both the size of a finger", async () => {
    render(<NotesDrawer open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByText("Seeds"));
    const more = await screen.findByTitle("More", undefined, { timeout: 5000 });
    expect([...more.classList]).toEqual(expect.arrayContaining(["h-11", "w-11"]));
    expect(more.parentElement!.classList.contains("pr-12")).toBe(true);

    const drawer = screen.getByRole("dialog");
    expect(screen.getByRole("button", { name: "Close" }).parentElement).toBe(drawer);
    expect([...drawer.classList]).toEqual(expect.arrayContaining(["[&>button]:right-1", "[&>button]:h-11", "[&>button]:w-11"]));
  });

  // SheetContent is a flex column whose last child on a phone is the home indicator's room (`[data-sheet-foot]`).
  // With `h-full`, the editor claims 100% of the sheet and pushes that foot off the bottom, so a long note's last
  // lines scroll into the home indicator; `flex-1 min-h-0` shares the column with the foot.
  it("yields the sheet's height to the home-indicator foot instead of claiming h-full", async () => {
    render(<NotesDrawer open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByText("Seeds"));
    const more = await screen.findByTitle("More", undefined, { timeout: 5000 });
    const editorRoot = more.parentElement!.parentElement!;
    expect([...editorRoot.classList]).toEqual(expect.arrayContaining(["flex", "flex-col", "flex-1", "min-h-0"]));
    expect(editorRoot.classList.contains("h-full")).toBe(false);
  });
});
