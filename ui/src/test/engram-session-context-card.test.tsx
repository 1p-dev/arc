import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const assistantUi = vi.hoisted(() => ({
  message: {} as Record<string, unknown>,
}));

vi.mock("@assistant-ui/react", () => ({
  useMessage: () => assistantUi.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: false } }),
}));

import { SystemMessage } from "@/components/assistant-ui/thread/SystemMessage";

describe("Engram session context card", () => {
  beforeEach(() => {
    assistantUi.message = {};
  });

  it("shows path-free context and expands files with the normal Markdown renderer", () => {
    const roleBody = "# Agent role\n\nKeep the memory concise.";
    const readBody = "## Reading rules\n\n- Check the index\n- Follow links";
    const roleHeader = "The agent's role file is injected here: `/agents/main/ROLE.md`\n\n";
    const between = "\n\nTarget contract: `/memories/research/READ.md`\n\n";
    const text = `${roleHeader}${roleBody}${between}${readBody}`;
    assistantUi.message = {
      content: text,
      metadata: {
        custom: {
          system: {
            type: "engram-session-context",
            severity: "info",
            data: {
              memorySlug: "research",
              files: [
                {
                  name: "ROLE.md",
                  heading: roleHeader.trim(),
                  contentStart: roleHeader.length,
                  contentLength: roleBody.length,
                },
                {
                  name: "READ.md",
                  heading: between.trim(),
                  contentStart: roleHeader.length + roleBody.length + between.length,
                  contentLength: readBody.length,
                },
              ],
              inboxItems: [{ name: "customer-note.md" }],
              organizeOnceItems: [{ name: "archive-review.md" }],
            },
          },
        },
      },
    };

    render(<SystemMessage />);

    const toggle = screen.getByRole("button", { name: "Show Engram session details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("Engram session")).toBeInTheDocument();
    expect(screen.getByText("Files: ROLE.md, READ.md")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Agent role" })).not.toBeInTheDocument();
    expect(screen.queryByText("/agents/main/ROLE.md")).not.toBeInTheDocument();

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("heading", { name: "Agent role" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Reading rules" })).toBeInTheDocument();
    expect(screen.getByText("Check the index")).toBeInTheDocument();
    expect(screen.getByText("Follow links")).toBeInTheDocument();
    expect(screen.getByText("Inbox items")).toBeInTheDocument();
    expect(screen.getByText("customer-note.md")).toBeInTheDocument();
    expect(screen.getByText("Organise once")).toBeInTheDocument();
    expect(screen.getByText("archive-review.md")).toBeInTheDocument();
    expect(screen.queryByText("/memories/research/inbox/customer-note.md")).not.toBeInTheDocument();
  });
});
