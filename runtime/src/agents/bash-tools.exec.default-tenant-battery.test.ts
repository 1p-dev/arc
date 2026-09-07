/**
 * The battery: a provisioned tenant, three entry points, three command shapes,
 * zero approval cards.
 *
 * The 2026-09-07 incident on ai.host.example.com (chat `agent:main:aa:27d393f1`) spent
 * about a fifth of its tool calls on the environment. Thirteen exec approval
 * cards were raised in front of an operator who had asked for none; ten expired
 * at 120 s and their commands were dropped unrun. Nothing had been configured
 * for it: the instance carries the provisioned default, `tools.elevated.enabled`
 * with `allowFrom.webchat: ["*"]` and no `tools.exec` section at all, and main's
 * own reading of its config ("there is no global exec policy set") was correct.
 *
 * The mechanism was elevation, not the exec policy. A turn that resolves
 * elevation at level `on` used to mean "elevate every command in this run",
 * elevation forces the gateway host, and on the gateway the allowlist is empty
 * and `ask` is `on-miss` -- so every command in that run raised a card, while
 * the same commands in a run that resolved nothing went to the sandbox and ran
 * unprompted. That is the whole of the 337-versus-5 split the incident report
 * counted in main's own transcript.
 *
 * So this file builds the three runs the way the platform builds them, through
 * the real resolvers -- a dashboard chat turn, a subagent spawned from it, and a
 * scheduled run owned by it -- and puts the three command shapes from the report
 * through the real exec tool. The claim under test is the plain one from the
 * plan: on the default tenant configuration, none of these raises an approval
 * card.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../config/config.js";
import type { EasyConfig } from "../config/config.js";

const harness = vi.hoisted(() => ({
  callGatewayTool: vi.fn(
    async (_method: string, _opts?: unknown, _params?: unknown): Promise<Record<string, unknown>> => ({ ok: true }),
  ),
  prepareAgentExecRuntime: vi.fn(),
  runExecProcess: vi.fn(),
  findVaultCommandRefs: vi.fn((_command: string): string[] => []),
}));

vi.mock("./tools/gateway.js", () => ({
  callGatewayTool: harness.callGatewayTool,
  readGatewayCallOptions: vi.fn(() => ({})),
}));

vi.mock("../infra/exec-runtime.js", () => ({
  prepareAgentExecRuntime: harness.prepareAgentExecRuntime,
}));

// Only the spawn is replaced. Everything else in the runtime module -- the tool
// schema, the approval slug, the output normalisers -- stays real, because the
// gateway host module reads them too.
vi.mock("./bash-tools.exec-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bash-tools.exec-runtime.js")>()),
  runExecProcess: harness.runExecProcess,
}));

vi.mock("../vault/agent-exec-use.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vault/agent-exec-use.js")>();
  return {
    ...actual,
    findVaultCommandRefs: harness.findVaultCommandRefs,
    prepareAgentExecVaultConnection: vi.fn(),
    prepareAgentExecVaultImport: vi.fn(),
    prepareAgentExecVaultReferenceUse: vi.fn(),
    prepareAgentExecVaultReferenceSecrets: vi.fn(),
    prepareAgentExecVaultUse: vi.fn(),
    releaseAgentExecVaultUse: vi.fn(async () => undefined),
    settleAgentExecVaultUse: async <T>(process: Promise<T>, cleanup: () => Promise<void>) => {
      try {
        return await process;
      } finally {
        await cleanup();
      }
    },
  };
});

/**
 * The provisioned tenant, verbatim: elevation on, the web-chat wildcard, and no
 * `tools.exec` section. The absent section is the point -- it is what main read
 * at 10:37:39 and reported as "no global exec policy set".
 */
const TENANT_CONFIG = {
  agents: { list: [{ id: "main", default: true }] },
  tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"] } } },
} as unknown as EasyConfig;

const DASHBOARD_SESSION_KEY = "agent:main:dashboard:27d393f1-1874-414d-b894-9d999809077f";

