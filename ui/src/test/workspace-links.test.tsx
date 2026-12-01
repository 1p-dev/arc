/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { parseWorkspaceHref, repairLegacyWorkspaceLinks } from "@/lib/workspace-link";

/**
 * `workspace://` links in chat (#871). On mai a reply showed
 * `[Reopen preview: Roberta Myler - Consultancy Profile.pdf](workspace://.../Roberta Myler - Consultancy Profile.pdf?preview=wide)`
 * as raw text: a space is not allowed in a Markdown link destination. The
 * runtime now percent-encodes each segment (`workspaceFileUrl`); the chat
 * decodes each segment before opening the file, and encodes the spaces of an
 * old raw link so it still opens.
 */

afterEach(cleanup);

const WS = "e8151e04-a27f-4abb-aa7f-a253b0e27170";

describe("reading a workspace link", () => {
  it("decodes each segment of an encoded link, and reads its preview mode", () => {
    expect(
      parseWorkspaceHref(
        `workspace://${WS}/roberta-profile/Roberta%20Myler%20-%20Consultancy%20Profile.pdf?preview=wide`,
      ),
    ).toEqual({ workspaceId: WS, path: "roberta-profile/Roberta Myler - Consultancy Profile.pdf", preview: "wide" });
    // `#`, `?`, `%`, brackets, parentheses and non-ASCII, as the runtime encodes them.
    expect(
      parseWorkspaceHref(`workspace://${WS}/a/report%20%233%20%28final%29%20%5Bdraft%5D%20what%3F%20100%25%20caf%C3%A9.md`),
    ).toEqual({ workspaceId: WS, path: "a/report #3 (final) [draft] what? 100% café.md", preview: undefined });
  });

  it("keeps an old raw segment that is not valid percent-encoding instead of throwing", () => {
    expect(parseWorkspaceHref(`workspace://${WS}/notes/50% off.md`)).toEqual({
      workspaceId: WS,
      path: "notes/50% off.md",
      preview: undefined,
    });
  });
});

describe("repairing an old raw link", () => {
  it("encodes the spaces in a raw destination, keeping balanced parentheses and the query", () => {
    expect(
      repairLegacyWorkspaceLinks(
        `See [Reopen preview: Roberta Myler - Consultancy Profile.pdf](workspace://${WS}/roberta-profile/Roberta Myler - Consultancy Profile.pdf?preview=wide) now.`,
      ),
    ).toBe(
      `See [Reopen preview: Roberta Myler - Consultancy Profile.pdf](workspace://${WS}/roberta-profile/Roberta%20Myler%20-%20Consultancy%20Profile.pdf?preview=wide) now.`,
    );
    expect(repairLegacyWorkspaceLinks(`[x](workspace://${WS}/Report (final).pdf)`)).toBe(
      `[x](workspace://${WS}/Report%20(final).pdf)`,
    );
  });

  it("leaves encoded links, titles, fenced code and unbalanced destinations alone", () => {
    const encoded = `[a](workspace://${WS}/a%20b.md)`;
    expect(repairLegacyWorkspaceLinks(encoded)).toBe(encoded);
    const titled = `[a](workspace://${WS}/a.md "A file")`;
    expect(repairLegacyWorkspaceLinks(titled)).toBe(titled);
    const fenced = `\`\`\`\n[a](workspace://${WS}/a b.md)\n\`\`\``;
    expect(repairLegacyWorkspaceLinks(fenced)).toBe(fenced);
    const unbalanced = `[a](workspace://${WS}/a (b.md`;
    expect(repairLegacyWorkspaceLinks(unbalanced)).toBe(unbalanced);
    expect(repairLegacyWorkspaceLinks("no links here")).toBe("no links here");
  });
});

describe("workspace links in a chat message", () => {
  it.each([
    ["an encoded link", `[Roberta Myler.pdf](workspace://${WS}/cv/Roberta%20Myler.pdf?preview=wide)`],
    ["an old raw link with spaces", `[Roberta Myler.pdf](workspace://${WS}/cv/Roberta Myler.pdf?preview=wide)`],
  ])("renders %s as a button that opens the right file", (_label, text) => {
    for (const allowHtml of [true, false]) {
      const onWorkspaceOpen = vi.fn();
      render(<MarkdownText text={text} allowHtml={allowHtml} onWorkspaceOpen={onWorkspaceOpen} />);
      fireEvent.click(screen.getByRole("button", { name: "Open Roberta Myler.pdf" }));
      expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: WS, path: "cv/Roberta Myler.pdf", preview: "wide" });
      cleanup();
    }
  });

  it("opens a file whose name has brackets, from the runtime builder's escaped label", () => {
    const onWorkspaceOpen = vi.fn();
    render(
      <MarkdownText
        text={`[\\[draft\\] notes.md](workspace://${WS}/%5Bdraft%5D%20notes.md)`}
        onWorkspaceOpen={onWorkspaceOpen}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open [draft] notes.md" }));
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: WS, path: "[draft] notes.md", preview: undefined });
  });
});

