import { describe, expect, it } from "vitest";
import { questionBlocks, questionInline, questionPlain } from "./question-text";

// Frank, 26 Nov 2026: "no formatting, links dont work".
describe("a question's context, read for its card", () => {
  it("splits paragraphs on a blank line and keeps a single line break, a written \\n included", () => {
    expect(questionBlocks("First line\nsecond line\n\nNew paragraph")).toEqual([
      { t: "p", children: [{ t: "text", text: "First line" }, { t: "br" }, { t: "text", text: "second line" }] },
      { t: "p", children: [{ t: "text", text: "New paragraph" }] },
    ]);
    // An LLM's JSON-escaped string carries the two characters, not the line break.
    expect(questionBlocks("One\\nTwo\\n\\nThree")).toEqual(questionBlocks("One\nTwo\n\nThree"));
  });

  it("reads bold, italic and code, and nothing inside code", () => {
    expect(questionBlocks("**Send it** now, *or* hold `**not bold**`")).toEqual([
      {
        t: "p",
        children: [
          { t: "strong", children: [{ t: "text", text: "Send it" }] },
          { t: "text", text: " now, " },
          { t: "em", children: [{ t: "text", text: "or" }] },
          { t: "text", text: " hold " },
          { t: "code", text: "**not bold**" },
        ],
      },
    ]);
    // Not marks: a lone star, snake_case words, a multiplication.
    expect(questionPlain("2 * 3 = 6 and snake_case_name stays")).toBe("2 * 3 = 6 and snake_case_name stays");
  });

  it("reads short lists, bullets and numbers, and a heading as a bold line", () => {
    expect(questionBlocks("# Options\n- Send it\n- Hold it\n1. First\n2) Second")).toEqual([
      { t: "p", children: [{ t: "strong", children: [{ t: "text", text: "Options" }] }] },
      { t: "ul", items: [[{ t: "text", text: "Send it" }], [{ t: "text", text: "Hold it" }]] },
      { t: "ol", start: 1, items: [[{ t: "text", text: "First" }], [{ t: "text", text: "Second" }]] },
    ]);
  });

  it("makes a link of a written one and of a bare https address, when the cards' allow-list passes it", () => {
    expect(questionBlocks("See [the PR](https://github.com/1p-dev/arc/pull/1) or https://github.com/1p-dev/arc/pull/2.")).toEqual([
      {
        t: "p",
        children: [
          { t: "text", text: "See " },
          { t: "link", href: "https://github.com/1p-dev/arc/pull/1", children: [{ t: "text", text: "the PR" }] },
          { t: "text", text: " or " },
          { t: "link", href: "https://github.com/1p-dev/arc/pull/2", children: [{ t: "text", text: "https://github.com/1p-dev/arc/pull/2" }] },
          { t: "text", text: "." },
        ],
      },
    ]);
    // A bare address in brackets ends before the closing bracket it did not open.
    const bracketed = questionBlocks("(see https://example.com/a)")[0];
    expect(bracketed).toEqual({ t: "p", children: [{ t: "text", text: "(see " }, { t: "link", href: "https://example.com/a", children: [{ t: "text", text: "https://example.com/a" }] }, { t: "text", text: ")" }] });
    expect(questionBlocks("Mail [me](mailto:frank@example.com)")[0]).toEqual({
      t: "p",
      children: [{ t: "text", text: "Mail " }, { t: "link", href: "mailto:frank@example.com", children: [{ t: "text", text: "me" }] }],
    });
    expect(
      questionBlocks(
        "Read [coding-setup.md](workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/coding-setup.md) or workspace://ws-1/skills/SKILL.md and [the chat](/chat/agent/main/main).",
      )[0],
    ).toEqual({
      t: "p",
      children: [
        { t: "text", text: "Read " },
        {
          t: "link",
          href: "workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/coding-setup.md",
          children: [{ t: "text", text: "coding-setup.md" }],
        },
        { t: "text", text: " or " },
        { t: "link", href: "workspace://ws-1/skills/SKILL.md", children: [{ t: "text", text: "workspace://ws-1/skills/SKILL.md" }] },
        { t: "text", text: " and " },
        { t: "link", href: "/chat/agent/main/main", children: [{ t: "text", text: "the chat" }] },
        { t: "text", text: "." },
      ],
    });
  });

  it("keeps a link the allow-list refuses as its words, and never makes HTML", () => {
    expect(
      questionBlocks(
        "[click](javascript:alert(1)) and [data](data:text/html,x) and [escape](workspace://ws-1/../secret.md) and http://plain.example.com",
      ),
    ).toEqual([
      { t: "p", children: [{ t: "text", text: "click and data and escape and http://plain.example.com" }] },
    ]);
    // A tag is text: the tree holds only strings, and a surface draws it with text nodes.
    expect(questionPlain('<img src=x onerror="alert(1)"> <b>bold</b>')).toBe('<img src=x onerror="alert(1)"> <b>bold</b>');
  });
});

describe("a question, read as a title", () => {
  it("takes bold, italic, code and line breaks, and keeps a link as its words", () => {
    expect(questionInline("**Send** the [draft](https://example.com/d)?\nOr https://example.com/x")).toEqual([
      { t: "strong", children: [{ t: "text", text: "Send" }] },
      { t: "text", text: " the draft?" },
      { t: "br" },
      { t: "text", text: "Or https://example.com/x" },
    ]);
  });

  it("gives the plain words for a one-line place", () => {
    expect(questionPlain("**Send it**, the *draft*?\\nYes")).toBe("Send it, the draft? Yes");
    expect([questionPlain(""), questionPlain(undefined), questionBlocks("   ")]).toEqual(["", "", []]);
  });
});
