/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProgressLog } from "@/components/assistant-ui/thread/ProgressLog";
import { expandedStore } from "@/components/assistant-ui/thread/disclosure";
import { buildProgressEntries } from "@/lib/progress-entries";
import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import { isCompactionRequestText } from "@/components/chat/CompactionRunningIndicator";
import { parseToolsLoadResult } from "@/components/chat/ToolsLoadedCard";
import { parseWorkerRuntimeNotice } from "@/components/chat/WorkerRuntimeNoticeCard";
import { parseWorkerTaskInitMarker } from "@/components/chat/WorkerTaskInitCard";
import { parseUserPromptResponse } from "@/components/chat/UserPromptResponseCard";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Content: () => (
      <span data-testid="message-primitive-content">
        {typeof testState.message?.content === "string" ? testState.message.content : null}
      </span>
    ),
  },
  useMessage: () => testState.message,
}));

// The operator's name and picture come from their contact card (`OperatorIdentityContext`).
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Frank" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

const WORKER_INIT_MESSAGE = `[Team Chat Message]: [[oc:worker-task-init]] {"taskId":"task-1","jobId":"job-1"}

IMPORTANT FIRST STEPS, in order, before any other work:
  1. skills_load(["job-worker"])
  2. task_link_session({ taskId: "task-1", jobId: "job-1" })

--- BRIEF FOLLOWS ---
Task: Write a second haiku.

Save it as haiku-2.md.`;

const TOOLS_LOAD_RESULT = JSON.stringify({
  status: "ok",
  loaded: ["task_link_session"],
  toolsets: [],
  autoBump: { scheduled: true, remaining: 49, batched: false },
  message: "Loaded silently. Continuing automatically with the new tools attached.",
}, null, 2);

const SILENT_EXIT_MESSAGE = `[[oc:silent-exit-reminder]] {"taskId":"task-2","jobId":"job-1"}

Your session ended without calling task_complete or task_fail. Task task-2 ("Write a third haiku") in job job-1 is still claimed and the coordinator is waiting.

Continue any remaining work, then close the task.`;

const WORKER_CANCELLED_MESSAGE = `[[oc:worker-cancelled]]
Cancellation requested by agent:coordinator:subagent:job-job-1-run-1.
Reason: The operator stopped this task.
Stop work now. Do not call task_complete, task_fail, task_drop, or task_log for the cancelled task.`;

const USER_PROMPT_RESPONSE = `**Cloud service API token:** ****** _(saved as \`cloud-service-api-token\`)_

<!-- user_prompt_response:prompt-1 {"skipped":false,"answers":{"api_token":{"source":"vault","provider":"player-one","id":"item-1"}},"persisted":{"api_token":{"name":"cloud-service-api-token","ref":{"source":"vault","provider":"player-one","id":"item-1"}}}} -->`;

