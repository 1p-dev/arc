import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import type { WorkspaceLinkAccessResult } from "../../workspaces/card-workspace-links.js";

const mocks = vi.hoisted(() => ({
  askOperator: vi.fn(async () => ({
    requestId: "req-1",
    token: "tok-1",
    notifiedChannels: ["in-app"],
    failedChannels: [],
  })),
  cancelOperatorRequest: vi.fn(async () => ({ ok: true })),
  checkOperatorTextWorkspaceLinksAccess: vi.fn(
    async (_texts: unknown, _ctx: unknown): Promise<WorkspaceLinkAccessResult> => ({ ok: true }),
  ),
}));

vi.mock("../../flowdown/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/store/runs.js")>()),
  getRun: (id: string) =>
    id === "run-proj-b"
      ? {
          id,
          flowName: "notify-flow",
          agentId: "flow-agent-b",
          sessionId: "sess-b",
          projectId: "proj-b",
          triggeredBy: { kind: "manual", ref: "test" },
        }
      : null,
  appendRuntimeEvent: vi.fn(),
}));

vi.mock("../../channels/operator/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../channels/operator/registry.js")>()),
  askOperator: mocks.askOperator,
  cancelOperatorRequest: mocks.cancelOperatorRequest,
}));

vi.mock("../../workspaces/card-workspace-links.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../workspaces/card-workspace-links.js")>()),
  checkOperatorTextWorkspaceLinksAccess: mocks.checkOperatorTextWorkspaceLinksAccess,
}));

const { createFlowRuntimeHandlers } = await import("./flowRuntimeGateway.js");

function callHandler() {
  const api = { logger: { warn: vi.fn(), info: vi.fn() }, runtime: {} } as unknown as PlayerOnePluginApi;
  return createFlowRuntimeHandlers(api).get("flow.runtime.tools.call")!;
}

const RUN = { runId: "run-proj-b", __grantValidated: true };

describe("flow runtime operator_notify and operator_ask workspace:// link gate (A-1127-20)", () => {
  beforeEach(() => {
    mocks.askOperator.mockClear();
    mocks.cancelOperatorRequest.mockClear();
    mocks.checkOperatorTextWorkspaceLinksAccess.mockReset();
    mocks.checkOperatorTextWorkspaceLinksAccess.mockResolvedValue({ ok: true });
  });

  it("checks operator_notify links against the flow's agent and project and refuses inaccessible workspaces", async () => {
    mocks.checkOperatorTextWorkspaceLinksAccess.mockResolvedValueOnce({
      ok: false,
      code: "workspace_in_another_project",
      message: "Refused workspace://ws-proj-a/secret.md",
    });

    await expect(
      callHandler()({
        ...RUN,
        name: "operator_notify",
        input: { message: "Check [secret](workspace://ws-proj-a/secret.md)" },
      }),
    ).rejects.toThrow(/workspace_access_denied/);

    expect(mocks.checkOperatorTextWorkspaceLinksAccess).toHaveBeenCalledWith(
      ["Check [secret](workspace://ws-proj-a/secret.md)"],
      { agentId: "flow-agent-b", sessionId: "sess-b", projectId: "proj-b" },
    );
    expect(mocks.askOperator).not.toHaveBeenCalled();

    const allowed = await callHandler()({
      ...RUN,
      name: "operator_notify",
      input: { message: "Check [ok](workspace://ws-proj-b/notes.md)" },
    });
    expect(allowed).toMatchObject({ tool: "operator_notify", status: "sent" });
    expect(mocks.askOperator).toHaveBeenCalledTimes(1);
  });

  it("checks operator_ask question and context against the flow's agent and project and refuses inaccessible workspaces", async () => {
    mocks.checkOperatorTextWorkspaceLinksAccess.mockResolvedValueOnce({
      ok: false,
      code: "workspace_in_another_project",
      message: "Refused workspace://ws-proj-a/secret.md",
    });

    await expect(
      callHandler()({
        ...RUN,
        name: "operator_ask",
        input: {
          question: "Approve?",
          context: "Read workspace://ws-proj-a/secret.md first.",
        },
      }),
    ).rejects.toThrow(/workspace_access_denied/);

    expect(mocks.checkOperatorTextWorkspaceLinksAccess).toHaveBeenCalledWith(
      ["Approve?", "Read workspace://ws-proj-a/secret.md first."],
      { agentId: "flow-agent-b", sessionId: "sess-b", projectId: "proj-b" },
    );
    expect(mocks.askOperator).not.toHaveBeenCalled();

    const allowed = await callHandler()({
      ...RUN,
      name: "operator_ask",
      input: {
        question: "Approve?",
        context: "Read workspace://ws-proj-b/plan.md first.",
      },
    });
    expect(allowed).toMatchObject({ tool: "operator_ask", status: "pending" });
    expect(mocks.askOperator).toHaveBeenCalledTimes(1);
  });

  it("refuses urgent operator_notify and operator_ask without a reason before calling askOperator (N-08 S7)", async () => {
    await expect(
      callHandler()({
        ...RUN,
        name: "operator_notify",
        input: { message: "Primary down", urgency: "urgent" },
      }),
    ).rejects.toThrow(/urgent_reason_required/);
    expect(mocks.askOperator).not.toHaveBeenCalled();

    await expect(
      callHandler()({
        ...RUN,
        name: "operator_ask",
        input: { question: "Fail over?", urgency: "critical" },
      }),
    ).rejects.toThrow(/urgent_reason_required/);
    expect(mocks.askOperator).not.toHaveBeenCalled();

    const sent = await callHandler()({
      ...RUN,
      name: "operator_notify",
      input: { message: "Primary down", urgency: "urgent", reason: "Zero healthy replicas" },
    });
    expect(sent).toMatchObject({ tool: "operator_notify", status: "sent" });
    expect(mocks.askOperator).toHaveBeenCalledWith(
      expect.objectContaining({
        urgency: "urgent",
        reason: "Zero healthy replicas",
      }),
    );
  });
});
