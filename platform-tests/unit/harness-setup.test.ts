import { describe, expect, it, vi } from "vitest";

/**
 * harness_setup readies a coding harness for Arc's own ACP client, which is part of the gateway: it turns the acp
 * block on, leaves what the retired acpx plugin left to the boot's migration, and needs no restart. It replaced oc_acpx_setup, which had to
 * wait for a restart that loaded the acpx plugin (#541).
 */

const written = vi.hoisted(() => ({
  config: undefined as Record<string, any> | undefined,
  /** The retired `acp.logins` a stored config may still hold (accepted and unread). */
  logins: undefined as Record<string, string> | undefined,
}));

// Nothing is projected into a harness's own login any more (Frank, 22 Nov 2026): no harness keeps its own keys.
const projection = vi.hoisted(() => ({ provisionCliFromCanonical: vi.fn() }));
vi.mock("../../runtime/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/claude-cli-provision.js")>()),
  provisionCliFromCanonical: projection.provisionCliFromCanonical,
}));

vi.mock("../../runtime/src/agents/tools/site-admin.js", () => ({
  mutateConfigSafely: vi.fn(async (mutate: (config: Record<string, any>) => void) => {
    const config: Record<string, any> = {
      plugins: { allow: ["discord", "acpx"], entries: { acpx: { enabled: true, config: { permissionMode: "approve-all" } }, discord: {} } },
      acp: { backend: "acpx", allowedAgents: ["claude"], ...(written.logins ? { logins: { ...written.logins } } : {}) },
    };
    mutate(config);
    written.config = config;
    return { ok: true, diff: { changeCount: 1, changes: [{ path: "acp", kind: "changed" }] }, backup: "1p.test.bak.json" };
  }),
}));

import { createHarnessCliInstaller } from "../../runtime/src/agents/harnesses/cli-install.js";
import type { HarnessSetupReportDeps } from "../../runtime/src/agents/harnesses/setup-report.js";
import { createHarnessSetupTool } from "../../runtime/src/agents/tools/harness-setup.js";

/** What the report's reads find: the route a start would take, whether the CLI is there, and npm's installs. */
const reads = vi.hoisted(() => ({
  route: "routes" as "routes" | "no-model" | "no-account",
  cliThere: true,
  npm: [] as string[][],
  allowed: true,
  poolReads: 0,
}));

function fakeReportDeps(): HarnessSetupReportDeps {
  return {
    cli: createHarnessCliInstaller({
      find: (harness) => (reads.cliThere ? `/state/tools/npm/bin/${harness.install.binary}` : null),
      npm: async (args) => {
        reads.npm.push(args);
        reads.cliThere = true;
        return { code: 0, timedOut: false };
      },
      prefix: () => "/state/tools/npm",
      now: () => Date.now(),
    }),
    readiness: {
      config: () => ({}),
      allowed: () => reads.allowed,
      agentRow: (agentId) => ({
        agentId,
        harness: agentId as never,
        machine: null,
        reach: "folder",
        readOnly: false,
        model: null,
        models: [],
        effort: null,
        mcpServers: [],
        modelSetBy: null,
        routingProfile: null,
      }),
      agentRows: () => [],
      routingAccount: async () => reads.route,
      servedModels: async () => ({
        provider: "anthropic",
        ...(reads.route === "routes" ? { main: "claude-opus-5-5" } : {}),
        served: [],
      }),
      poolView: async () => {
        reads.poolReads += 1;
        return { list: [], addable: [] };
      },
    },
  };
}

async function run(agent: string, extra: Record<string, unknown> = {}, senderIsOwner = true): Promise<Record<string, any>> {
  return (await createHarnessSetupTool({ senderIsOwner, reportDeps: fakeReportDeps() }).execute("t1", {
    agent,
    ...extra,
  })) as Record<string, any>;
}

