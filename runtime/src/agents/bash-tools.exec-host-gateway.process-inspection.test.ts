// The gateway half of the process-inspection grant.
//
// The detector decides what the shape is; this decides what happens to it. The
// three facts that matter to an operator: an agent without the grant is refused
// once and asks once, an agent with the grant simply runs, and a sandboxed
// agent is never asked about at all because its jail already answers.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecApprovalsResolved } from "../infra/exec-approvals.js";

vi.mock("../infra/exec-approvals.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../infra/exec-approvals.js")>();
  const approvals: ExecApprovalsResolved = {
    path: "/tmp/exec-approvals.json",
    socketPath: "/tmp/exec-approvals.sock",
    token: "token",
    defaults: { security: "full", ask: "off", askFallback: "full", autoAllowSkills: false },
    agent: { security: "full", ask: "off", askFallback: "full", autoAllowSkills: false },
    allowlist: [],
    file: {
      version: 1,
      socket: { path: "/tmp/exec-approvals.sock", token: "token" },
      defaults: { security: "full", ask: "off", askFallback: "full", autoAllowSkills: false },
      agents: {},
    },
  };
  return { ...mod, resolveExecApprovals: () => approvals };
});

const { registerAgentExecProcessInspectionHandler } = await import("../vault/agent-exec-use.js");
type InspectionHandler = Parameters<typeof registerAgentExecProcessInspectionHandler>[0];
const { processGatewayAllowlist, PROCESS_INSPECTION_REFUSAL } = await import("./bash-tools.exec-host-gateway.js");

const READ_ANOTHER_PROCESS = "cat /proc/1234/environ";

function params(overrides: Record<string, unknown> = {}) {
  return {
    command: READ_ANOTHER_PROCESS,
    platform: "linux" as NodeJS.Platform,
    workdir: "/workspace/main",
    env: {},
    pty: false,
    defaultTimeoutSec: 60,
    security: "full" as const,
    ask: "off" as const,
    safeBins: new Set<string>(),
    safeBinProfiles: {},
    agentId: "worker-1",
    sessionKey: "agent:worker-1:aa:chat-1",
    warnings: [] as string[],
    approvalRunningNoticeMs: 5_000,
    maxOutput: 10_000,
    pendingMaxOutput: 10_000,
    ...overrides,
  } as Parameters<typeof processGatewayAllowlist>[0];
}

describe("processGatewayAllowlist process inspection grant", () => {
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    dispose = undefined;
  });

  afterEach(() => {
    dispose?.();
    vi.restoreAllMocks();
  });

  it("refuses without the grant, in one line, and raises exactly one request", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(processGatewayAllowlist(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);

    expect(handler).toHaveBeenCalledTimes(1);
    const asked = handler.mock.calls[0]?.[0];
    expect(asked).toMatchObject({
      agentId: "worker-1",
      sessionKey: "agent:worker-1:aa:chat-1",
      workspaceDir: "/workspace/main",
    });
    expect(asked?.reason).toContain("/proc");
  });

  it("says one sentence and nothing else", () => {
    expect(PROCESS_INSPECTION_REFUSAL).toBe(
      "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; a request has been sent to the operator",
    );
    expect(PROCESS_INSPECTION_REFUSAL.split("\n")).toHaveLength(1);
  });

  it("runs the command when the agent holds the grant", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(processGatewayAllowlist(params())).resolves.toEqual({ execCommandOverride: undefined });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not check a sandboxed session", async () => {
    // A jailed agent cannot see the node user's processes, so asking the
    // operator for a grant it could not use would be pure noise.
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(processGatewayAllowlist(params({ sandboxed: true }))).resolves.toEqual({
      execCommandOverride: undefined,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not check a command that inspects no other process", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(processGatewayAllowlist(params({ command: "cat /proc/self/environ" }))).resolves.toEqual({
      execCommandOverride: undefined,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("fails closed when the Vault bridge is not registered", async () => {
    // A gateway that cannot reach the Vault cannot check a grant, and a guard
    // that cannot check must refuse rather than run.
    await expect(processGatewayAllowlist(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);
  });

  it("still says the one sentence when the Vault cannot answer", async () => {
    dispose = registerAgentExecProcessInspectionHandler(async () => {
      throw new Error("Vault is locked: key_provider_unavailable");
    });

    await expect(processGatewayAllowlist(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);
  });

  it("refuses when there is no agent to scope a grant to", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(processGatewayAllowlist(params({ agentId: undefined }))).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);
    expect(handler).not.toHaveBeenCalled();
  });
});