/** The three shapes the incident report counted, none of them on any allowlist. */
const PLAIN_COMMAND = "ls -la assets/low-poly-avatars";
const HEREDOC_COMMAND = "cat > /tmp/rider_deploy.py <<'PY'\nprint('ok')\nPY";
const VAULT_COMMAND = "easy-vault env SRV_PASS='vault:{item-1}' -- python3 /tmp/rider_deploy.py";

type ExecElevatedDefaults = import("./bash-tools.exec-types.js").ExecElevatedDefaults;

let createExecTool: typeof import("./bash-tools.exec.js").createExecTool;
let resolveOwnerExecElevation: typeof import("./exec-elevation-owner.js").resolveOwnerExecElevation;
let resolveSessionOwnerIdentity: typeof import("./exec-elevation-owner.js").resolveSessionOwnerIdentity;
let resolveCronRunElevation: typeof import("../cron/isolated-agent/elevation.js").resolveCronRunElevation;

let workspaceDir = "";
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

function gatewayMethods(): string[] {
  return harness.callGatewayTool.mock.calls.map((call) => String(call[0]));
}

/** Every approval card starts as one of these. Zero of them is the claim. */
function approvalCards(): number {
  return gatewayMethods().filter((method) => method === "exec.approval.request").length;
}

/**
 * A dashboard chat turn, as `get-reply-directives` resolves it: the gates from
 * the shared pure resolver, the level from the directive / session / agent
 * ladder, and `"on"` when none of the three says otherwise. The tenant sets no
 * `elevatedDefault`, so `"on"` is what it gets.
 */
function dashboardChatElevation(): ExecElevatedDefaults {
  const result = resolveOwnerExecElevation({
    cfg: TENANT_CONFIG,
    agentId: "main",
    owner: resolveSessionOwnerIdentity({ sessionKey: DASHBOARD_SESSION_KEY }),
  });
  // The premise of the whole incident: the wildcard admits a sender-less
  // dashboard identity without looking at the sender, and the level falls
  // through to `on`.
  expect(result.defaults).toMatchObject({ enabled: true, allowed: true, defaultLevel: "on" });
  return result.defaults as ExecElevatedDefaults;
}

/**
 * A subagent spawned by that chat: it re-resolves its PARENT (dashboard)
 * session's owner through the one shared resolver, never a copied decision.
 */
function spawnedWorkerElevation(): ExecElevatedDefaults | undefined {
  return resolveOwnerExecElevation({
    cfg: TENANT_CONFIG,
    agentId: "main",
    owner: resolveSessionOwnerIdentity({ sessionKey: DASHBOARD_SESSION_KEY }),
  }).defaults;
}

/**
 * A task the operator created in that dashboard chat. The literal is the shape
 * `createJob` stores for it -- no `createdBy` before 0.3.206, a dashboard
 * session key -- and `resolveCronRunElevation` reads exactly these three fields.
 */
function scheduledRunElevation(): ExecElevatedDefaults | undefined {
  return resolveCronRunElevation({
    cfg: TENANT_CONFIG,
    agentId: "main",
    job: {
      createdBy: undefined,
      sessionKey: DASHBOARD_SESSION_KEY,
      payload: { kind: "agentTurn", message: "rebuild the prices page" },
    } as never,
  }).defaults;
}

/**
 * The exec tool each of those runs builds. No host, no security, no ask: the
 * tenant configures none of them, so the sandbox is the default host and the
 * gateway's empty allowlist is what an elevated command meets.
 */
function toolFor(params: { elevated?: ExecElevatedDefaults; attended: boolean }) {
  return createExecTool({
    agentId: "main",
    cwd: workspaceDir,
    sessionKey: DASHBOARD_SESSION_KEY,
    messageProvider: "webchat",
    allowBackground: false,
    approvalRunningNoticeMs: 0,
    sandbox: {
      containerName: "easy-sandbox-main",
      workspaceDir,
      containerWorkdir: "/workspace",
    },
    elevated: params.elevated,
    attended: params.attended,
  } as never);
}

/**
 * Runs the command and reports what the platform did with it: `ran` when it
 * reached a spawn, `card` when it raised an approval, `refused` with the text
 * otherwise. Nothing here spawns a process or opens a Vault session; both
 * sentinels sit at the last step before that.
 */
