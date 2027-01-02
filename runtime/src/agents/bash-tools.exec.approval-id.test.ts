import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../config/config.js";
import { buildSystemRunPreparePayload } from "../test-utils/system-run-prepare-payload.js";

// Not about the exec memory guard: commands are admitted as on a host with
// memory to spare, so a loaded runner cannot refuse them (test/helpers/exec-admission.ts).
vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
  (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
);

// No Vault is open in this test. It counts as one that holds nothing and answers once it is asked, as after a restart.
const vault = vi.hoisted(() => ({ asked: false }));
vi.mock("./tool-result-mask/secrets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tool-result-mask/secrets.js")>()),
  maskableSecrets: async () => {
    vault.asked = true;
    return [];
  },
  vaultAnswered: () => vault.asked,
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
}));

const sessionInputMocks = vi.hoisted(() => ({
  deliver: vi.fn(async (_params: unknown) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  })),
}));

vi.mock("../plugins/runtime/index.js", () => ({
  createPluginRuntime: () => ({
    sessionInput: { deliver: sessionInputMocks.deliver },
  }),
}));

// The lead-chat decider has its own table (exec-approval-lead.test.ts); here
// it answers what each test says, and nothing (the run's own refusal) unless
// a test says otherwise.
const leadChatMocks = vi.hoisted(() => ({
  resolveExecApprovalLeadChat: vi.fn((_turn: unknown): string | undefined => undefined),
}));

vi.mock("./exec-approval-lead.js", () => ({
  resolveExecApprovalLeadChat: leadChatMocks.resolveExecApprovalLeadChat,
}));

vi.mock("./tools/nodes-utils.js", () => ({
  listNodes: vi.fn(async () => [{ nodeId: "node-1", commands: ["system.run"], platform: "darwin" }]),
  resolveNodeIdFromList: vi.fn((nodes: Array<{ nodeId: string }>) => nodes[0]?.nodeId),
}));

vi.mock("../infra/exec-obfuscation-detect.js", () => ({
  detectCommandObfuscation: vi.fn(() => ({
    detected: false,
    reasons: [],
    matchedPatterns: [],
  })),
}));

let callGatewayTool: typeof import("./tools/gateway.js").callGatewayTool;
let createExecTool: typeof import("./bash-tools.exec.js").createExecTool;
let processGatewayAllowlist: typeof import("./bash-tools.exec-host-gateway.js").processGatewayAllowlist;
let sendExecApprovalFollowup: typeof import("./bash-tools.exec-approval-followup.js").sendExecApprovalFollowup;
let detectCommandObfuscation: typeof import("../infra/exec-obfuscation-detect.js").detectCommandObfuscation;

let operatorRuns = 0;
/**
 * The real caller of exec on the paired computer here: a turn of the operator's own dashboard chat. Production builds
 * the exec tool with the run's session and run id (`pi-tools.ts:442-448`, from `attempt.ts:1979-1981`) and holds that
 * run's origin before the attempt (`run.ts:505`); exec host=node asks the inside rule with it.
 */
async function operatorRunTurn(sessionKey = "agent:main:main"): Promise<{ sessionKey: string; runId: string }> {
  const { holdRunTurnOrigin } = await import("./turn-origin.js");
  const runId = `run-exec-operator-${(operatorRuns += 1)}`;
  holdRunTurnOrigin(runId, { origin: "operator", passedOn: false }, sessionKey);
  return { sessionKey, runId };
}

async function loadExecApprovalModules() {
  vi.resetModules();
  ({ callGatewayTool } = await import("./tools/gateway.js"));
  ({ createExecTool } = await import("./bash-tools.exec.js"));
  ({ processGatewayAllowlist } = await import("./bash-tools.exec-host-gateway.js"));
  ({ sendExecApprovalFollowup } = await import("./bash-tools.exec-approval-followup.js"));
  ({ detectCommandObfuscation } = await import("../infra/exec-obfuscation-detect.js"));
}

function buildPreparedSystemRunPayload(rawInvokeParams: unknown) {
  const invoke = (rawInvokeParams ?? {}) as {
    params?: {
      command?: unknown;
      rawCommand?: unknown;
      cwd?: unknown;
      agentId?: unknown;
      sessionKey?: unknown;
    };
  };
  const params = invoke.params ?? {};
  return buildSystemRunPreparePayload(params);
}

function getTestConfigPath() {
  return path.join(process.env.HOME ?? "", ".1p", "1p.json");
}

async function writePlayerOneConfig(config: Record<string, unknown>, pretty = false) {
  const configPath = getTestConfigPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, JSON.stringify(config, null, pretty ? 2 : undefined));
}

async function writeExecApprovalsConfig(config: Record<string, unknown>) {
  const approvalsPath = path.join(process.env.HOME ?? "", ".1p", "exec-approvals.json");
  await fs.mkdir(path.dirname(approvalsPath), { recursive: true });
  await fs.writeFile(approvalsPath, JSON.stringify(config, null, 2));
}

function acceptedApprovalResponse(params: unknown) {
  return { status: "accepted", id: (params as { id?: string })?.id };
}

function getResultText(result: { content: Array<{ type?: string; text?: string }> }) {
  return result.content.find((part) => part.type === "text")?.text ?? "";
}

function expectPendingApprovalText(
  result: {
    details: { status?: string };
    content: Array<{ type?: string; text?: string }>;
  },
  options: {
    command: string;
    host: "gateway" | "node";
    nodeId?: string;
    interactive?: boolean;
  },
) {
  expect(result.details.status).toBe("approval-pending");
  const details = result.details as { approvalId: string; approvalSlug: string };
  const pendingText = getResultText(result);
  expect(pendingText).toContain(`Reply with: /approve ${details.approvalSlug} allow-once|allow-always|deny`);
  expect(pendingText).toContain(`full ${details.approvalId}`);
  expect(pendingText).toContain(`Host: ${options.host}`);
  if (options.nodeId) {
    expect(pendingText).toContain(`Node: ${options.nodeId}`);
  }
  expect(pendingText).toContain(`CWD: ${process.cwd()}`);
  expect(pendingText).toContain("Command:\n```sh\n");
  expect(pendingText).toContain(options.command);
  if (options.interactive) {
    expect(pendingText).toContain("Mode: foreground (interactive approvals available).");
    expect(pendingText).toContain("Background mode requires pre-approved policy");
  }
  return details;
}

function expectPendingCommandText(
  result: {
    details: { status?: string };
    content: Array<{ type?: string; text?: string }>;
  },
  command: string,
) {
  expect(result.details.status).toBe("approval-pending");
  const text = getResultText(result);
  expect(text).toContain("Command:\n```sh\n");
  expect(text).toContain(command);
}

function mockGatewayOkCalls(calls: string[]) {
  vi.mocked(callGatewayTool).mockImplementation(async (method) => {
    calls.push(method);
    return { ok: true };
  });
}

