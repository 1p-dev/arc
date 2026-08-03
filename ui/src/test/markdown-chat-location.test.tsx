/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

afterEach(cleanup);

describe("chat location markers", () => {
  it("replaces compaction citations with inline location icons", () => {
    render(
      <MarkdownText
        text={'- First fact {"fromEntryId":"2bd1dd47","toEntryId":"73ac6c5f"}\n- Second fact { "fromEntryId": "entry-a", "toEntryId": "entry-b" }'}
      />,
    );

    expect(screen.getAllByLabelText("Location in this chat")).toHaveLength(2);
    expect(screen.getByText("First fact")).toBeInTheDocument();
    expect(screen.getByText("Second fact")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("fromEntryId");
    expect(document.body).not.toHaveTextContent("2bd1dd47");
    expect(document.body).not.toHaveTextContent("73ac6c5f");
  });

  it("works when raw HTML rendering is disabled", () => {
    render(
      <MarkdownText
        allowHtml={false}
        text={'Earlier detail {"fromEntryId":"entry-a","toEntryId":"entry-b"}'}
      />,
    );

    expect(screen.getByLabelText("Location in this chat")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("entry-a");
    expect(document.body).not.toHaveTextContent("entry-b");
  });
});
