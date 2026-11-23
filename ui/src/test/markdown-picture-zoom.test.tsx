/** @vitest-environment jsdom */
// A picture in a chat reply opens the shared viewer (D-d8de23b19fd6: every picture, the chat's own included, opens
// full screen in one viewer; operator, 2026-11-23: "i cant zoom them here"). The web chat sets no
// `onImagePreviewOpen`, so its pictures were plain `<img>`s and a click did nothing; only the Sidekick side panel
// set it, and it keeps its own window for them.

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "test-token",
  signedUrl: vi.fn(async (url: string) => `${url}&sig=signed`),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

const WS = "82b15f74-0491-4c60-b2b7-d8593d3bc6f9";
const PICTURE = `![Daedalus](workspace://${WS}/media/generated/daedalus.png)`;

// The viewer is a chunk loaded on the first click; the first test must not pay for compiling it inside its own wait.
beforeAll(() => import("@/components/ui-cards/lightbox-chunk"));

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
  cleanup();
  gateway.signedUrl.mockClear();
});

describe("a picture in a chat reply, in the web chat", () => {
  it("opens the shared viewer on a click, on the signed picture, and Esc closes it with focus back on the picture", async () => {
    render(<MarkdownText text={`Here he is:\n\n${PICTURE}`} />);

    const opener = await screen.findByRole("button", { name: "Open Daedalus" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "Daedalus" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const shown = dialog.querySelector("img");
    const src = new URL(shown?.getAttribute("src") ?? "");
    expect(src.origin + src.pathname).toBe("https://gateway.example.test/__jobs__/workspace-file");
    expect(src.searchParams.get("path")).toBe("media/generated/daedalus.png");
    expect(src.searchParams.get("sig")).toBe("signed");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(opener);
    expect(errors).not.toHaveBeenCalled();
  });

  it("closes with the Close button, and the picture can be opened again", async () => {
    render(<MarkdownText text={PICTURE} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open Daedalus" }));
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Open Daedalus" }));
    expect(await screen.findByRole("dialog", { name: "Daedalus" })).toBeInTheDocument();
  });

  it("names a picture with no alt text 'Open image'", async () => {
    render(<MarkdownText text={`![](workspace://${WS}/media/generated/daedalus.png)`} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open image" }));
    expect(await screen.findByRole("dialog", { name: "Picture" })).toBeInTheDocument();
  });

  it("leaves a picture inside a link to the link: no button in it, the link still goes where it went", async () => {
    render(<MarkdownText text={`[${PICTURE}](https://example.com/report)`} />);

    const link = await screen.findByRole("link");
    expect(link).toHaveAttribute("href", "https://example.com/report");
    expect(link.querySelector("img")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Open Daedalus" })).toBeNull();
    expect(link.closest("button")).toBeNull();
    fireEvent.click(link.querySelector("img") as HTMLElement);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it("shows no viewer for a picture that failed to load", async () => {
    // A path of its own: the signed address of a picture signed before is kept, and would not fail again.
    gateway.signedUrl.mockRejectedValueOnce(new Error("no device token"));
    render(<MarkdownText text={`![Unsigned](workspace://${WS}/media/generated/never-signed.png)`} />);

    await waitFor(() => expect(screen.getByText("Image failed to load.")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Open Unsigned" })).toBeNull();
  });
});

describe("a picture in a chat reply, in the Sidekick side panel", () => {
  it("calls the panel's own handler with the signed address and the name, and opens no viewer of the page's", async () => {
    const onImagePreviewOpen = vi.fn();
    render(
      <MessageCallbacksContext.Provider value={{ onImagePreviewOpen }}>
        <MarkdownText text={PICTURE} />
      </MessageCallbacksContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Open Daedalus" }));

    expect(onImagePreviewOpen).toHaveBeenCalledTimes(1);
    const [target] = onImagePreviewOpen.mock.calls[0];
    expect(target.fileName).toBe("Daedalus");
    expect(new URL(target.url).searchParams.get("path")).toBe("media/generated/daedalus.png");
    expect(new URL(target.url).searchParams.get("sig")).toBe("signed");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
});
