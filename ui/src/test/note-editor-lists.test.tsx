/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteSticker } from "@/components/notes/NoteSticker";
import { NotesDrawerEditor } from "@/components/notes/NotesDrawerEditor";
import { NotesPopoverEditor } from "@/components/notes/NotesPopoverEditor";
import type { NoteEntry, StickerEntry } from "@/contexts/useNotes";

vi.mock("@/contexts/useNotes", () => ({
  useNotes: () => ({
    saveNote: vi.fn(async () => {}),
    deleteIfEmpty: vi.fn(async () => false),
    unpinSticker: vi.fn(),
    moveSticker: vi.fn(),
    resizeSticker: vi.fn(),
    bringStickerToFront: vi.fn(),
  }),
}));

const content = "- Tools\n  - Spades\n";
const note: NoteEntry = { id: "n1", modifiedAt: "2026-01-05T09:00:00Z", size: content.length, content, preview: { first: "- Tools", second: "- Spades" } };
const sticker: StickerEntry = { noteId: "n1", x: 10, y: 10, xPct: 0.1, yPct: 0.1, w: 260, h: 240, z: 1 };

afterEach(cleanup);

// jsdom computes no layout, so these read the markup the rule keys on and the rule itself.
describe("a list in a note", () => {
  it.each([
    ["the popover", <NotesPopoverEditor note={note} pinned={false} onClose={vi.fn()} onTogglePin={vi.fn()} onDelete={vi.fn()} />],
    ["the phone's drawer", <NotesDrawerEditor note={note} pinned={false} onBack={vi.fn()} onDelete={vi.fn()} />],
    ["a sticker", <NoteSticker note={note} sticker={sticker} />],
  ])("is drawn where the rule gives its markers room, in %s", (_where, element) => {
    const { container } = render(element);
    const editor = container.querySelector("[data-slate-editor]")!;
    expect(editor.classList.contains("note-editor")).toBe(true);
    const items = Array.from(editor.children).filter((block) => block.classList.contains("slate-p") && block.firstElementChild?.tagName === "UL");
    expect(items.map((item) => item.textContent)).toEqual(["Tools", "Spades"]);
  });

  it("is indented as prose-sm indents a list", () => {
    const css = readFileSync(path.resolve(__dirname, "../components/notes/note-editor.css"), "utf8");
    const indents: Record<string, string> = {};
    postcss.parse(css).walkDecls("padding-inline-start", (decl) => {
      indents[(decl.parent as postcss.Rule).selector] = decl.value;
    });
    expect(indents).toEqual({ ".note-editor > .slate-p:has(> ul, > ol)": "1.5714286em" });
  });
});
