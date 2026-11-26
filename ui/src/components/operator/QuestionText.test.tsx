/** @vitest-environment jsdom */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { QuestionContext, QuestionTitle } from "./QuestionText";

// Frank, 26 Nov 2026: "no formatting, links dont work".
describe("a question's card text", () => {
  it("draws the context's paragraphs, list and links, each link in a new tab that cannot reach back", () => {
    const { container } = render(
      <QuestionContext
        testId="ctx"
        text={"**Recommendation:** send it.\n\n- It covers the three asks\n- See https://github.com/1p-dev/arc/pull/1\n\nNo answer: it stays a draft."}
      />,
    );
    const box = container.querySelector('[data-testid="ctx"]') as HTMLElement;
    expect([...box.children].map((el) => el.tagName)).toEqual(["P", "UL", "P"]);
    expect(box.querySelector("strong")?.textContent).toBe("Recommendation:");
    expect([...box.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["It covers the three asks", "See https://github.com/1p-dev/arc/pull/1"]);
    const link = box.querySelector("a") as HTMLAnchorElement;
    expect([link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")]).toEqual(["https://github.com/1p-dev/arc/pull/1", "_blank", "noopener noreferrer"]);
  });

  it("never makes an element from the words: a tag is text, and a refused link is its words", () => {
    const { container } = render(<QuestionContext testId="ctx" text={'<img src=x onerror="alert(1)"> [go](javascript:alert(1))'} />);
    const box = container.querySelector('[data-testid="ctx"]') as HTMLElement;
    expect([box.querySelector("img"), box.querySelector("a")]).toEqual([null, null]);
    expect(box.textContent).toBe('<img src=x onerror="alert(1)"> go');
  });

  it("draws the question as a title: bold and line breaks, a link as its words, and nothing for empty context", () => {
    const { container } = render(
      <p data-testid="q">
        <QuestionTitle text={"**Send** the [draft](https://example.com/d)?\\nOr hold it"} />
      </p>,
    );
    const title = container.querySelector('[data-testid="q"]') as HTMLElement;
    expect([title.querySelector("strong")?.textContent, title.querySelector("a"), title.querySelectorAll("br").length]).toEqual(["Send", null, 1]);
    expect(title.textContent).toBe("Send the draft?Or hold it");
    const empty = render(<QuestionContext testId="none" text="  " />);
    expect(empty.container.querySelector('[data-testid="none"]')).toBeNull();
  });
});
