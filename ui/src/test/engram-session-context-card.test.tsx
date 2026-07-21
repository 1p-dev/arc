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
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

function setEngramSystemMessage(text: string, data: Record<string, unknown>) {
  const [message] = convertToThreadMessages(
    mapRawChatMessages([
      {
        role: "user",
        content: `[system] ${text}`,
        openclawSystem: {
          type: "engram-session-context",
          severity: "info",
          forwardToModel: true,
          data,
        },
        __openclaw: { seq: 7 },
      },
    ]),
  );
  if (!message) throw new Error("Engram system entry was not converted");
  assistantUi.message = message as unknown as Record<string, unknown>;
  return message;
}

describe("Engram session context card", () => {
  beforeEach(() => {
    assistantUi.message = {};
  });

  it("shows path-free context and expands files with the normal Markdown renderer", () => {
    const roleBody =
      "# Agent role\n\nBefore marker.\n\n<!-- site-context: valid source-file comment -->\n\nAfter marker.";
    const readBody = "## Reading rules\n\n- Check the index\n- Follow links";
    const modelText = [
      "The agent's role file is injected here: `/agents/main/ROLE.md`",
      roleBody,
      "Target contract: `/memories/research/READ.md`",
      readBody,
    ].join("\n\n");
    const message = setEngramSystemMessage(modelText, {
      memorySlug: "research",
      files: [
        {
          name: "ROLE.md",
          content: roleBody,
        },
        {
          name: "READ.md",
          content: readBody,
        },
      ],
      inboxItems: [{ name: "customer-note.md" }],
      organizeOnceItems: [{ name: "archive-review.md" }],
    });

    expect(String(message.content)).not.toContain("valid source-file comment");
    expect(
      ((message.metadata?.custom as { system?: { data?: Record<string, unknown> } }).system?.data
        ?.files as Array<{ content: string }>)[0]?.content,
    ).toBe(roleBody);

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
    expect(screen.getByText("Before marker.")).toBeInTheDocument();
    expect(screen.getByText("After marker.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Reading rules" })).toBeInTheDocument();
    expect(screen.getByText("Check the index")).toBeInTheDocument();
    expect(screen.getByText("Follow links")).toBeInTheDocument();
    expect(screen.getByText("Inbox items")).toBeInTheDocument();
    expect(screen.getByText("customer-note.md")).toBeInTheDocument();
    expect(screen.getByText("Organise once")).toBeInTheDocument();
    expect(screen.getByText("archive-review.md")).toBeInTheDocument();
    expect(screen.queryByText(/\/agents\/main\/ROLE\.md/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\/memories\/research\/READ\.md/)).not.toBeInTheDocument();
    expect(screen.queryByText("/memories/research/inbox/customer-note.md")).not.toBeInTheDocument();
  });

  it("does not fall back to model text when display metadata is malformed", () => {
    const modelText = [
      "INTERNAL ENGRAM INSTRUCTIONS",
      "Scoped workspace tool path: `/memories/legal/WRITE.md`",
      "Never render this model-only text.",
    ].join("\n\n");
    setEngramSystemMessage(modelText, {
      memorySlug: "legal",
      files: [
        {
          name: "WRITE.md",
          heading: "The Memory Space's filing contract is injected here:",
          contentStart: 0,
          contentLength: modelText.length,
        },
      ],
    });

    render(<SystemMessage />);

    expect(screen.getByText("Engram session")).toBeInTheDocument();
    expect(screen.getByText("Files: None")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show Engram session details" })).toBeDisabled();
    expect(screen.queryByText("INTERNAL ENGRAM INSTRUCTIONS")).not.toBeInTheDocument();
    expect(screen.queryByText("/memories/legal/WRITE.md")).not.toBeInTheDocument();
    expect(screen.queryByText("Never render this model-only text.")).not.toBeInTheDocument();
  });
});