function createElevatedAllowlistExecTool() {
  return createExecTool({
    attended: true,
    ask: "on-miss",
    security: "allowlist",
    approvalRunningNoticeMs: 0,
    elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
  });
}

async function expectGatewayExecWithoutApproval(options: {
  config: Record<string, unknown>;
  command: string;
  ask?: "always" | "on-miss" | "off";
}) {
  await writeExecApprovalsConfig(options.config);
  const calls: string[] = [];
  mockGatewayOkCalls(calls);

  const tool = createExecTool({
    attended: true,
    host: "gateway",
    ask: options.ask,
    security: "full",
    approvalRunningNoticeMs: 0,
  });

  const result = await tool.execute("call-no-approval", { command: options.command });
  expect(result.details.status).toBe("completed");
  expect(calls).not.toContain("exec.approval.request");
  expect(calls).not.toContain("exec.approval.waitDecision");
}

function mockAcceptedApprovalFlow(options: { onNodeInvoke?: (params: unknown) => unknown }) {
  vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
    if (method === "exec.approval.request") {
      return acceptedApprovalResponse(params);
    }
    if (method === "exec.approval.waitDecision") {
      return { decision: "allow-once" };
    }
    if (method === "node.invoke" && options.onNodeInvoke) {
      return await options.onNodeInvoke(params);
    }
    return { ok: true };
  });
}

function mockPendingApprovalRegistration() {
  vi.mocked(callGatewayTool).mockImplementation(async (method) => {
    if (method === "exec.approval.request") {
      return { status: "accepted", id: "approval-id" };
    }
    if (method === "exec.approval.waitDecision") {
      return { decision: null };
    }
    return { ok: true };
  });
}

function expectApprovalUnavailableText(result: {
  details: { status?: string };
  content: Array<{ type?: string; text?: string }>;
}) {
  expect(result.details.status).toBe("approval-unavailable");
  const text = result.content.find((part) => part.type === "text")?.text ?? "";
  expect(text).not.toContain("/approve");
  expect(text).not.toContain("npm view diver name version description");
  expect(text).not.toContain("Pending command:");
  expect(text).not.toContain("Host:");
  expect(text).not.toContain("CWD:");
  return text;
}

