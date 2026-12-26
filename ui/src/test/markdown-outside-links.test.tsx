/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";
import MessageFeed from "@/components/MessageFeed";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { InfoFilePane } from "@/pages/agents/InfoFilePane";

afterEach(cleanup);

function renderMarkdown(text: string) {
  return render(
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={OUTSIDE_LINK_COMPONENTS}>
      {text}
    </ReactMarkdown>,
  );
}

const OUTSIDE = "[the guide](https://docs.example.com/guide)";

function expectNewTab(link: HTMLElement) {
  expect(link).toHaveAttribute("href", "https://docs.example.com/guide");
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
}

describe("links in plain markdown text", () => {
  it("open another site in a new tab, with no hold on this page", () => {
    renderMarkdown(OUTSIDE);
    expectNewTab(screen.getByRole("link", { name: "the guide" }));
  });

  it.each([
    ["a bare address", "See https://docs.example.com/guide", "https://docs.example.com/guide"],
    ["plain http", "[x](http://docs.example.com/)", "http://docs.example.com/"],
    ["an address without its scheme", "[x](//docs.example.com/guide)", "//docs.example.com/guide"],
  ])("count %s as another site", (_what, text, href) => {
    renderMarkdown(text);
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("href", href);
    expect(link).toHaveAttribute("target", "_blank");
  });

  it.each([
    ["a page of the app", "/jobs/sample"],
    ["this site's own full address", `${window.location.origin}/jobs/sample`],
    ["a place in the same text", "#details"],
    ["an email address", "mailto:team@example.com"], // pii-ok
  ])("leave %s as it was", (_what, href) => {
    renderMarkdown(`[x](${href})`);
    const link = screen.getByRole("link", { name: "x" });
    expect(link).toHaveAttribute("href", href);
    expect(link).not.toHaveAttribute("target");
  });

  it("keep a link's title, and put nothing of the parser's on the page", () => {
    renderMarkdown('[x](https://docs.example.com/guide "The guide")');
    const link = screen.getByRole("link", { name: "x" });
    expect(link).toHaveAttribute("title", "The guide");
    expect(link).not.toHaveAttribute("node");
  });
});

describe("the pages that show such text", () => {
  it("open a job message's outside link in a new tab", () => {
    render(
      <MessageFeed
        messages={[
          { id: "m1", jobId: "job-1", fromAgentId: "writer", subject: "Ready", body: OUTSIDE, sentAt: "2026-01-01T00:00:00.000Z", readBy: [] },
        ]}
      />,
    );
    expectNewTab(screen.getByRole("link", { name: "the guide" }));
  });

  it("open an instruction file's outside link in a new tab", () => {
    render(
      <MemoryRouter>
        <InfoFilePane file={{ name: "ROLE.md", missing: false, content: OUTSIDE }} loading={false} showLoader={false} emptyText="" />
      </MemoryRouter>,
    );
    expectNewTab(screen.getByRole("link", { name: "the guide" }));
  });

  it.each([
    "components/JobTaskBoard.tsx",
    "components/MessageFeed.tsx",
    "components/PromptTab.tsx",
    "components/TaskDetail.tsx",
    "components/assistant-ui/thread/activity.tsx",
    "components/assistant-ui/thread/ProgressLog.tsx",
    "components/chat/InboundFlowMessageCard.tsx",
    "components/chat/JobNeedsInputCard.tsx",
    "components/chat/WebPageReplyCard.tsx",
    "components/chat/WorkerTaskInitCard.tsx",
    "components/cron/CronRunHistory.tsx",
    "components/right-panel/FlowdownPane.tsx",
    "components/right-panel/forgePreviewShared.tsx",
    "pages/Jobs.tsx",
    "pages/Memories.tsx",
    "pages/agents/InfoFilePane.tsx",
  ])("%s gives every markdown text the shared link", (file) => {
    const source = readFileSync(resolve(process.cwd(), "src", file), "utf8");
    const texts = source.match(/<ReactMarkdown[^>]*>/g) ?? [];
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(text).toContain("components={OUTSIDE_LINK_COMPONENTS}");
  });
});
