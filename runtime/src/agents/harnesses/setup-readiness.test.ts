// harness_setup's answer: whether a harness agent works now, and the one step, with who takes it, that makes it work
// (Frank, 22 Nov 2026: the agent "should make sure all switches, routing etc is correct for default, and any toggles
// are set.. so there's not 100 places for people to go before its working for them"; the operator's own step is adding
// the account on Accounts).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { HARNESS_IDS, HARNESSES, type HarnessId } from "../../canon/harnesses/index.js";
import { clearPluginManifestRegistryCache } from "../../plugins/manifest-registry.js";
import { clearActiveProviderManifestsCacheForTests } from "../../plugins/providers.js";
import { captureEnv } from "../../test-utils/env.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import { createHarnessCliInstaller } from "./cli-install.js";
import { harnessSetupOptions, providerHasSignIn } from "./setup-options.js";
import { readArcAccountFacts } from "./setup-readiness-read.js";
import {
  type ArcAccountFacts,
  decideHarnessReadiness,
  type HarnessReadinessFacts,
  type ReadinessAddable,
  type ReadinessListed,
} from "./setup-readiness.js";
import { reportHarnessSetup } from "./setup-report.js";

function row(harness: HarnessId, extra: Partial<AgentHarnessRow> = {}): AgentHarnessRow {
  return {
    agentId: harness,
    harness,
    machine: null,
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    modelSetBy: null,
    routingProfile: null,
    ...extra,
  };
}

const plan = (profileId: string, provider: string, state: ReadinessListed["state"] = "ready"): ReadinessListed => ({
  profileId,
  provider,
  bills: "In your plan",
  canBill: false,
  state,
});
const key = (profileId: string, provider: string): ReadinessAddable => ({
  profileId,
  provider,
  bills: "Pay per use",
  canBill: true,
});

function arc(facts: Partial<ArcAccountFacts>): ArcAccountFacts {
  return { route: "routes", served: [], listed: [], addable: [], ...facts };
}

function decide(harness: HarnessId, facts: Partial<HarnessReadinessFacts> = {}) {
  return decideHarnessReadiness({
    harness: HARNESSES[harness],
    cli: { needed: false, path: null },
    allowed: true,
    agent: { row: row(harness) },
    ...facts,
  });
}

const failing = (result: ReturnType<typeof decide>) => result.checks.find((check) => !check.ok);

