/** @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { OperatorText } from "@/components/assistant-ui/thread/smart-text";

afterEach(cleanup);

const HTML_INPUT = '<strong>Important</strong><img src="https://example.test/tracker.png">';

describe("user message HTML encoding", () => {
  it("displays operator HTML as literal text instead of live elements", () => {
    const { container } = render(<OperatorText text={HTML_INPUT} />);

    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(HTML_INPUT);
  });

  it("re-renders the same text when its HTML trust mode changes", () => {
    const { container, rerender } = render(<MarkdownText text={HTML_INPUT} />);
    expect(container.querySelector("strong")).not.toBeNull();

    rerender(<MarkdownText text={HTML_INPUT} allowHtml={false} />);

    expect(container.querySelector("strong")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(HTML_INPUT);
  });
});
