/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FileViewer, { type MarkdownLinkResolver } from "@/components/workspace/FileViewer";

afterEach(cleanup);

const IN_A_WORKSPACE: MarkdownLinkResolver = {
  baseDir: "docs",
  onOpenPath: vi.fn(),
  resolveAssetUrl: vi.fn(async (path: string) => path),
};

function renderLink(href: string, mdLinkResolver?: MarkdownLinkResolver) {
  render(
    <FileViewer content={`[the link](${href})`} mimeType="text/markdown" fileName="guide.md" mdLinkResolver={mdLinkResolver} />,
  );
  return screen.getByRole("link", { name: "the link" });
}

describe("links in a Markdown file", () => {
  it.each([
    ["shown without its workspace, as in a skill's preview", undefined],
    ["shown from its workspace, as in a file tab", IN_A_WORKSPACE],
  ])("open another site in a new tab when the file is %s", (_where, resolver) => {
    const link = renderLink("https://docs.example.com/guide", resolver);
    expect(link).toHaveAttribute("href", "https://docs.example.com/guide");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noreferrer");
  });

  it.each([
    ["a place in the same file", "#details"],
    ["a page of the app", "/jobs/sample"],
  ])("leave %s in the same tab when the file is shown without its workspace", (_what, href) => {
    const link = renderLink(href);
    expect(link).toHaveAttribute("href", href);
    expect(link).not.toHaveAttribute("target");
  });
});
