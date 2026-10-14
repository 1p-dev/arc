// The gateway half of the process-inspection grant.
//
// The detector decides what the shape is; this decides what happens to it. The
// facts that matter to an operator: an agent without the grant is refused once
// and asks once, an agent with the grant simply runs, and a Vault that cannot
// answer fails closed.
//
// Who is asked at all is decided one level up, by the exec tool: a command that
// gets a jail is never checked, and a command that reaches the gateway host is,
// whichever host it nominally resolved. That rule has its own file,
// bash-tools.exec.process-inspection-gate.test.ts, because the 0.3.206 probe
// found it broken there while every case below was green.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { registerAgentExecProcessInspectionHandler } = await import("../vault/agent-exec-use.js");
type InspectionHandler = Parameters<typeof registerAgentExecProcessInspectionHandler>[0];
const { enforceProcessInspectionGrant, PROCESS_INSPECTION_REFUSAL, PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED } =
  await import("./bash-tools.exec-host-gateway.js");

const READ_ANOTHER_PROCESS = "cat /proc/1234/environ";

function params(overrides: Record<string, unknown> = {}) {
  return {
    command: READ_ANOTHER_PROCESS,
    workdir: "/workspace/main",
    agentId: "worker-1",
    sessionKey: "agent:worker-1:aa:chat-1",
    ...overrides,
  } as Parameters<typeof enforceProcessInspectionGrant>[0];
}

describe("enforceProcessInspectionGrant", () => {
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

    await expect(enforceProcessInspectionGrant(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL);

    expect(handler).toHaveBeenCalledTimes(1);
    const asked = handler.mock.calls[0]?.[0];
    expect(asked).toMatchObject({
      agentId: "worker-1",
      sessionKey: "agent:worker-1:aa:chat-1",
      workspaceDir: "/workspace/main",
    });
    expect(asked?.reason).toContain("/proc");
  });

  it("says one sentence and nothing else, and it is true about the request", () => {
    // #753 E: the request is in the operator's notifications and on the Vault
    // page, and nothing resumes this chat when they decide, so the agent is
    // told to say so rather than to wait for a callback that never comes.
    expect(PROCESS_INSPECTION_REFUSAL).toBe(
      "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; a request for it is waiting for the operator in Player One, and this chat is not resumed when they decide, so tell the person and run the command again once it is granted",
    );
    expect(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED).toBe(
      "exec denied: reading another process's environment or memory needs the process inspection grant for this agent; no request for it could be raised, so ask the operator to grant this agent Process inspection in the Vault",
    );
    for (const refusal of [PROCESS_INSPECTION_REFUSAL, PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED]) {
      expect(refusal.split("\n")).toHaveLength(1);
      expect(refusal).not.toContain("has been sent");
    }
  });

  it("never says a request is waiting when the Vault raised none (#753 E)", async () => {
    // Pair of the first case: the same refusal, the opposite answer about the
    // request. An always-"requested" sentence fails here; an always-"not
    // requested" one fails there.
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    const refused = enforceProcessInspectionGrant(params());
    await expect(refused).rejects.toThrow(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
    await expect(refused).rejects.not.toThrow(/request (?:has been sent|for it is waiting)/u);
  });

  it("lets the command through when the agent holds the grant", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params())).resolves.toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not check a command that inspects no other process", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: false, requested: true }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params({ command: "cat /proc/self/environ" }))).resolves.toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it("fails closed when the Vault bridge is not registered", async () => {
    // A gateway that cannot reach the Vault cannot check a grant, and a guard
    // that cannot check must refuse rather than run.
    await expect(enforceProcessInspectionGrant(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
  });

  it("still says one sentence when the Vault cannot answer, and does not claim a request", async () => {
    dispose = registerAgentExecProcessInspectionHandler(async () => {
      throw new Error("Vault is locked: key_provider_unavailable");
    });

    await expect(enforceProcessInspectionGrant(params())).rejects.toThrow(PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED);
  });

  it("refuses when there is no agent to scope a grant to", async () => {
    const handler = vi.fn<InspectionHandler>(async () => ({ granted: true, requested: false }));
    dispose = registerAgentExecProcessInspectionHandler(handler);

    await expect(enforceProcessInspectionGrant(params({ agentId: undefined }))).rejects.toThrow(
      PROCESS_INSPECTION_REFUSAL_NOT_REQUESTED,
    );
    expect(handler).not.toHaveBeenCalled();
  });
});
