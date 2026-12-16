/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

afterEach(cleanup);

function reply(text: string) {
  render(
    <MemoryRouter initialEntries={["/chat/agent/main/main"]}>
      <MarkdownText text={text} />
    </MemoryRouter>,
  );
}

/** The link element around the words, if any. */
function linkOf(words: string): HTMLAnchorElement | null {
  return screen.getByText(words).closest("a");
}

describe("chat reply links to a page path", () => {
  // Raw HTML in a reply keeps its href through the sanitiser; a path the browser reads as another site must not
  // become an in-app link.
  for (const [words, href] of [
    ["backslash host", "/\\evil.example/x"],
    ["tab host", "/&#9;/evil.example/x"],
    ["dot segments host", "/x/..//evil.example/x"],
    ["dot host", "/.//evil.example/x"],
  ] as const) {
    it(`keeps the words of ${JSON.stringify(href)} as plain text, with no link`, () => {
      reply(`Before <a href="${href}">${words}</a> after.`);
      expect(linkOf(words)).toBeNull();
      expect(document.body).toHaveTextContent(`Before ${words} after.`);
    });
  }

  it("still links an in-app path in the app, and an outside link in a new tab", () => {
    reply('See <a href="/jobs/j1?tab=runs">the job</a>, [the docs](https://example.com/docs) and [memories](/manage/memories).');
    const job = linkOf("the job");
    expect(job?.getAttribute("href")).toBe("/jobs/j1?tab=runs");
    expect(job?.getAttribute("target")).toBeNull();
    expect(linkOf("memories")?.getAttribute("href")).toBe("/manage/memories");
    const docs = linkOf("the docs");
    expect(docs?.getAttribute("href")).toBe("https://example.com/docs");
    expect(docs?.getAttribute("target")).toBe("_blank");
  });

  it("leaves a protocol-relative link an outside link in a new tab, as before", () => {
    reply('<a href="//example.com/x">elsewhere</a>');
    expect(linkOf("elsewhere")?.getAttribute("target")).toBe("_blank");
  });
});
