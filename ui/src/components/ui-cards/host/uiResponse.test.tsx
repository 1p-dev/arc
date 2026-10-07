/** @vitest-environment jsdom */
// Gate 6, browser side: a card press rides the existing chat send call without
// changing its shape for text. The real `useChatSync` sends through
// `gateway.request("agent", params)`; this pins what those params are for text
// (the control), that the envelope composes onto exactly those params, and,
// with the hook's `uiResponse` option (the spike's change, applied by the
// renderer lane), that a press reaches the request beside the text parameters.
import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { withUiResponse, type UiResponseEnvelope } from "./uiResponse";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

const SESSION_KEY = "agent:wanda:aa:local-chat";

/** The least a gateway must answer for the hook to load a chat and send one message. */
class FakeGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = { methods: ["chat.history.page"], events: [] };
  private subs = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<RpcResponse> => {
    if (method === "chat.history.page") {
      return {
        ok: true,
        payload: {
          sessionId: "session-1",
          messages: [],
          hasMore: false,
          oldestSeq: null,
          latestSeq: 0,
          totalCount: 0,
          lineage: "lineage-1",
          throughSeq: 0,
          rev: "[]",
        },
      };
    }
    if (method === "chat.activity") {
      return { ok: true, payload: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } } };
    }
    if (method === "agent") return { ok: true, payload: { runId: "run-1" } };
    return { ok: true, payload: {} };
  });

  on(event: string, cb: (payload: unknown) => void) {
    let set = this.subs.get(event);
    if (!set) {
      set = new Set();
      this.subs.set(event, set);
    }
    set.add(cb);
    return () => set.delete(cb);
  }

  subscribe(event: string, cb: (payload: unknown) => void) {
    return this.on(event, cb);
  }

  onStatus() {
    return () => {};
  }

  calls(method: string): Record<string, unknown>[] {
    return this.request.mock.calls.filter(([name]) => name === method).map(([, params]) => params as Record<string, unknown>);
  }
}

function wrapperFor(gateway: FakeGateway) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>;
  };
}

const envelope: UiResponseEnvelope = {
  uiId: "ui_abcdefghijklmnopqrst",
  round: 1,
  revision: 0,
  action: "confirm",
  values: { name: "Ada" },
  idempotencyKey: "press-1",
};

beforeEach(() => {
  window.localStorage.clear();
  mocks.toastError.mockReset();
});

describe("gate 6: the envelope beside the chat send", () => {
  it("control: a text send through the real hook carries message, agent, session and idempotency key, and no uiResponse", async () => {
    const gateway = new FakeGateway();
    const { result } = renderHook(() => useChatSync(SESSION_KEY, { agentId: "wanda" }), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("Confirm");
    });

    const sends = gateway.calls("agent");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toEqual({
      message: "Confirm",
      agentId: "wanda",
      sessionKey: SESSION_KEY,
      idempotencyKey: expect.any(String),
    });
    expect("uiResponse" in sends[0]).toBe(false);
  });

  it("composes the envelope onto the real send parameters without touching the text parameters", async () => {
    const gateway = new FakeGateway();
    const { result } = renderHook(() => useChatSync(SESSION_KEY, { agentId: "wanda" }), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));
    await act(async () => {
      await result.current.sendMessage("**Confirm**\n\n<!-- ui_response:ui_abcdefghijklmnopqrst -->");
    });
    const textParams = gateway.calls("agent")[0];

    const pressParams = withUiResponse(textParams, envelope);
    expect(pressParams).toEqual({ ...textParams, uiResponse: envelope });
    expect(Object.keys(pressParams).sort()).toEqual([...Object.keys(textParams), "uiResponse"].sort());
    // The text parameters are the same values the hook produced, by identity.
    for (const key of Object.keys(textParams)) expect(pressParams[key]).toBe(textParams[key]);
  });

  it("wiring: a press through the real hook reaches the agent request with the envelope beside the text parameters", async () => {
    const gateway = new FakeGateway();
    const { result } = renderHook(() => useChatSync(SESSION_KEY, { agentId: "wanda" }), { wrapper: wrapperFor(gateway) });
    await waitFor(() => expect(result.current.isLoadingHistory).toBe(false));

    await act(async () => {
      await result.current.sendMessage("Confirm", undefined, undefined, "Confirm", { uiResponse: envelope });
    });

    const sends = gateway.calls("agent");
    expect(sends).toHaveLength(1);
    expect(sends[0]).toEqual({
      message: "Confirm",
      agentId: "wanda",
      sessionKey: SESSION_KEY,
      idempotencyKey: expect.any(String),
      uiResponse: envelope,
    });
  });

  it("leaves a text send untouched when there is no envelope: the same object comes back", () => {
    const params = { message: "hello", agentId: "wanda", sessionKey: SESSION_KEY, idempotencyKey: "k" };
    expect(withUiResponse(params, undefined)).toBe(params);
  });

  it("carries the fields S5 names, and nothing the runtime would have to guess at", () => {
    const keys = Object.keys(withUiResponse({ message: "m" }, envelope).uiResponse).sort();
    expect(keys).toEqual(["action", "idempotencyKey", "revision", "round", "uiId", "values"]);
  });
});
