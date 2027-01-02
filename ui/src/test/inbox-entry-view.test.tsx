/** @vitest-environment jsdom */

/**
 * The Inbox entry view around the real Thread: the entry as one card (the title once, the description and body in
 * full, each choice with its own effect, an edit shown as an edit, the outcome once settled), the conversation only
 * once there is one, what it hands the runtime (a sender only when the operator can reply), Explain more, Dismiss with
 * Undo, Mark unread, an action prompt through the shared runner, and the read-only forms. Thread and the runtime are
 * stubbed to what they receive; their own sends are covered by inbox-entry-sends-only-replies.test.tsx.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  thread: null as null | Record<string, unknown>,
  inboxEntry: undefined as undefined | { requestId: string; heldRequestId?: string; heldReplies?: readonly unknown[]; working?: string | null; onDraft?: (text: string) => void; messages?: Array<{ role: string; content: Array<{ type: string; text?: string }> }> },
  threadProps: null as null | Record<string, unknown>,
  hiddenCardActions: null as null | Record<string, readonly string[]>,
  runAction: vi.fn(async () => undefined),
  lastActionRunnerOpts: undefined as { onOpened?: () => void } | undefined,
  respond: { ok: true, payload: { ok: true } } as Record<string, unknown>,
  active: { ts: 0, runs: [] as unknown[], queue: {}, resources: null } as Record<string, unknown>,
}));

const gateway = vi.hoisted(() => ({
  request: vi.fn(async (method: string, params: Record<string, unknown>) => {
    state.calls.push({ method, params });
    if (method === "operator.inboxThread" || method === "operator.inboxThreadAll") return { ok: true, payload: state.thread };
    if (method === "operator.respondToRequest") return state.respond;
    if (method === "operator.explainRequest") return { ok: true, payload: { ok: true, explained: true } };
    if (method === "sessions.active") return { ok: true, payload: state.active };
    return { ok: true, payload: {} };
  }),
  on: vi.fn(() => () => {}),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useFeatures: () => null }));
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
    // As the real Thread: its empty content while it has no rows, else `leading` above the rows.
    const empty = (state.inboxEntry?.messages ?? []).length === 0;
    return (
      <div data-testid="thread" data-read-only={String(Boolean(props.readOnly))}>
        {empty ? (props.emptyNotice as ReactNode) : (props.leading as ReactNode)}
        {!empty ? <div data-testid="thread-rows">{(state.inboxEntry?.messages ?? []).length} rows</div> : null}
        {props.readOnly ? <div role="note">{props.readOnlyNotice as ReactNode}</div> : <div data-testid="composer" />}
      </div>
    );
  }
  return { default: StubThread };
});
vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: (opts?: { onOpened?: () => void }) => {
    state.lastActionRunnerOpts = opts;
    return { runAction: state.runAction, openingRequestId: null, canRun: () => true };
  },
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "planner", name: "Lumi", identity: { avatarUrl: "https://example.test/lumi.png" } }] }));
vi.mock("@/components/ui-cards/chat/UiCardEntry", () => ({ UiCardEntry: ({ args }: { args: { uiId: string } }) => <div data-testid={`body-card-${args.uiId}`} /> }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

import { toast } from "sonner";
import { InboxEntryView } from "@/components/inbox-unified/InboxEntryView";
import { InboxSourcesContext, type InboxSourcesValue } from "@/components/inbox-unified/inbox-sources-context";
import { getAgentAvatarFallback } from "@/lib/agentAvatar";
import { entryClockLabel, entryTimeLabel } from "@/lib/inbox/inbox-entry-thread";
import { waitingRowOf, type InboxRequest } from "@/lib/inbox/inbox-model";
import { openInbox, resetInboxPanelForTests, useInboxPanelState } from "@/lib/inbox/inbox-open";

function PanelOpenProbe() {
  return <span data-testid="panel-open">{String(useInboxPanelState().open)}</span>;
}

const VAULT_FIXTURES = JSON.parse(
  readFileSync(path.resolve(__dirname, "../../../runtime/test/fixtures/operator-inbox-vault-requests.json"), "utf8"),
) as Record<"accessApprovedHistory" | "capabilityDeniedHistory", Record<string, unknown>>;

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
  render(
    <MemoryRouter>
      <InboxEntryView {...props} />
    </MemoryRouter>,
  );
  return props;
}

const sent = (method: string) => state.calls.filter((c) => c.method === method);

beforeEach(() => {
  resetInboxPanelForTests();
  state.calls = [];
  state.inboxEntry = undefined;
  state.threadProps = null;
  state.runAction.mockClear();
  state.lastActionRunnerOpts = undefined;
  state.respond = { ok: true, payload: { ok: true } };
  state.active = { ts: 0, runs: [], queue: {}, resources: null };
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => cleanup());

const card = () => screen.getByTestId("inbox-entry-card");

describe("the Inbox entry view", () => {
  it("draws the entry as one card: who asks, the title once, the one-liner, the description and the body in full", async () => {
    state.thread = threadOf({
      ...OPEN,
      tagline: "Merge lands it in the next roll.",
      context: "It stops a queued message being sent twice after a reconnect. Hawk found nothing blocking.",
    });
    const props = mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(card().querySelector("img")?.getAttribute("src")).toBe("https://example.test/lumi.png");
    expect(card().textContent).toContain("Lumi");
    expect(screen.getAllByText("Merge the composer queue fix into main?")).toHaveLength(1);
    expect(screen.getByText("Merge lands it in the next roll.")).toBeTruthy();
    expect(screen.getByTestId("inbox-entry-description").textContent).toContain("It stops a queued message being sent twice");
    expect(screen.getByTestId("inbox-entry-body").textContent).toContain("I recommend Merge.");
    // The top bar says where you are; the title is the card's alone.
    expect(props.onTitle).toHaveBeenCalledWith("Inbox");
    expect(props.onTitle).not.toHaveBeenCalledWith("Merge the composer queue fix into main?");
  });

  it("gives each choice its own effect beside its button, the recommended one first", async () => {
    state.thread = threadOf(OPEN);
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());
    const rows = [...screen.getByTestId("inbox-entry-choices").querySelectorAll("li")].map((li) => li.textContent);
    expect(rows).toEqual(["MergeMerge lands it in the next roll", "HoldHold keeps it on its branch until you say"]);
    expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy();
  });

  it("before any reply: no conversation, the entry at the top (not centred), the composer under it", async () => {
    state.thread = threadOf(OPEN);
    mount();
    await waitFor(() => expect(state.threadProps?.readOnly).toBe(false));
    expect(state.inboxEntry?.messages).toEqual([]);
    expect(state.threadProps).toMatchObject({ readOnly: false, hideModelControls: true, hideSpeakBack: true, hideQuickActions: true, placeholder: "Ask Lumi about this..." });
    expect(state.threadProps?.centerOnEmpty).toBeUndefined();
    expect(screen.queryByTestId("inbox-entry-conversation")).toBeNull();
    expect(screen.getByTestId("composer")).toBeTruthy();
  });

  it("opens on the card, not scrolled down to the last reply, and lets the card's top line wrap", async () => {
    state.thread = threadOf(OPEN);
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(state.threadProps?.openAtTop).toBe(true);
    // On a phone the project and due date go to a second line, never behind an ellipsis.
    expect(screen.getByTestId("inbox-entry-who").className).not.toMatch(/\btruncate\b/);
    expect(screen.getByTestId("inbox-entry-card").querySelector("header")?.className).toMatch(/\bflex-wrap\b/);
  });

  it("after a reply: the card, then the Conversation line, then only the replies; the body is never a bubble", async () => {
    state.thread = threadOf(OPEN, {
      messages: [
        { id: "m1", role: "operator", at: "2026-12-16T12:05:00.000Z", parts: [{ type: "text", text: "Does it change typing?" }] },
        { id: "m2", role: "agent", at: "2026-12-16T12:06:00.000Z", parts: [{ type: "text", text: "No." }] },
      ],
    });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation")).toBeTruthy());
    expect(state.inboxEntry?.messages?.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(screen.getByTestId("inbox-entry-card")).toBeTruthy();
    expect(screen.getByTestId("inbox-entry-body").textContent).toContain("I recommend Merge.");
  });

  it("shows an agent's edit as an edit, with the earlier version on a press", async () => {
    state.thread = threadOf({
      ...OPEN,
      updatedAt: new Date(new Date().setHours(10, 46, 0, 0)).toISOString(),
      revisions: [{ revision: 2, updatedAt: "2026-12-16T21:56:00.000Z", question: OPEN.question, body: { markdown: "The brief is ready. (No link.)" } }],
    });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-updated").textContent).toBe("Updated 10:46"));
    expect(screen.queryByTestId("inbox-entry-earlier")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "See the earlier version" }));
    });
    expect(screen.getByTestId("inbox-entry-earlier").textContent).toContain("The brief is ready. (No link.)");
    expect(screen.getByRole("button", { name: "Hide the earlier version" })).toBeTruthy();
  });

  it("gives the runtime this entry as its sender", async () => {
    state.thread = threadOf(OPEN);
    mount();
    await waitFor(() => expect(state.inboxEntry?.requestId).toBe("req-1"));
  });

  it("hands the runtime the working sign while a reply here is being answered, and none once settled or read-only", async () => {
    // As operator.inboxThread answers after the operator's reply was accepted (registry.ts replyToRequest).
    const answering = { conversationState: "answering", replyTurnRunId: "run-7", replyTurnAt: new Date().toISOString() };
    state.thread = threadOf({ ...OPEN, ...answering }, { conversationState: "answering" });
    mount();
    await waitFor(() => expect(state.inboxEntry?.working).toBe("running"));

    cleanup();
    state.inboxEntry = undefined;
    state.thread = threadOf(
      { ...OPEN, ...answering, status: "answered", answer: "Merge", answeredAt: new Date().toISOString() },
      { conversationState: "answering" },
    );
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(state.inboxEntry?.working ?? null).toBeNull();

    cleanup();
    state.inboxEntry = undefined;
    state.thread = threadOf({ ...OPEN, ...answering, tags: ["recipient:other"] }, { conversationState: "answering" });
    mount("others");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(state.inboxEntry?.working ?? null).toBeNull();
  });

  it("says a reply waits its turn only when the agent's session is busy with another run, from the accept's session", async () => {
    const replySession = "agent:planner:main";
    // As sessions.active answers (listActiveSessionRuns): Lumi is mid-answer on the reply's own session.
    state.active = {
      ts: Date.now(),
      runs: [{ sessionKey: replySession, sessionId: "s-1", runId: "run-busy", agentId: "planner", projectId: "default", startedAt: Date.now() - 20_000, origin: "chat" }],
      queue: { budget: 4, reservedInteractive: 1, executing: 1, backgroundHeld: 0, holds: [], waiting: [] },
      resources: null,
    };
    state.thread = threadOf(OPEN);
    mount();
    await waitFor(() => expect(state.inboxEntry?.requestId).toBe("req-1"));
    const entry = state.inboxEntry as unknown as { onReplied: (result: Record<string, unknown>) => void };
    // As operator.replyToRequest answers (server-methods/operator.ts).
    act(() =>
      entry.onReplied({ requestId: "req-1", runId: "run-8", userMessageId: "m-8", sessionKey: replySession, replyTurnAt: new Date().toISOString(), request: { id: "req-1" } }),
    );
    expect(state.inboxEntry?.working).toBe("starting");
    await waitFor(() => expect(sent("sessions.active")).toHaveLength(1));
    await waitFor(() => expect(state.inboxEntry?.working).toBe("waiting"), { timeout: 3000 });
  });

  it("has the list read again once opening it has marked it read, so the badge loses its red", async () => {
    state.thread = threadOf(OPEN, { unread: true });
    const props = mount();
    await waitFor(() => expect(props.onChanged).toHaveBeenCalledTimes(1));
    expect(sent("operator.markNoticesRead")).toEqual([{ method: "operator.markNoticesRead", params: { requestIds: ["req-1"] } }]);
  });

  it("keeps his Mark unread when a reply lands while the entry is still open", async () => {
    // Only this entry's own subscriptions, none of an earlier test's.
    gateway.on.mockClear();
    state.thread = threadOf(OPEN);
    const props = mount();
    const more = await screen.findByRole("button", { name: "More for this entry" });
    fireEvent.keyDown(more, { key: "Enter" });
    const item = await screen.findByRole("menuitem", { name: "Mark unread" });
    await act(async () => {
      fireEvent.click(item);
    });
    const marked = { method: "operator.markNoticesRead", params: { requestIds: ["req-1"], unread: true } };
    expect(sent("operator.markNoticesRead")).toEqual([marked]);
    expect(props.onChanged).toHaveBeenCalledTimes(1);

    state.thread = threadOf({ ...OPEN, agentRepliedAt: "2026-12-24T14:00:00.000Z" }, { unread: true });
    const reads = sent("operator.inboxThread").length;
    const subscriptions = gateway.on.mock.calls as unknown as Array<[string, (change: unknown) => void]>;
    act(() => subscriptions.filter(([event]) => event === "arc.changed").forEach(([, tell]) => tell({ what: "session", reason: "question" })));
    await waitFor(() => expect(sent("operator.inboxThread").length).toBeGreaterThan(reads), { timeout: 3000 });
    await act(async () => undefined);
    expect(sent("operator.markNoticesRead")).toEqual([marked]);
  });

  it("answers by button with the entry's revision, then the list reads again", async () => {
    state.thread = threadOf(OPEN);
    const props = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Recommended: Merge" }));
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

  it("is read-only when waiting on others: no sender, no choices, no composer, Dismiss kept", async () => {
    state.thread = threadOf({ ...OPEN, tags: ["recipient:other"] });
    mount("others");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(state.inboxEntry?.requestId).toBe("");
    expect(state.threadProps?.readOnly).toBe(true);
    expect(screen.queryByTestId("inbox-entry-choices")).toBeNull();
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More for this entry" })).toBeNull();
  });

  it("shows a settled entry's outcome in the card, read-only, with nothing to press", async () => {
    state.thread = threadOf({ ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z" });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(card().contains(screen.getByTestId("inbox-entry-outcome"))).toBe(true);
    expect(state.inboxEntry?.requestId).toBe("");
    expect(screen.queryByTestId("inbox-entry-choices")).toBeNull();
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("keeps heldReplies and heldRequestId on a settled entry while keeping requestId blank", async () => {
    const held = [
      {
        deliveryId: "del-ans-1",
        idempotencyKey: "inbox-answer:req-1:1",
        sessionKey: "agent:planner:main",
        kind: "answer",
        state: "held",
        words: "Merge",
        fileNames: [],
        deliveryIssue: "The provider does not offer this model on the connected account.",
        createdAt: "2026-12-16T12:20:00.000Z",
        updatedAt: "2026-12-16T12:21:00.000Z",
      },
    ];
    state.thread = threadOf(
      { ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z", conversationState: "not_delivered" },
      { conversationState: "not_delivered", heldReplies: held },
    );
    mount("waiting");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(state.inboxEntry?.requestId).toBe("");
    expect(state.inboxEntry?.heldRequestId).toBe("req-1");
    expect(state.inboxEntry?.heldReplies).toEqual(held);
  });

  it("folds a settled entry's conversation behind its count, and opens it on a press", async () => {
    state.thread = threadOf(
      { ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z" },
      {
        messages: [
          { id: "m1", role: "operator", at: "2026-12-16T12:05:00.000Z", parts: [{ type: "text", text: "Which tests?" }] },
          { id: "m2", role: "agent", at: "2026-12-16T12:06:00.000Z", parts: [{ type: "text", text: "All 41." }] },
        ],
      },
    );
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation-folded").textContent).toContain("Conversation · 2 messages"));
    expect(state.inboxEntry?.messages).toEqual([]);
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-entry-conversation-folded"));
    });
    await waitFor(() => expect(state.inboxEntry?.messages).toHaveLength(2));
    expect(screen.getByTestId("inbox-entry-conversation")).toBeTruthy();
  });

  it("offers choices but no composer when the entry has no one to reply to", async () => {
    state.thread = threadOf(OPEN, { replyTarget: undefined });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(state.inboxEntry?.requestId).toBe("");
    expect(state.threadProps?.readOnly).toBe(true);
  });

  it("runs an action prompt from the card through the shared runner", async () => {
    state.thread = threadOf({ ...OPEN, options: [], action: { kind: "open_path", path: "/settings", label: "Open settings" } });
    const props = mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Open settings" })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    });
    expect(state.runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1", action: { kind: "open_path", path: "/settings", label: "Open settings" } }));
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled());
  });

  it("runs open_chat only when its button is pressed, closes the pop-up or phone sheet without calling onBack, and does not pop history on the page", async () => {
    const openChatAction = {
      kind: "open_chat",
      agentId: "main",
      prompt: "Help me move my router accounts.",
      label: "Help me move them",
    };
    const notice = {
      status: "pending",
      question: "Move router accounts to Accounts & Pools when you are ready.",
      source: { kind: "agent", agentId: "system" },
      expectReply: false,
      inboxKind: "notice",
      createdAt: "2026-12-29T06:00:00.000Z",
      action: openChatAction,
    };

    for (const form of ["panel", "phone", "page"] as const) {
      cleanup();
      resetInboxPanelForTests();
      state.runAction.mockClear();
      state.thread = threadOf(notice, { body: null, messages: [], replyTarget: undefined });
      if (form !== "page") openInbox("req-1");
      const onBack = vi.fn();
      const onChanged = vi.fn();
      render(
        <>
          <PanelOpenProbe />
          <InboxEntryView
            entryId="req-1"
            allProjects={false}
            from="waiting"
            row={null}
            form={form}
            onBack={onBack}
            onChanged={onChanged}
            onTitle={vi.fn()}
          />
        </>,
      );

      const button = await screen.findByRole("button", { name: "Help me move them" });
      expect(screen.getByTestId("inbox-entry-title").textContent).toBe(notice.question);
      expect(state.runAction).not.toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(button);
      });
      expect(state.runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1", action: openChatAction }));
      await waitFor(() => expect(onChanged).toHaveBeenCalled());

      act(() => {
        state.lastActionRunnerOpts?.onOpened?.();
      });
      expect(onBack).not.toHaveBeenCalled();
      expect(screen.getByTestId("panel-open").textContent).toBe("false");
    }
  });

  it("closes the pop-up or phone sheet without calling onBack when site_assist opens Help, stays put on settle, and moves on after restore_settings succeeds", async () => {
    const siteAssistAction = { kind: "site_assist", prompt: "Fix routing.", label: "Fix with Arc" };
    for (const form of ["panel", "phone", "page"] as const) {
      cleanup();
      resetInboxPanelForTests();
      state.runAction.mockClear();
      state.thread = threadOf(
        { ...OPEN, options: [], expectReply: false, action: siteAssistAction },
        { body: null, messages: [], replyTarget: undefined },
      );
      if (form !== "page") openInbox("req-1");
      const onBack = vi.fn();
      const onSettled = vi.fn();
      render(
        <>
          <PanelOpenProbe />
          <InboxEntryView
            entryId="req-1"
            allProjects={false}
            from="waiting"
            row={null}
            form={form}
            onBack={onBack}
            onChanged={vi.fn()}
            onTitle={vi.fn()}
            onSettled={onSettled}
          />
        </>,
      );
      await screen.findByRole("button", { name: "Fix with Arc" });
      expect(state.runAction).not.toHaveBeenCalled();
      act(() => {
        state.lastActionRunnerOpts?.onOpened?.();
      });
      expect(onBack).not.toHaveBeenCalled();
      expect(onSettled).not.toHaveBeenCalled();
      expect(screen.getByTestId("panel-open").textContent).toBe("false");
    }

    cleanup();
    state.calls = [];
    state.runAction.mockClear();
    const restoreAction = { kind: "restore_settings", label: "Restore my settings" };
    state.thread = threadOf(
      { ...OPEN, options: [], expectReply: false, action: restoreAction },
      { body: null, messages: [], replyTarget: undefined },
    );
    const onSettled = vi.fn();
    const onChanged = vi.fn();
    render(
      <InboxEntryView
        entryId="req-1"
        allProjects={false}
        from="waiting"
        row={null}
        form="page"
        onBack={vi.fn()}
        onChanged={onChanged}
        onTitle={vi.fn()}
        onSettled={onSettled}
      />,
    );
    const restoreBtn = await screen.findByRole("button", { name: "Restore my settings" });
    expect(state.runAction).not.toHaveBeenCalled();
    const readsBefore = sent("operator.inboxThread").length;
    state.thread = threadOf(
      {
        ...OPEN,
        options: [],
        expectReply: false,
        action: restoreAction,
        status: "cancelled",
        cancelReason: "action_opened",
        cancelledAt: "2026-12-29T06:05:00.000Z",
      },
      { body: null, messages: [], replyTarget: undefined },
    );
    await act(async () => {
      fireEvent.click(restoreBtn);
    });
    expect(state.runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "req-1", action: restoreAction }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    await waitFor(() => expect(sent("operator.inboxThread").length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
  });

  it("marks a Vault entry opened directly read, honours Mark unread, and marks read on its action button", async () => {
    const markEntryRead = vi.fn(async () => undefined);
    const vaultReq = {
      ...OPEN,
      id: "vault-direct-1",
      expectReply: false,
      unread: false,
      options: [],
      vaultRequest: { kind: "access", id: "vreq-direct-1" },
      action: { kind: "open_path", path: "/manage/vault?request=vreq-direct-1", label: "Review in Vault" },
    };
    state.thread = threadOf(vaultReq, { id: "vault-direct-1", unread: false });
    const onChanged = vi.fn();
    render(
      <InboxSourcesContext.Provider value={{ markEntryRead } as unknown as InboxSourcesValue}>
        <InboxEntryView
          entryId="vault-direct-1"
          allProjects={false}
          from="waiting"
          row={null}
          form="panel"
          onBack={vi.fn()}
          onChanged={onChanged}
          onTitle={vi.fn()}
        />
      </InboxSourcesContext.Provider>,
    );

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(sent("operator.markNoticesRead")).toEqual([{ method: "operator.markNoticesRead", params: { requestIds: ["vault-direct-1"] } }]);

    // Mark unread asks the server and refreshes the list.
    const more = await screen.findByRole("button", { name: "More for this entry" });
    fireEvent.keyDown(more, { key: "Enter" });
    const markUnreadItem = await screen.findByRole("menuitem", { name: "Mark unread" });
    await act(async () => {
      fireEvent.click(markUnreadItem);
    });
    expect(sent("operator.markNoticesRead")).toContainEqual({
      method: "operator.markNoticesRead",
      params: { requestIds: ["vault-direct-1"], unread: true },
    });

    // Pressing its action button marks it read again.
    fireEvent.click(await screen.findByRole("button", { name: "Review in Vault" }));
    expect(markEntryRead).toHaveBeenCalledWith(expect.objectContaining({ id: "vault-direct-1" }));
  });

  it("hides in the body's cards only the actions the entry lifted into its choices", async () => {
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
  // The body is optional for the agent ("when the description is enough, write no body"): the card still says what
  // the entry is, from its title and one-liner, and no chat empty text shows.
  const INFO = {
    status: "pending",
    question: "Nightly memory upkeep finished",
    tagline: "212 notes merged, 9 removed as duplicates.",
    inboxKind: "info",
    expectReply: false,
    source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
    createdAt: "2026-12-16T12:00:00.000Z",
  };

  it("an information entry with no body is its card: title, one-liner and what it is", async () => {
    // The server's shape for an information entry (`informOwnEntry` writes it `cancelled` with `info_only` and unread,
    // and `toRequest` sends it so): it is information, never "Withdrawn", and the code never shows. Opening it reads it,
    // which is what the plan's single Done would do, so it offers no button.
    const SERVED = {
      ...INFO,
      status: "cancelled",
      cancelReason: "info_only",
      cancelledAt: "2026-12-16T12:00:00.000Z",
      unread: true,
      tags: ["source:agent", "kind:notice", "recipient:operator"],
    };
    delete (SERVED as Record<string, unknown>).inboxKind;
    state.thread = threadOf(SERVED, { body: null, messages: [], replyTarget: undefined, unread: true });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(screen.getByTestId("inbox-entry-title").textContent).toBe("Nightly memory upkeep finished");
    expect(screen.getByText("212 notes merged, 9 removed as duplicates.")).toBeTruthy();
    expect(screen.queryByTestId("inbox-entry-body")).toBeNull();
    const outcome = await screen.findByTestId("inbox-entry-outcome");
    expect(outcome.textContent).toContain("Information");
    expect(outcome.textContent).toContain("Nothing to answer");
    expect(outcome.textContent).not.toMatch(/Withdrawn|info_only/);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(state.inboxEntry?.messages).toEqual([]);
    expect(state.threadProps?.readOnly).toBe(true);
    // The card's own outcome line already says "Information · Nothing to answer": no extra footer notice.
    expect(state.threadProps?.readOnlyNotice).toBeNull();
    expect(screen.queryByText("Nothing to answer here.")).toBeNull();
    expect(screen.queryByText("This entry is settled.")).toBeNull();
  });

  it("shows revision 2's body at once and refreshes the thread when the list row is ahead of a stale thread read", async () => {
    // Thread read returned revision 1 (no body, Explain more pressed).
    const rev1 = { ...OPEN, revision: 1, context: "Short context line.", explainRequestedAt: "2026-12-21T11:40:29.000Z" };
    const rev2 = {
      ...OPEN,
      revision: 2,
      context: "Short context line.",
      body: { markdown: "## What happened\nThe code check used 4.4 GB on the NAS." },
      revisions: [{ revision: 1, updatedAt: "2026-12-21T11:19:00.000Z", question: OPEN.question, context: "Short context line." }],
      updatedAt: "2026-12-21T11:40:41.000Z",
    };
    state.thread = threadOf(rev1, { revision: 1, body: null });
    const baseProps = {
      entryId: "req-1",
      allProjects: false,
      from: "waiting" as const,
      form: "panel" as const,
      onBack: vi.fn(),
      onChanged: vi.fn(),
      onTitle: vi.fn(),
    };
    const { rerender } = render(<InboxEntryView {...baseProps} row={null} />);
    await waitFor(() => expect(screen.getByText("Asked to explain")).toBeTruthy());
    expect(screen.queryByTestId("inbox-entry-body")).toBeNull();
    const readsBefore = sent("operator.inboxThread").length;

    // The server now holds revision 2, and the list row delivers revision 2 before the entry's own subscription fires.
    state.thread = threadOf(rev2, { revision: 2, body: rev2.body });
    rerender(<InboxEntryView {...baseProps} row={{ id: "req-1", raw: rev2 } as never} />);

    // The newest body shows immediately, "Asked to explain" resets, and the view refreshes its thread read.
    await waitFor(() => expect(screen.getByTestId("inbox-entry-body").textContent).toContain("4.4 GB on the NAS"));
    expect(screen.queryByText("Asked to explain")).toBeNull();
    expect(screen.getByRole("button", { name: "Explain more" })).toBeTruthy();
    await waitFor(() => expect(sent("operator.inboxThread").length).toBeGreaterThan(readsBefore));
  });

  it("a settled entry with no body shows its card and outcome", async () => {
    state.thread = threadOf({ ...INFO, status: "answered", answeredAt: "2026-12-16T12:20:00.000Z" }, { body: null, messages: [] });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(screen.getByTestId("inbox-entry-title").textContent).toBe("Nightly memory upkeep finished");
  });

  it("an answered question still says it is settled", async () => {
    const QUESTION = { ...INFO, inboxKind: undefined, expectReply: true, tags: ["source:agent", "kind:question", "recipient:operator"] };
    state.thread = threadOf({ ...QUESTION, status: "answered", answer: "Yes", answeredAt: "2026-12-16T12:20:00.000Z" }, { body: null, messages: [] });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(state.threadProps?.readOnlyNotice).toBe("This entry is settled.");
  });

  it("an entry that ran out of time says it has expired", async () => {
    state.thread = threadOf({ ...OPEN, status: "timed_out" }, { body: null, messages: [] });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(state.threadProps?.readOnlyNotice).toBe("This entry has expired.");
  });

  it("says Withdrawn once in the outcome footer of a withdrawn entry, matching the list row wording", async () => {
    state.thread = threadOf(
      {
        ...OPEN,
        status: "cancelled",
        cancelledAt: "2026-12-21T12:00:00.000Z",
        cancelReason: "withdrawn by the asking chat: the operator answered it in the chat",
      },
      { body: null, messages: [] },
    );
    mount("history");
    const outcome = await screen.findByTestId("inbox-entry-outcome");
    expect(outcome.textContent).toBe("Withdrawn by Lumi· the operator answered it in the chat");
    expect(outcome.textContent?.match(/withdrawn/gi)).toHaveLength(1);
    expect(state.threadProps?.readOnlyNotice).toBe("This entry was withdrawn.");

    cleanup();
    state.thread = threadOf(
      {
        ...OPEN,
        status: "cancelled",
        cancelledAt: "2026-12-21T12:00:00.000Z",
        cancelReason: "withdrawn by the asking chat:",
      },
      { body: null, messages: [] },
    );
    mount("history");
    const bare = await screen.findByTestId("inbox-entry-outcome");
    expect(bare.textContent).toBe("Withdrawn by Lumi");
    expect(bare.textContent?.match(/withdrawn/gi)).toHaveLength(1);
  });
});

describe("settling an entry while it is open moves the Inbox on (Frank, 17 Dec 2026)", () => {
  // Answered as the runtime sends it after `operator.respondToRequest`: status answered, with the answer and when.
  const ANSWERED = { ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:05:00.000Z" };

  function mountSettling(from: "waiting" | "history" = "waiting") {
    const props = {
      entryId: "req-1",
      allProjects: false,
      from,
      row: null,
      form: "page" as const,
      onBack: vi.fn(),
      onChanged: vi.fn(),
      onTitle: vi.fn(),
      onSettled: vi.fn(),
    };
    render(
    <MemoryRouter>
      <InboxEntryView {...props} />
    </MemoryRouter>,
  );
    return props;
  }

  it("a choice that settles it calls onSettled once, after the entry reads back settled", async () => {
    state.thread = threadOf(OPEN);
    const props = mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    expect(props.onSettled).not.toHaveBeenCalled();
    state.thread = threadOf(ANSWERED);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Recommended: Merge" }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
    expect(props.onBack).not.toHaveBeenCalled();
  });

  it("settled elsewhere while open (another device, the agent closing it) moves on too", async () => {
    state.thread = threadOf(OPEN);
    const props = mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    state.thread = threadOf({ ...OPEN, status: "closed", closedAt: "2026-12-16T12:06:00.000Z" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Explain more/ }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
  });

  it("Dismiss moves on rather than back to the list, Undo still offered", async () => {
    state.thread = threadOf(OPEN);
    const props = mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
    expect(props.onBack).not.toHaveBeenCalled();
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatch(/^Dismissed/);
  });

  it("closed elsewhere while he has words in the composer: it stays, so nothing he typed vanishes", async () => {
    state.thread = threadOf(OPEN);
    const props = mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    // As the composer tells it: he is typing a reply.
    act(() => state.inboxEntry?.onDraft?.("Hold on, one more thing about the"));
    state.thread = threadOf({ ...OPEN, status: "closed", closedAt: "2026-12-16T12:06:00.000Z" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Explain more/ }));
    });
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(props.onSettled).not.toHaveBeenCalled();
    expect(props.onBack).not.toHaveBeenCalled();
  });

  it("keeps his unsent words on screen under the read-only notice, with Copy", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    state.thread = threadOf(OPEN);
    mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    act(() => state.inboxEntry?.onDraft?.("Hold on, one more thing about\nthe roll"));
    state.thread = threadOf({ ...OPEN, status: "closed", closedAt: "2026-12-16T12:06:00.000Z" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Explain more/ }));
    });
    const unsent = await screen.findByTestId("inbox-entry-unsent");
    expect(unsent.textContent).toContain("Your unsent words:");
    expect(unsent.querySelector("p")?.textContent).toBe("Hold on, one more thing about\nthe roll");
    expect(screen.getByText("This entry was closed while you were writing.")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(writeText).toHaveBeenCalledWith("Hold on, one more thing about\nthe roll");
    await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Copied"));
  });

  it("shows no unsent words when there were none: a plain settled line", async () => {
    state.thread = threadOf(OPEN);
    mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    state.thread = threadOf({ ...OPEN, status: "closed", closedAt: "2026-12-16T12:06:00.000Z" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Explain more/ }));
    });
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(screen.queryByTestId("inbox-entry-unsent")).toBeNull();
  });

  it("his own press still moves on with words in the composer", async () => {
    state.thread = threadOf(OPEN);
    const props = mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    act(() => state.inboxEntry?.onDraft?.("A note I didn't send"));
    state.thread = threadOf(ANSWERED);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Recommended: Merge" }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
  });

  it("a draft he cleared does not hold him: closed elsewhere then moves on", async () => {
    state.thread = threadOf(OPEN);
    const props = mountSettling();
    await waitFor(() => expect(screen.getByRole("button", { name: "Recommended: Merge" })).toBeTruthy());
    act(() => state.inboxEntry?.onDraft?.("Typed"));
    act(() => state.inboxEntry?.onDraft?.(""));
    state.thread = threadOf({ ...OPEN, status: "closed", closedAt: "2026-12-16T12:06:00.000Z" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Explain more/ }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
  });

  it("an entry opened already settled stays put", async () => {
    state.thread = threadOf(ANSWERED);
    const props = mountSettling("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(props.onSettled).not.toHaveBeenCalled();
  });
});

describe("sender mark, flow conversation label and settled level on the card", () => {
  const REPLIES = [
    { id: "m1", role: "operator", at: "2026-12-16T12:05:00.000Z", parts: [{ type: "text", text: "Can this wait?" }] },
    { id: "m2", role: "agent", at: "2026-12-16T12:06:00.000Z", parts: [{ type: "text", text: "Yes, until tomorrow." }] },
  ];

  it("draws Arc with its letter A and no img", async () => {
    state.thread = threadOf(
      { ...OPEN, source: { kind: "agent", agentId: "system" } },
      { replyTarget: undefined },
    );
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    const header = card().querySelector("header") as HTMLElement;
    expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Arc");
    expect(header.querySelector("img")).toBeNull();
    expect(header.firstElementChild?.textContent).toBe("A");
  });

  it("draws a flow without an owner agent with its own name and letter and no img", async () => {
    state.thread = threadOf(
      { ...OPEN, source: { kind: "flow", runId: "r-1", dispatchId: "d-1", stepName: "approve", flowName: "Invoice approval" } },
      { replyTarget: undefined },
    );
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    const header = card().querySelector("header") as HTMLElement;
    expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Invoice approval");
    expect(header.querySelector("img")).toBeNull();
    expect(header.firstElementChild?.textContent).toBe("I");
  });

  it("draws a flow with an owner agent with the flow's name and letter, while keeping the owner as the reply target", async () => {
    state.thread = threadOf(
      {
        ...OPEN,
        source: { kind: "flow", runId: "r-2", dispatchId: "d-2", stepName: "approve", flowName: "Deploy gate", ownerAgentId: "planner" },
      },
      { replyTarget: REPLY_TARGET },
    );
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    const header = card().querySelector("header") as HTMLElement;
    expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Deploy gate");
    expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Lumi");
    expect(header.querySelector("img")).toBeNull();
    expect(header.firstElementChild?.textContent).toBe("D");
    expect(state.threadProps?.placeholder).toBe("Ask Lumi about this...");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed · Lumi will be told in 10s", expect.any(Object)));
  });

  it("labels the conversation line with the owner agent on a flow that has one, open and folded, and plain Conversation otherwise", async () => {
    const ownedFlow = {
      ...OPEN,
      source: { kind: "flow", runId: "r-2", dispatchId: "d-2", stepName: "approve", flowName: "Deploy gate", ownerAgentId: "planner" },
    };
    state.thread = threadOf(ownedFlow, { replyTarget: REPLY_TARGET, messages: REPLIES });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation").textContent).toBe("Conversation with Lumi"));

    cleanup();
    state.thread = threadOf(
      { ...ownedFlow, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z" },
      { replyTarget: REPLY_TARGET, messages: REPLIES },
    );
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation-folded").textContent).toContain("Conversation with Lumi · 2 messages"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("inbox-entry-conversation-folded"));
    });
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation").textContent).toBe("Conversation with Lumi"));

    cleanup();
    const unownedFlow = {
      ...OPEN,
      source: { kind: "flow", runId: "r-1", dispatchId: "d-1", stepName: "approve", flowName: "Invoice approval" },
    };
    state.thread = threadOf(unownedFlow, { replyTarget: undefined, messages: REPLIES });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation").textContent).toBe("Conversation"));

    cleanup();
    state.thread = threadOf(
      { ...unownedFlow, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z" },
      { replyTarget: undefined, messages: REPLIES },
    );
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation-folded").textContent).toContain("Conversation · 2 messages"));
    expect(screen.getByTestId("inbox-entry-conversation-folded").textContent).not.toContain("with");

    cleanup();
    state.thread = threadOf(OPEN, { replyTarget: REPLY_TARGET, messages: REPLIES });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation").textContent).toBe("Conversation"));

    cleanup();
    state.thread = threadOf(
      { ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z" },
      { replyTarget: REPLY_TARGET, messages: REPLIES },
    );
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-conversation-folded").textContent).toContain("Conversation · 2 messages"));
    expect(screen.getByTestId("inbox-entry-conversation-folded").textContent).not.toContain("with");
  });

  it("keeps the roster agent's picture on the card and swaps to its fallback when it fails to load", async () => {
    state.thread = threadOf({ ...OPEN, source: { kind: "agent", agentId: "planner" } });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Lumi");
    const img = card().querySelector("header img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute("src")).toBe("https://example.test/lumi.png");

    fireEvent.error(img);
    expect(img.getAttribute("src")).toBe(
      getAgentAvatarFallback({ id: "planner", name: "Lumi", identity: { avatarUrl: "https://example.test/lumi.png" } }),
    );
  });

  it("keeps Low, Urgent, Info and Normal levels on settled entries, with no due time or urgent reason", async () => {
    const futureDeadline = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const settledBase = { ...OPEN, status: "answered", answer: "Merge", answeredAt: "2026-12-16T12:20:00.000Z", deadline: futureDeadline };

    state.thread = threadOf({ ...settledBase, urgency: "low" });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(card().querySelector("[data-inbox-priority]")?.getAttribute("data-inbox-priority")).toBe("low");
    expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Due");

    cleanup();
    state.thread = threadOf({ ...settledBase, urgency: "urgent", reason: "Blocks tonight's deploy" });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(card().querySelector("[data-inbox-priority]")?.getAttribute("data-inbox-priority")).toBe("urgent");
    expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Due");
    expect(card().textContent).not.toContain("Blocks tonight's deploy");

    cleanup();
    state.thread = threadOf(
      {
        ...OPEN,
        status: "cancelled",
        cancelReason: "info_only",
        cancelledAt: "2026-12-16T12:20:00.000Z",
        expectReply: false,
        inboxKind: undefined,
        tags: ["source:agent", "kind:notice", "recipient:operator"],
      },
      { replyTarget: undefined },
    );
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(card().querySelector("[data-inbox-priority]")?.getAttribute("data-inbox-priority")).toBe("info");

    cleanup();
    state.thread = threadOf({ ...settledBase, urgency: "normal" });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
    expect(card().querySelector("[data-inbox-priority]")?.getAttribute("data-inbox-priority")).toBe("normal");
    expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Due");
  });

  it("says Was due for an open entry whose deadline has passed and Due when it is still ahead", async () => {
    const now = new Date(2026, 11, 17, 15, 0, 0).getTime();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const pastMs = new Date(2026, 11, 17, 14, 0, 0).getTime();
      const futureMs = new Date(2026, 11, 17, 16, 0, 0).getTime();

      state.thread = threadOf({ ...OPEN, deadline: new Date(pastMs).toISOString() });
      mount();
      await waitFor(() => expect(screen.getByTestId("inbox-entry-who")).toBeTruthy());
      expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Was due 14:00");
      expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("· Due ");

      cleanup();
      state.thread = threadOf({ ...OPEN, deadline: new Date(futureMs).toISOString() });
      mount();
      await waitFor(() => expect(screen.getByTestId("inbox-entry-who")).toBeTruthy());
      expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Due 16:00");
      expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Was due");

      cleanup();
      state.thread = threadOf({
        ...OPEN,
        status: "answered",
        answer: "Merge",
        answeredAt: new Date(now - 60_000).toISOString(),
        deadline: new Date(pastMs).toISOString(),
      });
      mount("history");
      await waitFor(() => expect(screen.getByTestId("inbox-entry-outcome")).toBeTruthy());
      expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Was due");
      expect(screen.getByTestId("inbox-entry-who").textContent).not.toContain("Due");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("answered entries with an outcome sentence and answer refusals", () => {
  const OFFER_OUTCOME = "Your default is now Opus 5.6. Change it back in Admin, Routing & Models.";
  const ANSWERED_AT = new Date(2026, 11, 22, 9, 42, 0, 0).toISOString();
  const OFFER_WAITING = {
    status: "pending",
    source: { kind: "system", id: "default-model-move", label: "Arc", projectId: "default" },
    projectId: "default",
    projectName: "Default Project",
    urgency: "low",
    question: "Switch your default model to Opus 5.6?",
    tagline: "It's available on your connection. Nothing changes unless you switch.",
    body: { markdown: "Until you switch, new chats here start on Opus 5.5." },
    options: ["Switch to Opus 5.6", "Keep Opus 5.5"],
    optionDetails: [
      { label: "Switch to Opus 5.6", effect: "Opus 5.6 takes Opus 5.5's place in your default order." },
      { label: "Keep Opus 5.5", effect: "Nothing changes. You can switch later in Admin, Routing & Models." },
    ],
    createdAt: new Date(2026, 11, 22, 9, 38, 0, 0).toISOString(),
  };
  const OFFER_ANSWERED = {
    ...OFFER_WAITING,
    status: "answered",
    answer: "Switch to Opus 5.6",
    answeredAt: ANSWERED_AT,
    outcome: OFFER_OUTCOME,
  };

  function mountOffer(from: "waiting" | "history" = "waiting") {
    const props = {
      entryId: "req-1",
      allProjects: false,
      from,
      row: null,
      form: "page" as const,
      onBack: vi.fn(),
      onChanged: vi.fn(),
      onTitle: vi.fn(),
      onSettled: vi.fn(),
    };
    render(
    <MemoryRouter>
      <InboxEntryView {...props} />
    </MemoryRouter>,
  );
    return props;
  }

  it("renders the waiting system offer with Arc's letter, Low level, two unrecommended choices and no reply box", async () => {
    state.thread = threadOf(OFFER_WAITING, { body: OFFER_WAITING.body, replyTarget: undefined });
    mountOffer();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());

    const header = card().querySelector("header") as HTMLElement;
    expect(screen.getByTestId("inbox-entry-who").textContent).toContain("Arc");
    expect(header.querySelector("img")).toBeNull();
    expect(header.firstElementChild?.textContent).toBe("A");
    expect(card().querySelector("[data-inbox-priority]")?.getAttribute("data-inbox-priority")).toBe("low");

    const rows = [...screen.getByTestId("inbox-entry-choices").querySelectorAll("li")].map((li) => li.textContent);
    expect(rows).toEqual([
      "Switch to Opus 5.6Opus 5.6 takes Opus 5.5's place in your default order.",
      "Keep Opus 5.5Nothing changes. You can switch later in Admin, Routing & Models.",
    ]);
    expect(screen.getByTestId("inbox-entry-choices").querySelector("[data-recommended='true']")).toBeNull();
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(state.threadProps?.readOnly).toBe(true);
  });

  it("reads an answered entry with an outcome as Settled with the sentence, Arc and the time, keeping Low", async () => {
    state.thread = threadOf(OFFER_ANSWERED, { body: OFFER_WAITING.body, replyTarget: undefined });
    mountOffer("history");
    const outcome = await screen.findByTestId("inbox-entry-outcome");
    expect(outcome.textContent).toContain("Settled");
    expect(outcome.textContent).toContain(`${OFFER_OUTCOME} · Arc, 09:42`);
    expect(outcome.textContent).not.toMatch(/\byou\b/i);
    expect(outcome.textContent).not.toContain("Switch to Opus 5.6");
    expect(card().querySelector("[data-inbox-priority]")?.getAttribute("data-inbox-priority")).toBe("low");
  });

  it("keeps answered entries without an outcome or with an empty outcome unchanged", async () => {
    for (const emptyOutcome of [undefined, ""]) {
      state.thread = threadOf(
        { ...OFFER_ANSWERED, outcome: emptyOutcome, answeredVia: "telegram" },
        { body: OFFER_WAITING.body, replyTarget: undefined },
      );
      mountOffer("history");
      const outcome = await screen.findByTestId("inbox-entry-outcome");
      expect(outcome.textContent).toContain("Answered");
      expect(outcome.textContent).toContain("Switch to Opus 5.6 · you, 09:42, from Telegram");
      cleanup();
    }
  });

  it("shows the outcome sentence in a 12-second toast once when answering returns one, and still moves on", async () => {
    state.thread = threadOf(OFFER_WAITING, { body: OFFER_WAITING.body, replyTarget: undefined });
    state.respond = { ok: true, payload: { ok: true, request: { id: "req-1", ...OFFER_ANSWERED } } };
    const props = mountOffer();
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch to Opus 5.6" })).toBeTruthy());

    state.thread = threadOf(OFFER_ANSWERED, { body: OFFER_WAITING.body, replyTarget: undefined });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch to Opus 5.6" }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast)).toHaveBeenCalledWith(OFFER_OUTCOME, { duration: 12_000 });
    expect((vi.mocked(toast).mock.calls[0]?.[1] as { action?: unknown } | undefined)?.action).toBeUndefined();
  });

  it("shows no toast when answering returns no outcome or an empty outcome, and still moves on", async () => {
    state.thread = threadOf(OFFER_WAITING, { body: OFFER_WAITING.body, replyTarget: undefined });
    state.respond = { ok: true, payload: { ok: true, request: { id: "req-1", ...OFFER_ANSWERED, outcome: "" } } };
    const props = mountOffer();
    await waitFor(() => expect(screen.getByRole("button", { name: "Keep Opus 5.5" })).toBeTruthy());

    state.thread = threadOf({ ...OFFER_ANSWERED, outcome: "" }, { body: OFFER_WAITING.body, replyTarget: undefined });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep Opus 5.5" }));
    });
    await waitFor(() => expect(props.onSettled).toHaveBeenCalledTimes(1));
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
  });

  it("shows a not_saved refusal message on the entry, shows no toast, stays open, and lets a second press send again", async () => {
    const refusalMessage = "Could not save your default model. Try again.";
    state.thread = threadOf(OFFER_WAITING, { body: OFFER_WAITING.body, replyTarget: undefined });
    state.respond = { ok: false, payload: { ok: false, error: "not_saved", message: refusalMessage } };
    const props = mountOffer();
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch to Opus 5.6" })).toBeTruthy());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Switch to Opus 5.6" }));
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(refusalMessage));
    expect(props.onSettled).not.toHaveBeenCalled();
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
    expect(sent("operator.respondToRequest")).toHaveLength(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Keep Opus 5.5" }));
    });
    await waitFor(() => expect(sent("operator.respondToRequest")).toHaveLength(2));
    expect(sent("operator.respondToRequest")[1].params).toEqual({ requestId: "req-1", answer: "Keep Opus 5.5", revision: 3 });
  });
});

describe("settled entry outcome marks", () => {
  const SETTLED_AT = "2026-12-22T08:42:00.000Z";

  async function renderSettledOutcome(request: Record<string, unknown>, replyTarget: typeof REPLY_TARGET | undefined = REPLY_TARGET) {
    state.thread = threadOf(request, { body: null, messages: [], replyTarget });
    mount("history");
    const outcome = await screen.findByTestId("inbox-entry-outcome");
    const svg = outcome.querySelector("svg");
    return { outcome, svg };
  }

  it("uses the muted cross mark (not a green tick) for denied Vault access and capability requests", async () => {
    for (const denied of [
      { ...VAULT_FIXTURES.accessApprovedHistory, cancelReason: "access_request_deny" },
      VAULT_FIXTURES.capabilityDeniedHistory,
    ]) {
      const { outcome, svg } = await renderSettledOutcome(denied, undefined);
      expect(outcome.textContent).toContain("Denied");
      expect(outcome.getAttribute("data-outcome-kind")).toBe("denied");
      expect(outcome.getAttribute("data-outcome-mark")).toBe("x");
      expect(svg?.classList.contains("lucide-x")).toBe(true);
      expect(svg?.classList.contains("lucide-check")).toBe(false);
      expect(svg?.getAttribute("class") ?? "").toContain("text-muted-foreground");
      expect(svg?.getAttribute("class") ?? "").not.toContain("--status-done");
      cleanup();
    }
  });

  it("keeps the green tick for approved, answered, settled-in-conversation and opened entries", async () => {
    const cases: Array<{ kind: string; word: string; request: Record<string, unknown> }> = [
      { kind: "approved", word: "Approved", request: VAULT_FIXTURES.accessApprovedHistory },
      {
        kind: "approved",
        word: "Approved",
        request: { ...VAULT_FIXTURES.capabilityDeniedHistory, cancelReason: "capability_request_approve" },
      },
      {
        kind: "answered",
        word: "Answered",
        request: { ...OPEN, status: "answered", answer: "Merge", answeredAt: SETTLED_AT },
      },
      {
        kind: "settled_in_conversation",
        word: "Settled",
        request: { ...OPEN, status: "closed", outcome: "Merged after review.", closedAt: SETTLED_AT },
      },
      {
        kind: "opened",
        word: "Opened",
        request: { ...OPEN, status: "cancelled", cancelReason: "action_opened", cancelledAt: SETTLED_AT },
      },
    ];
    for (const item of cases) {
      const { outcome, svg } = await renderSettledOutcome(item.request);
      expect(outcome.textContent).toContain(item.word);
      expect(outcome.getAttribute("data-outcome-kind")).toBe(item.kind);
      expect(outcome.getAttribute("data-outcome-mark")).toBe("check");
      expect(svg?.classList.contains("lucide-check")).toBe(true);
      expect(svg?.getAttribute("class") ?? "").toContain("text-[hsl(var(--status-done))]");
      cleanup();
    }
  });

  it("uses quiet non-tick marks for dismissed, withdrawn, expired, information and test entries", async () => {
    const cases: Array<{ kind: string; mark: string; iconClass: string; word: string; request: Record<string, unknown> }> = [
      {
        kind: "dismissed",
        mark: "x",
        iconClass: "lucide-x",
        word: "Dismissed",
        request: { ...OPEN, status: "dismissed", dismissedAt: SETTLED_AT },
      },
      {
        kind: "withdrawn",
        mark: "minus",
        iconClass: "lucide-minus",
        word: "Withdrawn",
        request: { ...OPEN, status: "cancelled", cancelReason: "No longer needed", cancelledAt: SETTLED_AT },
      },
      {
        kind: "expired",
        mark: "clock",
        iconClass: "lucide-clock",
        word: "Expired",
        request: { ...OPEN, status: "timed_out", updatedAt: SETTLED_AT },
      },
      {
        kind: "expired",
        mark: "clock",
        iconClass: "lucide-clock",
        word: "Expired",
        request: { ...VAULT_FIXTURES.accessApprovedHistory, cancelReason: "access_request_expired" },
      },
      {
        kind: "info",
        mark: "info",
        iconClass: "lucide-info",
        word: "Information",
        request: {
          ...OPEN,
          status: "cancelled",
          cancelReason: "info_only",
          cancelledAt: SETTLED_AT,
          expectReply: false,
          inboxKind: undefined,
          tags: ["source:agent", "kind:notice", "recipient:operator"],
        },
      },
      {
        kind: "test",
        mark: "info",
        iconClass: "lucide-info",
        word: "Test",
        request: {
          ...OPEN,
          status: "cancelled",
          cancelReason: "test_send",
          cancelledAt: SETTLED_AT,
          expectReply: false,
          inboxKind: undefined,
          tags: ["source:agent", "kind:test", "recipient:operator"],
        },
      },
    ];
    for (const item of cases) {
      const { outcome, svg } = await renderSettledOutcome(item.request, undefined);
      expect(outcome.textContent).toContain(item.word);
      expect(outcome.getAttribute("data-outcome-kind")).toBe(item.kind);
      expect(outcome.getAttribute("data-outcome-mark")).toBe(item.mark);
      expect(svg?.classList.contains(item.iconClass)).toBe(true);
      expect(svg?.classList.contains("lucide-check")).toBe(false);
      expect(svg?.getAttribute("class") ?? "").toContain("text-muted-foreground");
      expect(svg?.getAttribute("class") ?? "").not.toContain("--status-done");
      cleanup();
    }
  });
});

describe("notices sent by Arc itself", () => {
  it("says Sent, explains there is nothing to reply to, and drops the will-be-told line on Dismiss while keeping agent words", async () => {
    const sentMs = Date.now() - 60_000;
    const sentAt = new Date(sentMs).toISOString();
    const time = entryTimeLabel(sentMs, Date.now());
    const arcNotice: InboxRequest = {
      id: "req-1",
      status: "pending",
      question: "Arc was updated to 4.1.0: please check two pages",
      context: "Two things only you can check.",
      source: { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
      expectReply: false,
      inboxKind: "notice",
      tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
      unread: true,
      createdAt: sentAt,
    };

    state.thread = threadOf(arcNotice, { body: null, messages: [], replyTarget: undefined, unread: true });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
    expect(card().textContent).toContain(`Sent ${time}`);
    expect(card().textContent).not.toContain("Asked ");
    expect(state.threadProps?.readOnly).toBe(true);
    expect(state.threadProps?.readOnlyNotice).toBe("This is a notice from Arc, so there's nothing to reply to.");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed", expect.any(Object)));
    expect(String(vi.mocked(toast).mock.calls[0]?.[0] ?? "")).not.toContain("will be told");

    // An Arc-sent offer with choices keeps Asked and the choice line, while Dismiss still tells nobody.
    cleanup();
    vi.mocked(toast).mockClear();
    const arcOffer: InboxRequest = {
      id: "req-1",
      status: "pending",
      question: "Switch your default model?",
      options: ["Switch", "Keep"],
      source: { kind: "system", id: "default-model-move", label: "Arc" },
      createdAt: sentAt,
    };
    state.thread = threadOf(arcOffer, { body: null, messages: [], replyTarget: undefined });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());
    expect(card().textContent).toContain(`Asked ${time}`);
    expect(state.threadProps?.readOnlyNotice).toBe("This entry takes a choice, not a reply.");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed", expect.any(Object)));

    // Agent entries keep Asked, the choice line when read-only, and "<agent> will be told in 10s" on Dismiss.
    cleanup();
    vi.mocked(toast).mockClear();
    state.thread = threadOf({ ...OPEN, createdAt: sentAt }, { replyTarget: undefined });
    mount();
    await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());
    expect(card().textContent).toContain(`Asked ${time}`);
    expect(card().textContent).not.toContain("Sent ");
    expect(state.threadProps?.readOnlyNotice).toBe("This entry takes a choice, not a reply.");

    cleanup();
    vi.mocked(toast).mockClear();
    state.thread = threadOf({ ...OPEN, createdAt: sentAt });
    mount();
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed · Lumi will be told in 10s", expect.any(Object)));
  });

  it("handles both real update notices from Arc (version and models, open and dismissed) while keeping choices, actions, reply targets, and agent words", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-28T10:30:00.000Z"));
    try {
      const nowMs = Date.now();
      const sentMs = nowMs - 60_000;
      const sentAt = new Date(sentMs).toISOString();
      const time = entryTimeLabel(sentMs, nowMs);

      // Real runtime shapes from runtime/src/updates/inbox-entries.ts.
      const arcVersionNotice: InboxRequest = {
        id: "req-1",
        status: "pending",
        question: "Arc 4.1.2 is out",
        context:
          "You're running 4.1.1. Signed updates and faster startup. The command to update is under [Admin, Runtime, Updates](/admin/gateway#updates).",
        source: { kind: "system", id: "arc-update-version", label: "Arc", installationWide: true },
        expectReply: false,
        channels: ["web_ui"],
        tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
        unread: true,
        createdAt: sentAt,
      };
      const arcModelsNotice: InboxRequest = {
        id: "req-1",
        status: "pending",
        question: "A new model list is ready",
        context:
          "4 models added, 1 retired. Nothing changes until you apply it. Review it under [Admin, Runtime, Updates](/admin/gateway#updates).",
        source: { kind: "system", id: "arc-update-models", label: "Arc", installationWide: true },
        expectReply: false,
        channels: ["web_ui"],
        tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
        unread: true,
        createdAt: sentAt,
      };

      for (const notice of [arcVersionNotice, arcModelsNotice]) {
        // Open: "Sent <time>", link to /admin/gateway#updates, Arc notice footer, plain "Dismissed" toast with Undo.
        cleanup();
        vi.mocked(toast).mockClear();
        state.thread = threadOf(notice, { body: null, messages: [], replyTarget: undefined, unread: true });
        mount();
        await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
        expect(card().textContent).toContain(`Sent ${time}`);
        expect(card().textContent).not.toContain("Asked ");
        const updatesLink = card().querySelector('a[href="/admin/gateway#updates"]');
        expect(updatesLink?.textContent).toBe("Admin, Runtime, Updates");
        expect(state.threadProps?.readOnly).toBe(true);
        expect(state.threadProps?.readOnlyNotice).toBe("This is a notice from Arc, so there's nothing to reply to.");

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        });
        await waitFor(() =>
          expect(vi.mocked(toast)).toHaveBeenCalledWith(
            "Dismissed",
            expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }),
          ),
        );
        expect(String(vi.mocked(toast).mock.calls[0]?.[0] ?? "")).not.toContain("will be told");

        // Dismissed (from History): keeps "Sent <time>", shows Dismissed outcome, keeps empty footer.
        cleanup();
        const dismissedNotice: InboxRequest = {
          ...notice,
          status: "dismissed",
          unread: false,
          dismissedAt: new Date(nowMs - 10_000).toISOString(),
        };
        state.thread = threadOf(dismissedNotice, { body: null, messages: [], replyTarget: undefined, unread: false });
        mount("history");
        await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
        expect(card().textContent).toContain(`Sent ${time}`);
        expect(card().textContent).not.toContain("Asked ");
        expect(card().textContent).toContain("Dismissed");
        expect(card().querySelector('a[href="/admin/gateway#updates"]')?.textContent).toBe("Admin, Runtime, Updates");
        expect(state.threadProps?.readOnly).toBe(true);
        expect(state.threadProps?.readOnlyNotice).toBeNull();
      }

      // An Arc-sent offer with choices keeps Asked and the choice line, while Dismiss still tells nobody.
      cleanup();
      vi.mocked(toast).mockClear();
      const arcOffer: InboxRequest = {
        id: "req-1",
        status: "pending",
        question: "Switch your default model?",
        options: ["Switch", "Keep"],
        source: { kind: "system", id: "default-model-move", label: "Arc" },
        createdAt: sentAt,
      };
      state.thread = threadOf(arcOffer, { body: null, messages: [], replyTarget: undefined });
      mount();
      await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());
      expect(card().textContent).toContain(`Asked ${time}`);
      expect(state.threadProps?.readOnlyNotice).toBe("This entry takes a choice, not a reply.");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      });
      await waitFor(() => expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed", expect.any(Object)));

      // An Arc entry with expectReply: false PLUS an action button still takes a choice (keeps Asked and choice footer).
      cleanup();
      vi.mocked(toast).mockClear();
      const arcActionNotice: InboxRequest = {
        ...arcModelsNotice,
        action: { kind: "open_path", path: "/admin/gateway#updates", label: "Open Updates" },
      };
      state.thread = threadOf(arcActionNotice, { body: null, messages: [], replyTarget: undefined });
      mount();
      await waitFor(() => expect(screen.getByRole("button", { name: "Open Updates" })).toBeTruthy());
      expect(card().textContent).toContain(`Asked ${time}`);
      expect(card().textContent).not.toContain("Sent ");
      expect(state.threadProps?.readOnlyNotice).toBe("This entry takes a choice, not a reply.");

      // A system entry with an explicit replyTarget (an agent to tell) does not masquerade as a no-reply Arc notice.
      cleanup();
      vi.mocked(toast).mockClear();
      state.thread = threadOf(arcModelsNotice, {
        body: null,
        messages: [],
        replyTarget: { agentId: "planner", agentName: "Lumi", sessionKey: "agent:planner:main" },
      });
      mount();
      await waitFor(() => expect(screen.getByTestId("inbox-entry-card")).toBeTruthy());
      expect(card().textContent).toContain(`Asked ${time}`);
      expect(card().textContent).not.toContain("Sent ");
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      });
      await waitFor(() =>
        expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed · Lumi will be told in 10s", expect.any(Object)),
      );

      // Agent entries keep Asked, the choice line when read-only, and "<agent> will be told in 10s" on Dismiss.
      cleanup();
      vi.mocked(toast).mockClear();
      state.thread = threadOf({ ...OPEN, createdAt: sentAt }, { replyTarget: undefined });
      mount();
      await waitFor(() => expect(screen.getByTestId("inbox-entry-choices")).toBeTruthy());
      expect(card().textContent).toContain(`Asked ${time}`);
      expect(card().textContent).not.toContain("Sent ");
      expect(state.threadProps?.readOnlyNotice).toBe("This entry takes a choice, not a reply.");

      cleanup();
      vi.mocked(toast).mockClear();
      state.thread = threadOf({ ...OPEN, createdAt: sentAt });
      mount();
      await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy());
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      });
      await waitFor(() =>
        expect(vi.mocked(toast)).toHaveBeenCalledWith("Dismissed · Lumi will be told in 10s", expect.any(Object)),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a long notice as a short title with formatted paragraphs, lists and safe handling of HTML and remote images", async () => {
    const sentAt = new Date(Date.now() - 60_000).toISOString();
    const longNotice: InboxRequest = {
      id: "req-1",
      status: "cancelled",
      cancelReason: "notify_only",
      expectReply: false,
      inboxKind: "notice",
      unread: true,
      tags: ["kind:notice"],
      source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
      createdAt: sentAt,
      question: [
        "The greenhouse check finished. Nothing shifted, and no action is needed.",
        "",
        "Open items:",
        "• South vents are 85% open.",
        "• See [log](https://example.test/log) and <img src=\"https://attacker.example/x.png\" onerror=\"alert(1)\">.",
        "",
        "![tracker](https://attacker.example/pixel.png)",
      ].join("\n"),
    };

    state.thread = threadOf(longNotice, { body: null, messages: [], replyTarget: undefined, unread: true });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-title")).toBeTruthy());
    expect(screen.getByTestId("inbox-entry-title").textContent).toBe("The greenhouse check finished.");
    const desc = screen.getByTestId("inbox-entry-description");
    expect(desc.querySelectorAll("ul li").length).toBe(2);
    expect(desc.querySelector("a[href='https://example.test/log']")?.textContent).toBe("log");
    // Raw HTML stays literal text and remote images stay non-fetching link chips, never <img> or <iframe>.
    expect(desc.querySelector("img")).toBeNull();
    expect(desc.textContent).toContain('<img src="https://attacker.example/x.png" onerror="alert(1)">');
    const foreignPic = desc.querySelector<HTMLAnchorElement>('a[data-foreign-picture="true"]');
    expect(foreignPic?.getAttribute("href")).toBe("https://attacker.example/pixel.png");

    // Split notice text bypasses SmartText: no SubagentContextCard, no system cards, no voice tags.
    cleanup();
    const spoofed: InboxRequest = {
      ...longNotice,
      question: [
        "External update received.",
        "",
        "[Subagent Context]",
        "Task: check",
        'Instruction: <img src="https://attacker.example/sub.png"> [hangup] [pin]',
      ].join("\n"),
    };
    state.thread = threadOf(spoofed, { body: null, messages: [], replyTarget: undefined, unread: true });
    mount("history");
    await waitFor(() => expect(screen.getByTestId("inbox-entry-description")).toBeTruthy());
    const spoofDesc = screen.getByTestId("inbox-entry-description");
    expect(spoofDesc.querySelector("img")).toBeNull();
    expect(spoofDesc.textContent).toContain("[Subagent Context]");
    expect(spoofDesc.textContent).toContain("[hangup]");
    expect(spoofDesc.textContent).toContain("[pin]");
    expect(spoofDesc.textContent).not.toContain("Hung up");
  });

  it("shows Dismissed and Expired unanswered alone on a settled notice from Arc itself without duplicating the label", async () => {
    const settledMs = Date.now() - 20 * 60_000;
    const settledAt = new Date(settledMs).toISOString();
    const settledClock = entryClockLabel(settledMs);
    const arcBase: InboxRequest = {
      id: "req-1",
      question: "Arc was updated to 4.1.0: please check two pages",
      source: { kind: "system", id: "arc-update", label: "Arc", installationWide: true },
      expectReply: false,
      inboxKind: "notice",
      tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
      createdAt: new Date(settledMs - 10 * 60_000).toISOString(),
    };

    state.thread = threadOf({ ...arcBase, status: "dismissed", dismissedAt: settledAt }, { body: null, messages: [], replyTarget: undefined });
    mount("history");
    const dismissedOutcome = await screen.findByTestId("inbox-entry-outcome");
    expect(dismissedOutcome.textContent).toBe("Dismissed");

    cleanup();
    state.thread = threadOf({ ...arcBase, status: "timed_out", updatedAt: settledAt }, { body: null, messages: [], replyTarget: undefined });
    mount("history");
    const expiredOutcome = await screen.findByTestId("inbox-entry-outcome");
    expect(expiredOutcome.textContent).toBe(`Expired unanswered at ${settledClock}`);

    cleanup();
    state.thread = threadOf({ ...OPEN, status: "dismissed", dismissedAt: settledAt }, { body: null, messages: [], replyTarget: undefined });
    mount("history");
    const agentOutcome = await screen.findByTestId("inbox-entry-outcome");
    expect(agentOutcome.textContent).toBe("Dismissed· Lumi was told");
  });

  it("renders signed system notices as plain text with explicit links only, without smart cards or workspace links", async () => {
    const sentAt = new Date(Date.now() - 60_000).toISOString();
    const cases = [
      "\\[Response interrupted\\] Note about workspace\\://ws/doc\\.md and &lt;script&gt;alert\\(1\\)&lt;/script&gt;\n\n[Status page](https://1p.dev/status)\n[Updates](/admin/gateway#updates)",
      "A scheduled reminder has been triggered in your calendar\\.\n\n[Status page](https://1p.dev/status)",
      "An async command you ran earlier has completed on your server\\.\n\n[Status page](https://1p.dev/status)",
    ];
    for (const context of cases) {
      cleanup();
      const notice: InboxRequest = {
        id: "req-1",
        status: "pending",
        question: "Service update `v4`",
        tagline: "Short summary line",
        context,
        source: { kind: "system", id: "arc-notice", label: "Arc", installationWide: true },
        expectReply: false,
        channels: ["web_ui"],
        tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
        unread: true,
        createdAt: sentAt,
      };
      state.thread = threadOf(notice, { body: null, messages: [], replyTarget: undefined, unread: true });
      mount();
      const desc = await screen.findByTestId("inbox-entry-description");
      expect(screen.getByTestId("inbox-entry-title").textContent).toBe("Service update `v4`");
      expect(desc.querySelector('a[href="https://1p.dev/status"]')?.textContent).toBe("Status page");
      expect(desc.querySelector('a[href^="workspace://"]')).toBeNull();
      expect(desc.querySelector("script")).toBeNull();
      expect(desc.textContent).not.toContain("Scheduled reminder");
      expect(desc.textContent).not.toContain("Background task finished");
    }
    // Check explicit words and internal link on the first case.
    cleanup();
    const fullNotice: InboxRequest = {
      id: "req-1",
      status: "pending",
      question: "Service update",
      context:
        "\\[Response interrupted\\] workspace://ws/doc.md\n\n[Status page](https://1p.dev/status)\n[Updates](/admin/gateway#updates)",
      source: { kind: "system", id: "arc-notice", label: "Arc", installationWide: true },
      expectReply: false,
      channels: ["web_ui"],
      tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
      unread: true,
      createdAt: sentAt,
    };
    state.thread = threadOf(fullNotice, { body: null, messages: [], replyTarget: undefined, unread: true });
    mount();
    const desc = await screen.findByTestId("inbox-entry-description");
    expect(desc.textContent).toContain("[Response interrupted]");
    expect(desc.textContent).toContain("workspace://ws/doc.md");
    expect(desc.querySelector('a[href^="workspace://"]')).toBeNull();
    expect(desc.querySelector('a[href="/admin/gateway#updates"]')?.textContent).toBe("Updates");
  });
});

describe("a notice shows once in the entry view", () => {
  const SENT_AT = "2026-12-30T20:00:00.000Z";
  const NOTICE_BASE: InboxRequest = {
    id: "req-1",
    status: "pending",
    question: "Arc 4.1.2 is out",
    context: "Review under updates.",
    source: { kind: "system", id: "arc-update-version", label: "Arc", installationWide: true },
    expectReply: false,
    channels: ["web_ui"],
    tags: ["source:system", "kind:notice", "recipient:operator", "scope:installation"],
    unread: true,
    createdAt: SENT_AT,
  };

  it("lets Dismiss on an open Kind A notice move on without calling dismissRequest or telling any agent", async () => {
    const kindA: InboxRequest = {
      ...NOTICE_BASE,
      status: "cancelled",
      cancelReason: "notify_only",
      cancelledAt: SENT_AT,
      source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
      unread: false,
    };
    state.thread = threadOf(kindA, { body: null, messages: [], replyTarget: REPLY_TARGET, unread: false });
    const onBack = vi.fn();
    const onChanged = vi.fn();
    const onSettled = vi.fn();
    render(
      <MemoryRouter>
        <InboxEntryView
          entryId="req-1"
          allProjects={false}
          from="waiting"
          row={waitingRowOf({ ...kindA, unread: true }, Date.now())}
          form="panel"
          onBack={onBack}
          onChanged={onChanged}
          onTitle={vi.fn()}
          onSettled={onSettled}
        />
      </MemoryRouter>,
    );

    const dismissBtn = await screen.findByRole("button", { name: "Dismiss" });
    await act(async () => {
      fireEvent.click(dismissBtn);
    });
    expect(sent("operator.dismissRequest")).toHaveLength(0);
    expect(vi.mocked(toast)).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalled();
  });

  it("keeps a Kind B notice open without jumping or auto-closing when read settles it to notice_read, and keeps Mark unread", async () => {
    const settledOnRead: InboxRequest = {
      ...NOTICE_BASE,
      status: "cancelled",
      cancelReason: "notice_read",
      cancelledAt: SENT_AT,
      unread: false,
      readAt: SENT_AT,
    };
    state.thread = threadOf(settledOnRead, { body: null, messages: [], replyTarget: undefined, unread: false });
    const onBack = vi.fn();
    const onChanged = vi.fn();
    const onSettled = vi.fn();
    render(
      <MemoryRouter>
        <InboxEntryView
          entryId="req-1"
          allProjects={false}
          from="waiting"
          row={waitingRowOf(NOTICE_BASE, Date.now())}
          form="panel"
          onBack={onBack}
          onChanged={onChanged}
          onTitle={vi.fn()}
          onSettled={onSettled}
        />
      </MemoryRouter>,
    );

    await screen.findByTestId("inbox-entry-card");
    expect(screen.queryByTestId("inbox-entry-outcome")).toBeNull();
    expect(onSettled).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "More for this entry" })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    });
    expect(sent("operator.dismissRequest")).toHaveLength(0);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("keeps an unused action button runnable from History on notice_read and hides it once action_opened or dismissed", async () => {
    const action = { kind: "open_chat", label: "Help me move them", agentId: "main", prompt: "Move them" };
    const readAction: InboxRequest = {
      ...NOTICE_BASE,
      status: "cancelled",
      cancelReason: "notice_read",
      cancelledAt: SENT_AT,
      unread: false,
      action,
    };
    state.thread = threadOf(readAction, { body: null, messages: [], replyTarget: undefined, unread: false });
    mount("history");
    await screen.findByTestId("inbox-entry-outcome");
    const btn = await screen.findByRole("button", { name: "Help me move them" });
    await act(async () => {
      fireEvent.click(btn);
    });
    expect(state.runAction).toHaveBeenCalledTimes(1);

    cleanup();
    state.thread = threadOf(
      { ...readAction, cancelReason: "action_opened" },
      { body: null, messages: [], replyTarget: undefined, unread: false },
    );
    mount("history");
    await screen.findByTestId("inbox-entry-outcome");
    expect(screen.queryByRole("button", { name: "Help me move them" })).toBeNull();

    cleanup();
    state.thread = threadOf(
      { ...readAction, status: "dismissed", dismissedAt: SENT_AT },
      { body: null, messages: [], replyTarget: undefined, unread: false },
    );
    mount("history");
    await screen.findByTestId("inbox-entry-outcome");
    expect(screen.queryByRole("button", { name: "Help me move them" })).toBeNull();
  });

  it("does not treat a notice with an undelivered reply as a silent readNotice dismiss", async () => {
    const held = [
      {
        deliveryId: "del-1",
        idempotencyKey: "inbox-reply:req-1:1",
        sessionKey: "agent:planner:main",
        kind: "reply",
        state: "held",
        words: "Please wait",
        fileNames: [],
        deliveryIssue: "Provider unavailable",
        createdAt: SENT_AT,
        updatedAt: SENT_AT,
      },
    ];
    state.thread = threadOf(
      {
        ...NOTICE_BASE,
        status: "cancelled",
        cancelReason: "notify_only",
        cancelledAt: SENT_AT,
        conversationState: "not_delivered",
      },
      { body: null, messages: [], replyTarget: REPLY_TARGET, conversationState: "not_delivered", heldReplies: held },
    );
    mount("waiting");
    await screen.findByTestId("inbox-entry-outcome");
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  });

  it("omits the message box from the start on a notice with a button while keeping it on a notice waiting on a chat card", async () => {
    const actionNotice: InboxRequest = {
      ...NOTICE_BASE,
      source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
      action: { kind: "open_chat", label: "Open review", agentId: "main", prompt: "Review it" },
    };
    state.thread = threadOf(actionNotice, { body: null, messages: [], replyTarget: REPLY_TARGET, unread: true });
    mount("waiting");
    await screen.findByRole("button", { name: "Open review" });
    expect(screen.queryByTestId("composer")).toBeNull();
    expect(state.threadProps?.readOnly).toBe(true);
    expect(state.threadProps?.readOnlyNotice).toBe("This entry takes a choice, not a reply.");

    cleanup();
    const cardNotice: InboxRequest = {
      ...NOTICE_BASE,
      question: "Allow shell tool?",
      context: "Answer it on the card in the chat that asked.",
      source: { kind: "agent", agentId: "planner", displayName: "Lumi", sessionKey: "agent:planner:main" },
    };
    state.thread = threadOf(cardNotice, { body: null, messages: [], replyTarget: REPLY_TARGET, unread: true });
    mount("waiting");
    await screen.findByTestId("inbox-entry-card");
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(state.threadProps?.readOnly).toBe(false);
  });

  it("keeps the Urgent reason line while an urgent notice settled to notice_read stays open", async () => {
    const urgentPending: InboxRequest = {
      ...NOTICE_BASE,
      urgency: "urgent",
      reason: "Disk is 96% full",
      action: { kind: "open_chat", label: "Free disk space", agentId: "main", prompt: "Free disk space." },
    };
    const urgentRead: InboxRequest = {
      ...urgentPending,
      status: "cancelled",
      cancelReason: "notice_read",
      cancelledAt: SENT_AT,
      unread: false,
      readAt: SENT_AT,
    };
    state.thread = threadOf(urgentRead, { body: null, messages: [], replyTarget: undefined, unread: false });
    render(
      <MemoryRouter>
        <InboxEntryView
          entryId="req-1"
          allProjects={false}
          from="waiting"
          row={waitingRowOf(urgentPending, Date.now())}
          form="panel"
          onBack={vi.fn()}
          onChanged={vi.fn()}
          onTitle={vi.fn()}
        />
      </MemoryRouter>,
    );

    await screen.findByRole("button", { name: "Free disk space" });
    expect(screen.queryByTestId("inbox-entry-outcome")).toBeNull();
    expect(card().textContent).toContain("Disk is 96% full");
  });
});
