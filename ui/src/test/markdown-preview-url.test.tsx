/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

afterEach(cleanup);

const URL_UNDER_TEST = "https://example.com/page";
const link = `[Open it](preview-url://${encodeURIComponent(URL_UNDER_TEST)}?mode=wide&cacheBust=1)`;

describe("preview-url:// links in chat (#645)", () => {
  it("renders a button and opens the preview when raw HTML is disabled", () => {
    const onPreviewUrlOpen = vi.fn();
    render(<MarkdownText text={link} allowHtml={false} onPreviewUrlOpen={onPreviewUrlOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(onPreviewUrlOpen).toHaveBeenCalledWith({
      url: URL_UNDER_TEST,
      mode: "wide",
      workspaceId: undefined,
      cacheBust: true,
    });
  });

  it("renders a button and opens the preview when raw HTML is enabled", () => {
    // The agent's own replies render with allowHtml, which runs the sanitiser.
    // A protocol missing from its allowlist has its href stripped, and the link
    // then falls through to plain text with nothing to click.
    const onPreviewUrlOpen = vi.fn();
    render(<MarkdownText text={link} onPreviewUrlOpen={onPreviewUrlOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(onPreviewUrlOpen).toHaveBeenCalledWith({
      url: URL_UNDER_TEST,
      mode: "wide",
      workspaceId: undefined,
      cacheBust: true,
    });
  });

  it("still refuses a preview-url link that does not carry an http(s) target", () => {
    const onPreviewUrlOpen = vi.fn();
    render(
      <MarkdownText
        text={`[Sneaky](preview-url://${encodeURIComponent("javascript:alert(1)")})`}
        onPreviewUrlOpen={onPreviewUrlOpen}
      />,
    );
    expect(screen.queryByRole("button", { name: "Sneaky" })).not.toBeInTheDocument();
    expect(onPreviewUrlOpen).not.toHaveBeenCalled();
  });
});
