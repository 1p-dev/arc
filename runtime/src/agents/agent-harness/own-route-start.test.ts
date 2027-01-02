import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ModelRoutingConfig, RoutingPredicate } from "../../config/types.model-routing.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../policy/local-resource-principal.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { __clearAllowlistCache } from "../tools/policy/allowlist.js";
import {
  eligibleHarnessesForEntry,
  resolveSessionStartTarget,
  type SessionStartTargetParams,
} from "./session-target-decision.js";

/**
 * A new chat with an ordinary agent whose own route (its Models settings) says where each model runs: an app that can't
 * start ends the start with the reason, and a model picked for the chat runs where its own entry says. A rule on more
 * than the agent goes on to its next entry, as before.
 */

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);
useAgentCardStoreForTests();

const OPUS = "anthropic/claude-opus-4-6";
const SONNET = "anthropic/claude-sonnet-4-6";
const OWN: RoutingPredicate[] = [{ provider: "agent", value: "planner" }];
const saved = { state: process.env.PLAYER_ONE_STATE_DIR, config: process.env.PLAYER_ONE_CONFIG_PATH };

let root = "";
let cfg: PlayerOneConfig = {};

function writeConfig(planner: Record<string, unknown> = { tools: { profile: "coding" } }): void {
  const workspace = path.join(root, "workspaces", "planner");
  fs.mkdirSync(workspace, { recursive: true });
  cfg = { acp: { enabled: true }, agents: { list: [{ id: "main" }, { id: "planner", workspace, ...planner }] } };
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(cfg));
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
}

function writePool(allowedHarnesses: Array<"arc" | "claude" | "codex">): void {
  writeAccountPool({
    id: "default",
    name: "Shop",
    isDefault: true,
    strategy: { kind: "inherit" },
    accountOrder: ["anthropic:sub"],
    allowedHarnesses,
  });
}

function route(models: string[], when: RoutingPredicate[] = OWN): void {
  writeRoutingTable({ rules: [{ id: "agent-planner", when, use: { models } }] });
  flushRouterCaches();
}

const signedIn: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3_600_000 },
  },
  usageStats: {},
  accountPlace: { "anthropic:sub": "routable" },
};

const start = (params: Partial<SessionStartTargetParams> = {}) =>
  resolveSessionStartTarget({ agentId: "planner", cfg, store: signedIn, ...params });

function restore(key: "PLAYER_ONE_STATE_DIR" | "PLAYER_ONE_CONFIG_PATH", value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "own-route-start-"));
  process.env.PLAYER_ONE_STATE_DIR = root;
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  flushRouterCaches();
  writeConfig();
  writePool(["arc", "claude", "codex"]);
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  restore("PLAYER_ONE_STATE_DIR", saved.state);
  restore("PLAYER_ONE_CONFIG_PATH", saved.config);
  invalidateAgentLocalResourcePrincipalCache();
  __clearAllowlistCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("an account on the agent's own route that is used only when picked", () => {
  const ENTRY = `${OPUS}@anthropic:sub[harness=claude]`;
  /** Another account of the provider is on for chat, so this one waits for a person's pick. */
  const kept: AuthProfileStore = {
    ...signedIn,
    profiles: { ...signedIn.profiles, "anthropic:on": signedIn.profiles["anthropic:sub"] },
    accountPlace: { "anthropic:sub": "not_routable", "anthropic:on": "routable" },
  };
  const startOn = async (agentNamed?: ModelRoutingConfig["agentNamed"]) => {
    writeRoutingTable({
      rules: [{ id: "agent-planner", when: OWN, use: { models: [ENTRY] } }],
      ...(agentNamed ? { agentNamed } : {}),
    });
    flushRouterCaches();
    return await start({ store: kept });
  };

  it("does not count as picked when an agent wrote the route, and does when a person did", async () => {
    const byAgent = await startOn({ "rule:agent-planner": [`${OPUS}@anthropic:sub`] });
    expect(byAgent).toMatchObject({
      kind: "refused",
      code: "pool_no_usable_account",
      error: expect.stringContaining("is used only when picked"),
    });
    // Picked by a person it may be used, and the start ends only because no app can be held to one account.
    expect(await startOn()).toMatchObject({ kind: "refused", code: "entry_account_not_held" });
  });
});