describe("exec approvals", () => {
  let previousHome: string | undefined;
  let previousUserProfile: string | undefined;

  beforeEach(async () => {
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-test-"));
    process.env.HOME = tempDir;
    // Windows uses USERPROFILE for os.homedir()
    process.env.USERPROFILE = tempDir;
    sessionInputMocks.deliver.mockClear();
    await loadExecApprovalModules();
  });

  afterEach(() => {
    vi.resetAllMocks();
    clearConfigCache();
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    if (previousUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = previousUserProfile;
    }
  });

  it("reuses approval id as the node runId", async () => {
    let invokeParams: unknown;

    mockAcceptedApprovalFlow({
      onNodeInvoke: (params) => {
        const invoke = params as { command?: string };
        if (invoke.command === "system.run.prepare") {
          return buildPreparedSystemRunPayload(params);
        }
        if (invoke.command === "system.run") {
          invokeParams = params;
          return { payload: { success: true, stdout: "ok" } };
        }
      },
    });

    const tool = createExecTool({
      operatorDeviceTurn: await operatorRunTurn(),
      attended: true,
      host: "node",
      ask: "always",
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
    });

    const result = await tool.execute("call1", { command: "ls -la" });
    const details = expectPendingApprovalText(result, {
      command: "ls -la",
      host: "node",
      nodeId: "node-1",
      interactive: true,
    });
    const approvalId = details.approvalId;

    await expect
      .poll(() => (invokeParams as { params?: { runId?: string } } | undefined)?.params?.runId, {
        timeout: 2000,
        interval: 20,
      })
      .toBe(approvalId);
    // The computer is not asked to keep quiet: its event is the only true report when its answer is lost.
    expect((invokeParams as { params?: Record<string, unknown> }).params?.suppressNotifyOnExit).toBeUndefined();
    await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 2_000, interval: 20 }).toBe(1);
  });

  it("skips approval when node allowlist is satisfied", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-test-bin-"));
    const binDir = path.join(tempDir, "bin");
    await fs.mkdir(binDir, { recursive: true });
    const exeName = process.platform === "win32" ? "tool.cmd" : "tool";
    const exePath = path.join(binDir, exeName);
    await fs.writeFile(exePath, "");
    if (process.platform !== "win32") {
      await fs.chmod(exePath, 0o755);
    }
    const approvalsFile = {
      version: 1,
      defaults: { security: "allowlist", ask: "on-miss", askFallback: "deny" },
      agents: {
        main: {
          allowlist: [{ pattern: exePath }],
        },
      },
    };

    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approvals.node.get") {
        return { file: approvalsFile };
      }
      if (method === "node.invoke") {
        const invoke = params as { command?: string };
        if (invoke.command === "system.run.prepare") {
          return buildPreparedSystemRunPayload(params);
        }
        return { payload: { success: true, stdout: "ok" } };
      }
      // exec.approval.request should NOT be called when allowlist is satisfied
      return { ok: true };
    });

    const tool = createExecTool({
      operatorDeviceTurn: await operatorRunTurn(),
      attended: true,
      host: "node",
      ask: "on-miss",
      approvalRunningNoticeMs: 0,
    });

    const result = await tool.execute("call2", {
      command: `"${exePath}" --help`,
    });
    expect(result.details.status).toBe("completed");
    expect(calls).toContain("exec.approvals.node.get");
    expect(calls).toContain("node.invoke");
    expect(calls).not.toContain("exec.approval.request");
  });

  it("honors ask=off for elevated gateway exec without prompting", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    const tool = createExecTool({
      attended: true,
      ask: "off",
      security: "full",
      approvalRunningNoticeMs: 0,
      elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
    });

    const result = await tool.execute("call3", { command: "echo ok", elevated: true });
    expect(result.details.status).toBe("completed");
    expect(calls).not.toContain("exec.approval.request");
  });

  // Issue #386. Elevated forces the runtime host and deliberately bypasses host
  // routing, which makes it the one remaining route when the configured sandbox
  // host has no runtime for the session. Every other elevated test in this file
  // runs with no configured host, so moving the routing call ahead of the
  // elevated branch would refuse elevated on exactly the instances that depend
  // on it, and leave all of them green.
  it("still reaches the gateway host when the configured sandbox host has no runtime", async () => {
    vi.mocked(callGatewayTool).mockImplementation(async () => ({ ok: true }));

    const tool = createExecTool({
      attended: true,
      host: "sandbox",
      ask: "off",
      security: "full",
      approvalRunningNoticeMs: 0,
      // defaultLevel "on" is availability, not a request (0.3.206): a call that
      // says nothing is unelevated, so the plain call below has no route, while
      // an explicit `elevated: true` elevates and forces the gateway host. "off"
      // would refuse the explicit request outright (the top-left cell of the
      // elevation table), which is not what this host-routing test is about.
      elevated: { enabled: true, allowed: true, defaultLevel: "on" },
    });

    // Same tool, same config: without elevated there is no route at all.
    await expect(tool.execute("call-386-plain", { command: "echo ok" })).rejects.toThrow(
      /no supported execution route/,
    );

    const result = await tool.execute("call-386-elevated", {
      command: "echo ok",
      elevated: true,
    });
    expect(result.details.status).toBe("completed");
  });

  it("uses exec-approvals ask=off to suppress gateway prompts", async () => {
    await expectGatewayExecWithoutApproval({
      config: {
        version: 1,
        defaults: { security: "full", ask: "off", askFallback: "full" },
        agents: {
          main: { security: "full", ask: "off", askFallback: "full" },
        },
      },
      command: "echo ok",
      ask: "on-miss",
    });
  });

  it("inherits ask=off from exec-approvals defaults when tool ask is unset", async () => {
    await expectGatewayExecWithoutApproval({
      config: {
        version: 1,
        defaults: { security: "full", ask: "off", askFallback: "full" },
        agents: {},
      },
      command: "echo ok",
    });
  });

  it("requires approval for elevated ask when allowlist misses", async () => {
    const calls: string[] = [];
    let resolveApproval: (() => void) | undefined;
    const approvalSeen = new Promise<void>((resolve) => {
      resolveApproval = resolve;
    });

    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approval.request") {
        resolveApproval?.();
        // Return registration confirmation
        return acceptedApprovalResponse(params);
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "deny" };
      }
      return { ok: true };
    });

    const tool = createElevatedAllowlistExecTool();

    const result = await tool.execute("call4", { command: "echo ok", elevated: true });
    expectPendingApprovalText(result, { command: "echo ok", host: "gateway" });
    await approvalSeen;
    expect(calls).toContain("exec.approval.request");
    expect(calls).toContain("exec.approval.waitDecision");
  });

  it("refuses an unattended run at the gate instead of raising a card nobody can answer", async () => {
    // The same elevated allowlist miss that raises a card for a chat turn, on a
    // run with nobody in front of it: no `attended`. A card raised for a
    // scheduled task, a spawned subagent or a job worker expires at 120 s in
    // somebody else's dashboard and its command is dropped unrun. So the
    // gate answers in the
    // tool result -- which gate stopped it, and the keys that make it runnable
    // -- and registers no approval at all.
    const calls: string[] = [];
    mockGatewayOkCalls(calls);

    const tool = createExecTool({
      ask: "on-miss",
      security: "allowlist",
      approvalRunningNoticeMs: 0,
      elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
    });

    let message = "";
    try {
      const result = await tool.execute("call-unattended", { command: "echo ok", elevated: true });
      message = result.content?.find((part) => part.type === "text")?.text ?? JSON.stringify(result.details);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain("this run has nobody to ask");
    expect(message).toContain("Failing gates:");
    // The whole point: no approval record is ever registered.
    expect(calls).not.toContain("exec.approval.request");
    expect(calls).not.toContain("exec.approval.waitDecision");
  });

  /**
   * A teammate the operator's chat started (Mai talking to General) runs its
   * turns as a spawned child, so its run is unattended and was refused with
   * "nobody to ask" while the operator sat in Mai's chat. The card now goes
   * into that chat: the teammate's command waits on it as a chat turn's
   * would, an Always is kept for the teammate's agent, and the outcome comes
   * back to the teammate's own chat.
   */
  it.skipIf(process.platform === "win32")(
    "asks the operator's chat that started a teammate, and keeps Always for the teammate's agent",
    async () => {
      const teammate = "agent:general:subagent:a2a-0f1e2d3c";
      const lead = "agent:mai:main";
      leadChatMocks.resolveExecApprovalLeadChat.mockImplementation(() => lead);
      const requests: Array<Record<string, unknown>> = [];
      vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
        if (method === "exec.approval.request") {
          requests.push(params as Record<string, unknown>);
          return acceptedApprovalResponse(params);
        }
        if (method === "exec.approval.waitDecision") {
          return { decision: "allow-always" };
        }
        return { ok: true };
      });
      const operatorDeviceTurn = { sessionKey: teammate, agentId: "general", spawnedBy: lead };
      const tool = createExecTool({
        host: "gateway",
        ask: "on-miss",
        security: "allowlist",
        approvalRunningNoticeMs: 0,
        agentId: "general",
        sessionKey: teammate,
        // The teammate's own turn source is not where the question is.
        messageProvider: "telegram",
        currentChannelId: "telegram:123",
        operatorDeviceTurn,
      });

      const result = await tool.execute("call-teammate", { command: "ls -d / && echo done", workdir: process.cwd() });

      expect(result.details.status).toBe("approval-pending");
      expect(leadChatMocks.resolveExecApprovalLeadChat).toHaveBeenCalledWith(operatorDeviceTurn);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toEqual(
        expect.objectContaining({ askSessionKey: lead, sessionKey: teammate, agentId: "general", host: "gateway" }),
      );
      expect(requests[0]?.turnSourceChannel).toBeUndefined();
      expect(requests[0]?.turnSourceTo).toBeUndefined();
      // The approved run reports to the teammate, whose command it was.
      await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
      expect(sessionInputMocks.deliver.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          sessionKey: teammate,
          input: expect.objectContaining({ data: expect.objectContaining({ event: "completed" }) }),
        }),
      );
      // Always belongs to the teammate's agent, not the lead's.
      const approvalsPath = path.join(process.env.HOME ?? "", ".1p", "exec-approvals.json");
      const file = JSON.parse(await fs.readFile(approvalsPath, "utf8")) as {
        agents?: Record<string, { allowlist?: Array<{ pattern: string }> }>;
      };
      const kept = (file.agents?.general?.allowlist ?? []).map((entry) => path.basename(entry.pattern)).toSorted();
      expect(kept).toEqual(["echo", "ls"]);
      expect(file.agents?.mai).toBeUndefined();
    },
  );

  it("asks no lead chat for a run that can answer, or a command no gate asks about", async () => {
    const calls: string[] = [];
    mockGatewayOkCalls(calls);
    leadChatMocks.resolveExecApprovalLeadChat.mockImplementation(() => "agent:mai:main");
    const turn = { sessionKey: "agent:general:subagent:a2a-1", agentId: "general", spawnedBy: "agent:mai:main" };

    const unasked = createExecTool({ host: "gateway", security: "full", ask: "off", operatorDeviceTurn: turn });
    const result = await unasked.execute("call-no-gate", { command: "echo ok" });

    expect(result.details.status).toBe("completed");
    expect(leadChatMocks.resolveExecApprovalLeadChat).not.toHaveBeenCalled();
    expect(calls).not.toContain("exec.approval.request");
  });

  it("starts a typed system follow-up after approved gateway exec completes", async () => {
    mockAcceptedApprovalFlow({});

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "always",
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
      elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
    });

    const result = await tool.execute("call-gw-followup", {
      command: "echo ok",
      workdir: process.cwd(),
      gatewayUrl: undefined,
      gatewayToken: undefined,
    });

    expect(result.details.status).toBe("approval-pending");
    await expect
      .poll(() => sessionInputMocks.deliver.mock.calls.length, {
        timeout: 3_000,
        interval: 20,
      })
      .toBe(1);
    expect(sessionInputMocks.deliver.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        steerMode: "defer",
        idempotencyKey: expect.stringContaining("exec-approval-followup:"),
        input: expect.objectContaining({
          kind: "system",
          type: "exec-approval",
          data: expect.objectContaining({
            event: "completed",
            // Rendered, never raw (#682): the redacted command plus the hash
            // that ties this completion to its approval request.
            command: "echo ok [#7d10fced]",
          }),
        }),
        delivery: expect.objectContaining({ deliver: false }),
      }),
    );
    const delivered = sessionInputMocks.deliver.mock.calls[0]?.[0] as { input?: unknown } | undefined;
    const input = delivered?.input as { text?: string; data?: Record<string, unknown> } | undefined;
    expect(input?.text).not.toContain("gateway id=");
    expect(input?.text).not.toContain("session=");
    expect(input?.text).toContain("Do not run it again");
  });

  /**
   * Review of the background-command halt, finding 3: an approved command
   * runs in the chat's name, so a halt of that chat ends it. Its follow-up
   * then started a turn in the halted session and read the killed command as
   * "exited with code 0".
   */
  describe("an approved command that is ended", () => {
    const WORKER = "agent:main:subagent:probe-worker";

    async function startApprovedSleep() {
      mockAcceptedApprovalFlow({});
      const tool = createExecTool({
        attended: true,
        host: "gateway",
        ask: "always",
        approvalRunningNoticeMs: 0,
        sessionKey: WORKER,
        elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
      });
      const result = await tool.execute("call-gw-halt", { command: "sleep 30", workdir: process.cwd() });
      expect(result.details.status).toBe("approval-pending");
      const registry = await import("./bash-process-registry.js");
      await expect
        .poll(() => registry.listRunningSessions().filter((session) => session.sessionKey === WORKER).length, {
          timeout: 5_000,
          interval: 20,
        })
        .toBe(1);
      const [session] = registry.listRunningSessions().filter((entry) => entry.sessionKey === WORKER);
      if (!session) {
        throw new Error("the approved command is not running");
      }
      return { session, registry };
    }

    it("by a halt sends no follow-up into the halted session", async () => {
      const { session, registry } = await startApprovedSleep();
      const { markBackgroundCommandsOfSession } = await import("./bash-process-halt.js");

      const report = await markBackgroundCommandsOfSession(WORKER, {
        haltedAt: Date.now(),
        haltedBy: "agent:main:main",
      }).end();

      expect(report.ended).toEqual([session.id]);
      expect(registry.getFinishedSession(session.id)).toMatchObject({ status: "killed" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sessionInputMocks.deliver).not.toHaveBeenCalled();
    });

    // `process kill` of an approved run, before the halt existed: a killed run
    // has no exit code, and that is not success.
    it("by a cancel is reported failed, not as exited with code 0", async () => {
      const { session } = await startApprovedSleep();
      const { getProcessSupervisor } = await import("../process/supervisor/index.js");

      getProcessSupervisor().cancel(session.id, "manual-cancel");

      await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
      const delivered = sessionInputMocks.deliver.mock.calls[0]?.[0] as
        | { input?: { text?: string; data?: Record<string, unknown> } }
        | undefined;
      expect(delivered?.input?.data).toMatchObject({ event: "failed" });
      expect(delivered?.input?.text).not.toContain("exited with code 0");
      expect(delivered?.input?.text).toContain("could not be completed");
    });
  });

  /**
   * #791. An approved command never returns a tool result, so this follow-up
   * is the only copy of its output the model sees. It used to be the last 400
   * characters with every newline flattened to a space, and nothing said so: a
   * five-line `echo "BOOT: ..."; ps ... | head -5` on mai arrived starting
   * mid-line, four times, with its first line gone.
   */
  async function runApprovedGatewayCommand(command: string) {
    mockAcceptedApprovalFlow({});
    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "always",
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
      elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
    });
    const result = await tool.execute("call-gw-output", { command, workdir: process.cwd() });
    expect(result.details.status).toBe("approval-pending");
    await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
    const delivered = sessionInputMocks.deliver.mock.calls[0]?.[0] as { input?: { text?: string } } | undefined;
    return delivered?.input?.text ?? "";
  }

  it("shows an approved command's output from its first line, with its lines intact", async () => {
    const text = await runApprovedGatewayCommand("printf 'BOOT: first line\\n'; seq 1 150");

    expect(text).toContain("Command output:\nBOOT: first line\n1\n2\n3\n");
    expect(text).toContain("\n149\n150");
    expect(text).not.toContain("output truncated");
  });

  it("cuts a long approved output at the shown budget and names the process log that holds the rest", async () => {
    // 28,893 characters: over the 20,000-character budget.
    const text = await runApprovedGatewayCommand("seq 1 6000");

    const marker = text.match(
      /\[output truncated: showing first 20,000 of 28,893 chars; process log sessionId=(\S+) offset=(\d+) reads the rest \(offset and limit count lines, not chars\), retained for 30 min\]/,
    );
    expect(marker).not.toBeNull();
    expect(text).toContain("Command output:\n1\n2\n3\n");
    const [, sessionId, offset] = marker ?? [];
    // The id is real: the run is in the registry, whole, and the offset
    // resumes at the first line the follow-up did not show in full.
    const { getFinishedSession } = await import("./bash-process-registry.js");
    const finished = getFinishedSession(sessionId ?? "");
    expect(finished?.aggregated.length).toBe(28_893);
    const lines = finished?.aggregated.split("\n") ?? [];
    const shownLines = lines.slice(0, Number(offset));
    expect(text).toContain(`Command output:\n${shownLines.join("\n")}\n`);
    expect(text).not.toContain(`\n${lines[Number(offset) + 1]}\n`);
  });

  describe("a sign-in link in an approved command's output", () => {
    const value = ["Zq7Wx9Pk", "2Lm4Nb6V", "c8Xa1Sd3"].join("");
    const link = `https://accounts.example.test/auth?client_id=app-1&token=${value}`;

    /** The follow-up's output, in the exec call of a turn from `origin` whose result is checked for stored values. */
    async function approvedOutput(host: "gateway" | "node", origin: "operator" | "contact" | undefined) {
      vault.asked = false;
      mockAcceptedApprovalFlow({
        onNodeInvoke: (params) => {
          const invoke = params as { command?: string };
          return invoke.command === "system.run.prepare"
            ? buildPreparedSystemRunPayload(params)
            : { payload: { success: true, stdout: `Open ${link}\n`, stderr: "", exitCode: 0 } };
        },
      });
      const { holdRunTurnOrigin } = await import("./turn-origin.js");
      const { withResultCheck } = await import("./tool-result-mask/as-written.js");
      const runId = `run-link-${host}-${origin ?? "unknown"}`;
      if (origin) {
        holdRunTurnOrigin(runId, { origin, passedOn: false }, "agent:main:main");
      }
      const tool = createExecTool({
        operatorDeviceTurn: { sessionKey: "agent:main:main", runId },
        runId,
        attended: true,
        host,
        ask: "always",
        approvalRunningNoticeMs: 0,
        sessionKey: "agent:main:main",
        elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
      });
      const command = `printf 'Open %s\\n' '${link}'`;
      const result = await withResultCheck(true, () => tool.execute("call-link", { command, workdir: process.cwd() }));
      expect(result.details.status).toBe("approval-pending");
      await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
      const delivered = sessionInputMocks.deliver.mock.calls[0]?.[0] as { input?: { text?: string } } | undefined;
      // The command line above it stays as the card shows it; only the output is looked at.
      const output = delivered?.input?.text?.split("Command output:\n")[1] ?? "";
      expect(output).toContain("Open https://accounts.example.test/auth?client_id=app-1");
      return output;
    }

    it.each(["gateway", "node"] as const)("is whole on the %s for the operator's own turn", async (host) => {
      expect(await approvedOutput(host, "operator")).toContain(link);
    });

    // A turn that isn't inside is refused on a paired computer before it gets here.
    it.each(["contact", undefined] as const)(
      "has its token hidden on the gateway for a turn from %s",
      async (origin) => {
        expect(await approvedOutput("gateway", origin)).not.toContain(value);
      },
    );
  });

  /**
   * #792. The card decides whether to offer Always allow from the request's
   * `alwaysAllowPersists`, and the host is the one that knows. On mai the
   * command carried `$(uptime -s)`, stored nothing, and was offered the button
   * (and asked again) four times.
   */
  async function raiseAllowlistApproval(command: string, decision: "allow-once" | "allow-always") {
    const requests: Array<Record<string, unknown>> = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      if (method === "exec.approval.request") {
        requests.push(params as Record<string, unknown>);
        return acceptedApprovalResponse(params);
      }
      if (method === "exec.approval.waitDecision") {
        return { decision };
      }
      return { ok: true };
    });
    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "on-miss",
      security: "allowlist",
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
    });
    const result = await tool.execute("call-allow-always", { command, workdir: process.cwd() });
    expect(result.details.status).toBe("approval-pending");
    await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 5_000, interval: 20 }).toBe(1);
    const delivered = sessionInputMocks.deliver.mock.calls[0]?.[0] as
      | { input?: { text?: string; data?: Record<string, unknown> } }
      | undefined;
    return { request: requests[0] ?? {}, pending: getResultText(result), followup: delivered?.input ?? {} };
  }

  async function readAllowlistPatterns() {
    const approvalsPath = path.join(process.env.HOME ?? "", ".1p", "exec-approvals.json");
    const raw = await fs.readFile(approvalsPath, "utf8").catch(() => "{}");
    const file = JSON.parse(raw) as { agents?: Record<string, { allowlist?: Array<{ pattern: string }> }> };
    return Object.values(file.agents ?? {}).flatMap((agent) => (agent.allowlist ?? []).map((entry) => entry.pattern));
  }

  it.skipIf(process.platform === "win32")(
    "does not offer Always allow for a command it cannot keep, and stores nothing when it is chosen anyway",
    async () => {
      const { request } = await raiseAllowlistApproval("(echo BOOT; echo done)", "allow-always");

      expect(request.alwaysAllowPersists).toBe(false);
      expect(await readAllowlistPatterns()).toEqual([]);
    },
  );

  // The #792 line: its `$(...)` is read now, so Always keeps the program in it.
  it.skipIf(process.platform === "win32")(
    "offers Always allow for a line with a command substitution, and keeps the program inside it",
    async () => {
      const { request, followup } = await raiseAllowlistApproval('echo "BOOT: $(uname -s)"; echo done', "allow-always");

      expect(request.alwaysAllowPersists).toBe(true);
      const kept = (await readAllowlistPatterns()).map((pattern) => path.basename(pattern)).toSorted();
      expect(kept).toEqual(["echo", "uname"]);
      expect(followup.text).toContain("this agent now runs echo and uname without asking");
    },
  );

  it.skipIf(process.platform === "win32")(
    "offers Always allow for a chain it can keep, and keeps every part of it",
    async () => {
      const { request } = await raiseAllowlistApproval("ls -d / && echo done", "allow-always");

      expect(request.alwaysAllowPersists).toBe(true);
      const kept = (await readAllowlistPatterns()).map((pattern) => path.basename(pattern)).toSorted();
      expect(kept).toEqual(["echo", "ls"]);
    },
  );

  /**
   * #793. On mai every answer was Always allow, and all the model was ever told
   * was "Command approved" and "An approved command has finished". It asked the
   * operator which button they had pressed, three times, and told them Always
   * allow "lets this exact command run without asking", which it does not. The
   * follow-up now says what the answer covers from here on.
   */
  it("tells the agent an approval was once, and that the same command asks again", async () => {
    const { followup } = await raiseAllowlistApproval("ls -d / && echo done", "allow-once");

    expect(followup.text).toContain("The operator approved it once. The same command will ask again next time.");
  });

  it.skipIf(process.platform === "win32")("tells the agent which programs an Always allow now covers", async () => {
    const { pending, followup } = await raiseAllowlistApproval("ls -d / && echo done", "allow-always");

    expect(pending).toContain(
      "Always allow would let this agent run ls and echo without asking from now on, with any arguments.",
    );
    expect(followup.text).toContain(
      "The operator chose Always allow: this agent now runs ls and echo without asking, with any arguments.",
    );
  });

  it.skipIf(process.platform === "win32")(
    "tells the agent when an Always allow could not be kept, why, and that the same command will ask again",
    async () => {
      const { pending, followup } = await raiseAllowlistApproval("(echo BOOT; echo done)", "allow-always");

      expect(pending).toContain(
        "Always allow cannot be kept for this command: Arc cannot break it into programs, because it uses shell syntax it does not read (such as a subshell in parentheses, a background &, or $'...'). The same command would ask again.",
      );
      expect(followup.text).toContain(
        "The operator chose Always allow, but it could not be kept for this command: Arc cannot break it into programs, because it uses shell syntax it does not read (such as a subshell in parentheses, a background &, or $'...'). It ran once, and the same command will ask again.",
      );
    },
  );

  /**
   * Finding 2 of the 0.3.206 integration probe. The card an operator came back
   * to read `Command not run` with its buttons gone -- byte-identical to a deny
   * they had made themselves -- because the runtime stamped a timeout as
   * `status: "denied"` and the follow-up entry rolled up over the request. A
   * timeout is not a decision, and it now says so with the instant attached.
   */
  it("reports an unanswered approval as expired, with the instant the command was dropped", async () => {
    mockPendingApprovalRegistration();

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "always",
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
      elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
    });

    const before = Date.now();
    const result = await tool.execute("call-gw-expired", { command: "echo ok", workdir: process.cwd() });

    expect(result.details.status).toBe("approval-pending");
    await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 3_000, interval: 20 }).toBe(1);
    const input = (sessionInputMocks.deliver.mock.calls[0]?.[0] as { input?: unknown } | undefined)?.input as
      | { text?: string; severity?: string; data?: Record<string, unknown> }
      | undefined;

    expect(input?.data?.event).toBe("expired");
    // The card prints this, and after a reload it is the only instant it has:
    // the follow-up entry rolls up over the request that carried expiresAtMs.
    expect(typeof input?.data?.expiredAtMs).toBe("number");
    expect(input?.data?.expiredAtMs as number).toBeGreaterThanOrEqual(before);
    expect(input?.severity).toBe("warn");
    expect(input?.text).toContain("The approval expired and the command was not run");
    // The word an operator's own decision owns, and this is not one.
    expect(input?.text).not.toContain("Do not run it without a new operator request");
  });

  it("keeps `denied` for a decision the operator actually took", async () => {
    // The control: without it, the case above passes for a runtime that calls
    // every refusal an expiry.
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "approval-id" };
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "deny" };
      }
      return { ok: true };
    });

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "always",
      approvalRunningNoticeMs: 0,
      sessionKey: "agent:main:main",
      elevated: { enabled: true, allowed: true, defaultLevel: "ask" },
    });

    await tool.execute("call-gw-denied", { command: "echo ok", workdir: process.cwd() });

    await expect.poll(() => sessionInputMocks.deliver.mock.calls.length, { timeout: 3_000, interval: 20 }).toBe(1);
    const input = (sessionInputMocks.deliver.mock.calls[0]?.[0] as { input?: unknown } | undefined)?.input as
      | { data?: Record<string, unknown> }
      | undefined;

    expect(input?.data?.event).toBe("denied");
    expect(input?.data?.expiredAtMs).toBeUndefined();
  });

  it("delivers an approved exec follow-up only when an external route is explicit", async () => {
    await sendExecApprovalFollowup({
      approvalId: "approval-external",
      command: "echo ok",
      host: "gateway",
      sessionKey: "agent:main:main",
      turnSourceChannel: "telegram",
      turnSourceTo: "configured-recipient",
      turnSourceAccountId: "default",
      turnSourceThreadId: "thread-1",
      result: { status: "completed", exitCode: 0, output: "ok" },
    });

    expect(sessionInputMocks.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        delivery: {
          deliver: true,
          channel: "telegram",
          to: "configured-recipient",
          accountId: "default",
          threadId: "thread-1",
        },
      }),
    );
  });

  it("keeps secure vault execution in-band after command approval", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approval.request") {
        return acceptedApprovalResponse(params);
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "allow-once" };
      }
      return { ok: true };
    });

    const result = await processGatewayAllowlist({
      attended: true,
      command: "echo brokered",
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "full",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-approval",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: true,
    });

    expect(result.pendingResult).toBeUndefined();
    expect(calls).toEqual(["exec.approval.request", "exec.approval.waitDecision"]);
  });

  it("returns an import approval immediately and prepares secure execution only after approval", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approval.request") {
        return acceptedApprovalResponse(params);
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "allow-once" };
      }
      return { ok: true };
    });
    const prepareApprovedExecution = vi.fn(async () => {
      throw new Error("test secure preparation stop");
    });

    const result = await processGatewayAllowlist({
      attended: true,
      command: "generate-credential",
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "full",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-import-approval",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: false,
      prepareApprovedExecution,
    });

    expect(result.pendingResult?.details.status).toBe("approval-pending");
    await vi.waitFor(() => expect(prepareApprovedExecution).toHaveBeenCalledOnce());
    expect(calls).toEqual(expect.arrayContaining(["exec.approval.request", "exec.approval.waitDecision"]));
  });

  it.each(["player-one-vault", "/usr/local/bin/player-one-vault"])(
    "uses Vault access instead of generic exec approval for direct %s reference commands",
    async (executable) => {
      const calls: string[] = [];
      vi.mocked(callGatewayTool).mockImplementation(async (method) => {
        calls.push(method);
        return { ok: true };
      });

      const result = await processGatewayAllowlist({
        attended: true,
        command: `${executable} tool --password vault:{item-1}`,
        workdir: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "always",
        safeBins: new Set(),
        safeBinProfiles: {},
        agentId: "main",
        sessionKey: "agent:main:test-vault-reference",
        warnings: [],
        approvalRunningNoticeMs: 0,
        maxOutput: 1_000,
        pendingMaxOutput: 1_000,
        waitForApproval: true,
        vaultReferenceUse: true,
      });

      expect(result).toEqual({ execCommandOverride: undefined });
      expect(calls).toEqual([]);
    },
  );

  it("uses Vault access for a direct multiline shell payload", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });
    const command = [
      "player-one-vault env SECRET='vault:{item-1}' sh -c '",
      "helper=$(mktemp)",
      'printf "%s\\n" "$SECRET" > "$helper"',
      "tool \\",
      '  --credential-file "$helper"',
      "'",
    ].join("\n");

    const result = await processGatewayAllowlist({
      attended: true,
      command,
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-reference-multiline",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: true,
      vaultReferenceUse: true,
    });

    expect(result).toEqual({ execCommandOverride: undefined });
    expect(calls).toEqual([]);
  });

  it("uses Vault access for a pipeline outside a multiline player-one-vault wrapper", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });
    const command = ["player-one-vault tool vault:{item-1} sh -c '", "tool \\", "  --safe-flag", "' | cat"].join("\n");

    const result = await processGatewayAllowlist({
      attended: true,
      command,
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-reference-multiline-pipeline",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: true,
      vaultReferenceUse: true,
    });

    expect(result).toEqual({ execCommandOverride: undefined });
    expect(calls).toEqual([]);
  });

  it("uses an approved structured Vault binding instead of generic exec approval", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    const result = await processGatewayAllowlist({
      attended: true,
      command: "gws calendar events list --calendar-id primary",
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-binding",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: true,
      vaultBindingUse: true,
    });

    expect(result).toEqual({ execCommandOverride: undefined });
    expect(calls).toEqual([]);
  });

  it("uses an accessible connected-tool ref instead of generic exec approval", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    const result = await processGatewayAllowlist({
      attended: true,
      command: "gws schema calendar.events.list",
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-connection",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: true,
      vaultConnectionUse: true,
    });

    expect(result).toEqual({ execCommandOverride: undefined });
    expect(calls).toEqual([]);
  });

  it("fails fast when a structured Vault binding also needs command approval", async () => {
    vi.mocked(detectCommandObfuscation).mockReturnValue({
      detected: true,
      reasons: ["test obfuscation"],
      matchedPatterns: ["test"],
    });
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    await expect(
      processGatewayAllowlist({
        attended: true,
        command: "gws calendar events list --calendar-id primary",
        workdir: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "off",
        safeBins: new Set(),
        safeBinProfiles: {},
        agentId: "main",
        sessionKey: "agent:main:test-vault-binding-obfuscation",
        warnings: [],
        approvalRunningNoticeMs: 0,
        maxOutput: 1_000,
        pendingMaxOutput: 1_000,
        waitForApproval: true,
        vaultBindingUse: true,
      }),
    ).rejects.toThrow("separate command approval that is not available");

    expect(calls).toEqual([]);
  });

  it("uses Vault access for an analysable chain around player-one-vault", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    const command = [
      "printf 'setup\\n' && player-one-vault env TOKEN='vault:{item-1}' sh -c '",
      'tool --token "$TOKEN"',
      "' | head -c 1 && printf 'cleanup\\n'",
    ].join("");
    const result = await processGatewayAllowlist({
      attended: true,
      command,
      platform: "linux",
      workdir: process.cwd(),
      env: { PATH: process.env.PATH ?? "" },
      pty: false,
      defaultTimeoutSec: 30,
      security: "allowlist",
      ask: "always",
      safeBins: new Set(),
      safeBinProfiles: {},
      agentId: "main",
      sessionKey: "agent:main:test-vault-reference-chain",
      warnings: [],
      approvalRunningNoticeMs: 0,
      maxOutput: 1_000,
      pendingMaxOutput: 1_000,
      waitForApproval: true,
      vaultReferenceUse: true,
    });

    expect(result).toEqual({ execCommandOverride: undefined });
    expect(calls).toEqual([]);
  });

  it("fails fast when a chained sibling contains an unmediated Vault reference", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    await expect(
      processGatewayAllowlist({
        attended: true,
        command: "player-one-vault tool vault:{item-1}; printf '%s' vault:{item-1}",
        workdir: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "always",
        safeBins: new Set(),
        safeBinProfiles: {},
        agentId: "main",
        sessionKey: "agent:main:test-vault-reference-unmediated",
        warnings: [],
        approvalRunningNoticeMs: 0,
        maxOutput: 1_000,
        pendingMaxOutput: 1_000,
        waitForApproval: true,
        vaultReferenceUse: true,
      }),
    ).rejects.toThrow(
      "exec denied: the Vault reference in `printf '%s' vault:{item-1}` sits outside an player-one-vault segment. " +
        "Run the player-one-vault segment on its own: `player-one-vault tool vault:{item-1}`.",
    );

    expect(calls).toEqual([]);
  });

  // The parse reads these shapes now; a mediated command still may not use them.
  it.each([
    "player-one-vault tool vault:{item-1} > out.txt",
    "echo $(player-one-vault tool vault:{item-1})",
    "for i in 1; do player-one-vault tool vault:{item-1}; done",
    "if true; then player-one-vault tool vault:{item-1}; fi",
  ])("still refuses a Vault reference command shaped as %j", async (command) => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    await expect(
      processGatewayAllowlist({
        attended: true,
        command,
        workdir: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "always",
        safeBins: new Set(),
        safeBinProfiles: {},
        agentId: "main",
        sessionKey: "agent:main:test-vault-reference-shape",
        warnings: [],
        approvalRunningNoticeMs: 0,
        maxOutput: 1_000,
        pendingMaxOutput: 1_000,
        waitForApproval: true,
        vaultReferenceUse: true,
      }),
    ).rejects.toThrow(/^exec denied: /u);

    expect(calls).toEqual([]);
  });

  it("fails fast for heredoc use in direct player-one-vault reference commands", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    await expect(
      processGatewayAllowlist({
        attended: true,
        command: "player-one-vault sh vault:{item-1} <<'EOF'\necho inside\nEOF",
        workdir: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "off",
        safeBins: new Set(),
        safeBinProfiles: {},
        agentId: "main",
        sessionKey: "agent:main:test-vault-reference-heredoc",
        warnings: [],
        approvalRunningNoticeMs: 0,
        maxOutput: 1_000,
        pendingMaxOutput: 1_000,
        waitForApproval: true,
        vaultReferenceUse: true,
      }),
    ).rejects.toThrow("separate command approval that is not available");

    expect(calls).toEqual([]);
  });

  it("fails fast for obfuscation in direct player-one-vault reference commands", async () => {
    vi.mocked(detectCommandObfuscation).mockReturnValue({
      detected: true,
      reasons: ["test obfuscation"],
      matchedPatterns: ["test"],
    });
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      calls.push(method);
      return { ok: true };
    });

    await expect(
      processGatewayAllowlist({
        attended: true,
        command: "player-one-vault tool vault:{item-1}",
        workdir: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        pty: false,
        defaultTimeoutSec: 30,
        security: "allowlist",
        ask: "off",
        safeBins: new Set(),
        safeBinProfiles: {},
        agentId: "main",
        sessionKey: "agent:main:test-vault-reference-obfuscation",
        warnings: [],
        approvalRunningNoticeMs: 0,
        maxOutput: 1_000,
        pendingMaxOutput: 1_000,
        waitForApproval: true,
        vaultReferenceUse: true,
      }),
    ).rejects.toThrow("separate command approval that is not available");

    expect(calls).toEqual([]);
  });

  it("requires a separate approval for each elevated command after allow-once", async () => {
    const requestCommands: string[] = [];
    const requestIds: string[] = [];
    const waitIds: string[] = [];

    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      if (method === "exec.approval.request") {
        const request = params as { id?: string; command?: string };
        if (typeof request.command === "string") {
          requestCommands.push(request.command);
        }
        if (typeof request.id === "string") {
          requestIds.push(request.id);
        }
        return acceptedApprovalResponse(request);
      }
      if (method === "exec.approval.waitDecision") {
        const wait = params as { id?: string };
        if (typeof wait.id === "string") {
          waitIds.push(wait.id);
        }
        return { decision: "allow-once" };
      }
      return { ok: true };
    });

    const tool = createElevatedAllowlistExecTool();

    const first = await tool.execute("call-seq-1", {
      command: "npm view diver --json",
      elevated: true,
    });
    const second = await tool.execute("call-seq-2", {
      command: "brew outdated",
      elevated: true,
    });

    expect(first.details.status).toBe("approval-pending");
    expect(second.details.status).toBe("approval-pending");
    expect(requestCommands).toEqual(["npm view diver --json", "brew outdated"]);
    expect(requestIds).toHaveLength(2);
    expect(requestIds[0]).not.toBe(requestIds[1]);
    expect(waitIds).toEqual(requestIds);
  });

  it("shows full chained gateway commands in approval-pending message", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approval.request") {
        return acceptedApprovalResponse(params);
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "deny" };
      }
      return { ok: true };
    });

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "on-miss",
      security: "allowlist",
      approvalRunningNoticeMs: 0,
    });

    const result = await tool.execute("call-chain-gateway", {
      command: "npm view diver --json | jq .name && brew outdated",
    });

    expectPendingCommandText(result, "npm view diver --json | jq .name && brew outdated");
    expect(calls).toContain("exec.approval.request");
  });

  it("shows full chained node commands in approval-pending message", async () => {
    const calls: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "node.invoke") {
        const invoke = params as { command?: string };
        if (invoke.command === "system.run.prepare") {
          return buildPreparedSystemRunPayload(params);
        }
      }
      return { ok: true };
    });

    const tool = createExecTool({
      operatorDeviceTurn: await operatorRunTurn(),
      attended: true,
      host: "node",
      ask: "always",
      security: "full",
      approvalRunningNoticeMs: 0,
    });

    const result = await tool.execute("call-chain-node", {
      command: "npm view diver --json | jq .name && brew outdated",
    });

    expectPendingCommandText(result, "npm view diver --json | jq .name && brew outdated");
    expect(calls).toContain("exec.approval.request");
  });

  it("waits for approval registration before returning approval-pending", async () => {
    const calls: string[] = [];
    let resolveRegistration: ((value: unknown) => void) | undefined;
    const registrationPromise = new Promise<unknown>((resolve) => {
      resolveRegistration = resolve;
    });

    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approval.request") {
        return await registrationPromise;
      }
      if (method === "exec.approval.waitDecision") {
        return { decision: "deny" };
      }
      return { ok: true, id: (params as { id?: string })?.id };
    });

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "on-miss",
      security: "allowlist",
      approvalRunningNoticeMs: 0,
    });

    let settled = false;
    const executePromise = tool.execute("call-registration-gate", { command: "echo register" });
    void executePromise.finally(() => {
      settled = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveRegistration?.({ status: "accepted", id: "approval-id" });
    const result = await executePromise;
    expect(result.details.status).toBe("approval-pending");
    expect(calls[0]).toBe("exec.approval.request");
    expect(calls).toContain("exec.approval.waitDecision");
  });

  it("fails fast when approval registration fails", async () => {
    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        throw new Error("gateway offline");
      }
      return { ok: true };
    });

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "on-miss",
      security: "allowlist",
      approvalRunningNoticeMs: 0,
    });

    await expect(tool.execute("call-registration-fail", { command: "echo fail" })).rejects.toThrow(
      "Exec approval registration failed",
    );
  });

  it("returns an unavailable approval message instead of a local /approve prompt when discord exec approvals are disabled", async () => {
    await writePlayerOneConfig({
      channels: {
        discord: {
          enabled: true,
          execApprovals: { enabled: false },
        },
      },
    });

    mockPendingApprovalRegistration();

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "always",
      approvalRunningNoticeMs: 0,
      messageProvider: "discord",
      accountId: "default",
      currentChannelId: "1234567890",
    });

    const result = await tool.execute("call-unavailable", {
      command: "npm view diver name version description",
    });

    const text = expectApprovalUnavailableText(result);
    // The agent is told the question waits in Arc; nothing asks anyone to
    // turn an approval client on (agents never change permissions).
    expect(text).toContain("waiting for the operator in Arc");
    expect(text).not.toMatch(/enable|not enabled/i);
  });

  it("tells Telegram users that allowed approvers were DMed when Telegram approvals are disabled but Discord DM approvals are enabled", async () => {
    await writePlayerOneConfig(
      {
        channels: {
          telegram: {
            enabled: true,
            execApprovals: { enabled: false },
          },
          discord: {
            enabled: true,
            execApprovals: { enabled: true, approvers: ["123"], target: "dm" },
          },
        },
      },
      true,
    );

    mockPendingApprovalRegistration();

    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "always",
      approvalRunningNoticeMs: 0,
      messageProvider: "telegram",
      accountId: "default",
      currentChannelId: "-1003841603622",
    });

    const result = await tool.execute("call-tg-unavailable", {
      command: "npm view diver name version description",
    });

    const text = expectApprovalUnavailableText(result);
    expect(text).toContain("waiting for the operator in Arc");
    expect(text).not.toMatch(/enable|not enabled/i);
  });

  it("denies node obfuscated command when approval request times out", async () => {
    vi.mocked(detectCommandObfuscation).mockReturnValue({
      detected: true,
      reasons: ["Content piped directly to shell interpreter"],
      matchedPatterns: ["pipe-to-shell"],
    });

    const calls: string[] = [];
    const nodeInvokeCommands: string[] = [];
    vi.mocked(callGatewayTool).mockImplementation(async (method, _opts, params) => {
      calls.push(method);
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "approval-id" };
      }
      if (method === "exec.approval.waitDecision") {
        return {};
      }
      if (method === "node.invoke") {
        const invoke = params as { command?: string };
        if (invoke.command) {
          nodeInvokeCommands.push(invoke.command);
        }
        if (invoke.command === "system.run.prepare") {
          return buildPreparedSystemRunPayload(params);
        }
        return { payload: { success: true, stdout: "should-not-run" } };
      }
      return { ok: true };
    });

    const tool = createExecTool({
      operatorDeviceTurn: await operatorRunTurn(),
      attended: true,
      host: "node",
      ask: "off",
      security: "full",
      approvalRunningNoticeMs: 0,
    });

    const result = await tool.execute("call5", { command: "echo hi | sh" });
    expect(result.details.status).toBe("approval-pending");
    await expect.poll(() => nodeInvokeCommands.includes("system.run")).toBe(false);
  });

  it("denies gateway obfuscated command when approval request times out", async () => {
    if (process.platform === "win32") {
      return;
    }

    vi.mocked(detectCommandObfuscation).mockReturnValue({
      detected: true,
      reasons: ["Content piped directly to shell interpreter"],
      matchedPatterns: ["pipe-to-shell"],
    });

    vi.mocked(callGatewayTool).mockImplementation(async (method) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "approval-id" };
      }
      if (method === "exec.approval.waitDecision") {
        return {};
      }
      return { ok: true };
    });

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-test-obf-"));
    const markerPath = path.join(tempDir, "ran.txt");
    const tool = createExecTool({
      attended: true,
      host: "gateway",
      ask: "off",
      security: "full",
      approvalRunningNoticeMs: 0,
    });

    const result = await tool.execute("call6", {
      command: `echo touch ${JSON.stringify(markerPath)} | sh`,
    });
    expect(result.details.status).toBe("approval-pending");
    await expect
      .poll(async () => {
        try {
          await fs.access(markerPath);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
  });
});
