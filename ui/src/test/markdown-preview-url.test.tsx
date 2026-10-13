/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

afterEach(cleanup);

const URL_UNDER_TEST = "https://example.com/page";
const link = `[Example page](preview-url://${encodeURIComponent(URL_UNDER_TEST)}?mode=wide&cacheBust=1)`;

describe("preview-url:// links in chat (#645)", () => {
  it("renders a button and opens the preview when raw HTML is disabled", () => {
    const onPreviewUrlOpen = vi.fn();
    render(<MarkdownText text={link} allowHtml={false} onPreviewUrlOpen={onPreviewUrlOpen} />);
    fireEvent.click(screen.getByRole("button", { name: "Open Example page" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Open Example page" }));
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
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(onPreviewUrlOpen).not.toHaveBeenCalled();
  });

  it("takes the thread's handler over a stale one passed down", () => {
    const fresh = vi.fn();
    const stale = vi.fn();
    render(
      <MessageCallbacksContext.Provider value={{ onPreviewUrlOpen: fresh }}>
        <MarkdownText text={link} onPreviewUrlOpen={stale} />
      </MessageCallbacksContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Example page" }));
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });

  it("is a link to the page itself where nothing can open it beside the chat", () => {
    // A chip that looks clickable never does nothing (operator, 2026-10-13).
    render(<MarkdownText text={link} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    const chip = screen.getByRole("link", { name: "Open Example page" });
    expect(chip).toHaveAttribute("href", URL_UNDER_TEST);
    expect(chip).toHaveAttribute("target", "_blank");
    expect(chip.querySelector("svg")?.classList.contains("lucide-panel-right-open")).toBe(true);
  });
});

describe("links to the runtime's own paths on this site (operator, 2026-10-13)", () => {
  // A "/__files__/..." link the agent gave as "the preview link" went to the app's router and the chat was replaced
  // by "page not found". Hosted pages now open beside the chat, workspace files as file tabs, and other runtime paths
  // in a new browser tab; app routes stay in the app.
  function renderText(text: string, handlers: { onPreviewUrlOpen?: () => void; onWorkspaceOpen?: () => void } = {}) {
    return render(
      <MemoryRouter>
        <MarkdownText text={text} {...handlers} />
      </MemoryRouter>,
    );
  }

  it("opens a hosted page beside the chat, named by the link's words", () => {
    const onPreviewUrlOpen = vi.fn();
    renderText("Play [Button Dash](/__files__/97d347d0bd3bae18f1b12869172f2169/).", { onPreviewUrlOpen });
    fireEvent.click(screen.getByRole("button", { name: "Open Button Dash" }));
    expect(onPreviewUrlOpen).toHaveBeenCalledWith({ url: "/__files__/97d347d0bd3bae18f1b12869172f2169/", title: "Button Dash" });
  });

  it("takes an absolute link on this site's origin as the same page", () => {
    const onPreviewUrlOpen = vi.fn();
    renderText(`[Site](${window.location.origin}/__files__/abc/index.html)`, { onPreviewUrlOpen });
    fireEvent.click(screen.getByRole("button", { name: "Open Site" }));
    expect(onPreviewUrlOpen).toHaveBeenCalledWith({ url: "/__files__/abc/index.html", title: "Site" });
  });

  it("opens a workspace-file link as the workspace file it names", () => {
    const onWorkspaceOpen = vi.fn();
    renderText("[Report](/__jobs__/workspace-file?workspaceId=ws1&path=docs%2Freport.html)", { onWorkspaceOpen });
    fireEvent.click(screen.getByRole("button", { name: /Report/ }));
    expect(onWorkspaceOpen).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws1", path: "docs/report.html" }));
  });

  it("sends another runtime path to a new browser tab, and keeps an app route in the app", () => {
    renderText("[Face](/__avatars__/main) and [the job](/jobs/123)");
    const face = screen.getByRole("link", { name: "Face" });
    expect(face.getAttribute("target")).toBe("_blank");
    expect(face.getAttribute("href")).toMatch(/\/__avatars__\/main$/);
    const job = screen.getByRole("link", { name: "the job" });
    expect(job.getAttribute("href")).toBe("/jobs/123");
    expect(job.getAttribute("target")).toBeNull();
  });
});

describe("runtime links: the review's cases (2026-10-14)", () => {
  function renderText(text: string, handlers: { onPreviewUrlOpen?: () => void; onWorkspaceOpen?: () => void } = {}) {
    return render(
      <MemoryRouter>
        <MarkdownText text={text} {...handlers} />
      </MemoryRouter>,
    );
  }

  it("sends a served download to a browser tab, never a tab beside the chat", () => {
    const onPreviewUrlOpen = vi.fn();
    renderText("[Download data.zip](/__files__/97d347d0bd3bae18f1b12869172f2169/data.zip)", { onPreviewUrlOpen });
    const link = screen.getByRole("link", { name: "Download data.zip" });
    expect(link.getAttribute("target")).toBe("_blank");
    expect(onPreviewUrlOpen).not.toHaveBeenCalled();
  });

  it("does not name a tab after an address written out as its own words", () => {
    const onPreviewUrlOpen = vi.fn();
    renderText(`${window.location.origin}/__files__/97d347d0bd3bae18f1b12869172f2169/`, { onPreviewUrlOpen });
    fireEvent.click(screen.getByRole("button", { name: "Open Preview" }));
    expect(onPreviewUrlOpen).toHaveBeenCalledWith({ url: "/__files__/97d347d0bd3bae18f1b12869172f2169/" });
  });

  it("keeps a picture that links to the page, and a click opens the page", () => {
    const onPreviewUrlOpen = vi.fn();
    renderText("[![The game](https://example.com/shot.png)](/__files__/abc/)", { onPreviewUrlOpen });
    expect(screen.getByRole("img", { name: "The game" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open the page" }));
    expect(onPreviewUrlOpen).toHaveBeenCalledWith({ url: "/__files__/abc/" });
  });

  it("never throws on a preview link to a malformed protocol-relative address", () => {
    expect(() => render(<MarkdownText text="[x](preview-url://%2F%2F%5B)" />)).not.toThrow();
  });
});