describe("an app the agent's own first model runs on", () => {
  it("starts there on that model", async () => {
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(await start()).toMatchObject({ kind: "target", target: { harness: "claude", entryModel: OPUS } });
  });

  it("ends the start with the reason and the fix when the pool doesn't allow it, and tries no later model", async () => {
    writePool(["arc", "codex"]);
    for (const later of [SONNET, `${SONNET}[harness=arc]`, `${SONNET}[harness=codex]`]) {
      route([`${OPUS}[harness=claude]`, later]);
      const refused = await start();
      expect(refused, later).toMatchObject({
        kind: "refused",
        code: "pool_harness_not_allowed",
        error:
          'Account pool "Shop" does not allow Claude Code (it allows Arc and Codex). ' +
          "To run on Claude Code, change the pool's allowed harnesses or pick another pool. Nothing was started.",
      });
      expect(refused.kind === "refused" && refused.diagnostics, later).toHaveLength(1);
    }
  });

  it("ends the start when no account is signed in for it", async () => {
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(await start({ store: { ...signedIn, profiles: {} } })).toMatchObject({
      kind: "refused",
      code: "pool_no_usable_account",
    });
  });

  it("ends the start when the app is switched off", async () => {
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(await start({ cfg: { ...cfg, acp: { enabled: false } } })).toMatchObject({
      kind: "refused",
      code: "acp_disabled",
    });
  });

  it("ends the start when the agent has no shell rights", async () => {
    writeConfig({ tools: { profile: "coding", deny: ["exec"] } });
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(await start()).toMatchObject({ kind: "refused", code: "ordinary_agent_no_gateway_shell" });
  });

  it("starts there while its account is only at its limit", async () => {
    route([`${OPUS}[harness=claude]`, SONNET]);
    const resting: AuthProfileStore = {
      ...signedIn,
      usageStats: { "anthropic:sub": { usageCooldownUntil: Date.now() + 3_600_000, usageCooldownReason: "limit" } },
    };
    expect(await start({ store: resting })).toMatchObject({ kind: "target", target: { harness: "claude" } });
  });

  it("is judged on the pool that pays when an agent starts the chat, not on the agent's own", async () => {
    const pool = (id: string, allowedHarnesses: Array<"arc" | "claude">) =>
      writeAccountPool({
        id,
        name: id,
        isDefault: false,
        strategy: { kind: "inherit" },
        accountOrder: ["anthropic:sub"],
        allowedHarnesses,
      });
    pool("with-claude", ["arc", "claude"]);
    pool("arc-only", ["arc"]);
    route([`${OPUS}[harness=claude]`, SONNET]);
    const on = (sessionPoolId: string) => ({
      agentId: "planner",
      sessionPoolId,
      sessionPoolAssignedBy: "operator" as const,
    });
    const startOn = (own: string, pays: string) =>
      start({ forAgent: true, poolScope: on(own), spawnPoolScope: on(pays) });
    expect(await startOn("arc-only", "with-claude")).toMatchObject({ kind: "target", target: { harness: "claude" } });
    expect(await startOn("with-claude", "arc-only")).toMatchObject({
      kind: "refused",
      error: expect.stringContaining('Account pool "arc-only" does not allow Claude Code'),
    });
  });

  it("gives the agent that starts the chat the same refusal", async () => {
    writePool(["arc"]);
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(await start({ forAgent: true })).toMatchObject({ kind: "refused", code: "pool_harness_not_allowed" });
  });

  it("omits operator settings advice when sign-in locations are redacted", async () => {
    writePool(["arc"]);
    route([`${OPUS}[harness=claude]`, SONNET]);
    const redacted = await start({ forAgent: true, redactSignInLocations: true });
    expect(redacted).toMatchObject({
      kind: "refused",
      code: "pool_harness_not_allowed",
      error: 'Account pool "Shop" does not allow Claude Code (it allows Arc). Nothing was started.',
    });
    if (redacted.kind === "refused") {
      expect(redacted.error).not.toContain("allowed harnesses");
      expect(redacted.error).not.toContain("pick another pool");
    }

    const notAllowed = await start({
      cfg: { ...cfg, acp: { enabled: true, allowedAgents: ["codex"] } },
      forAgent: true,
      redactSignInLocations: true,
    });
    expect(notAllowed).toMatchObject({
      kind: "refused",
      code: "acp_harness_not_allowed",
      error: 'ACP agent "claude" is not allowed by policy. Nothing was started.',
    });
    if (notAllowed.kind === "refused") {
      expect(notAllowed.error).not.toContain("acp.allowedAgents");
    }
  });
});

