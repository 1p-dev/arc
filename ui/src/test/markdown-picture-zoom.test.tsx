/** @vitest-environment jsdom */
// A picture in a chat reply opens the shared viewer (D-d8de23b19fd6: every picture, the chat's own included, opens
// full screen in one viewer; operator, 2026-11-23: "i cant zoom them here"). The web chat sets no
// `onImagePreviewOpen`, so its pictures were plain `<img>`s and a click did nothing; only the Sidekick side panel
// set it, and it keeps its own window for them.
//
// Review of #184 (all reproduced in Chrome): the viewer closed on the next streamed token (the `img` override was a
// new component type on every render), the button's `not-prose` dropped the picture's prose margins so every reply
// picture moved 28 px, and inside a modal dialog the viewer got no clicks and a click on it dismissed the dialog.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import ModelNewsDialog from "@/components/ModelNewsDialog";

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "test-token",
  signedUrl: vi.fn(async (url: string) => `${url}&sig=signed`),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

// The news dialog's footer button reads the site assistant; the picture is what is under test.
vi.mock("@/components/settings/UpdateRoutingButton", () => ({
  UpdateRoutingButton: () => <button type="button">Update routing</button>,
}));

/**
 * Generous waits: the first open loads a chunk, and a runner under load must not turn that into a timeout. The
 * `beforeAll` below compiles it before the first test; these are the second line.
 */
const OPEN = { timeout: 10_000 };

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

    const opener = await screen.findByRole("button", { name: "Open Daedalus" }, OPEN);
    opener.focus();
    fireEvent.click(opener);

    const dialog = await screen.findByRole("dialog", { name: "Daedalus" }, OPEN);
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const shown = dialog.querySelector("img");
    const src = new URL(shown?.getAttribute("src") ?? "");
    expect(src.origin + src.pathname).toBe("https://gateway.example.test/__jobs__/workspace-file");
    expect(src.searchParams.get("path")).toBe("media/generated/daedalus.png");
    expect(src.searchParams.get("sig")).toBe("signed");
    expect(screen.getByRole("button", { name: "Zoom in" })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), OPEN);
    expect(document.activeElement).toBe(opener);
    expect(errors).not.toHaveBeenCalled();
  });

  it("closes with the Close button, and the picture can be opened again", async () => {
    render(<MarkdownText text={PICTURE} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open Daedalus" }, OPEN));
    fireEvent.click(await screen.findByRole("button", { name: "Close" }, OPEN));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), OPEN);

    fireEvent.click(screen.getByRole("button", { name: "Open Daedalus" }));
    expect(await screen.findByRole("dialog", { name: "Daedalus" }, OPEN)).toBeInTheDocument();
  });

  it("names a picture with no alt text 'Open image'", async () => {
    render(<MarkdownText text={`![](workspace://${WS}/media/generated/daedalus.png)`} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open image" }, OPEN));
    expect(await screen.findByRole("dialog", { name: "Picture" }, OPEN)).toBeInTheDocument();
  });

  it("omits a native title tooltip when the picture has no title, while keeping its accessible name", async () => {
    render(<MarkdownText text={PICTURE} />);

    const picture = await screen.findByRole("button", { name: "Open Daedalus" }, OPEN);
    expect(picture).toHaveAttribute("aria-label", "Open Daedalus");
    expect(picture).not.toHaveAttribute("title");
  });

  it("preserves an explicit markdown title when the author provided one", async () => {
    render(<MarkdownText text={`![Daedalus](workspace://${WS}/media/generated/daedalus.png "Daedalus portrait")`} />);

    const picture = await screen.findByRole("button", { name: "Open Daedalus" }, OPEN);
    expect(picture).toHaveAttribute("aria-label", "Open Daedalus");
    expect(picture).toHaveAttribute("title", "Daedalus portrait");
  });

  it("leaves a picture inside a link to the link: no button in it, the link still goes where it went", async () => {
    render(<MarkdownText text={`[${PICTURE}](https://example.com/report)`} />);

    const link = await screen.findByRole("link", undefined, OPEN);
    expect(link).toHaveAttribute("href", "https://example.com/report");
    expect(link.querySelector("img")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Open Daedalus" })).toBeNull();
    expect(link.closest("button")).toBeNull();
    fireEvent.click(link.querySelector("img") as HTMLElement);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it("opens a very tall chat picture filled to width in the scroll stage, with Fit to screen as an option", async () => {
    const savedW = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalWidth");
    const savedH = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "naturalHeight");
    const savedC = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "complete");
    Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 1920 });
    Object.defineProperty(HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 5204 });
    Object.defineProperty(HTMLImageElement.prototype, "complete", { configurable: true, get: () => true });
    try {
      render(<MarkdownText text={`![Long mockup](workspace://${WS}/media/generated/mockup.png)`} />);
      fireEvent.click(await screen.findByRole("button", { name: "Open Long mockup" }, OPEN));

      const dialog = await screen.findByRole("dialog", { name: "Long mockup" }, OPEN);
      await waitFor(() => expect(dialog).toHaveAttribute("data-layout", "scroll"), OPEN);
      const fig = dialog.querySelector<HTMLElement>(".uc-lightbox-figure");
      expect(parseFloat(fig?.style.width ?? "0")).toBe(window.innerWidth);
      expect(screen.getByRole("button", { name: "Fit to screen" })).toBeInTheDocument();
    } finally {
      for (const [k, d] of [
        ["naturalWidth", savedW],
        ["naturalHeight", savedH],
        ["complete", savedC],
      ] as const) {
        if (d) Object.defineProperty(HTMLImageElement.prototype, k, d);
        else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>)[k];
      }
    }
  });

  it("shows no viewer for a picture that failed to load", async () => {
    // A path of its own: the signed address of a picture signed before is kept, and would not fail again.
    gateway.signedUrl.mockRejectedValueOnce(new Error("no device token"));
    render(<MarkdownText text={`![Unsigned](workspace://${WS}/media/generated/never-signed.png)`} />);

    await waitFor(() => expect(screen.getByText("Image failed to load.")).toBeInTheDocument(), OPEN);
    expect(screen.queryByRole("button", { name: "Open Unsigned" })).toBeNull();
  });
});

