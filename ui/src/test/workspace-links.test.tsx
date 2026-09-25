/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
      fireEvent.click(screen.getByRole("button", { name: "Roberta Myler.pdf" }));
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
    fireEvent.click(screen.getByRole("button", { name: "[draft] notes.md" }));
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: WS, path: "[draft] notes.md", preview: undefined });
  });
});