describe("internal runtime message widgets", () => {
  beforeEach(() => {
    expandedStore.clear();
    testState.message = null;
  });

  it("parses a worker-init marker wrapped in the real team-chat delivery prefix", () => {
    expect(parseWorkerTaskInitMarker(WORKER_INIT_MESSAGE)).toEqual({
      taskId: "task-1",
      jobId: "job-1",
      brief: "Task: Write a second haiku.\n\nSave it as haiku-2.md.",
    });
  });

  it("renders a prefixed worker assignment as a collapsed task card", () => {
    testState.message = {
      content: WORKER_INIT_MESSAGE,
      createdAt: new Date("2026-07-14T12:39:29Z"),
      metadata: {
        custom: {
          teamChat: {
            threadId: "job:job-1:task:task-1",
            fromAgentId: "coordinator",
            fromSessionKey: "agent:coordinator:subagent:job-job-1-run-1",
            toAgentId: "general",
            toSessionKey: "agent:general:subagent:job-job-1-run-1-worker-1",
            deliveryMode: "wake",
            direction: "incoming",
            jobId: "job-1",
            taskId: "task-1",
          },
        },
      },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    expect(screen.queryByText(/\[\[oc:worker-task-init\]\]/)).not.toBeInTheDocument();
    expect(screen.getByText("Task assigned")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open task" })).not.toBeInTheDocument();
    expect(screen.queryByText("Save it as haiku-2.md.")).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", { name: "Toggle task brief" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Save it as haiku-2.md.")).toBeInTheDocument();
  });

  it("normalises the successful tools_load result envelope", () => {
    expect(parseToolsLoadResult(TOOLS_LOAD_RESULT)).toEqual({
      toolsets: [],
      tools: ["task_link_session"],
      bumpsRemaining: 49,
    });
  });

  it("recognises every worker-only runtime notice", () => {
    expect(parseWorkerRuntimeNotice(SILENT_EXIT_MESSAGE)).toEqual({
      kind: "follow-up",
      taskId: "task-2",
      jobId: "job-1",
    });
    expect(parseWorkerRuntimeNotice(WORKER_CANCELLED_MESSAGE)).toEqual({
      kind: "cancelled",
      reason: "The operator stopped this task.",
    });
  });

  it("parses a persisted user-prompt secret without exposing its vault reference", () => {
    expect(parseUserPromptResponse(USER_PROMPT_RESPONSE)).toEqual({
      promptId: "prompt-1",
      skipped: false,
      closed: false,
      entries: [{
        id: "api_token",
        label: "Cloud service API token",
        displayValue: undefined,
        vaultBacked: true,
        persistedName: "cloud-service-api-token",
      }],
      additionalText: undefined,
    });
  });

  it("parses a comment-first response and preserves unrelated operator text", () => {
    const marker = USER_PROMPT_RESPONSE.slice(USER_PROMPT_RESPONSE.indexOf("<!--"));
    const response = parseUserPromptResponse(
      `${marker}\n\nThis note should remain visible.\n\n**Cloud service API token:** ******`,
    );

    expect(response?.entries[0]).toMatchObject({
      label: "Cloud service API token",
      vaultBacked: true,
    });
    expect(response?.additionalText).toBe("This note should remain visible.");
  });

  it("tells a closed card apart from a skipped question", () => {
    const closed = parseUserPromptResponse(
      '<!-- user_prompt_response:prompt-9 {"skipped":true,"closed":true,"answers":{}} -->',
    );
    // Still skipped, so existing handling keeps working, and closed on top.
    expect(closed).toMatchObject({ promptId: "prompt-9", skipped: true, closed: true });

    const skipped = parseUserPromptResponse(
      '<!-- user_prompt_response:prompt-9 {"skipped":true,"answers":{}} -->',
    );
    expect(skipped).toMatchObject({ skipped: true, closed: false });
  });

  it("leaves malformed response markers on the normal message path", () => {
    expect(
      parseUserPromptResponse("<!-- user_prompt_response:prompt-1 not-json -->"),
    ).toBeNull();
  });

  it("recognises compact commands without matching similarly named text", () => {
    expect(isCompactionRequestText("/compact")).toBe(true);
    expect(isCompactionRequestText("/compact Preserve the current plan")).toBe(true);
    expect(isCompactionRequestText("/compacted notes")).toBe(false);
    expect(isCompactionRequestText("Please /compact this")).toBe(false);
  });

  it("renders nothing at all for a compact command and its instructions", () => {
    testState.message = {
      content: "/compact Preserve the current plan and pending work",
      createdAt: new Date("2026-08-03T12:00:00Z"),
      metadata: { custom: {} },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    // The request is a durable compaction entry now, and the episode component
    // renders it in this same position. A pill here as well put a second,
    // text-derived claim about the compaction beside the real one.
    expect(screen.queryByText("Compaction requested")).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("/compact");
    expect(document.body).not.toHaveTextContent("Preserve the current plan");
  });

  it("does not render a legacy user-prompt response marker as an answer card", () => {
    testState.message = {
      content: USER_PROMPT_RESPONSE,
      createdAt: new Date("2026-07-18T00:45:00Z"),
      metadata: { custom: {} },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("group", { name: "Saved to Vault" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Details submitted" })).not.toBeInTheDocument();
    expect(screen.getByTestId("message-primitive-content")).toBeInTheDocument();
  });

  it.each([
    [SILENT_EXIT_MESSAGE, "Task follow-up", "Toggle task follow-up details"],
    [WORKER_CANCELLED_MESSAGE, "Worker cancelled", "Toggle worker cancellation details"],
  ])("renders a worker runtime notice as a collapsed card", (content, label, toggleName) => {
    testState.message = {
      content,
      createdAt: new Date("2026-07-14T12:40:00Z"),
      metadata: { custom: {} },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    expect(screen.queryByText(/\[\[oc:/)).not.toBeInTheDocument();
    expect(screen.getByText(label)).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: toggleName });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", { name: "Open task" })).not.toBeInTheDocument();
  });

  it("shows tools_load in the progress log as a standard activity detail instead of raw JSON", () => {
    const entries = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tool-load-task-link",
        toolName: "tools_load",
        args: { tools: ["task_link_session"] },
        result: TOOLS_LOAD_RESULT,
        isError: false,
      }],
      { isRunning: false },
    );
    render(<ProgressLog entries={entries} open id="log-tools-load" />);
    // Successful tools_load shows the single "Grabbing tool" step with no duplicate
    // "Loaded tool" row, and clicking it opens the call's detail.
    expect(screen.queryByText(/Loaded tool/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Grabbing tool · Link session to task/ }));

    expect(screen.getByText("Tools loaded")).toBeInTheDocument();
    expect(screen.getAllByText(/task_link_session/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/"status": "ok"/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Continuing automatically/)).not.toBeInTheDocument();
  });

  it("still shows a failed or refused tools_load in the progress log with its refusal reason and detail", () => {
    const entries = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "tool-load-refused",
        toolName: "tools_load",
        args: { tools: ["oc_cron"] },
        result: JSON.stringify({ status: "error", error: "owner_only", message: "Owner-only, cannot load." }),
        isError: false,
      }],
      { isRunning: false },
    );
    render(<ProgressLog entries={entries} open id="log-tools-load-refused" />);
    const row = screen.getByRole("button", { name: /Grabbing tool · Manage cron/ });
    expect(row).toHaveTextContent("refused");
    expect(row).not.toHaveTextContent("failed");
    expect(screen.getByText("Owner-only, cannot load.")).toBeInTheDocument();
    fireEvent.click(row);

    expect(screen.queryByText("Tools loaded")).not.toBeInTheDocument();
    expect(screen.getByText(/owner_only/)).toBeInTheDocument();
  });

  it("shows confirmation and refusal reasons directly on tool rows while keeping plain failed and succeeded rows unchanged", () => {
    const entries = buildProgressEntries(
      [
        {
          type: "tool-call",
          toolCallId: "row-ok",
          toolName: "workspace_read_file",
          args: { path: "checklist.md" },
          result: JSON.stringify({ path: "checklist.md", size: 1420 }),
          isError: false,
        },
        {
          type: "tool-call",
          toolCallId: "row-confirm",
          toolName: "workspace_write_file",
          args: { path: "release-checklist.md" },
          result: JSON.stringify({
            status: "error",
            error: "confirm_required",
            message:
              "'Launch docs' belongs to project Arc; this chat is in project Player One. If you mean to reach it, send the same workspace_write_file call again with confirm: \"confirm-sample-token\" and reason: one line on why.",
          }),
          isError: true,
        },
        {
          type: "tool-call",
          toolCallId: "row-refused",
          toolName: "workspace_write_file",
          args: { path: "team-notes.md" },
          result: JSON.stringify({
            status: "error",
            error: "workspace_owned_by_another_agent",
            message: "workspace_owned_by_another_agent: 'Team notes' is another agent's private workspace.",
          }),
          isError: true,
        },
        {
          type: "tool-call",
          toolCallId: "row-failed",
          toolName: "exec",
          args: { command: "npm run check" },
          result: "Command exited with code 1",
          isError: true,
        },
      ],
      { isRunning: false },
    );

    render(<ProgressLog entries={entries} open id="log-refusal-states" />);

    const okRow = screen.getByRole("button", { name: /Reading file · checklist\.md/ });
    expect(okRow).not.toHaveTextContent("failed");
    expect(okRow).not.toHaveTextContent("refused");

    const confirmRow = screen.getByRole("button", { name: /Writing file · release-checklist\.md/ });
    expect(confirmRow).toHaveTextContent("needs confirmation");
    expect(confirmRow).not.toHaveTextContent("failed");
    expect(
      screen.getByText("'Launch docs' belongs to project Arc; this chat is in project Player One."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/confirm-sample-token/)).not.toBeInTheDocument();

    const refusedRow = screen.getByRole("button", { name: /Writing file · team-notes\.md/ });
    expect(refusedRow).toHaveTextContent("refused");
    expect(refusedRow).not.toHaveTextContent("failed");
    expect(screen.getByText("'Team notes' is another agent's private workspace.")).toBeInTheDocument();
    expect(screen.queryByText(/workspace_owned_by_another_agent:/)).not.toBeInTheDocument();

    const failedRow = screen.getByRole("button", { name: /Running command · npm run check/ });
    expect(failedRow).toHaveTextContent("failed");
    expect(screen.queryByText("Command exited with code 1")).not.toBeInTheDocument();
  });

  it("shows a command held for confirmation as needing it, and opens to the command alone", () => {
    const command = "rm -rf build";
    const reason = "This is a recursive forced delete, so it did not run and nobody was asked.";
    const facts = {
      status: "confirm-required",
      classLabel: "recursive forced delete",
      command,
      confirm: { token: "confirm-sample" },
    };
    const entries = buildProgressEntries(
      [
        {
          type: "tool-call",
          toolCallId: "row-held",
          toolName: "exec",
          args: { command },
          result: `${reason} Check the facts below, then confirm it yourself or change the command.\n${JSON.stringify(facts, null, 2)}`,
          isError: false,
        },
      ],
      { isRunning: false },
    );
    const { container } = render(<ProgressLog entries={entries} open id="log-held" />);

    const row = screen.getByRole("button", { name: /Running command · rm -rf build/ });
    expect(row).toHaveTextContent("needs confirmation");
    expect(row.querySelector('[data-tool-status="confirm_required"]')).toHaveClass("text-amber-700");
    expect(screen.queryByLabelText("done")).not.toBeInTheDocument();
    expect(screen.getByText(reason)).toBeInTheDocument();

    fireEvent.click(row);
    expect(screen.getByText("Args")).toBeInTheDocument();
    expect(container).not.toHaveTextContent("confirm-sample");
    expect(container).not.toHaveTextContent("confirm-required");
  });

  it("shows a thought as the thinking itself, quoted, in italics, with its markdown", () => {
    const entries = buildProgressEntries(
      [{ type: "reasoning", text: "**Planning** the boundary searches first." }],
      { isRunning: false },
    );
    render(<ProgressLog entries={entries} open id="log-thought" />);

    const thought = screen.getByTestId("progress-thought");
    expect(thought).toHaveClass("italic");
    expect(thought.textContent).toBe("\u201cPlanning the boundary searches first.\u201d");
    expect(thought.querySelector("strong")).toHaveTextContent("Planning");
    expect(screen.queryByText("Thought")).not.toBeInTheDocument();
  });

  it("shows an oversized result marker inside its tool panel", () => {
    const entries = buildProgressEntries(
      [{
        type: "tool-call",
        toolCallId: "load-large-skill",
        toolName: "skills_load",
        args: { names: ["large-skill"] },
        result: {
          type: "tool-result-omission",
          reason: "oversized",
          bytes: 172_460,
        },
        isError: false,
      }],
      { isRunning: false },
    );
    render(<ProgressLog entries={entries} open id="log-large-skill" />);

    const row = screen.getByRole("button", { name: /Using skill · Large skill/ });
    expect(row).toHaveTextContent("result not displayed");
    fireEvent.click(row);
    expect(screen.getByRole("note")).toHaveTextContent("Large result not displayed");
    expect(screen.getByRole("note")).toHaveTextContent("168.4 KB");
    expect(screen.getByRole("note")).toHaveTextContent("still stored in the session transcript");
    expect(screen.queryByText("[chat.history omitted: message too large]")).not.toBeInTheDocument();
  });

  it("shows one named voice-interruption badge beside the caller's message", () => {
    testState.message = {
      content: `[[e:voice-interrupt]] The user interrupted while you were saying: "Listening. You're coming through loud and clear."

Please continue.`,
      createdAt: new Date("2026-07-15T12:40:00Z"),
      metadata: { custom: {} },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    expect(screen.getByText("Interrupted Frank while saying")).toBeInTheDocument();
    expect(screen.getByText(/Listening\. You're coming through loud and clear\./)).toBeInTheDocument();
    expect(screen.getByText("Please continue.")).toBeInTheDocument();
    expect(screen.queryByText(/Caller interrupted the assistant/)).not.toBeInTheDocument();
  });

  it("places the mobile operator identity above the message body", () => {
    testState.message = {
      content: `[[e:voice-interrupt]] The user interrupted while you were saying: "One moment."

Mobile-width message.`,
      createdAt: new Date("2026-07-15T12:45:00Z"),
      metadata: { custom: {} },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    const [desktopAvatar, mobileAvatar] = screen.getAllByRole("img", { name: "Operator" });
    expect(desktopAvatar).toHaveClass("hidden", "md:inline-flex");
    expect(mobileAvatar.parentElement).toHaveClass("md:hidden");
    expect(screen.getByText("Mobile-width message.")).toBeInTheDocument();
    expect(screen.getByTitle("Copy message")).toHaveClass("absolute", "right-1.5", "top-1.5");
  });

  it("shows a reply icon on a replied user bubble", () => {
    testState.message = {
      content: `[[e:voice-interrupt]] The user interrupted while you were saying: "One moment."

Reply message.`,
      createdAt: new Date("2026-07-26T03:10:00Z"),
      metadata: { custom: { replyToMessage: true } },
    };

    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <UserMessage />
      </MemoryRouter>,
    );

    expect(screen.getByLabelText("Reply")).toBeInTheDocument();
  });
});
