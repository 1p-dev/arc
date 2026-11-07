/** @vitest-environment jsdom */
// Pictures in a card's Markdown field (operator, 2026-11-07): a quoted email can carry a tracking picture, which loaded
// the moment the card drew. In a card's field (`remote: false`, chat/UiCardEntry.tsx) a web or `data:` picture never
// becomes an <img>: it shows as a chip naming it; a workspace picture shows from the card's workspace by a signed link.
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { MarkdownEditorContent, MarkdownEditorRoot } from "@/components/MarkdownEditor";
import { MarkdownAssetsContext } from "@/components/markdown/assets-context";

vi.spyOn(console, "error").mockImplementation(() => undefined);

const TRACKER = "https://tracker.example/open.gif?id=frank";
const DATA_PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";

describe("a picture in a card's Markdown field", () => {
  it("never loads one from the web or a data: one, and shows a workspace one by its signed link", async () => {
    const resolveAssetUrl = vi.fn(async (path: string) => `https://runtime.example/__jobs__/workspace-file?path=${path}&sig=1`);
    const body = `Hi Frank\n\n![pixel](${TRACKER})\n\n![dot](${DATA_PIXEL})\n\n![chart](media/generated/chart.png)\n`;
    const { container } = render(
      <MarkdownAssetsContext.Provider value={{ baseDir: "", remote: false, resolveAssetUrl }}>
        <MarkdownEditorRoot value={body} readOnly autoFocus={false}>
          <MarkdownEditorContent />
        </MarkdownEditorRoot>
      </MarkdownAssetsContext.Provider>,
    );
    await waitFor(() => expect(container.querySelector('img[alt="chart"]')).not.toBeNull());
    const sources = [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(sources).toEqual(["https://runtime.example/__jobs__/workspace-file?path=media/generated/chart.png&sig=1"]);
    expect(resolveAssetUrl).toHaveBeenCalledWith("media/generated/chart.png");
    expect(screen.getByText(/Image: pixel/)).toBeInTheDocument();
    expect(screen.getByText(/Image: dot/)).toBeInTheDocument();
  });
});