describe("a first model on Auto", () => {
  it("runs on Arc whatever a later model names", async () => {
    route([OPUS, `${SONNET}[harness=claude]`]);
    expect(await start()).toEqual({ kind: "none" });
  });

  it("leaves the start to the next model when the pool doesn't allow Arc, and says so", async () => {
    writePool(["claude"]);
    route([OPUS, `${SONNET}[harness=claude]`]);
    expect(await start()).toMatchObject({
      kind: "target",
      target: { harness: "claude", entryModel: SONNET, passedOverHarnessNote: expect.stringContaining("Claude Code") },
    });
  });

  it("ends the start there when the model is set to Arc by name", async () => {
    writePool(["claude"]);
    route([`${OPUS}[harness=arc]`, `${SONNET}[harness=claude]`]);
    expect(await start()).toMatchObject({
      kind: "refused",
      code: "pool_harness_not_allowed",
      error: expect.stringMatching(/does not allow Arc .*To run on Arc, change the pool's allowed harnesses/),
    });
  });
});

describe("a model picked for the chat", () => {
  it("runs where its own entry says, not where the first model runs", async () => {
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(await start({ requestedModel: SONNET })).toEqual({ kind: "none" });
    route([OPUS, `${SONNET}[high,harness=claude]`]);
    expect(await start({ requestedModel: SONNET })).toMatchObject({ kind: "target", target: { harness: "claude" } });
  });

  it("runs where the entry with the picked account says, when the model is listed on two", async () => {
    const onB = `${OPUS}@anthropic:b`;
    route([`${OPUS}@anthropic:sub[harness=claude]`, onB]);
    expect(await start({ requestedModel: onB })).toEqual({ kind: "none" });
    route([`${OPUS}@anthropic:sub`, `${onB}[harness=claude]`]);
    // The app's entry is the one meant, and an entry that names an account ends the start there.
    expect(await start({ requestedModel: onB })).toMatchObject({ kind: "refused" });
  });

  it("runs on Arc when the agent's models don't list it", async () => {
    route([`${OPUS}[harness=claude]`]);
    expect(await start({ requestedModel: "anthropic/claude-haiku-4-5" })).toEqual({ kind: "none" });
  });

  it("ends the start when its own app can't start", async () => {
    writePool(["arc"]);
    route([OPUS, `${SONNET}[harness=claude]`]);
    expect(await start({ requestedModel: SONNET })).toMatchObject({
      kind: "refused",
      code: "pool_harness_not_allowed",
    });
  });
});

describe("a model set to one account", () => {
  it("is offered on Arc alone, with the reason, as its start on an app is refused", async () => {
    const entry = `${OPUS}@anthropic:sub`;
    const { harnesses } = eligibleHarnessesForEntry({ agentId: "planner", cfg, entry, store: signedIn });
    expect(harnesses.filter(({ eligible }) => eligible).map(({ harness }) => harness)).toEqual(["arc"]);
    expect(harnesses.find(({ harness }) => harness === "claude")).toMatchObject({
      reason: "This model is set to one account, so it can run only on Arc.",
    });
    route([`${entry}[harness=claude]`]);
    expect(await start()).toMatchObject({ kind: "refused", code: "entry_account_not_held" });
  });
});

describe("an app no such agent can run on", () => {
  const reasons = () =>
    eligibleHarnessesForEntry({ agentId: "planner", cfg, entry: OPUS, store: signedIn })
      .harnesses.filter(({ code }) => code === "ordinary_agent_harness_unsupported")
      .map(({ harness, reason }) => [harness, reason]);
  const saying = (who: string) =>
    ["kimi", "opencode", "copilot"].map((id) => [id, `${who} can run only on Claude Code, Codex or Antigravity.`]);

  it("is greyed out with the agent's name, never its id", () => {
    expect(reasons()).toEqual(saying("This agent"));
    nameAgentsForTests({ planner: "Nova" });
    expect(reasons()).toEqual(saying("Nova"));
  });

  it("ends the start with the ones it can run on", async () => {
    nameAgentsForTests({ planner: "Nova" });
    route([`${OPUS}[harness=kimi]`, SONNET]);
    expect(await start()).toMatchObject({
      kind: "refused",
      error:
        "Nova can run only on Claude Code, Codex or Antigravity. Choose one of them, or Arc, under Run on. Nothing was started.",
    });
  });
});

describe("the place the new chat's picker names", () => {
  const places = (entry = OPUS) => {
    const { usualPlace, pickedPlace } = eligibleHarnessesForEntry({ agentId: "planner", cfg, entry, store: signedIn });
    return { usualPlace, pickedPlace };
  };

  it("is the app the first model is set to, and a picked model's own", () => {
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(places()).toEqual({ usualPlace: "claude", pickedPlace: "claude" });
    expect(places(SONNET)).toEqual({ usualPlace: "claude", pickedPlace: "arc" });
  });

  it("is Arc when no model names an app", () => {
    route([OPUS, SONNET]);
    expect(places()).toEqual({ usualPlace: "arc", pickedPlace: "arc" });
  });

  it("is the chosen app also when it can't start, since the chat then starts nowhere else", () => {
    writePool(["arc"]);
    route([`${OPUS}[harness=claude]`, SONNET]);
    expect(places().usualPlace).toBe("claude");
  });

  it("is not named while Auto has the model to pick, or when the start could go on to another entry", () => {
    writeRoutingTable({
      rules: [{ id: "own", when: OWN, use: { auto: true, models: [OPUS, `${SONNET}[harness=claude]`] } }],
    });
    expect(places().usualPlace).toBeUndefined();
    writePool(["arc"]);
    route([`${OPUS}[harness=claude]`, SONNET], [{ provider: "agent", op: "in", value: ["planner", "main"] }]);
    expect(places()).toEqual({ usualPlace: undefined, pickedPlace: undefined });
  });
});

describe("routing settings that can't be read", () => {
  const failing = () => {
    throw new Error("database is locked");
  };

  it("refuse a person's new chat, after a second try", async () => {
    const readTable = vi.fn(failing);
    const refused = await resolveSessionStartTarget({ agentId: "planner", cfg, store: signedIn }, { readTable });
    expect(refused).toMatchObject({
      kind: "refused",
      code: "routing_unreadable",
      error: "Arc couldn't read where this agent runs. Try again in a moment. Nothing was started.",
    });
    expect(readTable).toHaveBeenCalledTimes(2);
  });

  it("refuse nothing when the second try reads them", async () => {
    const readTable = vi
      .fn<() => ModelRoutingConfig>()
      .mockImplementationOnce(failing)
      .mockReturnValue({ rules: [{ id: "own", when: OWN, use: { models: [`${OPUS}[harness=claude]`] } }] });
    expect(await resolveSessionStartTarget({ agentId: "planner", cfg, store: signedIn }, { readTable })).toMatchObject({
      kind: "target",
      target: { harness: "claude" },
    });
  });

  it("refuse nothing when they are empty, or were never written", async () => {
    expect(await start()).toEqual({ kind: "none" });
    writeRoutingTable({ rules: [] });
    expect(await start()).toEqual({ kind: "none" });
  });

  it("leave a start by another agent on Arc", async () => {
    expect(
      await resolveSessionStartTarget(
        { agentId: "planner", cfg, store: signedIn, forAgent: true },
        { readTable: failing },
      ),
    ).toEqual({ kind: "none" });
  });

  it("are told from an empty table when the store itself can't be opened", async () => {
    closeRoutingStore();
    // A folder where the store's file should be.
    const folder = path.join(root, "not-a-file.db");
    fs.mkdirSync(folder);
    setRoutingDbPathForTests(folder);
    expect(await start()).toMatchObject({ kind: "refused" });
  });
});

describe("a rule on more than this agent", () => {
  const shapes: Array<[string, RoutingPredicate[]]> = [
    ["on two agents", [{ provider: "agent", op: "in", value: ["planner", "main"] }]],
    ["on a pattern", [{ provider: "agent", op: "matches", value: "^plan" }]],
  ];

  it.each(shapes)("%s goes on to its next entry with the line that says so", async (_name, when) => {
    writePool(["arc"]);
    route([`${OPUS}[harness=claude]`, SONNET], when);
    expect(await start()).toEqual({
      kind: "none",
      passedOverHarnessNote: expect.stringContaining("This chat runs on Arc: "),
    });
  });

  it.each(shapes)("%s sends a picked model where its first entry says", async (_name, when) => {
    route([`${OPUS}[harness=claude]`, SONNET], when);
    expect(await start({ requestedModel: SONNET })).toMatchObject({ kind: "target", target: { harness: "claude" } });
  });
});
