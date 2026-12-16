/** @vitest-environment jsdom */

/**
 * The Inbox entry view around the real Thread: what it hands the runtime (a sender only when the operator can reply),
 * the answer bar on the real QuestionActions, Explain more, Dismiss with Undo, Mark unread, an action prompt through
 * the shared runner, and the read-only forms (Waiting on others, settled). Thread and the runtime are stubbed to
 * what they receive; their own sends are covered by inbox-entry-sends-only-replies.test.tsx.
 */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  thread: null as null | Record<string, unknown>,
  inboxEntry: undefined as undefined | { requestId: string; messages?: Array<{ role: string; content: Array<{ type: string; text?: string }> }> },
  threadProps: null as null | Record<string, unknown>,
  hiddenCardActions: null as null | Record<string, readonly string[]>,
  runAction: vi.fn(async () => undefined),
  respond: { ok: true, payload: { ok: true } } as Record<string, unknown>,
}));

const gateway = vi.hoisted(() => ({
  request: vi.fn(async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    if (method === "operator.inboxThread" || method === "operator.inboxThreadAll") return { ok: true, payload: state.thread };
    if (method === "operator.respondToRequest") return state.respond;
    if (method === "operator.explainRequest") return { ok: true, payload: { ok: true, explained: true } };
    return { ok: true, payload: {} };
  }),
  on: vi.fn(() => () => {}),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway }));
vi.mock("@/contexts/ChatModelContext", () => ({ ChatModelProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  AgentRuntimeProvider: ({ inboxEntry, children }: { inboxEntry: { requestId: string }; children: ReactNode }) => {
    state.inboxEntry = inboxEntry;
    return children;
  },
}));
vi.mock("@/components/assistant-ui/thread", async () => {
  const { useContext } = await import("react");
  const { HiddenCardActionsContext } = await import("@/components/ui-cards/chat/lifted-actions");
  function StubThread(props: Record<string, unknown>) {
    state.threadProps = props;
    state.hiddenCardActions = useContext(HiddenCardActionsContext);
    return (
      <div data-testid="thread" data-read-only={String(Boolean(props.readOnly))}>
        {props.leading as ReactNode}
        {props.readOnly ? <p>{props.readOnlyNotice as ReactNode}</p> : (props.aboveComposer as ReactNode)}
      </div>
    );
  }
  return { default: StubThread };
});
vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: state.runAction, openingRequestId: null, canRun: () => true }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { toast } from "sonner";
import { InboxEntryView } from "@/components/inbox-unified/InboxEntryView";

const REPLY_TARGET = { agentId: "planner", agentName: "Lumi", live: true };

function threadOf(request: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return {
    id: "req-1",
    revision: 3,
    unread: false,
    body: { markdown: "I recommend Merge." },
    messages: [],
    replyTarget: REPLY_TARGET,
    request: { id: "req-1", ...request },
    ...over,
  };
}

const OPEN = {
  status: "pending",
  question: "Merge the composer queue fix into main?",
  options: ["Merge", "Hold"],
  recommendation: "Merge",
  optionDetails: [{ label: "Merge", effect: "Merge lands it in the next roll" }, { label: "Hold", effect: "Hold keeps it on its branch until you say" }],
  inboxKind: "question",
  source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
  createdAt: "2026-12-16T12:00:00.000Z",
};

function mount(from: "waiting" | "others" | "history" = "waiting") {
  const props = {
    entryId: "req-1",
    allProjects: false,
    from,
    row: null,
    form: "panel" as const,
    onBack: vi.fn(),
    onChanged: vi.fn(),
    onTitle: vi.fn(),
  };
  render(<InboxEntryView {...props} />);
  return props;
}

const sent = (method: string) => state.calls.filter((c) => c.method === method);

