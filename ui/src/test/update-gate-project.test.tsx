/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UpdateGate } from "@/components/setup/UpdateGate";
import { GatewayContext } from "@/gateway/store";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

const mocks = vi.hoisted(() => ({
  status: "connected",
  chatProps: [] as Array<Record<string, unknown>>,
  providerProps: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: mocks.status, error: null }),
}));

vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: (props: Record<string, unknown>) => {
    mocks.chatProps.push(props);
    return <div data-testid="update-chat" data-session-key={String(props.sessionKey)} />;
  },
}));

vi.mock("@/components/settings/ProvidersSection", () => ({
  ProvidersSection: (props: Record<string, unknown>) => {
    mocks.providerProps.push(props);
    return <div data-testid="providers-section" />;
  },
}));

/** The canonical walkthrough session the runtime records for 1.1.0. */
const CANONICAL_SESSION_KEY = "agent:main:aa:11111111-2222-4333-8444-555555555555";

const WALKTHROUGH_MESSAGE = "The platform has been updated -- please walk me through the release notes.";
const TAKEOVER_MESSAGE = "The update walkthrough in my other window isn't finishing -- please take over and run the update here.";

function pendingStatus() {
  return {
    ok: true,
    payload: {
      pending: true,
      lastVersion: "1.0.0",
      currentVersion: "1.1.0",
      clearedReason: null,
      disabledReason: null,
      walkthroughSessionKey: CANONICAL_SESSION_KEY,
      inProgress: null,
    },
  };
}

/** A runtime whose session lookups report the walkthrough chat as not yet
 *  created, i.e. a first visit rather than a reload. */
