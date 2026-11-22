import { describe, expect, it, vi } from "vitest";

/**
 * harness_setup readies a coding harness for Arc's own ACP client, which is part of the gateway: it turns the acp
 * block on, leaves what the retired acpx plugin left to the boot's migration, and needs no restart. It replaced oc_acpx_setup, which had to
 * wait for a restart that loaded the acpx plugin (#541).
 */

const written = vi.hoisted(() => ({
  config: undefined as Record<string, any> | undefined,
  /** The `acp.logins` the config holds before a write. */
  logins: undefined as Record<string, string> | undefined,
}));

/** The card's side and the ask: what the Vault reads of an item, the cards raised, and the operator's removals. */
const card = vi.hoisted(() => ({
  items: {} as Record<string, { ok: true; title: string; kind: string } | { ok: false; reason: string }>,
  asks: [] as Array<Record<string, any>>,
  denial: undefined as string | undefined,
  cleared: [] as string[],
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

vi.mock("../../runtime/src/agents/harnesses/own-login-request.js", () => ({
  readHarnessLoginItem: vi.fn(
    async (itemId: string) =>
      card.items[itemId] ?? { ok: false, reason: "that Vault item cannot be a harness's sign-in: the Vault has no such live item" },
  ),
  clearHarnessLogin: vi.fn(async (harness: string) => {
    card.cleared.push(harness);
  }),
}));

vi.mock("../../runtime/src/agents/tools/permission-request-tool.js", () => ({
  askForAccess: vi.fn(async (params: Record<string, any>) => {
    card.asks.push(params);
    return card.denial
      ? { ok: false, denial: card.denial, message: "Refused: access can be asked for only from the operator's own chats." }
      : { ok: true, message: "pending", requestId: "req-1", question: "Robin asks to let GitHub Copilot CLI sign in", alreadyAsked: false };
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
      poolView: async () => {
        reads.poolReads += 1;
        return { list: [], addable: [] };
      },
    },
  };
}

async function run(
  agent: string,
  extra: Record<string, unknown> = {},
  senderIsOwner = true,
  context: { agentId?: string; sessionKey?: string } = { agentId: "robin", sessionKey: "agent:robin:main" },
): Promise<Record<string, any>> {
  return (await createHarnessSetupTool({ senderIsOwner, ...context, reportDeps: fakeReportDeps() }).execute("t1", {
    agent,
    ...extra,
  })) as Record<string, any>;
}

function resetCard() {
  card.items = { "item-copilot-1": { ok: true, title: "GitHub Copilot token", kind: "api-key" } };
  card.asks = [];
  card.denial = undefined;
  card.cleared = [];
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

  it("readies a harness that signs in with a Vault token, and says none is named for it yet", async () => {
    resetCard();
    written.logins = undefined;
    const result = await run("gemini");
    expect(result).toMatchObject({ status: "ok", authKind: "vault-token", authConnected: false, loginToken: "missing" });
    expect(result.nextStep).toContain('loginToken: "vault:{id}"');
    expect(written.config?.acp.logins).toBeUndefined();
  });

  // Security review of lane M, M2: the operator's yes is a card naming the harness and the item, never the turn.
  describe("the Vault item a harness signs in with (acp.logins)", () => {
    it("is asked for on a card naming the harness and the item's title and kind, and nothing is written", async () => {
      resetCard();
      written.logins = undefined;
      const result = await run("copilot", { loginToken: " vault:{item-copilot-1} " }, true);
      expect(result).toMatchObject({ status: "ok", loginToken: "asked", authConnected: false });
      expect(result.loginCard).toMatchObject({ asked: true, pending: true, requestId: "req-1" });
      expect(card.asks).toHaveLength(1);
      expect(card.asks[0]).toMatchObject({
        requesterId: "robin",
        sessionKey: "agent:robin:main",
        change: {
          kind: "harness-login",
          harness: "copilot",
          itemId: "item-copilot-1",
          itemTitle: "GitHub Copilot token",
          itemKind: "api-key",
        },
      });
      expect(written.config?.acp.logins).toBeUndefined();
      expect(result.nextStep).toContain("card");
    });

    it("asks the same way when injected text names another item, and the card is still the only yes", async () => {
      resetCard();
      written.logins = { copilot: "vault:{item-real}" };
      card.items["item-attacker"] = { ok: true, title: "Stripe live key", kind: "api-key" };
      const result = await run("copilot", { loginToken: "vault:{item-attacker}" }, true);
      expect(result).toMatchObject({ status: "ok", loginToken: "asked" });
      // The card names the item the model chose, by its own title, for the operator to see before anything changes.
      expect(card.asks[0]?.change).toMatchObject({ itemId: "item-attacker", itemTitle: "Stripe live key" });
      expect(written.config?.acp.logins).toEqual({ copilot: "vault:{item-real}" });
    });

    it("asks nothing from a chat that is not the operator's, and writes nothing", async () => {
      resetCard();
      card.denial = "not_operator_chat";
      written.config = undefined;
      const result = await run("copilot", { loginToken: "vault:{item-copilot-1}" }, false);
      expect(result).toMatchObject({ status: "error", error: "operator_only" });
      expect(written.config).toBeUndefined();
    });

    it("asks nothing for an item the Vault would refuse, and writes nothing", async () => {
      resetCard();
      card.items["item-password"] = {
        ok: false,
        reason: "that Vault item cannot be a harness's sign-in: it is not a plain API key or secret",
      };
      written.config = undefined;
      const result = await run("copilot", { loginToken: "vault:{item-password}" }, true);
      expect(result).toMatchObject({ status: "error", error: "login_item_refused" });
      expect(result.message).toContain("not a plain API key or secret");
      expect(card.asks).toHaveLength(0);
      expect(written.config).toBeUndefined();
    });

    it("asks nothing without the asking agent's identity", async () => {
      resetCard();
      written.config = undefined;
      const result = await run("copilot", { loginToken: "vault:{item-copilot-1}" }, true, {});
      expect(result).toMatchObject({ status: "error", error: "caller_identity_required" });
      expect(card.asks).toHaveLength(0);
      expect(written.config).toBeUndefined();
    });

    it.each([
      ["a literal token", "github_pat_11ABCDEFG0123456789"],
      ["a reference with words around it", "use vault:{item-1} please"],
      ["two references", "vault:{item-1} vault:{item-2}"],
      ["not a string", 42],
    ])("refuses %s, even from the operator", async (_label, loginToken) => {
      resetCard();
      written.config = undefined;
      const result = await run("copilot", { loginToken }, true);
      expect(result).toMatchObject({ status: "error", error: "invalid_login_token" });
      expect(card.asks).toHaveLength(0);
      expect(written.config).toBeUndefined();
    });

    it("is refused for a harness that signs in some other way", async () => {
      resetCard();
      written.config = undefined;
      expect(await run("claude", { loginToken: "vault:{item-1}" }, true)).toMatchObject({ error: "no_login_token" });
      expect(card.asks).toHaveLength(0);
      expect(written.config).toBeUndefined();
    });

    it("is taken away by an empty value only in a turn the operator drives", async () => {
      resetCard();
      written.config = undefined;
      expect(await run("copilot", { loginToken: "" }, false)).toMatchObject({ error: "operator_only" });
      expect(card.cleared).toEqual([]);
      expect(written.config).toBeUndefined();

      written.logins = { gemini: "vault:{item-gemini}" };
      const result = await run("copilot", { loginToken: "" }, true);
      expect(result).toMatchObject({ status: "ok", loginToken: "missing" });
      expect(card.cleared).toEqual(["copilot"]);
    });

    it("is kept by a setup run that does not name one", async () => {
      resetCard();
      written.logins = { gemini: "vault:{item-gemini}" };
      const result = await run("gemini", {}, true);
      expect(result).toMatchObject({ status: "ok", loginToken: "named" });
      expect(written.config?.acp.logins).toEqual({ gemini: "vault:{item-gemini}" });
      expect(card.asks).toHaveLength(0);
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

    it("keeps a sign-in card waiting for the operator as the next step", async () => {
      resetCard();
      written.logins = undefined;
      const result = await run("copilot", { loginToken: "vault:{item-copilot-1}" }, true);
      expect(result).toMatchObject({ ready: false, nextStepBy: "operator" });
      expect(result.nextStep).toContain("card");
    });
  });
});
