import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";

// T-1207: a take-on card blocks the turn that raised it, and its transcript
// entry waits behind that turn. The chat draws the pending card from the live
// approvals feed meanwhile, and stands it down when the entry lands, when it
// is answered and when it expires.

// A subscribable stand-in for the thread store, as the real `useAuiState` subscribes: a memoised slot re-reads it
// only when the store says it changed.
const thread = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let messages: unknown[] = [];
  return {
    get: () => messages,
    set: (next: unknown[]) => {
      messages = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock("@assistant-ui/store", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("@assistant-ui/store")>()),
    useAuiState: (selector: (state: { thread: { messages: unknown[] } }) => unknown) =>
      useSyncExternalStore(thread.subscribe, () => selector({ thread: { messages: thread.get() } })),
  };
});

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentList: () => [{ id: "mai", name: "Mai", isDefault: true, sessions: { count: 0 } }],
}));

import { WaitingApprovalCards, approvalIdsInThread } from "@/components/chat/WaitingApprovalCards";

const CHAT = "agent:mai:main";
const LINE = 'Turn on "Use in Arc" for Work Claude?';

type GatewayReply = { ok: boolean; payload?: unknown };

function harness() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const request = vi.fn<(method: string, params?: unknown) => Promise<GatewayReply>>(async (method: string) =>
    method === "exec.approval.list" ? { ok: true, payload: { approvals: [] } } : { ok: true },
  );
  const gateway = {
    status: "connected",
    request,
    on: (event: string, handler: (payload: unknown) => void) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    onStatus: () => () => {},
  };
  const emit = (event: string, payload: unknown) => act(() => handlers.get(event)?.(payload));
  const view = (sessionKey = CHAT) => (
    <GatewayContext.Provider value={gateway as never}>
      <MemoryRouter>
        <WaitingApprovalCards sessionKey={sessionKey} />
      </MemoryRouter>
    </GatewayContext.Provider>
  );
  return { emit, request, view };
}

function takeOn(id: string, request: Record<string, unknown> = {}, expiresInMs = 300_000) {
  return {
    id,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + expiresInMs,
    request: {
      command: LINE,
      host: "gateway",
      agentId: "mai",
      sessionKey: CHAT,
      security: "allowlist",
      alwaysAllowPersists: false,
      openCommand: true,
      ...request,
    },
  };
}

/** The transcript entry the runtime appends once the turn lets go of the lane. */
function transcriptEntry(approvalId: string, folded = false): unknown {
  const custom = { system: { type: "exec-approval", data: { source: "exec-approval", event: "requested", approvalId } } };
  return folded
    ? { role: "assistant", metadata: { custom: { timelineAfter: [{ id: "row", custom }] } } }
    : { role: "system", metadata: { custom } };
}

const cards = () => document.querySelectorAll("[data-waiting-approval]");

beforeEach(() => {
  thread.set([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("WaitingApprovalCards", () => {
  it("draws a pending take-on card in the chat that waits on it", async () => {
    const { emit, view } = harness();
    render(view());
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-1"));

    expect(cards()).toHaveLength(1);
    expect(screen.getByText("Can Mai take on this work?")).toBeTruthy();
    expect(document.querySelector("[data-exec-approval-open-command]")?.textContent).toContain("Use in Arc");
  });

  it("draws it at once, inside the bell's quiet two minutes", async () => {
    vi.useFakeTimers();
    const { emit, view } = harness();
    render(view());
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-now"));
    // No clock moved: the card is in its chat while the bell still holds it back.
    expect(cards()).toHaveLength(1);
    await act(async () => {
      vi.advanceTimersByTime(1_000);
    });
    expect(cards()).toHaveLength(1);
  });

  it("draws it in the lead chat a helper's card is asked in", async () => {
    const { emit, view } = harness();
    render(view(CHAT));
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-helper", { sessionKey: "agent:mai:subagent:helper", askSessionKey: CHAT }));
    expect(cards()).toHaveLength(1);
  });

  it("does not draw it in another chat, nor an ordinary command approval", async () => {
    const { emit, view } = harness();
    render(view("agent:mai:other"));
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-1"));
    emit("exec.approval.requested", takeOn("card-help", { sessionKey: "agent:mai:subagent:helper", askSessionKey: CHAT }));
    // An ordinary command's entry reaches its chat at once: the feed does not draw it a second time.
    emit("exec.approval.requested", takeOn("command-1", { sessionKey: "agent:mai:other", openCommand: undefined }));
    expect(cards()).toHaveLength(0);
  });

  it("stands down when the transcript entry with the same id lands: one card, not two", async () => {
    const { emit, view } = harness();
    render(view());
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-1"));
    emit("exec.approval.requested", takeOn("card-2"));
    expect(cards()).toHaveLength(2);

    act(() => thread.set([transcriptEntry("card-1")]));
    expect([...cards()].map((node) => node.getAttribute("data-waiting-approval"))).toEqual(["card-2"]);

    // Folded onto an assistant row's timeline counts the same.
    act(() => thread.set([transcriptEntry("card-1"), transcriptEntry("card-2", true)]));
    expect(cards()).toHaveLength(0);
  });

  it("is gone once the card expires", async () => {
    vi.useFakeTimers();
    const { emit, view } = harness();
    render(view());
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-1", {}, 300_000));
    expect(cards()).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(300_001);
    });
    expect(cards()).toHaveLength(0);
  });

  it("is gone when it is answered elsewhere, from the bell or another browser", async () => {
    const { emit, view } = harness();
    render(view());
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-1"));
    expect(cards()).toHaveLength(1);
    emit("exec.approval.resolved", { id: "card-1", decision: "deny" });
    expect(cards()).toHaveLength(0);
  });

  it("answering in the chat resolves the approval, as the bell does", async () => {
    const { emit, request, view } = harness();
    render(view());
    await act(async () => {});
    emit("exec.approval.requested", takeOn("card-1"));

    fireEvent.click(screen.getByRole("button", { name: /No/ }));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("exec.approval.resolve", { id: "card-1", decision: "deny" }),
    );
    // The runtime's broadcast takes it off the feed.
    emit("exec.approval.resolved", { id: "card-1", decision: "deny" });
    expect(cards()).toHaveLength(0);
  });
});

describe("approvalIdsInThread", () => {
  it("reads ids off system rows and folded timelines, and nothing else", () => {
    expect(
      approvalIdsInThread([
        transcriptEntry("a") as never,
        transcriptEntry("b", true) as never,
        { metadata: { custom: { system: { type: "vault-approval", data: { approvalId: "c" } } } } },
        { metadata: {} },
      ]),
    ).toEqual(["a", "b"]);
  });
});