describe("harness_setup", () => {
  it("turns the acp block on, keeps who may drive it, and leaves what the retired acpx plugin left to the boot's migration", async () => {
    const result = await run("claude");
    expect(result.status).toBe("ok");
    expect(written.config?.acp).toEqual({ allowedAgents: ["claude"], enabled: true, dispatch: { enabled: true } });
    expect(written.config?.plugins).toEqual({ allow: ["discord", "acpx"], entries: { acpx: { enabled: true, config: { permissionMode: "approve-all" } }, discord: {} } });
    expect(result.nextStep).toMatch(/^Ready/);
    expect(result.adapter).toContain("@agentclientprotocol/claude-agent-acp@");
  });

  it("knows every harness Arc defines, and names them all when asked for one it does not", async () => {
    const result = await run("no-such-harness");
    expect(result.status).toBe("error");
    for (const harness of ["claude", "codex", "gemini", "kimi", "opencode", "copilot"]) {
      expect(result.message).toContain(harness);
    }
  });

  // Lane O, 22 Nov 2026 (Frank: every harness talks only to Arc's endpoint): GitHub Copilot CLI and Gemini CLI have no
  // sign-in of their own in Arc, so there is no Vault token to name and their readiness is their account list's.
  describe("a harness with no sign-in of its own (GitHub Copilot CLI, Gemini CLI)", () => {
    it("is read through Arc's endpoint, and offers no way but Arc's", async () => {
      reads.route = "no-account";
      written.logins = undefined;
      const result = await run("copilot");
      expect(result).toMatchObject({ status: "ok", ready: false });
      expect(result).not.toHaveProperty("authConnected");
      const options = result.options as Array<{ recommended: boolean; says: string }>;
      expect(options.find((option) => option.recommended)?.says).toMatch(/^Through Arc's endpoint/u);
      expect(options.filter((option) => /own (sign-in|login)/u.test(option.says))).toEqual([]);
      const account = result.checks.find((check: { id: string }) => check.id === "account");
      expect(account.says).toContain("list");
      expect(result.nextStep).toContain("(/admin/accounts)");
      expect(result).not.toHaveProperty("loginToken");
    });

    it("ignores a loginToken an old skill still sends, and asks for no card", async () => {
      reads.route = "routes";
      const result = await run("copilot", { loginToken: "vault:{item-copilot-1}" });
      expect(result).toMatchObject({ status: "ok" });
      expect(result).not.toHaveProperty("loginCard");
      expect(written.config?.acp.logins).toBeUndefined();
    });

    it("keeps a retired acp.logins a stored config holds, unread, so the config still loads", async () => {
      written.logins = { copilot: "vault:{item-copilot-1}" };
      const result = await run("copilot");
      expect(result.status).toBe("ok");
      expect(written.config?.acp.logins).toEqual({ copilot: "vault:{item-copilot-1}" });
      written.logins = undefined;
    });

    it("never offers Gemini CLI its own login as the way out when it cannot start", async () => {
      reads.route = "no-account";
      const result = await run("gemini");
      const account = result.checks.find((check: { id: string }) => check.id === "account");
      expect(account.ok).toBe(false);
      expect(JSON.stringify(result)).not.toMatch(/own (sign-in|login)/u);
    });
  });

  // Frank, 22 Nov 2026: the operator adds the account on Accounts; the agent's setup sets everything else.
  describe("the answer: whether a harness agent on it works now", () => {
    it("is ready, with the checks it read and the ways the harness runs, when a start would route", async () => {
      reads.route = "routes";
      reads.cliThere = true;
      const result = await run("claude");
      expect(result).toMatchObject({ status: "ok", ready: true, agentId: "claude", nextStepBy: "agent" });
      expect(result.checks.map((check: { id: string }) => check.id)).toEqual(["acp", "allowed", "cli", "account", "agent"]);
      expect(result.options.find((option: { recommended: boolean }) => option.recommended)?.says).toMatch(
        /^Through Arc's endpoint/u,
      );
      expect(result.nextStep).toMatch(/teammate/);
    });

    it("says the account is the operator's step, on Accounts, when none can serve it", async () => {
      reads.route = "no-account";
      const result = await run("claude");
      expect(result).toMatchObject({ ready: false, nextStepBy: "operator" });
      expect(result.nextStep).toContain("(/admin/accounts)");
    });

    it("installs the CLI a harness's sessions run, and reports it installed", async () => {
      reads.route = "routes";
      reads.cliThere = false;
      reads.npm = [];
      const result = await run("kimi");
      expect(reads.npm).toHaveLength(1);
      expect(reads.npm[0]?.slice(0, 3)).toEqual(["install", "--global", "@moonshot-ai/kimi-code@2.7.2"]);
      expect(reads.npm[0]).toContain("--ignore-scripts");
      expect(result.cli).toMatchObject({ needed: true, installed: "now" });
      expect(result.cliInstalled).toBe(true);
    });

    // Security review of lane R, M3: a turn the operator is not driving (a contact's DM with main, a harness's
    // session) neither reads the accounts a harness's list could hold nor installs anything.
    it("does nothing for a turn the operator is not driving: no config, no account read, no install", async () => {
      reads.route = "routes";
      reads.cliThere = false;
      reads.npm = [];
      reads.poolReads = 0;
      written.config = undefined;
      const result = await run("kimi", {}, false);
      expect(result).toMatchObject({ status: "error", error: "operator_only" });
      expect(reads.poolReads).toBe(0);
      expect(reads.npm).toEqual([]);
      expect(written.config).toBeUndefined();
      expect(createHarnessSetupTool({ senderIsOwner: true }).ownerOnly).toBe(true);
    });

    // Security review of lane R, L4.
    it("installs nothing for a harness this installation does not allow, and says the allowed list is the step", async () => {
      reads.allowed = false;
      reads.cliThere = false;
      reads.npm = [];
      try {
        const result = await run("kimi");
        expect(reads.npm).toEqual([]);
        expect(result.cli).toEqual({ needed: true, path: null, held: "not-allowed" });
        expect(result).toMatchObject({ ready: false, nextStepBy: "operator" });
      } finally {
        reads.allowed = true;
        reads.cliThere = true;
      }
    });
  });
});

// Every harness runs only through Arc's endpoint (Frank, 22 Nov 2026): harness_setup readies no harness's own login.
describe("harness_setup and a harness's own login", () => {
  it("projects no sign-in into Claude Code's or Codex's own home, and answers no own-login fields", async () => {
    reads.route = "routes";
    for (const harness of ["claude", "codex"]) {
      const result = await run(harness);
      expect(result).not.toHaveProperty("provisioned");
      expect(result).not.toHaveProperty("authKind");
      for (const option of result.options as Array<{ says: string }>) {
        expect(option.says).not.toMatch(/own (sign-in|login)/);
      }
    }
    expect(projection.provisionCliFromCanonical).not.toHaveBeenCalled();
  });
});
