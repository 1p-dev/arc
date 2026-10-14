/**
 * The battery: a provisioned tenant, three entry points, and what a command
 * actually meets on each of the two exec routes that tenant has.
 *
 * The 2026-09-07 incident on tenant-1a2b3c4e (chat `agent:main:aa:27d393f1`) spent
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
 * The first version of this file claimed the fix as "zero cards" and proved it
 * VACUOUSLY: it built the tool with a `sandbox` block, so every command routed
 * into a jail and none of them ever reached `processGatewayAllowlist`. The
 * 0.3.206 integration-2 probe on mai (finding 2) read the real tenant instead,
 * where no agent carries a sandbox block, and found both branches:
 *
 *   - omit `host` and the implicit `sandbox` default has no runtime behind it,
 *     so the command falls through to the gateway host with a warning and NONE
 *     of the gateway battery runs -- no allowlist gate, and so no card;
 *   - name `host: "gateway"` and the same command meets the empty allowlist at
 *     `ask: on-miss`, which is a card in an attended chat and, since 0.3.206, a
 *     named refusal in a run with nobody to ask.
 *
 * So this file builds the three runs the way the platform builds them, through
 * the real resolvers -- a dashboard chat turn, a subagent spawned from it, and a
 * scheduled run owned by it -- with the tenant's own tool shape, and pins both
 * routes. The claim under test is the honest one: on the default tenant
 * configuration a plain command with no host raises no card from any entry
 * point, and naming the gateway host is what meets the allowlist gate.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";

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

// The gateway route resolves the login shell's PATH once per tool instance when
// the call supplies none. That is a real child process and nothing here is
// about PATH discovery, so the probe answers "no shell PATH" and the rest of
// the module -- `applyShellPath`, the timeout reader -- stays real.
vi.mock("../infra/shell-env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/shell-env.js")>()),
  getShellPathFromLoginShell: vi.fn(() => null),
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
 * at 10:37:39 and reported as "no global exec policy set", and it is what mai
 * carried during the integration-2 probe: no `tools.exec.host`, no
 * `tools.exec.security`, no `tools.exec.ask`.
 */
const TENANT_CONFIG = {
  agents: { list: [{ id: "main", default: true }] },
  tools: { elevated: { enabled: true, allowFrom: { webchat: ["*"] } } },
} as unknown as PlayerOneConfig;

const DASHBOARD_SESSION_KEY = "agent:main:dashboard:27d393f1-1874-414d-b894-9d999809077f";

/**
 * One shape, on no allowlist, run both ways. The probe used `id -un; echo $HOME;
 * pwd`, which is the same class: several safe binaries, none of them an entry in
 * an empty allowlist.
 */
const PLAIN_COMMAND = "ls -la assets/low-poly-avatars";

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

/** Every approval card starts as one of these. */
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
 * `createJob` stores for it -- a dashboard session key, and no `createdBy` when
 * the creating turn stamped none -- and `resolveCronRunElevation` reads exactly
 * these three fields.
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
 * The exec tool each of those runs builds, as the tenant builds it: no sandbox
 * block, because no agent on the instance carries one, and no host, security or
 * ask, because `tools.exec` is absent. That makes the implicit host `sandbox`
 * with no runtime behind it -- the state the probe read -- and leaves the
 * gateway's empty allowlist as what a command meets the moment it names that
 * host.
 */