/**
 * The chip a link becomes (operator, 2026-10-13): "Colour Playground" wore a
 * folder and was a click that did nothing. Its icon says what it opens, the
 * click hands the parsed target to the surface, and a surface with nowhere to
 * open it beside the chat links to the Files page instead of doing nothing.
 */
describe("the chip a workspace link becomes", () => {
  const playground = `I made [Colour Playground](workspace://${WS}/demos/colour-playground.html) and opened it beside this chat.`;

  it.each([
    ["an HTML page", `[Colour Playground](workspace://${WS}/demos/colour-playground.html)`, "Colour Playground", "lucide-app-window"],
    ["a PDF", `[CV](workspace://${WS}/cv/Roberta%20Myler.pdf)`, "CV", "lucide-file-text"],
    ["a spreadsheet", `[Sales](workspace://${WS}/data/sales.csv)`, "Sales", "lucide-file-spreadsheet"],
    ["an image", `[Shot](workspace://${WS}/shots/home.png)`, "Shot", "lucide-file-image"],
    ["a folder", `[Received](workspace://${WS}/inbox/3fa9c2d1)`, "Received", "lucide-folder"],
    ["a flow", `[Digest](workspace://${WS}/flows/digest/FLOW.md)`, "Digest", "lucide-workflow"],
    ["an unknown file", `[Model](workspace://${WS}/model.bin)`, "Model", "lucide-file"],
  ])("wears the icon for %s", (_kind, text, label, iconClass) => {
    render(<MarkdownText text={text} onWorkspaceOpen={vi.fn()} />);
    const chip = screen.getByRole("button", { name: `Open ${label}` });
    const icon = chip.querySelector("svg");
    // The exact token: every File* icon's class contains "lucide-file", so a substring check would pass for any of them.
    expect(icon?.classList.contains(iconClass)).toBe(true);
    expect(icon?.getAttribute("aria-hidden")).toBe("true");
  });

  it("opens the parsed target, shows the path on hover, and has no border or translucent fill", () => {
    const onWorkspaceOpen = vi.fn();
    render(<MarkdownText text={playground} onWorkspaceOpen={onWorkspaceOpen} />);
    const chip = screen.getByRole("button", { name: "Open Colour Playground" });
    expect(chip).toHaveTextContent("Colour Playground");
    expect(chip).toHaveAttribute("title", "demos/colour-playground.html");
    expect(chip.className).not.toMatch(/(^|\s)border(\s|-)/);
    expect(chip.className).not.toMatch(/bg-[a-z-]+\/\d+/);
    fireEvent.click(chip);
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: WS, path: "demos/colour-playground.html", preview: undefined });
  });

  it("takes the thread's handler when the renderer was given none", () => {
    const onWorkspaceOpen = vi.fn();
    render(
      <MessageCallbacksContext.Provider value={{ onWorkspaceOpen }}>
        <MarkdownText text={playground} />
      </MessageCallbacksContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Colour Playground" }));
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: WS, path: "demos/colour-playground.html", preview: undefined });
  });

  it("takes the thread's handler over one passed down, which the renderer's memo may have kept from an older render", () => {
    const fresh = vi.fn();
    const stale = vi.fn();
    render(
      <MessageCallbacksContext.Provider value={{ onWorkspaceOpen: fresh }}>
        <MarkdownText text={playground} onWorkspaceOpen={stale} />
      </MessageCallbacksContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Colour Playground" }));
    expect(fresh).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
  });

  it("links to the Files page where nothing can open it beside the chat", () => {
    render(
      <MemoryRouter>
        <MarkdownText text={`${playground} The pictures are in [Received](workspace://${WS}/inbox/3fa9c2d1/).`} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Colour Playground" })).toHaveAttribute(
      "href",
      `/workspaces/${WS}?file=demos%2Fcolour-playground.html`,
    );
    expect(screen.getByRole("link", { name: "Open Received" })).toHaveAttribute("href", `/workspaces/${WS}?path=inbox%2F3fa9c2d1`);
  });

  it("routes a slash-less path to ?file= so the Files page resolves files and older folder links", () => {
    render(
      <MemoryRouter>
        <MarkdownText text={`Older folder link: [Received](workspace://${WS}/inbox/3fa9c2d1).`} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("link", { name: "Open Received" })).toHaveAttribute("href", `/workspaces/${WS}?file=inbox%2F3fa9c2d1`);
  });
});
