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

vi.mock("../../runtime/src/agents/claude-cli-provision.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/claude-cli-provision.js")>()),
  hasCanonicalCliCredentialFile: () => true,
  provisionCliFromCanonical: async () => ({ provisioned: true, path: "/tmp/claude-credentials.json", profileId: "anthropic:test" }),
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

import type { HarnessSetupReportDeps } from "../../runtime/src/agents/harnesses/setup-report.js";
import { createHarnessSetupTool } from "../../runtime/src/agents/tools/harness-setup.js";

/** What the report's reads find: the route a start would take, whether the CLI is there, and npm's installs. */
const reads = vi.hoisted(() => ({
  route: "routes" as "routes" | "no-model" | "no-account",
  cliThere: true,
  npm: [] as string[][],
}));

function fakeReportDeps(): HarnessSetupReportDeps {
  return {
    cli: {
      find: (harness) => (reads.cliThere ? `/state/tools/npm/bin/${harness.install.binary}` : null),
      npm: async (args) => {
        reads.npm.push(args);
        reads.cliThere = true;
        return { code: 0, output: "added 1 package", timedOut: false };
      },
      prefix: () => "/state/tools/npm",
      prefixFromEnv: () => true,
    },
    readiness: {
      config: () => ({}),
      allowed: () => true,
      agentRow: (agentId) => ({
        agentId,
        harness: agentId as never,
        machine: null,
        // A stored row may still say its own login: a harness with no sign-in of its own is read as Arc's whatever it says.
        account: agentId === "gemini" || agentId === "copilot" ? "own" : "arc",
        reach: "folder",
        readOnly: false,
        model: null,
        models: [],
        effort: null,
        mcpServers: [],
        modelSetBy: null,
      }),
      agentRows: () => [],
      routingAccount: async () => reads.route,
      servedModels: async () => ({
        provider: "anthropic",
        ...(reads.route === "routes" ? { main: "claude-opus-5-5" } : {}),
        served: [],
      }),
      poolView: async () => ({ list: [], addable: [] }),
    },
  };
}

async function run(agent: string, extra: Record<string, unknown> = {}): Promise<Record<string, any>> {
  return (await createHarnessSetupTool({ reportDeps: fakeReportDeps() }).execute("t1", {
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
    it("is read on Arc's account even when a stored row says its own login, and offers no other way", async () => {
      reads.route = "no-account";
      written.logins = undefined;
      const result = await run("copilot");
      expect(result).toMatchObject({ status: "ok", authKind: "none", authConnected: null, ready: false });
      expect(result.options.map((option: { account: string }) => option.account)).toEqual(["arc"]);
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
      expect(result.options.map((option: { account: string }) => option.account)).toEqual(["arc"]);
      expect(JSON.stringify(result)).not.toContain('account: \\"own\\"');
    });
  });

  // Frank, 22 Nov 2026: the operator adds the account on Accounts; the agent's setup sets everything else.
  describe("the answer: whether a harness agent on it works now", () => {
    it("is ready, with the checks it read and the ways the harness runs, when a start would route", async () => {
      reads.route = "routes";
      reads.cliThere = true;
      const result = await run("claude");
      expect(result).toMatchObject({ status: "ok", ready: true, agentId: "claude", nextStepBy: "agent" });
      expect(result.checks.map((check: { id: string }) => check.id)).toEqual(["cli", "acp", "allowed", "account", "agent"]);
      expect(result.options.find((option: { recommended: boolean }) => option.recommended)?.account).toBe("arc");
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
      expect(reads.npm).toEqual([["install", "-g", "@moonshot-ai/kimi-code"]]);
      expect(result.cli).toMatchObject({ needed: true, installed: "now" });
      expect(result.cliInstalled).toBe(true);
    });
  });
});
