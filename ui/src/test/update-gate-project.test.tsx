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

function pendingStatus() {
  return {
    ok: true,
    payload: {
      pending: true,
      lastVersion: "1.0.0",
      currentVersion: "1.1.0",
      clearedReason: null,
      disabledReason: null,
      inProgress: null,
    },
  };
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
    const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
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
      <GatewayContext.Provider value={{ request } as never}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText("Follow the walkthrough now to complete the required update.")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Skip update" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("Easy may remain partially working until this update is completed.")).toBeInTheDocument();
    expect(within(dialog).getByText("We strongly recommend that you do not skip this update.")).toBeInTheDocument();
    expect(within(dialog).getByText("Skipping it may leave Easy partly updated and can seriously damage your system.")).toBeInTheDocument();
    expect(within(dialog).getByText(/told to resume the update from/)).toBeInTheDocument();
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
    const request = vi.fn(async (method: string) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.assignInitial") return { ok: true, payload: { ok: true } };
      if (method === "update.skip") return { ok: false, error: { message: "Workspace is busy" } };
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={{ request } as never}>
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
    const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "update.status") return pendingStatus();
      if (method === "session_index.assignInitial") return assignment.promise;
      throw new Error(`Unexpected RPC: ${method}`);
    });
    const gateway = { request } as never;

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
    const sessionKey = (assignmentCall?.[1] as { sessionKey: string }).sessionKey;
    expect(sessionKey).toMatch(/^agent:main:aa:/);
    expect(chat).toHaveAttribute("data-session-key", sessionKey);
    expect(mocks.chatProps.at(-1)).toMatchObject({
      agentName: "main",
      sessionKey,
      autoSendMessage: "The platform has been updated -- please walk me through the release notes.",
    });
  });

  it("renders an isolated dev preview without creating or messaging a real chat", async () => {
    const request = vi.fn(async (method: string) => {
      if (method === "update.status") {
        return {
          ...pendingStatus(),
          payload: { ...pendingStatus().payload, devPreview: true },
        };
      }
      throw new Error(`Unexpected RPC: ${method}`);
    });

    render(
      <GatewayContext.Provider value={{ request } as never}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    await screen.findByTestId("update-chat");
    expect(request).not.toHaveBeenCalledWith("session_index.assignInitial", expect.anything());
    expect(mocks.chatProps.at(-1)?.autoSendMessage).toBeUndefined();
  });

  it("fails closed and retries the same Default Project assignment", async () => {
    let assignmentAttempts = 0;
    const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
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
      <GatewayContext.Provider value={{ request } as never}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    expect(await screen.findByText(
      "Easy could not prepare the update conversation in Default Project.",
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
    const request = vi.fn(async (method: string, _params?: Record<string, unknown>) => {
      if (method === "update.status") {
        return {
          ...pendingStatus(),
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
      <GatewayContext.Provider value={{ request } as never}>
        <UpdateGate><div>Application</div></UpdateGate>
      </GatewayContext.Provider>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Manage providers" }));
    expect(await screen.findByRole("heading", { name: "Manage providers" })).toBeInTheDocument();
    expect(mocks.providerProps.at(-1)).toMatchObject({ embedded: true });
    fireEvent.click(screen.getByRole("button", { name: "Continue here instead" }));

    await screen.findByTestId("update-chat");

    expect(request).toHaveBeenCalledWith(
      "session_index.assignInitial",
      expect.objectContaining({ projectId: DEFAULT_PROJECT_ID }),
    );
    expect(mocks.chatProps.at(-1)).toMatchObject({
      autoSendMessage: "The update walkthrough in my other window isn't finishing -- please take over and run the update here.",
    });
  });
});
