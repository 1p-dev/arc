import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS, DEFAULT_APPROVAL_TIMEOUT_MS } from "./bash-tools.exec-runtime.js";

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

let callGatewayTool: typeof import("./tools/gateway.js").callGatewayTool;
let requestExecApprovalDecision: typeof import("./bash-tools.exec-approval-request.js").requestExecApprovalDecision;

describe("requestExecApprovalDecision", () => {
  beforeAll(async () => {
    ({ callGatewayTool } = await import("./tools/gateway.js"));
    ({ requestExecApprovalDecision } = await import("./bash-tools.exec-approval-request.js"));
  });

  beforeEach(() => {
    vi.mocked(callGatewayTool).mockClear();
  });

  it("returns string decisions", async () => {
    vi.mocked(callGatewayTool)
      .mockResolvedValueOnce({
        status: "accepted",
        id: "approval-id",
        expiresAtMs: DEFAULT_APPROVAL_TIMEOUT_MS,
      })
      .mockResolvedValueOnce({ decision: "allow-once" });

    const result = await requestExecApprovalDecision({
      id: "approval-id",
      command: "echo hi",
      cwd: "/tmp",
      host: "gateway",
      security: "allowlist",
      ask: "always",
      agentId: "main",
      resolvedPath: "/usr/bin/echo",
      sessionKey: "session",
      turnSourceChannel: "whatsapp",
      turnSourceTo: "+15555550123",
      turnSourceAccountId: "work",
      turnSourceThreadId: "1739201675.123",
    });

    expect(result).toBe("allow-once");
    expect(callGatewayTool).toHaveBeenCalledWith(
      "exec.approval.request",
      { timeoutMs: DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS },
      {
        id: "approval-id",
        command: "echo hi",
        cwd: "/tmp",
        nodeId: undefined,
        host: "gateway",
        security: "allowlist",
        ask: "always",
        agentId: "main",
        resolvedPath: "/usr/bin/echo",
        sessionKey: "session",
        turnSourceChannel: "whatsapp",
        turnSourceTo: "+15555550123",
        turnSourceAccountId: "work",
        turnSourceThreadId: "1739201675.123",
        timeoutMs: DEFAULT_APPROVAL_TIMEOUT_MS,
        twoPhase: true,
      },
      { expectFinal: false },
    );
    expect(callGatewayTool).toHaveBeenNthCalledWith(
      2,
      "exec.approval.waitDecision",
      { timeoutMs: DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS },
      { id: "approval-id" },
    );
  });

  it("returns null for missing or non-string decisions", async () => {
    vi.mocked(callGatewayTool)
      .mockResolvedValueOnce({ status: "accepted", id: "approval-id", expiresAtMs: 1234 })
      .mockResolvedValueOnce({});
    await expect(
      requestExecApprovalDecision({
        id: "approval-id",
        command: "echo hi",
        cwd: "/tmp",
        nodeId: "node-1",
        host: "node",
        security: "allowlist",
        ask: "on-miss",
      }),
    ).resolves.toBeNull();

    vi.mocked(callGatewayTool)
      .mockResolvedValueOnce({ status: "accepted", id: "approval-id-2", expiresAtMs: 1234 })
      .mockResolvedValueOnce({ decision: 123 });
    await expect(
      requestExecApprovalDecision({
        id: "approval-id-2",
        command: "echo hi",
        cwd: "/tmp",
        nodeId: "node-1",
        host: "node",
        security: "allowlist",
        ask: "on-miss",
      }),
    ).resolves.toBeNull();
  });

  it("uses registration response id when waiting for decision", async () => {
    vi.mocked(callGatewayTool)
      .mockResolvedValueOnce({
        status: "accepted",
        id: "server-assigned-id",
        expiresAtMs: DEFAULT_APPROVAL_TIMEOUT_MS,
      })
      .mockResolvedValueOnce({ decision: "allow-once" });

    await expect(
      requestExecApprovalDecision({
        id: "client-id",
        command: "echo hi",
        cwd: "/tmp",
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
      }),
    ).resolves.toBe("allow-once");

    expect(callGatewayTool).toHaveBeenNthCalledWith(
      2,
      "exec.approval.waitDecision",
      { timeoutMs: DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS },
      { id: "server-assigned-id" },
    );
  });

  it("treats expired-or-missing waitDecision as null decision", async () => {
    vi.mocked(callGatewayTool)
      .mockResolvedValueOnce({
        status: "accepted",
        id: "approval-id",
        expiresAtMs: DEFAULT_APPROVAL_TIMEOUT_MS,
      })
      .mockRejectedValueOnce(new Error("approval expired or not found"));

    await expect(
      requestExecApprovalDecision({
        id: "approval-id",
        command: "echo hi",
        cwd: "/tmp",
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
      }),
    ).resolves.toBeNull();
  });

  it("returns final decision directly when gateway already replies with decision", async () => {
    vi.mocked(callGatewayTool).mockResolvedValue({ decision: "deny", id: "approval-id" });

    const result = await requestExecApprovalDecision({
      id: "approval-id",
      command: "echo hi",
      cwd: "/tmp",
      host: "gateway",
      security: "allowlist",
      ask: "on-miss",
    });

    expect(result).toBe("deny");
    expect(vi.mocked(callGatewayTool).mock.calls).toHaveLength(1);
  });

  /**
   * Under a permission mode a card waits 30 minutes
   * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, decision 4), and the
   * card is told what to ask. The wait on the gateway lasts as long as the
   * card, or it would give up at the old five minutes and read as a failure.
   */
  it("asks for the card's window and facts, and waits as long as the card does", async () => {
    const windowMs = 30 * 60 * 1000;
    const now = Date.now();
    vi.mocked(callGatewayTool)
      .mockResolvedValueOnce({ status: "accepted", id: "approval-id", expiresAtMs: now + windowMs })
      .mockResolvedValueOnce({ decision: "allow-always" });

    await expect(
      requestExecApprovalDecision({
        id: "approval-id",
        command: "python3 report.py && rsync -a out/ backup/",
        cwd: "/tmp",
        host: "gateway",
        security: "allowlist",
        ask: "on-miss",
        timeoutMs: windowMs,
        programs: ["python3", "rsync"],
        permissionMode: "most-things",
      }),
    ).resolves.toBe("allow-always");

    expect(callGatewayTool).toHaveBeenNthCalledWith(
      1,
      "exec.approval.request",
      { timeoutMs: DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS },
      expect.objectContaining({
        timeoutMs: windowMs,
        programs: ["python3", "rsync"],
        permissionMode: "most-things",
      }),
      { expectFinal: false },
    );
    const [, waitOptions] = vi.mocked(callGatewayTool).mock.calls[1] ?? [];
    const waitTimeout = (waitOptions as { timeoutMs: number }).timeoutMs;
    expect(waitTimeout).toBeGreaterThan(windowMs);
    expect(waitTimeout).toBeLessThanOrEqual(
      windowMs + (DEFAULT_APPROVAL_REQUEST_TIMEOUT_MS - DEFAULT_APPROVAL_TIMEOUT_MS),
    );
  });

  it("asks for a take-on card's open command only when told to", async () => {
    const ask = async (openCommand?: boolean) => {
      vi.mocked(callGatewayTool).mockClear();
      vi.mocked(callGatewayTool)
        .mockResolvedValueOnce({ status: "accepted", id: "approval-id", expiresAtMs: Date.now() + 60_000 })
        .mockResolvedValueOnce({ decision: "deny" });
      await requestExecApprovalDecision({
        id: "approval-id",
        command: "Reply to Ada in the team chat.",
        cwd: "/tmp",
        host: "gateway",
        security: "allowlist",
        ask: "always",
        alwaysAllowPersists: false,
        ...(openCommand === undefined ? {} : { openCommand }),
      });
      const [, , sent] = vi.mocked(callGatewayTool).mock.calls[0] ?? [];
      return sent as Record<string, unknown>;
    };

    expect((await ask(true)).openCommand).toBe(true);
    expect(await ask(false)).not.toHaveProperty("openCommand");
    expect(await ask()).not.toHaveProperty("openCommand");
  });
});