describe("a harness agent, which runs through Arc", () => {
  it("is ready when a start would route through Arc on a served model", () => {
    const result = decide("claude", {
      arc: arc({
        provider: "anthropic",
        model: "anthropic/claude-opus-5-5",
        listed: [plan("anthropic:me", "anthropic")],
      }),
    });
    expect(result.ready).toBe(true);
    expect(result.nextStep).toBeUndefined();
    expect(result.checks.find((check) => check.id === "account")?.says).toContain("anthropic/claude-opus-5-5");
  });

  it("asks the operator for a sign-in or API key when this install offers a sign-in", () => {
    const result = decide("claude", {
      arc: arc({ route: "no-account", provider: "anthropic" }),
      providerHasSignIn: () => true,
    });
    expect(result.ready).toBe(false);
    expect(result.nextStep?.by).toBe("operator");
    expect(result.nextStep?.step).toContain("(/admin/accounts)");
    expect(result.nextStep?.step).toMatch(/sign-in/);
  });

  it("asks for an API key and never a sign-in when this install has no sign-in for the provider", () => {
    const result = decide("claude", {
      arc: arc({ route: "no-account", provider: "anthropic" }),
      providerHasSignIn: () => false,
    });
    expect(result.ready).toBe(false);
    expect(result.nextStep?.by).toBe("operator");
    expect(result.nextStep?.step).toContain("(/admin/accounts)");
    expect(result.nextStep?.step).toContain("Claude API key");
    expect(result.nextStep?.step).not.toMatch(/sign-in/i);
  });

  it("tells the operator to switch Chat on for a connected key of the harness's own provider", () => {
    const result = decide("claude", {
      arc: arc({ route: "no-account", provider: "anthropic", addable: [key("anthropic:key", "anthropic")] }),
    });
    expect(result.nextStep?.by).toBe("operator");
    expect(result.nextStep?.step).toBe(
      "Switch Chat on for anthropic:key (Pay per use) in its Used for panel, on [Accounts](/admin/accounts) (a key that is on joins by itself). If Chat is already on, it was taken out of the list: harness_pools add anthropic:key for claude.",
    );
  });

  it("puts another provider's key in its list itself, through a card the operator approves", () => {
    const result = decide("codex", {
      agent: { row: row("codex", { model: "anthropic/claude-opus-5-5" }) },
      arc: arc({ route: "no-account", provider: "anthropic", addable: [key("anthropic:key", "anthropic")] }),
    });
    expect(result.nextStep).toMatchObject({ by: "agent" });
    expect(result.nextStep?.step).toMatch(/^harness_pools add anthropic:key for codex/);
    expect(result.nextStep?.step).toContain("a card the operator approves");
  });

  it.each([
    ["codex" as const, "openai-codex", "openai", "openai:key", "OpenAI API key"],
    ["kimi" as const, "kimi", "moonshot", "moonshot:key", "Kimi API key"],
  ])(
    "%s: names the maker's API key when nothing is connected and gives the switch-on step when that key is off",
    (harness, ownProvider, fallbackProvider, keyId, keyLabel) => {
      const empty = decide(harness, {
        arc: arc({ route: "no-account", provider: ownProvider }),
      });
      expect(empty.nextStep?.by).toBe("operator");
      expect(empty.nextStep?.step).toContain("(/admin/accounts)");
      expect(empty.nextStep?.step).toContain(keyLabel);

      const keyOff = decide(harness, {
        arc: arc({ route: "no-account", provider: ownProvider, addable: [key(keyId, fallbackProvider)] }),
      });
      expect(keyOff.nextStep?.by).toBe("operator");
      expect(keyOff.nextStep?.step).toContain(`Switch Chat on for ${keyId}`);
      expect(keyOff.nextStep?.step).toContain(`harness_pools add ${keyId} for ${harness}`);
    },
  );

  it("adds a plan account that is connected but not in the list before one that bills", () => {
    const result = decide("opencode", {
      agent: { row: row("opencode", { model: "kimi/k3" }) },
      arc: arc({
        route: "no-account",
        provider: "kimi",
        addable: [key("kimi:paid", "kimi"), { ...key("kimi:plan", "kimi"), canBill: false, bills: "In your plan" }],
      }),
    });
    expect(result.nextStep?.step).toMatch(/^harness_pools add kimi:plan for opencode/);
    expect(result.nextStep?.step).toContain("goes in at once");
  });

  it("names every plan account that could go in when the harness has no model to choose one by", () => {
    const result = decide("opencode", {
      agent: { missing: undefined },
      arc: arc({
        route: "no-model",
        addable: [
          { ...key("anthropic:me", "anthropic"), canBill: false, bills: "In your plan" },
          { ...key("kimi:me", "kimi"), canBill: false, bills: "In your plan" },
          key("openai:key", "openai"),
        ],
      }),
    });
    expect(result.nextStep?.by).toBe("agent");
    expect(result.nextStep?.step).toContain("opencode-setup");
    expect(result.nextStep?.step).toContain("anthropic:me");
    expect(result.nextStep?.step).toContain("kimi:me");
    expect(result.nextStep?.step).not.toContain("openai:key");
  });

  it("asks for the yes on a listed account that needs it, and sends the operator to turn on a parked one", () => {
    const needsOk = decide("codex", {
      arc: arc({
        route: "no-account",
        provider: "openai",
        listed: [{ ...plan("openai:key", "openai", "needs-ok"), canBill: true }],
      }),
    });
    expect(needsOk.nextStep).toMatchObject({ by: "agent" });
    expect(needsOk.nextStep?.step).toContain("harness_pools add openai:key");
    const parked = decide("claude", {
      arc: arc({ route: "no-account", provider: "anthropic", listed: [plan("anthropic:me", "anthropic", "parked")] }),
    });
    expect(parked.nextStep).toMatchObject({ by: "operator" });
    expect(parked.nextStep?.step).toMatch(/Turn .* back on/);
  });

  it("sends the operator to switch Chat on for an account used only when picked", () => {
    const result = decide("claude", {
      arc: arc({
        route: "only-when-picked",
        provider: "anthropic",
        listed: [plan("anthropic:me", "anthropic", "only-when-picked")],
      }),
    });
    expect(result.ready).toBe(false);
    expect(result.nextStep).toMatchObject({ by: "operator" });
    expect(result.nextStep?.step).toMatch(/Switch Chat on .*used only when picked/);
  });

  it("names the models Arc serves when its model is not one of them", () => {
    const result = decide("kimi", {
      agent: { row: row("kimi", { model: "kimi/old" }) },
      arc: arc({ provider: "kimi", served: ["kimi/k3", "kimi/k3.1"], listed: [plan("kimi:me", "kimi")] }),
    });
    expect(result.nextStep).toMatchObject({ by: "agent" });
    expect(result.nextStep?.step).toContain('harness_agent_update({ agentId: "kimi"');
    expect(result.nextStep?.step).toContain("kimi/k3.1");
  });

  it("for OpenCode with nothing in its list, asks for an account first, then lets a new agent take its model", () => {
    const empty = decide("opencode", { agent: { missing: undefined }, arc: arc({ route: "no-model" }) });
    expect(failing(empty)?.id).toBe("account");
    expect(empty.nextStep?.by).toBe("operator");
    const listed = decide("opencode", {
      agent: { missing: undefined },
      arc: arc({ route: "no-model", listed: [plan("kimi:me", "kimi")] }),
    });
    expect(listed.checks.find((check) => check.id === "account")?.ok).toBe(true);
    expect(failing(listed)?.id).toBe("agent");
    expect(listed.nextStep?.step).toContain('agent_create with harness: { name: "opencode" }');
    // A harness's own id is reserved for its chats (live on instance.example.com, 22 Nov 2026: `kimi` was refused).
    expect(listed.nextStep?.step).toContain('"opencode", is reserved');
  });

  // Frank, 22 Nov 2026: no harness keeps its own keys, so no check sends anyone to a harness's own login.
  it("never names a harness's own login as a way to run it, for any harness but the one on its own sign-in", () => {
    for (const id of HARNESS_IDS.filter((one) => one !== "antigravity")) {
      const result = decide(id, {
        arc: arc({ route: "no-account", ...(HARNESSES[id].provider ? { provider: HARNESSES[id].provider } : {}) }),
      });
      expect(JSON.stringify(result), id).not.toMatch(/own login|its own sign-in|Vault/u);
    }
  });

  it("readies Antigravity CLI once its agent runs on a paired computer, with no account of Arc's and nothing installed", () => {
    const here = decide("antigravity", { cli: { needed: false, path: null } });
    expect(here.ready).toBe(false);
    expect(failing(here)?.id).toBe("account");
    expect(here.nextStep?.by).toBe("operator");
    expect(here.nextStep?.step).toContain("computer");
    expect(here.checks.find((check) => check.id === "cli")).toMatchObject({ ok: true });
    expect(JSON.stringify(here)).not.toMatch(/npm|Accounts\]|Vault/u);
    const placed = decide("antigravity", { agent: { row: row("antigravity", { machine: "studio-mac" }) } });
    expect(placed.ready).toBe(true);
    expect(placed.checks.find((check) => check.id === "account")?.says).toContain("studio-mac");
  });

  it("tells an agent to ask the operator which paired computer it runs on only for a machine-signed-in harness", () => {
    const missingAgy = decide("antigravity", {
      agent: { missing: undefined },
      cli: { needed: false, path: null },
    });
    expect(missingAgy.checks.find((check) => check.id === "agent")?.fix).toEqual({
      by: "agent",
      step: 'Ask the operator which paired computer it runs on, then make one: agent_create with harness: { name: "antigravity", machine: "<that computer\'s name>" } and an id of its own, such as "antigravity-code": the harness\'s own id, "antigravity", is reserved.',
    });

    for (const id of HARNESS_IDS.filter((one) => one !== "antigravity")) {
      const missingOther = decide(id, { agent: { missing: undefined } });
      expect(missingOther.checks.find((check) => check.id === "agent")?.fix, id).toEqual({
        by: "agent",
        step: `Make one: agent_create with harness: { name: "${id}" } and an id of its own, such as "${id}-code": the harness's own id, "${id}", is reserved.`,
      });
    }
  });

  it("says which routing profile the agent runs on", () => {
    const result = decide("claude", {
      agent: { row: row("claude", { routingProfile: "gpt-coding" }) },
      arc: arc({
        provider: "openai-codex",
        model: "openai-codex/gpt-6.2-sol",
        listed: [plan("openai-codex:me", "openai-codex")],
      }),
    });
    expect(result.checks.find((check) => check.id === "agent")?.says).toContain("the routing profile gpt-coding");
  });

  it("tells the operator to switch Chat on for a billing key of a harness with no sign-in of its own", () => {
    const result = decide("copilot", {
      agent: { row: row("copilot") },
      arc: {
        route: "no-account",
        provider: "github-copilot",
        served: [],
        listed: [],
        addable: [
          {
            profileId: "github-copilot:default",
            provider: "github-copilot",
            bills: "Plan, can cost extra",
            canBill: true,
          },
        ],
      },
    });
    expect(result.nextStep?.by).toBe("operator");
    expect(result.nextStep?.step).toBe(
      "Switch Chat on for github-copilot:default (Plan, can cost extra) in its Used for panel, on [Accounts](/admin/accounts) (a key that is on joins by itself). If Chat is already on, it was taken out of the list: harness_pools add github-copilot:default for copilot.",
    );
  });

  it("says the accounts could not be read, rather than guess", () => {
    const result = decide("claude", { arc: { unreadable: "store locked" } });
    expect(failing(result)?.says).toContain("store locked");
  });

  it("treats poolUnreadable from harnesses.pool.get as unreadable in readArcAccountFacts so harness_setup never says add an account", async () => {
    const arcFacts = await readArcAccountFacts(HARNESSES.claude, row("claude"), {
      config: () => ({}),
      allowed: () => true,
      agentRow: () => row("claude"),
      agentRows: () => [row("claude")],
      routingAccount: async () => "no-account",
      servedModels: async () => ({ provider: "anthropic", served: [] }),
      poolView: async () => ({
        storedSettings: { state: "ok" },
        poolUnreadable: true,
        list: [],
        addable: [],
      }),
    });
    expect(arcFacts).toEqual({ unreadable: "pool_unreadable" });
    const readiness = decide("claude", { arc: arcFacts });
    expect(readiness.ready).toBe(false);
    expect(failing(readiness)?.id).toBe("account");
    expect(failing(readiness)?.says).toContain("could not be read");
    expect(readiness.nextStep?.step).not.toMatch(/Add /u);
    expect(readiness.nextStep?.step).not.toContain("Accounts");
  });
});