async function runCommand(
  tool: ReturnType<typeof createExecTool>,
  command: string,
): Promise<{ outcome: "ran" | "card" | "refused"; text: string }> {
  try {
    const result = await tool.execute("battery", { command });
    if (result.details.status === "approval-pending") {
      return { outcome: "card", text: JSON.stringify(result.details) };
    }
    return { outcome: "ran", text: JSON.stringify(result.details) };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return text.includes("sentinel") ? { outcome: "ran", text } : { outcome: "refused", text };
  }
}

describe("the default tenant configuration raises no approval cards", () => {
  beforeEach(async () => {
    vi.resetModules();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "easy-battery-"));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    workspaceDir = path.join(tempDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    // The empty allowlist, written out so the premise is on the page: every one
    // of these commands is an allowlist miss.
    await fs.mkdir(path.join(tempDir, ".openclaw"), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, ".openclaw", "exec-approvals.json"),
      JSON.stringify({ agents: { main: { allowlist: [] } } }, null, 2),
    );

    harness.callGatewayTool.mockClear();
    harness.callGatewayTool.mockImplementation(async (method: string) =>
      method === "exec.approval.request" ? { status: "accepted", id: "approval-id" } : { ok: true },
    );
    harness.prepareAgentExecRuntime.mockReset();
    harness.prepareAgentExecRuntime.mockRejectedValue(new Error("vault runtime sentinel"));
    harness.runExecProcess.mockReset();
    harness.runExecProcess.mockRejectedValue(new Error("spawn sentinel"));
    harness.findVaultCommandRefs.mockReset();
    harness.findVaultCommandRefs.mockImplementation((command: string) =>
      String(command).includes("vault:{item-1}") ? ["item-1"] : [],
    );

    ({ createExecTool } = await import("./bash-tools.exec.js"));
    ({ resolveOwnerExecElevation, resolveSessionOwnerIdentity } = await import("./exec-elevation-owner.js"));
    ({ resolveCronRunElevation } = await import("../cron/isolated-agent/elevation.js"));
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

  describe("a dashboard chat run", () => {
    it("runs a plain command with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: dashboardChatElevation(), attended: true }), PLAIN_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs a heredoc with no card", async () => {
      const outcome = await runCommand(
        toolFor({ elevated: dashboardChatElevation(), attended: true }),
        HEREDOC_COMMAND,
      );
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs a mediated Vault command with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: dashboardChatElevation(), attended: true }), VAULT_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });
  });

  describe("a subagent spawned from that chat", () => {
    it("runs a plain command with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: spawnedWorkerElevation(), attended: false }), PLAIN_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs a heredoc with no card", async () => {
      const outcome = await runCommand(
        toolFor({ elevated: spawnedWorkerElevation(), attended: false }),
        HEREDOC_COMMAND,
      );
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs a mediated Vault command with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: spawnedWorkerElevation(), attended: false }), VAULT_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });
  });

  describe("a scheduled run owned by that chat", () => {
    it("runs a plain command with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: scheduledRunElevation(), attended: false }), PLAIN_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs a heredoc with no card", async () => {
      const outcome = await runCommand(
        toolFor({ elevated: scheduledRunElevation(), attended: false }),
        HEREDOC_COMMAND,
      );
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs a mediated Vault command with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: scheduledRunElevation(), attended: false }), VAULT_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });
  });

  it("refuses an unattended run that asks for elevation instead of leaving a card nobody answers", async () => {
    // The other half of "zero cards": a worker may still ask for elevation
    // explicitly, and the answer is a sentence it can act on rather than an
    // approval that expires 120 s later in somebody else's dashboard.
    const tool = toolFor({ elevated: spawnedWorkerElevation(), attended: false });
    const result = await tool
      .execute("battery-explicit", { command: PLAIN_COMMAND, elevated: true })
      .catch((error: unknown) => ({
        details: { status: "refused" },
        text: error instanceof Error ? error.message : String(error),
      }));

    expect(approvalCards()).toBe(0);
    expect((result as { text?: string }).text ?? "").toContain("nobody to ask");
  });
});
