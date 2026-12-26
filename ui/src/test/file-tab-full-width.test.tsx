/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { FileTabEditor } from "@/components/right-panel/FileTabEditor";
import { FileTabRichEditor } from "@/components/right-panel/FileTabRichEditor";
import FileViewer from "@/components/workspace/FileViewer";
import LineHighlightView from "@/components/workspace/LineHighlightView";
import { FILE_PAGE_MARGIN } from "@/components/workspace/file-page-margin";

// A file open in a tab or full screen takes the width it is given, less a small margin that every Markdown view shares.
// jsdom has no layout, so each case walks from the file's text up to the page and reads the classes on the way.

const PLAN = "# Garden plan\n\n| Bed | Plant | Sow | Harvest |\n| --- | --- | --- | --- |\n| North | Beans | April | July |\n";

/** Every class from `el` up to the page. */
function classesAround(el: Element): string[] {
  const names: string[] = [];
  for (let at: Element | null = el; at && at !== document.body; at = at.parentElement) names.push(...at.classList);
  return names;
}

function expectFullWidth(el: Element) {
  const limits = classesAround(el).filter((name) => /^max-w-/.test(name) && !["max-w-none", "max-w-full"].includes(name));
  expect(limits).toEqual([]);
}

afterEach(cleanup);

describe("a file takes the width of its tab", () => {
  it("in the Markdown preview", () => {
    render(<FileViewer content={PLAN} mimeType="text/markdown" fileName="plan.md" className="h-full" wideMode />);
    const table = screen.getByRole("table");
    expectFullWidth(table);
    expect(classesAround(table)).toContain(FILE_PAGE_MARGIN);
  });

  it("in the rich Markdown editor", () => {
    const { container } = render(<FileTabRichEditor value={PLAN} onChange={vi.fn()} toolbarEnd={null} />);
    const editor = container.querySelector("[data-slate-editor]")!;
    expectFullWidth(editor);
    expect(classesAround(editor)).toContain(FILE_PAGE_MARGIN);
  });

  it("in the raw Markdown editor", () => {
    render(
      <FileTabEditor
        value={PLAN}
        onChange={vi.fn()}
        fileName="plan.md"
        mimeType="text/markdown"
        editorMode="markdown"
        onEditorModeChange={vi.fn()}
      />,
    );
    const field = screen.getByRole("textbox", { name: "Edit plan.md" });
    expectFullWidth(field);
    expect(classesAround(field)).toContain(FILE_PAGE_MARGIN);
  });

  it("in the plain text view", () => {
    render(<FileViewer content="one line of notes" mimeType="text/plain" fileName="notes.txt" className="h-full" wideMode />);
    const text = screen.getByText("one line of notes");
    expectFullWidth(text);
    // A centred flex row would shrink the text to its longest line.
    expect(classesAround(text)).not.toContain("justify-center");
  });

  it("in the view with highlighted lines", () => {
    Element.prototype.scrollIntoView = vi.fn();
    render(<LineHighlightView content={"one\ntwo"} start={2} onDismiss={vi.fn()} />);
    expectFullWidth(screen.getByText("two"));
  });

  it("and says one line or several", () => {
    Element.prototype.scrollIntoView = vi.fn();
    const { rerender } = render(<LineHighlightView content={"one\ntwo\nthree"} start={2} onDismiss={vi.fn()} />);
    expect(screen.getByText("Line 2 highlighted")).toBeTruthy();
    rerender(<LineHighlightView content={"one\ntwo\nthree"} start={2} end={3} onDismiss={vi.fn()} />);
    expect(screen.getByText("Lines 2–3 highlighted")).toBeTruthy();
  });

  it("with a highlighted line's number and text on one row, however long the line is", () => {
    Element.prototype.scrollIntoView = vi.fn();
    const long = "word ".repeat(200).trim();
    render(<LineHighlightView content={`one\n${long}`} start={2} onDismiss={vi.fn()} />);
    const row = screen.getByText(long).parentElement!;
    expect(row.firstElementChild?.textContent).toBe("2");
    expect(row.classList.contains("whitespace-pre")).toBe(true);
  });
});

describe("a Markdown file takes the width of the window in full screen", () => {
  it("in the rich editor and in raw Markdown", () => {
    render(
      <FullscreenMdEditor fileName="plan.md" value={PLAN} onChange={vi.fn()} onSave={vi.fn()} onCancel={vi.fn()} saving={false} saveError={null} />,
    );
    expectFullWidth(document.body.querySelector("[data-slate-editor]")!);
    fireEvent.click(screen.getByTitle("Raw markdown"));
    expectFullWidth(screen.getByPlaceholderText("Write markdown..."));
  });
});
