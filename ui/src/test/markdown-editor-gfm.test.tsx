/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { createPlateEditor, type PlateEditor } from "platejs/react";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { MARKDOWN_EDITOR_PLUGINS, MarkdownAssetsContext } from "@/components/markdown/plugins";
import { firstValue, rememberNote, savedText } from "@/components/markdown/editor-io";

// The rich Markdown editor (the file tab's visual mode, the notes) shows what
// the file holds and saves it back without loss (operator, 2026-10-13: "the
// main view doesn't seem to show tables").

/** The text through the editor and out again, by the path a save takes (#83). */
function roundTrip(markdown: string) {
  const editor = createPlateEditor({
    plugins: MARKDOWN_EDITOR_PLUGINS,
    shouldNormalizeEditor: true,
    value: (created) => firstValue(created as PlateEditor, markdown) as never,
  }) as PlateEditor;
  const value = editor.children;
  return { value, out: savedText(editor, rememberNote(editor, markdown)) };
}

describe("the rich Markdown editor", () => {
  it("shows a table as a table and saves it back as one", () => {
    const md = "| Name | Size |\n| --- | --- |\n| a.md | 10 |\n| b.md | 20 |\n";
    const { value, out } = roundTrip(md);
    expect(value.map((n) => n.type)).toContain("table");
    expect(out).toMatch(/\|\s*Name\s*\|\s*Size\s*\|/);
    expect(out).toMatch(/\|\s*a\.md\s*\|\s*10\s*\|/);
    expect(out).toMatch(/\|\s*-+\s*\|\s*-+\s*\|/);
  });

  it("keeps task lists, strikethrough and links", () => {
    const md = "- [ ] todo\n- [x] done\n\n~~gone~~ and [a link](https://example.com)\n";
    const { out } = roundTrip(md);
    expect(out).toContain("[ ] todo");
    expect(out).toContain("[x] done");
    expect(out).toContain("~~gone~~");
    expect(out).toContain("[a link](https://example.com)");
  });

  it("keeps an image as written, with and without a title", () => {
    const { out } = roundTrip("Before\n\n![chart](images/chart.png)\n\nAfter\n");
    expect(out).toBe("Before\n\n![chart](images/chart.png)\n\nAfter\n");
    expect(roundTrip('![a](https://example.com/a.png "Shown on hover")\n').out).toBe('![a](https://example.com/a.png "Shown on hover")\n');
  });

  it("draws a workspace picture from the file's folder when it knows it, and names it when it does not", async () => {
    const md = "![chart](img/chart.png)\n";
    const resolveAssetUrl = async (path: string) => `https://player-one.test/f?path=${path}`;
    const { unmount } = render(
      <MarkdownAssetsContext.Provider value={{ baseDir: "reports", resolveAssetUrl }}>
        <MarkdownEditor value={md} />
      </MarkdownAssetsContext.Provider>,
    );
    await waitFor(() => expect(screen.getByRole("img", { name: "chart" }).getAttribute("src")).toBe("https://player-one.test/f?path=reports/img/chart.png"));
    unmount();
    render(<MarkdownEditor value={md} />);
    expect(screen.getByText("Image: chart")).toBeTruthy();
  });
});