describe("the checks before the account", () => {
  it("puts the operator's allowed-harness list first when it leaves the harness out", () => {
    const result = decide("kimi", { allowed: false, arc: arc({ route: "no-account", provider: "kimi" }) });
    expect(failing(result)?.id).toBe("allowed");
    expect(result.nextStep).toMatchObject({ by: "operator" });
  });

  // Security review of lane R, L4: a harness the operator has not allowed is not installed, and the allowed list's fix,
  // the operator's, is the next step rather than the CLI it would take.
  it("holds the CLI back for a harness this installation does not allow, and names the allowed list first", () => {
    const result = decide("kimi", { allowed: false, cli: { needed: true, path: null, held: "not-allowed" } });
    expect(result.checks.map((check) => check.id)).toEqual(["acp", "allowed", "cli", "account", "agent"]);
    expect(result.checks.find((check) => check.id === "cli")).toMatchObject({ ok: false });
    expect(failing(result)?.id).toBe("allowed");
    expect(result.nextStep).toMatchObject({ by: "operator" });
  });

  // Re-review of lane R, 2: an unpinned CLI stays unpinned, so its fix never says to run setup again.
  it("points an unpinned CLI to its setup skill, never to running setup again", () => {
    const result = decide("kimi", { cli: { needed: true, path: null, held: "not-pinned" } });
    expect(failing(result)?.id).toBe("cli");
    expect(result.nextStep?.step).toContain("not pinned");
    expect(result.nextStep?.step).toContain("kimi-setup");
    expect(result.nextStep?.step).not.toMatch(/again/u);
  });

  it("fails on a CLI that could not be installed, with npm's reason", () => {
    const result = decide("kimi", {
      cli: { needed: true, path: null, error: "@moonshot-ai/kimi-code could not be installed (npm failed: E404)." },
    });
    expect(failing(result)?.id).toBe("cli");
    expect(failing(result)?.says).toContain("E404");
  });

  it("asks for a harness agent when none runs the harness", () => {
    const result = decide("kimi", {
      agent: { missing: undefined },
      arc: arc({ provider: "kimi", model: "kimi/k3", listed: [plan("kimi:me", "kimi")] }),
    });
    expect(failing(result)?.id).toBe("agent");
  });
});

