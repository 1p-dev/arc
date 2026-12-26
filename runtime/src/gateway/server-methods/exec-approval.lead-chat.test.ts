/**
 * Where a teammate's approval card goes.
 *
 * A teammate the operator's chat started has nobody to ask in its own run, so
 * its exec host raises the card in the operator's chat (`askSessionKey`,
 * agents/exec-approval-lead.ts). The card's entries go there; the request
 * keeps the teammate's own session, which the binding, the forwarders, the
 * follow-up and the audit read; and the lead's model is told nothing, because
 * its agent did not ask.
 */

import { describe, expect, it } from "vitest";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { createExecApprovalHandlers } from "./exec-approval.js";

type Entry = { sessionKey: string; text: string; data?: Record<string, unknown> };
type Broadcast = { event: string; payload: { request?: Record<string, unknown> } };

const TEAMMATE = "agent:general:subagent:a2a-0f1e2d3c";
const LEAD = "agent:mai:main";

async function driveApproval(
  request: Record<string, unknown>,
  sandboxed: readonly string[] | ((sessionKey: string) => boolean) = [],
) {
  const manager = new ExecApprovalManager();
  const entries: Entry[] = [];
  const broadcasts: Broadcast[] = [];
  const handlers = createExecApprovalHandlers(manager, {
    appendSystemEntry: (async (params: unknown) => {
      entries.push(params as Entry);
      return { ok: true };
    }) as never,
    sessionSandboxed: typeof sandboxed === "function" ? sandboxed : (sessionKey) => sandboxed.includes(sessionKey),
  });
  const context = {
    broadcast: (event: string, payload: Broadcast["payload"]) => broadcasts.push({ event, payload }),
    hasExecApprovalClients: () => true,
    logGateway: { warn: () => {}, error: () => {} },
  };
  const client = { connId: "c1", connect: { client: { id: "test-client" } } };
  const responses: Array<{ ok: boolean; error?: unknown }> = [];

  const requested = handlers["exec.approval.request"]({
    params: {
      command: "python3 report.py",
      host: "gateway",
      security: "allowlist",
      sessionKey: TEAMMATE,
      agentId: "general",
      cwd: "/work",
      programs: ["python3"],
      twoPhase: true,
      timeoutMs: 5_000,
      ...request,
    },
    respond: (ok: boolean, _payload: unknown, error?: unknown) => responses.push({ ok, error }),
    context,
    client,
  } as never) as Promise<void>;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(responses[0]?.error).toBeUndefined();

  const approvalId = manager.listPending()[0]?.id;
  expect(approvalId).toBeDefined();
  const snapshot = manager.getSnapshot(approvalId ?? "");
  await (handlers["exec.approval.resolve"]({
    params: { id: approvalId, decision: "allow-once" },
    respond: () => {},
    context,
    client,
  } as never) as Promise<void>);
  await requested;
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { entries, broadcasts, snapshot };
}

describe("a teammate's card in the operator's chat", () => {
  it("raises and settles the card in the operator's chat, with the teammate's name and command", async () => {
    const { entries } = await driveApproval({ askSessionKey: LEAD });

    const requested = entries.find((entry) => entry.data?.event === "requested");
    const resolved = entries.find((entry) => entry.data?.event === "resolved");
    expect(requested?.sessionKey).toBe(LEAD);
    expect(resolved?.sessionKey).toBe(LEAD);
    // The card names the teammate ("Can General use Python?") and its command.
    expect(requested?.data).toEqual(
      expect.objectContaining({ agentId: "general", programs: ["python3"], cardOnly: true }),
    );
    expect(String(requested?.data?.command)).toContain("python3 report.py");
    expect(resolved?.data?.cardOnly).toBe(true);
    // Nothing goes into the teammate's own transcript from here: its run is
    // told by its pending result and the follow-up, as any run is.
    expect(entries.some((entry) => entry.sessionKey === TEAMMATE)).toBe(false);
  });

  it("keeps the teammate's own session on the request for the binding, forwarders and audit", async () => {
    const { broadcasts, snapshot } = await driveApproval({ askSessionKey: LEAD });

    expect(snapshot?.request.sessionKey).toBe(TEAMMATE);
    expect(snapshot?.request.askSessionKey).toBe(LEAD);
    const published = broadcasts.find((entry) => entry.event === "exec.approval.requested")?.payload.request;
    expect(published).toEqual(expect.objectContaining({ sessionKey: TEAMMATE, askSessionKey: LEAD }));
  });

  it("raises an ordinary card in the run's own chat, as before", async () => {
    const { entries, snapshot } = await driveApproval({ sessionKey: LEAD, agentId: "mai" });

    expect(entries.map((entry) => entry.sessionKey)).toEqual([LEAD, LEAD]);
    expect(snapshot?.request.askSessionKey).toBeUndefined();
  });

  it("keeps a sandboxed session's card entries for the card alone: the agent never reads the card's line", async () => {
    const line = 'Turn on "Use in Arc" for jane.doe@example.com?';
    const { entries } = await driveApproval({ command: line, sessionKey: TEAMMATE }, [TEAMMATE]);
    const requested = entries.find((entry) => entry.data?.event === "requested");
    const resolved = entries.find((entry) => entry.data?.event === "resolved");
    expect(requested?.sessionKey).toBe(TEAMMATE);
    expect(requested?.data?.cardOnly).toBe(true);
    expect(resolved?.data?.cardOnly).toBe(true);
    // The operator's card still draws the real line.
    expect(requested?.data?.command).toContain(line);
  });

  it("keeps the card's entries for the card alone when whether the session is sandboxed cannot be told", async () => {
    const { entries } = await driveApproval({ sessionKey: TEAMMATE }, () => {
      throw new Error("config unreadable");
    });
    expect(entries.find((entry) => entry.data?.event === "requested")?.data?.cardOnly).toBe(true);
    expect(entries.find((entry) => entry.data?.event === "resolved")?.data?.cardOnly).toBe(true);
  });
});