describe("a picture in a chat reply, while the reply streams and where the page lays it out", () => {
  it("stays open when the next token arrives: the picture is not remounted", async () => {
    const text = `Here he is:\n\n${PICTURE}`;
    const { rerender } = render(<MarkdownText text={text} />);

    fireEvent.click(await screen.findByRole("button", { name: "Open Daedalus" }, OPEN));
    await screen.findByRole("dialog", { name: "Daedalus" }, OPEN);
    const before = document.querySelector("p img");

    rerender(<MarkdownText text={`${text} And more words.`} />);
    rerender(<MarkdownText text={`${text} And more words, one token at a time.`} />);

    expect(screen.getByRole("dialog", { name: "Daedalus" })).toBeInTheDocument();
    expect(document.querySelector("p img")).toBe(before);
    expect(errors).not.toHaveBeenCalled();
  });

  it("keeps the picture where the reply put it: the same element in the same paragraph, with no wrapper to add a margin or a formatting context", async () => {
    render(<MarkdownText text={`Here he is:\n\n${PICTURE}`} />);

    const picture = await screen.findByRole("button", { name: "Open Daedalus" }, OPEN);
    // As on main: `p > img`. A button or a not-prose box around it moved every reply picture (28 px, then 4 px).
    expect(picture.tagName).toBe("IMG");
    expect(picture.parentElement?.tagName).toBe("P");
    expect(picture.closest(".not-prose")).toBeNull();
    expect(picture.parentElement?.children).toHaveLength(1);
  });

  it("opens from the keyboard: Tab can reach the picture, and Enter or Space opens the viewer", async () => {
    render(<MarkdownText text={PICTURE} />);

    const picture = await screen.findByRole("button", { name: "Open Daedalus" }, OPEN);
    expect(picture).toHaveAttribute("tabindex", "0");
    picture.focus();
    fireEvent.keyDown(picture, { key: "Enter" });
    await screen.findByRole("dialog", { name: "Daedalus" }, OPEN);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), OPEN);

    fireEvent.keyDown(picture, { key: " " });
    expect(await screen.findByRole("dialog", { name: "Daedalus" }, OPEN)).toBeInTheDocument();
  });
});

describe("a picture in a chat reply, inside a modal dialog", () => {
  it("stays a plain picture in the model news: no button, no viewer, and a click on it does not mark the news seen", async () => {
    const markSeen = vi.fn();
    render(<ModelNewsDialog news={{ revision: 2, items: [{ revision: 2, text: `A new model.\n\n${PICTURE}` }] }} markSeen={markSeen} />);

    const picture = await screen.findByRole("img", { name: "Daedalus" }, OPEN);
    // The layout effect has run by the time the picture is on screen: it is not drawn as a button first and then swapped.
    expect(screen.queryByRole("button", { name: "Open Daedalus" })).toBeNull();
    fireEvent.click(picture);

    expect(screen.queryByRole("dialog", { name: "Daedalus" })).toBeNull();
    expect(within(screen.getByRole("dialog", { name: "Model updates" })).getByRole("img", { name: "Daedalus" })).toBe(picture);
    expect(picture).not.toHaveAttribute("tabindex");
    expect(markSeen).not.toHaveBeenCalled();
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

    fireEvent.click(await screen.findByRole("button", { name: "Open Daedalus" }, OPEN));

    expect(onImagePreviewOpen).toHaveBeenCalledTimes(1);
    const [target] = onImagePreviewOpen.mock.calls[0];
    expect(target.fileName).toBe("Daedalus");
    expect(new URL(target.url).searchParams.get("path")).toBe("media/generated/daedalus.png");
    expect(new URL(target.url).searchParams.get("sig")).toBe("signed");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });
});
