/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import path from "node:path";
import postcss from "postcss";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FullscreenMdEditor } from "@/components/FullscreenMdEditor";
import { FileTabRichEditor } from "@/components/right-panel/FileTabRichEditor";
import RichTextField from "@/components/ui-cards/components/RichTextField";

// Markdown file editors render through Plate's stock ParagraphPlugin, which draws each paragraph (and each indent-list
// item) as `div.slate-p`. Tailwind Typography's `.prose :where(p)` rule only matches `<p>`, so paragraphs ran together
// in edit mode while saving stayed byte-faithful. The spacing rule is scoped to Markdown file editors (`.md-file-editor`)
// so notes and card fields stay unchanged. jsdom does not compute CSS, so these tests verify both the rendered DOM
// classes/structure the selectors key on and the stylesheet rules themselves.

const SAMPLE_MD = [
  "# Heading one",
  "",
  "## Heading two",
  "",
  "First paragraph.",
  "",
  "Second paragraph.",
  "",
  "- Bullet item",
  "1. Ordered item",
  "- [x] Task item",
  "",
  "> Quoted line",
  "",
  "---",
  "",
  "After rule.",
  "",
  "| Col A | Col B |",
  "| --- | --- |",
  "| Cell text | Other cell |",
  "",
  "Closing paragraph.",
  "",
].join("\n");

const uiSrc = path.resolve(__dirname, "..");

function directSlateParagraphs(editorEl: Element): HTMLElement[] {
  return Array.from(editorEl.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains("slate-p"),
  );
}

function isListItemBlock(block: HTMLElement): boolean {
  return Array.from(block.children).some((child) => child.tagName === "UL" || child.tagName === "OL");
}

afterEach(() => {
  cleanup();
});

