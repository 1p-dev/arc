/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

afterEach(cleanup);

describe("markdown copy tooltips", () => {
  it("keeps tooltip labels out of normal text selections", () => {
    render(
      <MarkdownText
        text={"Before `inline code` after\n\n```text\nblock code\n```"}
      />,
    );

    const tooltips = screen.getAllByRole("tooltip");
    expect(tooltips).toHaveLength(2);
    for (const tooltip of tooltips) {
      expect(tooltip).toHaveClass("select-none");
    }
  });
});