function gatewayWith(handler: (method: string, params?: Record<string, unknown>) => unknown) {
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "session_index.get") return { ok: true, payload: { session: null } };
    return handler(method, params);
  });
  return { gateway: { request, status: "connected" } as never, request };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("UpdateGate Project assignment", () => {
  beforeEach(() => {
    mocks.status = "connected";
    mocks.chatProps.length = 0;
    mocks.providerProps.length = 0;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("warns before skipping and records the durable deferred outcome", async () => {
    const { gateway, request } = gatewayWith((method) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.assignInitial") return { ok: true, payload: { ok: true } };
      if (method === "update.skip") {
        return {
          ok: true,
          payload: { ok: true, outcome: "operator-deferred", lastVersion: "1.1.0" },
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText("Follow the walkthrough now to complete the required update.")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Skip update" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Skipping may leave Player One partly updated and cause serious system problems.")).toBeInTheDocument();
    expect(within(dialog).getByText(/main agent will be told to resume/)).toBeInTheDocument();
    const keepUpdating = within(dialog).getByRole("button", { name: "Keep updating" });
    const skipUpdate = within(dialog).getByRole("button", { name: "Skip update" });
    expect(keepUpdating).toHaveClass("bg-primary", "text-primary-foreground");
    expect(skipUpdate).toHaveClass("text-xs", "text-muted-foreground");
    expect(skipUpdate).not.toHaveClass("bg-destructive");
    fireEvent.click(skipUpdate);

    expect(await screen.findByText("Application")).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith("update.skip", {});
  });

  it("keeps the update open when the skip reminder cannot be saved", async () => {
    const { gateway } = gatewayWith((method) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.assignInitial") return { ok: true, payload: { ok: true } };
      if (method === "update.skip") return { ok: false, error: { message: "Workspace is busy" } };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Skip update" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Skip update" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Workspace is busy");
    expect(screen.queryByText("Application")).not.toBeInTheDocument();
  });

  it("assigns a fresh update session to Default Project before mounting its auto-sending chat", async () => {
    const assignment = deferred<{ ok: true; payload: { ok: true } }>();
    const { gateway, request } = gatewayWith((method) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.assignInitial") return assignment.promise;
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    await waitFor(() => expect(request).toHaveBeenCalledWith(
      "session_index.assignInitial",
      expect.objectContaining({ projectId: DEFAULT_PROJECT_ID }),
    ));
    expect(screen.queryByTestId("update-chat")).not.toBeInTheDocument();

    await act(async () => {
      assignment.resolve({ ok: true, payload: { ok: true } });
      await assignment.promise;
    });

    const chat = await screen.findByTestId("update-chat");
    const assignmentCall = request.mock.calls.find(([method]) => method === "session_index.assignInitial");
    // The runtime's canonical session is what gets prepared and mounted — not a
    // key minted per page load, which is what made a reload look like a rival
    // walkthrough and offer to take itself over.
    expect((assignmentCall?.[1] as { sessionKey: string }).sessionKey).toBe(CANONICAL_SESSION_KEY);
    expect(chat).toHaveAttribute("data-session-key", CANONICAL_SESSION_KEY);
    expect(mocks.chatProps.at(-1)).toMatchObject({
      agentName: "main",
      sessionKey: CANONICAL_SESSION_KEY,
      // onlyWhenEmpty is what makes the session resumable: a reload loads the
      // transcript instead of asking for the walkthrough a second time.
      autoSendMessage: { text: WALKTHROUGH_MESSAGE, onlyWhenEmpty: true },
    });
  });

  it("resumes the canonical session on reload without re-preparing or re-asking", async () => {
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.get") {
        expect(params).toMatchObject({ sessionKey: CANONICAL_SESSION_KEY });
        // The walkthrough chat already exists — this is a reload.
        return { ok: true, payload: { session: { sessionKey: CANONICAL_SESSION_KEY, messageCount: 4 } } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={{ request, status: "connected" } as never}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    const chat = await screen.findByTestId("update-chat");
    expect(chat).toHaveAttribute("data-session-key", CANONICAL_SESSION_KEY);
    // assignInitial refuses a started session, so re-issuing it on every reload
    // would strand the operator on the preparation error screen.
    expect(request).not.toHaveBeenCalledWith("session_index.assignInitial", expect.anything());
    expect(mocks.chatProps.at(-1)?.autoSendMessage).toMatchObject({ onlyWhenEmpty: true });
  });

  it("treats a lock held by the canonical session as this window's own walkthrough", async () => {
    const { gateway } = gatewayWith((method) => {
      if (method === "update.status") {
        return {
          ok: true,
          payload: {
            ...pendingStatus().payload,
            inProgress: {
              sessionKey: CANONICAL_SESSION_KEY,
              startedAt: "2026-07-22T08:00:00.000Z",
              lastSeenAt: "2026-07-22T08:01:00.000Z",
            },
          },
        };
      }
      if (method === "session_index.assignInitial") return { ok: true, payload: { ok: true } };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    await screen.findByTestId("update-chat");
    expect(screen.queryByRole("button", { name: "Continue here instead" })).not.toBeInTheDocument();
    expect(mocks.chatProps.at(-1)?.autoSendMessage).toMatchObject({ text: WALKTHROUGH_MESSAGE });
  });

  it("renders an isolated dev preview without creating or messaging a real chat", async () => {
    const { gateway, request } = gatewayWith((method) => {
      if (method === "update.status") {
        return {
          ok: true,
          // The fixture never mounts a real chat, so it carries no canonical
          // session and the gate falls back to a per-load key.
          payload: { ...pendingStatus().payload, walkthroughSessionKey: null, devPreview: true },
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    const chat = await screen.findByTestId("update-chat");
    expect(chat.getAttribute("data-session-key")).toMatch(/^agent:main:aa:/);
    expect(request).not.toHaveBeenCalledWith("session_index.assignInitial", expect.anything());
    expect(mocks.chatProps.at(-1)?.autoSendMessage).toBeUndefined();
  });

  it("fails closed and retries the same Default Project assignment", async () => {
    let assignmentAttempts = 0;
    const { gateway, request } = gatewayWith((method) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.assignInitial") {
        assignmentAttempts += 1;
        if (assignmentAttempts === 1) {
          return { ok: false, error: { message: "assignment failed" } };
        }
        return { ok: true, payload: { ok: true } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText(
      "Player One could not prepare the update conversation in Default Project.",
    )).toBeInTheDocument();
    expect(screen.queryByTestId("update-chat")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await screen.findByTestId("update-chat");
    const assignments = request.mock.calls.filter(([method]) => method === "session_index.assignInitial");
    expect(assignments).toHaveLength(2);
    expect(assignments[0][1]).toEqual(assignments[1][1]);
    expect(assignments[1][1]).toMatchObject({ projectId: DEFAULT_PROJECT_ID });
  });

  it("prepares takeover conversations in Default Project before sending the takeover message", async () => {
    // A genuinely foreign conversation holds the lock — the operator ran the
    // update from a normal chat rather than through the gate.
    const { gateway, request } = gatewayWith((method) => {
      if (method === "update.status") {
        return {
          ok: true,
          payload: {
            ...pendingStatus().payload,
            inProgress: {
              sessionKey: "agent:main:aa:other-window",
              startedAt: "2026-07-22T08:00:00.000Z",
              lastSeenAt: "2026-07-22T08:01:00.000Z",
            },
          },
        };
      }
      if (method === "session_index.assignInitial") {
        return { ok: true, payload: { ok: true } };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={gateway}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Manage providers" }));
    expect(await screen.findByRole("heading", { name: "Manage providers" })).toBeInTheDocument();
    // The section is lazy by design (lazyWithRetry, behind Suspense), so it
    // mounts after the modal's heading, once its chunk has loaded. Asserting
    // on it in the same tick passed only while the import happened to win the
    // race, and lost it under a loaded full-suite run.
    await waitFor(() => expect(mocks.providerProps.at(-1)).toMatchObject({ embedded: true }));
    fireEvent.click(screen.getByRole("button", { name: "Continue here instead" }));

    await screen.findByTestId("update-chat");

    expect(request).toHaveBeenCalledWith(
      "session_index.assignInitial",
      expect.objectContaining({ projectId: DEFAULT_PROJECT_ID }),
    );
    expect(mocks.chatProps.at(-1)).toMatchObject({
      autoSendMessage: { text: TAKEOVER_MESSAGE, onlyWhenEmpty: true },
    });
  });
});