// A Kimi Code older than 2.0.1 drops the `api_key_env` Arc's config names, so its first session fails "Authentication
// required" before any request; setup found such a CLI already installed and said ready (16 Dec 2026).
describe("a CLI found already installed, against the definition's minimum version", () => {
  /** A CLI laid out as `npm i -g` leaves it: `bin/<binary>` linked to the package's own file. */
  function installedCli(version: string): { dir: string; bin: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cli-version-"));
    const pkg = path.join(dir, "lib", "node_modules", "@moonshot-ai", "kimi-code");
    fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@moonshot-ai/kimi-code", version }));
    fs.writeFileSync(path.join(pkg, "dist", "main.mjs"), "");
    fs.mkdirSync(path.join(dir, "bin"));
    const bin = path.join(dir, "bin", "kimi");
    fs.symlinkSync(path.join(pkg, "dist", "main.mjs"), bin);
    return { dir, bin };
  }

  async function setupWith(version: string) {
    const { dir, bin } = installedCli(version);
    try {
      const installer = createHarnessCliInstaller({
        find: () => bin,
        npm: async () => ({ code: 0, timedOut: false }),
        prefix: () => path.join(dir, "tools"),
        now: () => 0,
      });
      const cli = await installer.ensure(HARNESSES.kimi);
      return { bin, result: decide("kimi", { cli }) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("is not ready on a Kimi Code older than its minimum, and names the version, the minimum, Node and the fix", async () => {
    const { bin, result } = await setupWith("0.36.1");
    expect(result.ready).toBe(false);
    const cli = failing(result);
    expect(cli?.id).toBe("cli");
    expect(cli?.says).toContain(bin);
    expect(cli?.says).toContain("0.36.1");
    expect(cli?.says).toContain(`${HARNESSES.kimi.install.minVersion} or later`);
    expect(result.nextStep?.by).toBe("operator");
    expect(result.nextStep?.step).toContain(`@moonshot-ai/kimi-code@${HARNESSES.kimi.install.version}`);
    expect(result.nextStep?.step).toContain(`Node ${HARNESSES.kimi.install.node} or later`);
  });

  it("passes the minimum itself and the pinned version", async () => {
    const { minVersion, version: pinned } = HARNESSES.kimi.install;
    expect(typeof minVersion).toBe("string");
    expect(typeof pinned).toBe("string");
    if (typeof minVersion !== "string" || typeof pinned !== "string") {
      throw new Error("Kimi Code's definition names no minimum or no pin");
    }
    for (const version of [minVersion, pinned]) {
      const { result } = await setupWith(version);
      expect(
        result.checks.find((check) => check.id === "cli"),
        version,
      ).toMatchObject({ ok: true });
    }
  });

  it("holds a pre-release of the minimum below it", async () => {
    const { result } = await setupWith(`${HARNESSES.kimi.install.minVersion}-canary.1`);
    expect(failing(result)?.id).toBe("cli");
  });

  it("passes a CLI whose version could not be read, and says it was not checked", () => {
    const result = decide("kimi", {
      cli: { needed: true, path: "/usr/local/bin/kimi", installed: "already", version: null },
    });
    const cli = result.checks.find((check) => check.id === "cli");
    expect(cli).toMatchObject({ ok: true });
    expect(cli?.says).toContain("could not be read");
  });

  it("says nothing of a version for a harness that names no minimum", () => {
    const result = decide("copilot", { cli: { needed: true, path: "/usr/local/bin/copilot", installed: "already" } });
    const cli = result.checks.find((check) => check.id === "cli");
    expect(cli).toMatchObject({ ok: true });
    expect(cli?.says).not.toMatch(/version/u);
  });
});

describe("the ways a harness runs", () => {
  // Frank, 22 Nov 2026: "we can get rid of harnesses using their own keys method". Every way runs through Arc.
  it.each(HARNESS_IDS.filter((id) => id !== "antigravity").map((id) => [id]))(
    "%s: every way is through Arc's endpoint, its own list recommended",
    (id) => {
      const options = harnessSetupOptions(HARNESSES[id]);
      const recommended = options.filter((option) => option.recommended);
      expect(recommended).toHaveLength(1);
      expect(recommended[0]?.says).toMatch(/^Through Arc's endpoint on the accounts in its list/u);
      for (const option of options) {
        expect(option.says, id).not.toMatch(/own login|its own sign-in/u);
      }
    },
  );

  it("says a Claude key bills and joins while Chat is on for it, and names a sign-in only where this install has one", () => {
    const withSignIn =
      harnessSetupOptions(HARNESSES.claude, { providerHasSignIn: () => true }).find((option) => option.recommended)
        ?.says ?? "";
    expect(withSignIn).toMatch(/sign-in .* subscription/);
    expect(withSignIn).toMatch(/key bills per use and joins it by itself while Chat is on/);

    const withoutSignIn =
      harnessSetupOptions(HARNESSES.claude, { providerHasSignIn: () => false }).find((option) => option.recommended)
        ?.says ?? "";
    expect(withoutSignIn).toMatch(/Claude API key bills per use, and joins it by itself while Chat is on for it\.$/);
    expect(withoutSignIn).not.toMatch(/sign-in|subscription|approves it on a card/i);
  });

  it("detects from manifests whether anthropic sign-in is installed on this install", async () => {
    const envSnapshot = captureEnv(["PLAYER_ONE_BUNDLED_PLUGINS_DIR"]);
    const bundledDir = fs.mkdtempSync(path.join(os.tmpdir(), "setup-readiness-no-claude-addon-"));
    try {
      const anthropicDir = path.join(bundledDir, "anthropic");
      fs.mkdirSync(anthropicDir, { recursive: true });
      fs.writeFileSync(
        path.join(anthropicDir, "1p.plugin.json"),
        JSON.stringify({ id: "anthropic", providers: ["anthropic"], configSchema: { type: "object" } }),
      );
      fs.writeFileSync(path.join(anthropicDir, "index.ts"), "export default {};\n");
      process.env.PLAYER_ONE_BUNDLED_PLUGINS_DIR = bundledDir;
      clearPluginManifestRegistryCache();
      clearActiveProviderManifestsCacheForTests();

      expect(providerHasSignIn("anthropic", {})).toBe(false);

      const cli = createHarnessCliInstaller({
        find: () => null,
        npm: async () => ({ code: 0, timedOut: false }),
        prefix: () => path.join(bundledDir, "tools"),
        now: () => 0,
      });
      const noAccount = await reportHarnessSetup({
        harness: HARNESSES.claude,
        deps: {
          cli,
          readiness: {
            config: () => ({}),
            allowed: () => true,
            agentRow: () => row("claude"),
            agentRows: () => [row("claude")],
            routingAccount: async () => "no-account",
            servedModels: async () => ({ provider: "anthropic", served: [] }),
            poolView: async () => ({ list: [], addable: [] }),
          },
        },
      });
      expect(noAccount.ready).toBe(false);
      expect(noAccount.nextStep).toContain("Claude API key");
      expect(noAccount.nextStep).not.toMatch(/sign-in/i);
      expect(noAccount.options.map((o) => o.says).join(" ")).not.toMatch(/sign-in|subscription/i);
    } finally {
      envSnapshot.restore();
      clearPluginManifestRegistryCache();
      clearActiveProviderManifestsCacheForTests();
      fs.rmSync(bundledDir, { recursive: true, force: true });
    }
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "reports anthropic sign-in present when the add-on is enabled",
    () => {
      expect(providerHasSignIn("anthropic", {})).toBe(true);
    },
  );

  it("offers another provider's models through a routing profile where the harness's wire reaches them", () => {
    const other = harnessSetupOptions(HARNESSES.claude).find((option) => !option.recommended)?.says ?? "";
    expect(other).toMatch(/routing profile/u);
    expect(other).toContain("set_profile");
  });

  // The one waiver (Frank, 26 Nov 2026): Antigravity CLI runs on the person's own sign-in on a paired computer.
  it("says Antigravity CLI runs on the person's own sign-in on one paired computer, never through the endpoint", () => {
    const options = harnessSetupOptions(HARNESSES.antigravity);
    expect(options).toHaveLength(1);
    expect(options[0]?.says).toMatch(/^On the person's own Google sign-in, on one paired computer/u);
    expect(options[0]?.says).toContain("never goes through Arc's endpoint");
    expect(options[0]?.says).not.toMatch(/Vault|list \(Admin/u);
  });

  it("says Codex and Kimi Code also accept their maker's API key while Chat is on for it", () => {
    const codex = harnessSetupOptions(HARNESSES.codex).find((option) => option.recommended)?.says ?? "";
    expect(codex).toMatch(
      /ChatGPT accounts join it by themselves.*Its maker's OpenAI API key bills per use and joins it by itself while Chat is on for it\./,
    );

    const kimi = harnessSetupOptions(HARNESSES.kimi).find((option) => option.recommended)?.says ?? "";
    expect(kimi).toMatch(
      /Kimi Code accounts join it by themselves.*Its maker's Kimi API key bills per use and joins it by itself while Chat is on for it\./,
    );
  });

  it("says OpenCode's list starts empty and runs on any account", () => {
    const says = harnessSetupOptions(HARNESSES.opencode).find((option) => option.recommended)?.says ?? "";
    expect(says).toMatch(/list starts empty/);
  });
});