function toolFor(params: { elevated?: ExecElevatedDefaults; attended: boolean }) {
  return createExecTool({
    agentId: "main",
    cwd: workspaceDir,
    sessionKey: DASHBOARD_SESSION_KEY,
    messageProvider: "webchat",
    allowBackground: false,
    approvalRunningNoticeMs: 0,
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
  host?: "gateway",
): Promise<{ outcome: "ran" | "card" | "refused"; text: string }> {
  try {
    const result = await tool.execute("battery", { command, ...(host ? { host } : {}) });
    if (result.details.status === "approval-pending") {
      return { outcome: "card", text: JSON.stringify(result.details) };
    }
    return { outcome: "ran", text: JSON.stringify(result.details) };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return text.includes("sentinel") ? { outcome: "ran", text } : { outcome: "refused", text };
  }
}

describe("the default tenant configuration, on the exec routes it actually has", () => {
  beforeEach(async () => {
    vi.resetModules();
    previousHome = process.env.HOME;
    previousUserProfile = process.env.USERPROFILE;
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-battery-"));
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    workspaceDir = path.join(tempDir, "workspace");
    await fs.mkdir(workspaceDir, { recursive: true });
    // The empty allowlist, written out so the premise is on the page: every one
    // of these commands is an allowlist miss.
    await fs.mkdir(path.join(tempDir, ".1p"), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, ".1p", "exec-approvals.json"),
      JSON.stringify({ agents: { main: { allowlist: [] } } }, null, 2),
    );

    harness.callGatewayTool.mockClear();
    harness.callGatewayTool.mockImplementation(async (method: string) => {
      if (method === "exec.approval.request") {
        return { status: "accepted", id: "approval-id" };
      }
      // Settle the card's own background watcher immediately, so a test that
      // raises one does not leave a decision promise outliving it.
      if (method === "exec.approval.waitDecision") {
        return { decision: "deny" };
      }
      return { ok: true };
    });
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

  // The route every turn on the instance takes, because no agent names a host
  // and `tools.exec.host` is unset: the implicit `sandbox` default with no
  // runtime, which runs on the gateway host with a warning and reaches none of
  // the gateway battery. Three entry points, one shape, no cards.
  describe("a command that names no host takes the implicit fallback", () => {
    it("runs in a dashboard chat with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: dashboardChatElevation(), attended: true }), PLAIN_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs in a subagent spawned from that chat with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: spawnedWorkerElevation(), attended: false }), PLAIN_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });

    it("runs in a scheduled run owned by that chat with no card", async () => {
      const outcome = await runCommand(toolFor({ elevated: scheduledRunElevation(), attended: false }), PLAIN_COMMAND);
      expect(approvalCards()).toBe(0);
      expect(outcome.outcome).toBe("ran");
    });
  });

  /**
   * The other branch, and the correction the probe forced on SPEC-B's release
   * read. `host: "gateway"` is the same destination the implicit fallback
   * already lands on, so routing accepts it -- and it is the naming that puts
   * the command in front of `processGatewayAllowlist`, where an empty allowlist
   * at `ask: on-miss` is a miss. This is not elevation: no run here asks to
   * elevate, and the tenant's inherited `on` is availability, not a request.
   */
  describe("naming the gateway host is what meets the allowlist gate", () => {
    it("asks in an attended chat, and raises exactly one card", async () => {
      const outcome = await runCommand(
        toolFor({ elevated: dashboardChatElevation(), attended: true }),
        PLAIN_COMMAND,
        "gateway",
      );
      expect(outcome.outcome).toBe("card");
      expect(approvalCards()).toBe(1);
    });

    it("runs in an unattended run owned by the operator, and raises no card", async () => {
      // [BEHAVIOUR, operator ruling 2026-09-11] Until 0.3.224 this case was
      // refused by name ("this run has nobody to ask"): the dashboard owner
      // resolved at `on`, which a scheduled run cannot use, so naming the
      // gateway host put the operator's own scheduled command in front of an
      // empty allowlist with nobody to answer (mai's Good News Briefing). Old
      // things fail open: the operator's sender-less identity on an unattended
      // run resolves at `full`, so the command runs, as it always did through
      // the implicit route, and still no card is raised.
      const outcome = await runCommand(
        toolFor({ elevated: scheduledRunElevation(), attended: false }),
        PLAIN_COMMAND,
        "gateway",
      );
      expect(outcome.outcome).toBe("ran");
      expect(approvalCards()).toBe(0);
    });
  });

  it("refuses an unattended run that asks for elevation instead of leaving a card nobody answers", async () => {
    // The other half of "no cards": a worker may still ask for elevation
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