describe("Markdown file editor paragraph spacing", () => {
  it("marks FileTabRichEditor with md-file-editor and distinguishes paragraphs, list items, headings, and table cells", () => {
    const { container } = render(
      <FileTabRichEditor value={SAMPLE_MD} onChange={vi.fn()} toolbarEnd={null} />,
    );

    const editorEl = container.querySelector("[data-slate-editor]");
    expect(editorEl).not.toBeNull();
    expect(editorEl!.classList.contains("prose")).toBe(true);
    expect(editorEl!.classList.contains("prose-base")).toBe(true);
    expect(editorEl!.classList.contains("md-file-editor")).toBe(true);

    const blocks = directSlateParagraphs(editorEl!);
    const plainParagraphs = blocks.filter((b) => !isListItemBlock(b));
    const listBlocks = blocks.filter(isListItemBlock);

    expect(plainParagraphs.map((b) => b.textContent)).toContain("First paragraph.");
    expect(plainParagraphs.map((b) => b.textContent)).toContain("Second paragraph.");
    expect(plainParagraphs.map((b) => b.textContent)).toContain("After rule.");
    expect(plainParagraphs.map((b) => b.textContent)).toContain("Closing paragraph.");

    expect(listBlocks.map((b) => b.textContent)).toContain("Bullet item");
    expect(listBlocks.map((b) => b.textContent)).toContain("Ordered item");
    expect(listBlocks.map((b) => b.textContent)).toContain("Task item");

    expect(editorEl!.querySelector("h1")?.textContent).toBe("Heading one");
    expect(editorEl!.querySelector("h2")?.textContent).toBe("Heading two");
    expect(editorEl!.querySelector(":scope > hr")).not.toBeNull();
    expect(editorEl!.querySelector(":scope > blockquote")?.textContent).toContain("Quoted line");

    // Table cell paragraphs sit inside td/th, not as direct children of .md-file-editor, so the rule skips them.
    const cellParagraph = Array.from(editorEl!.querySelectorAll("td .slate-p")).find((el) =>
      el.textContent?.includes("Cell text"),
    );
    expect(cellParagraph).toBeDefined();
    expect(cellParagraph!.parentElement).not.toBe(editorEl);
  });

  it("marks FullscreenMdEditor with md-file-editor and distinguishes paragraphs from list items", () => {
    render(
      <FullscreenMdEditor
        fileName="notes.md"
        value={SAMPLE_MD}
        onChange={vi.fn()}
        onSave={vi.fn()}
        onCancel={vi.fn()}
        saving={false}
        saveError={null}
      />,
    );

    const editorEl = document.body.querySelector("[data-slate-editor]");
    expect(editorEl).not.toBeNull();
    expect(editorEl!.classList.contains("prose")).toBe(true);
    expect(editorEl!.classList.contains("prose-base")).toBe(true);
    expect(editorEl!.classList.contains("md-file-editor")).toBe(true);

    const blocks = directSlateParagraphs(editorEl!);
    const plainParagraphs = blocks.filter((b) => !isListItemBlock(b));
    const listBlocks = blocks.filter(isListItemBlock);

    expect(plainParagraphs.map((b) => b.textContent)).toContain("First paragraph.");
    expect(plainParagraphs.map((b) => b.textContent)).toContain("Second paragraph.");
    expect(listBlocks.map((b) => b.textContent)).toContain("Bullet item");
    expect(listBlocks.map((b) => b.textContent)).toContain("Ordered item");
  });

  it("leaves the card RichTextField unchanged without md-file-editor", () => {
    const { container } = render(
      <RichTextField id="card-body" value={"First paragraph.\n\nSecond paragraph.\n"} onChange={vi.fn()} />,
    );

    const editorEl = container.querySelector("[data-slate-editor]");
    expect(editorEl).not.toBeNull();
    expect(editorEl!.classList.contains("uc-richtext-content")).toBe(true);
    expect(editorEl!.classList.contains("md-file-editor")).toBe(false);
  });

  it("defines prose-base paragraph spacing scoped to .md-file-editor and imported only by the Markdown file editors", () => {
    const cssPath = path.join(uiSrc, "components/markdown/file-editor.css");
    const rawCss = readFileSync(cssPath, "utf8");
    const root = postcss.parse(rawCss, { from: cssPath });

    const parsedRules: { selectors: string[]; decls: Record<string, string> }[] = [];
    root.walkRules((rule) => {
      const decls: Record<string, string> = {};
      rule.walkDecls((decl) => {
        decls[decl.prop] = decl.value;
      });
      parsedRules.push({ selectors: rule.selectors, decls });
    });

    expect(parsedRules.length).toBeGreaterThan(0);

    // Every rule stays strictly scoped under .md-file-editor.
    for (const { selectors } of parsedRules) {
      for (const selector of selectors) {
        expect(selector).toMatch(/^\.md-file-editor\s*>/);
      }
    }

    // Plain paragraphs get prose-base's 1.25em vertical margin while excluding Plate's list-item blocks.
    const paragraphRule = parsedRules.find((r) =>
      r.selectors.includes(".md-file-editor > .slate-p:not(:has(> ul, > ol))"),
    );
    expect(paragraphRule).toBeDefined();
    expect(paragraphRule!.decls["margin-top"]).toBe("1.25em");
    expect(paragraphRule!.decls["margin-bottom"]).toBe("1.25em");

    // First child, post-heading/hr siblings, and last child mirror prose-base's zero-margin resets.
    const topReset = parsedRules.find(
      (r) =>
        r.selectors.includes(".md-file-editor > .slate-p:not(:has(> ul, > ol)):first-child") &&
        r.selectors.includes(".md-file-editor > :is(h2, h3, h4, hr) + .slate-p:not(:has(> ul, > ol))"),
    );
    expect(topReset?.decls["margin-top"]).toBe("0");

    const bottomReset = parsedRules.find((r) =>
      r.selectors.includes(".md-file-editor > .slate-p:not(:has(> ul, > ol)):last-child"),
    );
    expect(bottomReset?.decls["margin-bottom"]).toBe("0");

    // List items are indented as prose-base indents a list, so bullets and numbers are not drawn in the page's margin.
    const listRule = parsedRules.find((r) => r.selectors.includes(".md-file-editor > .slate-p:has(> ul, > ol)"));
    expect(listRule?.decls["padding-inline-start"]).toBe("1.625em");

    // Both Markdown file editors load the stylesheet; card RichTextField and shared plugins do not.
    const fileTabSource = readFileSync(path.join(uiSrc, "components/right-panel/FileTabRichEditor.tsx"), "utf8");
    const fullscreenSource = readFileSync(path.join(uiSrc, "components/FullscreenMdEditor.tsx"), "utf8");
    const cardFieldSource = readFileSync(path.join(uiSrc, "components/ui-cards/components/RichTextField.tsx"), "utf8");
    const pluginsSource = readFileSync(path.join(uiSrc, "components/markdown/plugins.tsx"), "utf8");

    expect(fileTabSource).toContain('import "@/components/markdown/file-editor.css";');
    expect(fullscreenSource).toContain('import "@/components/markdown/file-editor.css";');
    expect(cardFieldSource).not.toContain("file-editor.css");
    expect(pluginsSource).not.toContain("file-editor.css");
  });
});
