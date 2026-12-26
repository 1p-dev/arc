/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import FileViewer from "@/components/workspace/FileViewer";

const NESTED = "- Tools\n  - Spades\n    - Ask first\n- Seeds\n  1. Clover\n  2. Borage\n";
const TASKS = "- [x] Ask for the key\n- [ ] Measure the fence\n  - [ ] Bring string\n- No box here\n";

/** The list element drawn around an item's text. */
const listOf = (text: string) => screen.getByText(text).closest<HTMLElement>("ul, ol")!;
const boxes = () => screen.getAllByRole<HTMLInputElement>("checkbox", { name: "Done" });

afterEach(cleanup);

describe("lists in the rich Markdown editor", () => {
  it("sets each level of a nested list further in than the one above it", () => {
    render(<MarkdownEditor value={NESTED} readOnly={false} />);
    const indents = ["Tools", "Spades", "Ask first", "Seeds", "Clover", "Borage"].map((text) => Number.parseFloat(listOf(text).style.marginInlineStart));
    expect(indents).toEqual([0, 2, 4, 0, 2, 2]);
    expect(listOf("Borage").tagName).toBe("OL");
    expect(listOf("Borage").getAttribute("start")).toBe("2");
  });

  it("draws a checkbox item with its box, ticked as the file says, and never a number", () => {
    render(<MarkdownEditor value={TASKS} readOnly={false} />);
    expect(boxes().map((box) => box.checked)).toEqual([true, false, false]);
    for (const text of ["Ask for the key", "Measure the fence", "Bring string", "No box here"]) expect(listOf(text).tagName).toBe("UL");
    expect(listOf("No box here").querySelector("input")).toBeNull();
  });

  it("draws no bullet before a box, and keeps the bullet of an item without one", () => {
    render(<MarkdownEditor value={TASKS} readOnly={false} />);
    const bullets = ["Ask for the key", "Measure the fence", "Bring string", "No box here"].map((text) => listOf(text).style.listStyleType);
    expect(bullets).toEqual(["none", "none", "none", "disc"]);
  });

  it("draws no bullet before a box in the preview either", () => {
    render(<FileViewer content={TASKS} mimeType="text/markdown" fileName="plan.md" />);
    // jsdom has no stylesheet for the class, so this reads what the rule keys on: only items with a box carry the name.
    const item = (text: string) => screen.getByText(text, { exact: false, selector: "li" });
    expect(item("Ask for the key").closest(".prose")!.classList.contains("[&_.task-list-item]:list-none")).toBe(true);
    expect(item("Ask for the key").classList.contains("task-list-item")).toBe(true);
    expect(item("No box here").classList.contains("task-list-item")).toBe(false);
  });

  it.each([
    { what: "a tick", text: TASKS, box: 1, from: "[ ] Measure", to: "[x] Measure" },
    { what: "a tick on a nested item", text: TASKS, box: 2, from: "[ ] Bring", to: "[x] Bring" },
    { what: "a tick taken away", text: TASKS, box: 0, from: "[x] Ask", to: "[ ] Ask" },
    { what: "a tick above a numbered list", text: "- [ ] Dig\n  1. Clover\n  2. Borage\n- [x] Water\n- No box here\n", box: 0, from: "[ ] Dig", to: "[x] Dig" },
    { what: "a tick inside a numbered list", text: "1. Bed\n   - [ ] Weed\n   - No box here\n2. Path\n", box: 0, from: "[ ] Weed", to: "[x] Weed" },
    { what: "a tick between other text", text: "__Beds__ and   paths\n\n- [ ] Dig\n- No box here\n\nAfter   this\n", box: 0, from: "[ ] Dig", to: "[x] Dig" },
  ])("saves $what, and leaves every other line as it was", async ({ text, box, from, to }) => {
    const onChange = vi.fn();
    render(<MarkdownEditor value={text} readOnly={false} onChange={onChange} />);
    const ticked = boxes().map((each) => each.checked);
    // The editor reports a change just after the click, not during it, so the click is waited out before looking.
    await act(async () => {
      fireEvent.click(boxes()[box]);
    });
    expect(onChange.mock.calls).toEqual([[text.replace(from, to)]]);
    expect(boxes().map((each) => each.checked)).toEqual(ticked.map((was, index) => (index === box ? !was : was)));
  });

  it("cannot be ticked where the text is only read", () => {
    render(<MarkdownEditor value={TASKS} />);
    expect(boxes().every((box) => box.disabled)).toBe(true);
  });
});