beforeEach(() => {
  state.calls = [];
  state.inboxEntry = undefined;
  state.threadProps = null;
  state.runAction.mockClear();
  state.respond = { ok: true, payload: { ok: true } };
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => cleanup());

describe("the Inbox entry view", () => {
  it("gives the runtime this entry as its sender, with the bar over the composer and no model picker", async () => {
    state.thread = threadOf(OPEN);
    const props = mount();
    await waitFor(() => expect(screen.getByTestId("inbox-answer-bar")).toBeTruthy());
    expect(state.inboxEntry?.requestId).toBe("req-1");
    expect(state.threadProps).toMatchObject({ readOnly: false, hideModelControls: true, hideSpeakBack: true, placeholder: "Write to Lumi..." });
    expect(props.onTitle).toHaveBeenCalledWith("Merge the composer queue fix into main?");
    expect(screen.getByText("Merge lands it in the next roll. Hold keeps it on its branch until you say.")).toBeTruthy();
    expect(screen.getByTestId("inbox-entry-header").textContent).toContain("Lumi");
  });

  it("answers by button with the entry's revision, then the list reads again", async () => {
    state.thread = threadOf(OPEN);
    const props = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: /Merge/ })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Merge/ }));
    });
    await waitFor(() => expect(sent("operator.respondToRequest")).toHaveLength(1));
    expect(sent("operator.respondToRequest")[0].params).toEqual({ requestId: "req-1", answer: "Merge", revision: 3 });
    expect(props.onChanged).toHaveBeenCalled();
  });

  it("says when the question changed under the press, and reads the entry again", async () => {
    state.thread = threadOf(OPEN);
    state.respond = { ok: true, payload: { ok: false, error: "stale_revision" } };
    mount();
    await waitFor(() => expect(screen.getByRole("button", { name: /Hold/ })).toBeTruthy());
    const reads = () => sent("operator.inboxThread").length;
    const before = reads();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Hold/ }));
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("The question changed. Here is the current one."));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it("asks the agent to explain more", async () => {
    state.thread = threadOf(OPEN);
    mount();
    await waitFor(() => expect(screen.getByRole("button", { name: /Explain more/ })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Explain more/ }));
    });
    await waitFor(() => expect(sent("operator.explainRequest")).toEqual([{ method: "operator.explainRequest", params: { requestId: "req-1" } }]));
  });

  it("dismisses with Undo, back to the list", async () => {
    state.thread = threadOf(OPEN);
    const props = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    await waitFor(() => expect(sent("operator.dismissRequest")).toHaveLength(1));
    expect(props.onChanged).toHaveBeenCalled();
    expect(props.onBack).toHaveBeenCalled();
    const [, options] = vi.mocked(toast).mock.calls[0] as unknown as [string, { action: { onClick: () => void } }];
    await act(async () => {
      options.action.onClick();
    });
    await waitFor(() => expect(sent("operator.undoDismiss")).toEqual([{ method: "operator.undoDismiss", params: { requestId: "req-1" } }]));
  });

  it("is read-only when waiting on others: no sender, no bar, no composer, Dismiss kept", async () => {
    state.thread = threadOf({ ...OPEN, tags: ["recipient:other"] });
    mount("others");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-header")).toBeTruthy());
    expect(state.inboxEntry?.requestId).toBe("");
    expect(state.threadProps?.readOnly).toBe(true);
    expect(screen.queryByTestId("inbox-answer-bar")).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More for this entry" })).toBeNull();
  });

  it("shows a settled entry's outcome, read-only and with nothing to press", async () => {
    state.thread = threadOf({ ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z" });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(state.inboxEntry?.requestId).toBe("");
    expect(screen.queryByTestId("inbox-answer-bar")).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("offers choices but no composer when the entry has no one to reply to", async () => {
    state.thread = threadOf(OPEN, { replyTarget: undefined });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-answer-bar")).toBeTruthy());
    expect(state.inboxEntry?.requestId).toBe("");
    expect(state.threadProps?.readOnly).toBe(true);
  });

  it("runs an action prompt from the bar through the shared runner", async () => {
    state.thread = threadOf({ ...OPEN, options: [], action: { kind: "open_path", path: "/settings", label: "Open settings" } });
    const props = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Open settings" })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    });
    expect(state.runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1", action: { kind: "open_path", path: "/settings", label: "Open settings" } }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
  });

  it("hides in the body's cards only the actions the entry lifted into its bar", async () => {
    state.thread = threadOf({
      ...OPEN,
      optionDetails: [
        { label: "Merge", fromCard: { uiId: "ui_review", action: "merge" } },
        { label: "Hold", effect: "Hold keeps it on its branch" },
      ],
      optionFromCard: { Later: { uiId: "ui_plan", action: "later" } },
    });
    mount();
    await waitFor(() => expect(state.hiddenCardActions).toEqual({ ui_review: ["merge"], ui_plan: ["later"] }));
  });
});

describe("an Inbox entry with no body", () => {
  // The body is optional for the agent ("when the description is enough, write no body"): such an entry opens on its
  // own question and one-liner as the agent's first row, never on a chat's empty state.
  const INFO = {
    status: "pending",
    question: "Nightly memory upkeep finished",
    tagline: "212 notes merged, 9 removed as duplicates.",
    inboxKind: "info",
    expectReply: false,
    source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
    createdAt: "2026-12-16T12:00:00.000Z",
  };
  const firstRowText = () => {
    const first = state.inboxEntry?.messages?.[0];
    return { role: first?.role, text: (first?.content ?? []).map((part) => part.text ?? "").join("") };
  };

  it("an information entry with no body and no thread opens on its question and one-liner", async () => {
    state.thread = threadOf(INFO, { body: null, messages: [], replyTarget: undefined });
    mount();
    await waitFor(() => expect(state.inboxEntry?.messages?.length).toBe(1));
    expect(firstRowText()).toEqual({ role: "assistant", text: "**Nightly memory upkeep finished**\n\n212 notes merged, 9 removed as duplicates." });
    expect(state.threadProps?.readOnly).toBe(true);
    // The chat's empty texts are switched off in an entry: the Thread is told to draw nothing when empty.
    expect(state.threadProps).toHaveProperty("emptyNotice", null);
  });

  it("a settled entry with no body does too", async () => {
    state.thread = threadOf({ ...INFO, status: "answered", answeredAt: "2026-12-16T12:20:00.000Z" }, { body: null, messages: [] });
    mount("history");
    await waitFor(() => expect(state.inboxEntry?.messages?.length).toBe(1));
    expect(firstRowText().text).toContain("Nightly memory upkeep finished");
    expect(firstRowText().text).toContain("212 notes merged, 9 removed as duplicates.");
    expect(state.threadProps).toHaveProperty("emptyNotice", null);
  });

  it("an answerable entry with no body shows them above the composer, its own words first", async () => {
    state.thread = threadOf({ ...OPEN, tagline: "Hawk checked it and all 41 files pass." }, { body: null, messages: [{ id: "m1", role: "operator", at: "2026-12-16T12:05:00.000Z", parts: [{ type: "text", text: "Which tests?" }] }] });
    mount();
    await waitFor(() => expect(state.inboxEntry?.messages?.length).toBe(2));
    expect(firstRowText()).toEqual({ role: "assistant", text: "**Merge the composer queue fix into main?**\n\nHawk checked it and all 41 files pass." });
    expect(state.inboxEntry?.messages?.[1].role).toBe("user");
    expect(state.threadProps).toMatchObject({ readOnly: false, emptyNotice: null });
    expect(screen.getByTestId("inbox-answer-bar")).toBeTruthy();
  });

  it("an entry with a body keeps the body as its first row, with no question row added", async () => {
    state.thread = threadOf({ ...OPEN, tagline: "One line." });
    mount();
    await waitFor(() => expect(state.inboxEntry?.messages?.length).toBe(1));
    expect(firstRowText().text).toBe("I recommend Merge.");
  });
});
