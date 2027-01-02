import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { credentialIdentity } from "../../gateway/harness-pool/credential-identity.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, updateProject } from "../../projects/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { recordRemovedAccounts } from "../routing/removed-accounts.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import {
  readStartCandidateEntries,
  resolveSessionStartTarget as rawResolveSessionStartTarget,
  type SessionStartTargetDeps,
  type SessionStartTargetParams,
} from "./session-target-decision.js";

/** Claude Code's family sign-ins are in its list by themselves; the wrapper below names no family. */
const CLAUDE_FAMILY: SessionStartTargetDeps = {
  familyHarnessesOf: (provider) => (provider === "anthropic" ? ["claude"] : []),
};

const resolveSessionStartTarget = (params: SessionStartTargetParams, deps?: SessionStartTargetDeps) =>
  rawResolveSessionStartTarget(params, { familyHarnessesOf: () => [], ...deps });
import { resolveHarnessAgentTarget } from "./start-target.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

// Cases that need a Claude plan sign-in: without that add-on a Claude Code start has no account to use.
const itWithPlan = it.skipIf(!isOptionalAddonPresent("anthropic-subscription"));
let scratch = "";
let savedHome: string | undefined;

async function addSidekickMachine(name: string, nodeId: string): Promise<void> {
  await changeMachine(name, () => ({
    write: {
      kind: "sidekick",
      name,
      nodeId,
      setup: [],
      notes: "",
      provenance: { createdBy: "operator", createdAt: 1, updatedBy: "operator", updatedAt: 1 },
    },
    result: undefined,
  }));
}

function makeStore(profiles: AuthProfileStore["profiles"], extras?: Partial<AuthProfileStore>): AuthProfileStore {
  return {
    version: 1,
    profiles,
    ...extras,
  };
}

const PLAN_ANTHROPIC: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "anthropic",
  access: "tok-a",
  refresh: "ref-a",
  expires: Date.now() + 3_600_000,
};

const BILLABLE_ANTHROPIC_KEY: AuthProfileStore["profiles"][string] = {
  type: "api_key",
  provider: "anthropic",
  key: "sk-ant-test-fixture", // secret-scan-ok: unit test fixture
};

const PLAN_CODEX: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "openai-codex",
  access: "tok-c",
  refresh: "ref-c",
  expires: Date.now() + 3_600_000,
};

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-target-decision-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "routing.db"));
  flushRouterCaches();
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("resolveSessionStartTarget: Auto unchanged", () => {
  it("returns none for an ordinary agent when nothing is named", async () => {
    const res = await resolveSessionStartTarget({
      agentId: "scout",
      cfg: {},
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res).toEqual({ kind: "none" });
  });

  it("matches resolveHarnessAgentTarget byte-for-byte for gateway, paired computer, and Antigravity agents under Auto", async () => {
    await addSidekickMachine("dev-box", "node-dev-box-0001");
    await setAgentHarness(defaultAgentHarnessRow("gw-claude", "claude"));
    await setAgentHarness({ ...defaultAgentHarnessRow("pc-claude", "claude"), machine: "dev-box" });
    await setAgentHarness({
      ...defaultAgentHarnessRow("pc-agy", "antigravity"),
      machine: "dev-box",
      signInHome: "agy-home",
    });

    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC });
    for (const agentId of ["gw-claude", "pc-claude", "pc-agy"]) {
      const legacy = resolveHarnessAgentTarget({ agentId });
      expect(legacy.kind).toBe("target");
      const decided = await resolveSessionStartTarget({ agentId, cfg: {}, store });
      expect(decided.kind).toBe("target");
      if (legacy.kind === "target" && decided.kind === "target") {
        expect(decided.target.agentId).toBe(legacy.target.agentId);
        expect(decided.target.harness).toBe(legacy.target.harness);
        expect(decided.target.home).toBe(legacy.target.home);
        expect(decided.target.cwd).toBe(legacy.target.cwd);
        expect(decided.target.machine).toEqual(legacy.target.machine);
        expect(decided.target.switched).toBe(false);
        expect(decided.target.signInHome).toBe(agentId === "pc-agy" ? "agy-home" : undefined);
      }
    }
  });

  it("does not let a generic project chat rule with no harness preference hijack a harness agent under Auto", async () => {
    const project = createProject({ name: "Alpha" });
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    writeRoutingTable({
      rules: [
        {
          id: "project-chat-only",
          when: [{ provider: "project", value: project.id }],
          use: { models: ["openai-codex/gpt-5.3-codex"] },
        },
      ],
    });
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });
    const decided = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: project.id, agentId: "coder-a" },
      store,
    });
    expect(decided.kind).toBe("target");
    if (decided.kind === "target") {
      expect(decided.target.harness).toBe("claude");
      expect(decided.target.switched).toBe(false);
      expect(decided.target.entryModel).toBeUndefined();
    }
  });

  it("keeps Auto unchanged across all five rule-lookup rows and respects table order and project Run on", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    const proj = createProject({ name: "Proj Lookup" });
    writeAccountPool({
      id: "lookup-pool",
      name: "Lookup Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder-a", "lookup-pool");
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });

    // 1) Rule naming the agent with NO harness entry must NOT hijack a harness agent.
    writeRoutingTable({
      rules: [
        {
          id: "agent-chat-only",
          when: [{ provider: "agent", value: "coder-a" }],
          use: { models: ["openai-codex/gpt-5.4"] },
        },
      ],
    });
    const agentOnlyRule = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: proj.id },
      store,
    });
    expect(agentOnlyRule.kind).toBe("target");
    if (agentOnlyRule.kind === "target") {
      expect(agentOnlyRule.target.harness).toBe("claude");
      expect(agentOnlyRule.target.switched).toBe(false);
      expect(agentOnlyRule.target.entryModel).toBeUndefined();
    }

    // 2) Harness's own scope rule with NO harness entry keeps Auto unchanged.
    writeRoutingTable({
      rules: [
        {
          id: "harness-claude",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["anthropic/claude-opus-5-5"] },
        },
      ],
    });
    const scopeOnlyRule = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: proj.id },
      store,
    });
    expect(scopeOnlyRule.kind).toBe("target");
    if (scopeOnlyRule.kind === "target") {
      expect(scopeOnlyRule.target.harness).toBe("claude");
      expect(scopeOnlyRule.target.switched).toBe(false);
      expect(scopeOnlyRule.target.entryModel).toBeUndefined();
    }

    // 3) No rule at all keeps Auto unchanged.
    writeRoutingTable({ rules: [] });
    const noRule = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: proj.id },
      store,
    });
    expect(noRule.kind).toBe("target");
    if (noRule.kind === "target") {
      expect(noRule.target.harness).toBe("claude");
      expect(noRule.target.switched).toBe(false);
      expect(noRule.target.entryModel).toBeUndefined();
    }

    // 4) First match wins in table order: earlier harness:claude scope rule beats later project Run on rule.
    writeRoutingTable({
      rules: [
        {
          id: "harness-claude",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["anthropic/claude-opus-5-5"] },
        },
        {
          id: "proj-codex",
          when: [{ provider: "project", value: proj.id }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const scopeFirstWins = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: proj.id },
      store,
    });
    expect(scopeFirstWins.kind).toBe("target");
    if (scopeFirstWins.kind === "target") {
      expect(scopeFirstWins.target.harness).toBe("claude");
      expect(scopeFirstWins.target.switched).toBe(false);
    }

    // 5) Project rule with explicit [harness=codex] wins when no earlier matching rule sits above it.
    writeRoutingTable({
      rules: [
        {
          id: "proj-codex",
          when: [{ provider: "project", value: proj.id }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const projRunOn = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: proj.id },
      store,
    });
    expect(projRunOn.kind).toBe("target");
    if (projRunOn.kind === "target") {
      expect(projRunOn.target.harness).toBe("codex");
      expect(projRunOn.target.switched).toBe(true);
      expect(projRunOn.target.entryModel).toBe("openai-codex/gpt-5.4");
    }

    // 6) Agent's own routingProfile stays ahead of every rule (even a project rule with [harness=codex]).
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), routingProfile: "my-profile" });
    writeRoutingTable({
      lists: { "my-profile": { label: "Mine", models: ["anthropic/claude-opus-5-5"] } },
      rules: [
        {
          id: "proj-codex",
          when: [{ provider: "project", value: proj.id }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const profileAhead = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { projectId: proj.id },
      store,
    });
    expect(profileAhead.kind).toBe("target");
    if (profileAhead.kind === "target") {
      expect(profileAhead.target.harness).toBe("claude");
      expect(profileAhead.target.switched).toBe(false);
    }
  });
});

describe("resolveSessionStartTarget: a rule's model for the harness the agent already runs on", () => {
  const RULED = "anthropic/claude-opus-5-5";
  const OWN = "anthropic/claude-opus-4-7";
  const store = () => makeStore({ "anthropic:plan": PLAN_ANTHROPIC });
  const agentRule = (models: string[]) =>
    writeRoutingTable({ rules: [{ id: "r", when: [{ provider: "agent", value: "coder-a" }], use: { models } }] });
  const ignoredOf = async (params: Partial<SessionStartTargetParams> = {}) => {
    const decided = await resolveSessionStartTarget({ agentId: "coder-a", cfg: {}, store: store(), ...params });
    expect(decided.kind).toBe("target");
    if (decided.kind !== "target") {
      return undefined;
    }
    expect(decided.target.harness).toBe("claude");
    expect(decided.target.switched).toBe(false);
    return decided.target.ignoredRuleModel;
  };

  beforeEach(async () => {
    writeAccountPool({
      id: "rule-pool",
      name: "Rule Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder-a", "rule-pool");
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), model: OWN });
  });

  itWithPlan("is reported for a rule on the agent, with the agent's own model", async () => {
    agentRule([`${RULED}[harness=claude]`]);
    expect(await ignoredOf()).toEqual({ harness: "claude", model: RULED, agentModel: OWN });
  });

  itWithPlan("is reported for a rule on the project, with no own model for an agent that has none", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), model: null });
    const project = createProject({ name: "Ruled" });
    updateProject(project.id, { allowedPools: ["rule-pool"] });
    writeRoutingTable({
      rules: [
        {
          id: "r",
          when: [{ provider: "project", value: project.id }],
          use: { models: [`${RULED}[harness=claude]`] },
        },
      ],
    });
    expect(await ignoredOf({ poolScope: { projectId: project.id } })).toEqual({ harness: "claude", model: RULED });
  });

  itWithPlan(
    "is not reported for a rule with no harness, a harness:<name> rule, a routing profile or a named harness",
    async () => {
      agentRule([RULED]);
      expect(await ignoredOf()).toBeUndefined();

      writeRoutingTable({
        rules: [
          {
            id: "r",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: { models: [`${RULED}[harness=claude]`] },
          },
        ],
      });
      expect(await ignoredOf()).toBeUndefined();

      agentRule([`${RULED}[harness=claude]`]);
      expect(await ignoredOf({ requestedHarness: "claude" })).toBeUndefined();

      writeRoutingTable({ lists: { mine: { label: "Mine", models: [`${RULED}[harness=claude]`] } }, rules: [] });
      await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), routingProfile: "mine" });
      expect(await ignoredOf()).toBeUndefined();
    },
  );
});

describe("resolveSessionStartTarget: what chose the harness", () => {
  const MODEL = "anthropic/claude-opus-4-7";
  const chosenBy = async (params: Partial<SessionStartTargetParams> = {}) => {
    const decided = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX }),
      ...params,
    });
    expect(decided.kind).toBe("target");
    return decided.kind === "target" ? decided.target.harnessChosenBy : undefined;
  };

  beforeEach(async () => {
    writeAccountPool({
      id: "both",
      name: "Both",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder-a", "both");
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
  });

  it("is the agent's own setup, or Auto when the start named it", async () => {
    expect(await chosenBy()).toEqual({ by: "agent-default" });
    expect(await chosenBy({ askedAuto: true })).toEqual({ by: "auto" });
  });

  it("is the person who picked it, or the agent that named it for a chat it starts", async () => {
    expect(await chosenBy({ requestedHarness: "claude" })).toEqual({ by: "you" });
    expect(await chosenBy({ requestedHarness: "claude", forAgent: true })).toEqual({ by: "agent" });
  });

  itWithPlan("is the rule whose entry named it, also over Auto, and not a rule that names no harness", async () => {
    const rule = (model: string) =>
      writeRoutingTable({
        rules: [{ id: "r-1", when: [{ provider: "agent", value: "coder-a" }], use: { models: [model] } }],
      });
    rule(`${MODEL}[harness=claude]`);
    expect(await chosenBy()).toEqual({ by: "rule", ruleId: "r-1" });
    expect(await chosenBy({ askedAuto: true })).toEqual({ by: "rule", ruleId: "r-1" });
    rule("openai-codex/gpt-5.4[harness=codex]");
    expect(await chosenBy()).toEqual({ by: "rule", ruleId: "r-1" });
    rule(MODEL);
    expect(await chosenBy()).toEqual({ by: "agent-default" });
  });

  itWithPlan(
    "is the agent's own setup for a routing profile that keeps its harness, and nothing for one that moves it",
    async () => {
      await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), routingProfile: "mine" });
      const profile = (model: string) =>
        writeRoutingTable({ lists: { mine: { label: "Mine", models: [model] } }, rules: [] });
      profile(`${MODEL}[harness=claude]`);
      expect(await chosenBy()).toEqual({ by: "agent-default" });
      profile("openai-codex/gpt-5.4[harness=codex]");
      expect(await chosenBy()).toBeUndefined();
    },
  );
});

describe("resolveSessionStartTarget: ordinary, arc, and machine-signed-in refusals", () => {
  it("refuses a named external harness for an unregistered ordinary agent, while keeping harness=arc native", async () => {
    const external = await resolveSessionStartTarget({
      agentId: "scout",
      cfg: {},
      requestedHarness: "claude",
    });
    expect(external.kind).toBe("refused");
    if (external.kind === "refused") {
      expect(external.code).toBe("ordinary_agent_not_local");
    }

    const native = await resolveSessionStartTarget({
      agentId: "scout",
      cfg: {},
      requestedHarness: "arc",
    });
    expect(native).toEqual({ kind: "none" });
  });

  it("allows harness=arc for a harness agent when its settled pool allows Arc", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
    const res = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      requestedHarness: "arc",
    });
    expect(res).toMatchObject({ kind: "native", agentId: "coder-a", harness: "arc" });
  });

  it("refuses switching to a machine-signed-in harness (antigravity) when the settled pool lists no sign-in on that computer", async () => {
    await addSidekickMachine("dev-box", "node-dev-box-0002");
    await setAgentHarness({
      ...defaultAgentHarnessRow("pc-claude", "claude"),
      machine: "dev-box",
      reach: "computer",
    });
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC });

    const toAgy = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      requestedHarness: "antigravity",
      store,
    });
    expect(toAgy.kind).toBe("refused");
    if (toAgy.kind === "refused") {
      expect(toAgy.code).toBe("pool_sign_in_not_listed");
      expect(toAgy.error).toMatch(/sign-in/i);
    }
  });
});

describe("resolveSessionStartTarget: a routing entry that names an account", () => {
  const CODEX_ENTRY = "openai-codex/gpt-5.3-codex@openai-codex:plan[harness=codex]";
  const NEXT_ENTRY = "openai-codex/gpt-5.3-codex[harness=codex]";
  const store = () => makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });

  function writeWorkPool(agentId: string) {
    writeAccountPool({
      id: "work",
      name: "Work",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool(agentId, "work");
  }

  async function decide(agentId: string, routingEntries: string[]) {
    return await resolveSessionStartTarget({
      agentId,
      cfg: {},
      poolScope: { agentId },
      store: store(),
      routingEntries,
    });
  }

  it("refuses the start when it moves a harness agent to another harness, and tries no later entry", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-claude", "claude"));
    writeWorkPool("pc-claude");
    const decided = await decide("pc-claude", [CODEX_ENTRY, NEXT_ENTRY]);
    expect(decided).toMatchObject({ kind: "refused", code: "entry_account_not_held" });
    if (decided.kind === "refused") {
      expect(decided.error).toContain(`The routing entry ${NEXT_ENTRY} moves pc-claude to Codex and names an account`);
      expect(decided.error).not.toContain("openai-codex:plan");
      expect(decided.error).toContain(
        "Take the account out of the entry, or keep pc-claude on Arc (harness=arc) or on Claude Code (harness=claude).",
      );
    }
  });

  it("refuses the start when the entry names its model without a provider", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-claude", "claude"));
    writeWorkPool("pc-claude");
    const bare = "gpt-5.3-codex@openai-codex:plan[harness=codex]";
    expect(await decide("pc-claude", [bare, NEXT_ENTRY])).toMatchObject({
      kind: "refused",
      code: "entry_account_not_held",
      error: expect.stringContaining("The routing entry gpt-5.3-codex[harness=codex] moves"),
    });
  });

  it("ends the start when the account of the first entry cannot serve", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-claude", "claude"));
    writeWorkPool("pc-claude");
    const unusable = "openai-codex/gpt-5.3-codex@openai-codex:other[harness=codex]";
    expect(await decide("pc-claude", [unusable, NEXT_ENTRY])).toMatchObject({
      kind: "refused",
      code: "pool_no_usable_account",
      error: expect.stringContaining("names an account, so no later entry was tried in its place"),
      diagnostics: [{ code: "pool_no_usable_account" }],
    });
  });

  itWithPlan.each<{
    code: string;
    harness: string;
    row?: Partial<ReturnType<typeof defaultAgentHarnessRow>>;
    cfg?: PlayerOneConfig;
    allowedHarnesses?: ["claude"];
  }>([
    { code: "acp_harness_not_allowed", harness: "kimi", cfg: { acp: { allowedAgents: ["claude"] } } },
    { code: "pool_harness_not_allowed", harness: "codex", allowedHarnesses: ["claude"] },
    { code: "pool_harness_not_allowed", harness: "arc", allowedHarnesses: ["claude"] },
    { code: "harness_folder_reach_unsupported", harness: "kimi", row: { reach: "folder" } },
    { code: "harness_read_only_unsupported", harness: "codex", row: { readOnly: true } },
    { code: "harness_read_only_unsupported", harness: "arc", row: { readOnly: true } },
    { code: "harness_sidekick_session_isolation_unsupported", harness: "kimi", row: { machine: "dev-box" } },
    { code: "agent_model_not_allowed", harness: "claude", row: { models: ["anthropic/claude-sonnet-5"] } },
    { code: "agent_model_not_allowed", harness: "arc", row: { models: ["anthropic/claude-sonnet-5"] } },
  ])(
    "ends the start at an entry refused with $code on $harness, and goes on when it names no account",
    async ({ code, harness, row, cfg, allowedHarnesses }) => {
      await addSidekickMachine("dev-box", "node-dev-box-0009");
      await setAgentHarness({ ...defaultAgentHarnessRow("pc-claude", "claude"), reach: "computer", ...row });
      writeAccountPool({
        id: "work",
        name: "Work",
        isDefault: false,
        accountOrder: ["anthropic:plan", "openai-codex:plan"],
        strategy: { kind: "inherit" },
        ...(allowedHarnesses ? { allowedHarnesses } : {}),
      });
      writeAgentPool("pc-claude", "work");
      const run = (first: string) =>
        resolveSessionStartTarget({
          agentId: "pc-claude",
          cfg: cfg ?? {},
          poolScope: { agentId: "pc-claude" },
          store: store(),
          routingEntries: [`${first}[harness=${harness}]`, "anthropic/claude-sonnet-5[harness=claude]"],
        });
      const ended = await run("anthropic/claude-opus-5-5@anthropic:plan");
      expect(ended).toMatchObject({
        kind: "refused",
        code,
        error: expect.stringContaining("names an account, so no later entry was tried in its place"),
        diagnostics: [{ harness, code }],
      });
      expect(ended).toMatchObject({ error: expect.not.stringContaining("anthropic:plan") });
      expect(await run("anthropic/claude-opus-5-5")).toMatchObject({
        kind: "target",
        target: { harness: "claude" },
        diagnostics: [{ harness, code }],
      });
    },
  );

  it("ends an ordinary agent's start at a refused entry that names an account, and goes on to Arc without one", async () => {
    writeWorkPool("robin");
    const onArc = "anthropic/claude-sonnet-5[harness=arc]";
    // Not in the config, so it may run on Arc only.
    expect(await decide("robin", ["anthropic/claude-opus-5-5@anthropic:plan[harness=claude]", onArc])).toMatchObject({
      kind: "refused",
      code: "ordinary_agent_not_local",
      error: expect.stringContaining("names an account, so no later entry was tried in its place"),
    });
    expect(await decide("robin", ["anthropic/claude-opus-5-5[harness=claude]", onArc])).toMatchObject({ kind: "none" });
  });

  it("starts on the other harness when the entry names no account", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-claude", "claude"));
    writeWorkPool("pc-claude");
    expect(await decide("pc-claude", [NEXT_ENTRY])).toMatchObject({ kind: "target", target: { harness: "codex" } });
  });

  describe("on the agent's own harness", () => {
    const ENTRY = "anthropic/claude-opus-5-5@anthropic:plan[harness=claude]";
    const WITHOUT = "anthropic/claude-opus-5-5[harness=claude]";
    const NEXT = "anthropic/claude-sonnet-5[harness=claude]";
    const AGENT_RULE = [{ provider: "agent", value: "pc-claude" }];
    const HARNESS_RULE = [{ provider: "scope", value: "harness:claude" }];

    async function start(params: {
      when?: { provider: string; value: string }[];
      models: string[];
      row?: Partial<ReturnType<typeof defaultAgentHarnessRow>>;
      picked?: string;
    }) {
      await setAgentHarness({ ...defaultAgentHarnessRow("pc-claude", "claude"), ...params.row });
      writeWorkPool("pc-claude");
      writeRoutingTable(
        params.when
          ? { rules: [{ id: "r-1", when: params.when, use: { models: params.models } }] }
          : { lists: { mine: { label: "Mine", models: params.models } }, rules: [] },
      );
      return await resolveSessionStartTarget({
        agentId: "pc-claude",
        cfg: {},
        poolScope: { agentId: "pc-claude" },
        store: store(),
        ...(params.picked ? { requestedModel: params.picked } : {}),
      });
    }

    itWithPlan.each([
      {
        label: "comes from a rule the session doesn't read",
        params: { when: AGENT_RULE },
        why: "a chat of pc-claude on Claude Code doesn't take its account from this entry",
      },
      {
        label: "is passed by for the agent's own model",
        params: { when: HARNESS_RULE, row: { model: "anthropic/claude-sonnet-5" } },
        why: "pc-claude runs on its own model",
      },
      {
        label: "is passed by for the model picked for the chat",
        params: { when: HARNESS_RULE, picked: "anthropic/claude-sonnet-5" },
        why: "this chat runs on the model picked for it",
      },
    ])("refuses the start when the entry $label, and tries no later entry", async ({ params, why }) => {
      const refused = await start({ ...params, models: [ENTRY, NEXT] });
      expect(refused).toMatchObject({ kind: "refused", code: "entry_account_not_held", diagnostics: [] });
      const error = refused.kind === "refused" ? refused.error : "";
      expect(error).toContain(`The routing entry ${WITHOUT} names an account, but ${why}`);
      expect(error).toContain("Take the account out of the entry, or ");
      expect(error).not.toContain("anthropic:plan");
      expect(await start({ ...params, models: [WITHOUT, NEXT] })).toMatchObject({
        kind: "target",
        target: { harness: "claude", switched: false },
      });
    });

    itWithPlan("refuses the start when the session would start on an earlier entry of its own", async () => {
      await start({ when: HARNESS_RULE, models: [NEXT, ENTRY] });
      expect(
        await resolveSessionStartTarget({
          agentId: "pc-claude",
          cfg: {},
          poolScope: { agentId: "pc-claude" },
          store: store(),
          routingEntries: [ENTRY],
        }),
      ).toMatchObject({ kind: "refused", code: "entry_account_not_held" });
    });

    itWithPlan(
      "refuses the start when the session reads an earlier entry that was tried on another harness",
      async () => {
        const first = "anthropic/claude-sonnet-5";
        await start({ when: HARNESS_RULE, models: [first, ENTRY] });
        expect(
          await resolveSessionStartTarget({
            agentId: "pc-claude",
            cfg: { acp: { allowedAgents: ["claude"] } },
            poolScope: { agentId: "pc-claude" },
            store: store(),
            routingEntries: [`${first}[harness=codex]`, ENTRY],
          }),
        ).toMatchObject({
          kind: "refused",
          code: "entry_account_not_held",
          diagnostics: [{ harness: "codex" }],
        });
      },
    );

    it("passes over a malformed entry that names an account when no entry names a harness", async () => {
      const entry = "anthropic/claude-opus-5-5@anthropic:plan";
      await start({ when: HARNESS_RULE, models: [entry] });
      expect(
        await resolveSessionStartTarget({
          agentId: "pc-claude",
          cfg: {},
          poolScope: { agentId: "pc-claude" },
          store: store(),
          routingEntries: ["anthropic/claude-sonnet-5@anthropic:plan[harness=bogus]", entry],
        }),
      ).toMatchObject({ kind: "target" });
    });

    it("refuses a start whose entries name no harness when the session reads another rule", async () => {
      const entry = "anthropic/claude-opus-5-5@anthropic:plan";
      await start({ when: HARNESS_RULE, models: [entry] });
      const run = (routingEntries: string[]) =>
        resolveSessionStartTarget({
          agentId: "pc-claude",
          cfg: {},
          poolScope: { agentId: "pc-claude" },
          store: store(),
          routingEntries,
        });
      expect(await run([entry])).toMatchObject({ kind: "target" });
      expect(await run(["anthropic/claude-sonnet-5@anthropic:plan"])).toMatchObject({
        kind: "refused",
        code: "entry_account_not_held",
      });
    });

    it("refuses the start when the entry names its model without a provider", async () => {
      expect(
        await start({ when: HARNESS_RULE, models: ["claude-opus-5-5@anthropic:plan[harness=claude]", NEXT] }),
      ).toMatchObject({
        kind: "refused",
        code: "entry_account_not_held",
        error: expect.stringContaining("The routing entry claude-opus-5-5[harness=claude] names an account"),
      });
    });

    itWithPlan.each([
      { label: "the harness's own rule", params: { when: HARNESS_RULE } },
      { label: "the agent's routing profile", params: { row: { routingProfile: "mine" } } },
      {
        label: "an agent whose own model names the same account",
        params: { when: AGENT_RULE, row: { model: "anthropic/claude-sonnet-5@anthropic:plan" } },
      },
    ])("starts when the session holds the account itself: $label", async ({ params }) => {
      expect(await start({ ...params, models: [ENTRY, NEXT] })).toMatchObject({
        kind: "target",
        target: { harness: "claude", switched: false, entryProfileId: "anthropic:plan" },
      });
    });
  });

  it("keeps an ordinary agent on Arc when the entry names an account there", async () => {
    writeWorkPool("robin");
    expect(await decide("robin", ["openai-codex/gpt-5.3-codex@openai-codex:plan[harness=arc]"])).toEqual({
      kind: "none",
    });
  });
});

describe("resolveSessionStartTarget: endpoint-to-endpoint, pool first, reach guards, consent", () => {
  it("honors a saved [harness=codex] routing entry for a Claude agent on gateway and paired computer without leaking computer.home", async () => {
    await addSidekickMachine("dev-box", "node-dev-box-0003");
    await setAgentHarness({
      ...defaultAgentHarnessRow("pc-claude", "claude"),
      machine: "dev-box",
      signInHome: "leftover-home",
    });
    writeAccountPool({
      id: "work",
      name: "Work",
      isDefault: false,
      accountOrder: ["anthropic:plan", "openai-codex:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("pc-claude", "work");
    writeRoutingTable({
      rules: [
        {
          id: "switch-to-codex",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["openai-codex/gpt-5.3-codex[high,harness=codex]"] },
        },
      ],
    });
    const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });

    const decided = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      store,
    });
    expect(decided.kind).toBe("target");
    if (decided.kind === "target") {
      expect(decided.target.harness).toBe("codex");
      expect(decided.target.switched).toBe(true);
      expect(decided.target.machine).toEqual({ name: "dev-box", nodeId: "node-dev-box-0003" });
      expect(decided.target.signInHome).toBeUndefined();
      expect(decided.target.entryModel).toBe("openai-codex/gpt-5.3-codex");
      expect(decided.target.entryThinking).toBe("high");
      expect(decided.target.settledPool).toEqual({ poolId: "work", source: "agent" });
    }
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "Rule 5: on an unpooled project, settles the pool from the agent's own harness BEFORE choosing codex (never lands on harnessPool:codex)",
    async () => {
      await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
      writeAccountPool({
        id: "pool-a",
        name: "Pool A",
        isDefault: false,
        accountOrder: ["anthropic:plan"],
        strategy: { kind: "inherit" },
      });
      writeAccountPool({
        id: "pool-b",
        name: "Pool B",
        isDefault: false,
        accountOrder: ["openai-codex:plan"],
        strategy: { kind: "inherit" },
      });
      writeHarnessPoolValue("claude", { poolId: "pool-a", accounts: [] });
      writeHarnessPoolValue("codex", { poolId: "pool-b", accounts: [] });
      writeRoutingTable({
        rules: [
          {
            id: "try-codex-on-openai",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: { models: ["openai-codex/gpt-5.3-codex[harness=codex]"] },
          },
        ],
      });
      const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });

      // Pool settled from claude is pool-a (anthropic only), NOT pool-b (codex's fallback pool).
      // So openai-codex/gpt-5.3-codex has no account in pool-a and must NOT borrow pool-b.
      const refused = await resolveSessionStartTarget({
        agentId: "coder-a",
        cfg: {},
        poolScope: { agentId: "coder-a" },
        store,
      });
      expect(refused.kind).toBe("refused");

      // When the entry uses anthropic (served by pool-a), codex runs on pool-a (never pool-b).
      writeRoutingTable({
        rules: [
          {
            id: "codex-on-anthropic",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: { models: ["anthropic/claude-opus-5-5[harness=codex]"] },
          },
        ],
      });
      const allowed = await resolveSessionStartTarget({
        agentId: "coder-a",
        cfg: {},
        poolScope: { agentId: "coder-a" },
        store,
      });
      expect(allowed.kind).toBe("target");
      if (allowed.kind === "target") {
        expect(allowed.target.harness).toBe("codex");
        expect(allowed.target.settledPool).toEqual({ poolId: "pool-a", source: "harness" });
      }
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "enforces pool allowedHarnesses as a hard limit (exact list passes over in rule, refuses explicit/Auto, and fails closed on corrupt list)",
    async () => {
      const project = createProject({ name: "Strict", defaultPoolId: "strict-pool", allowedPools: ["strict-pool"] });
      await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
      writeAccountPool({
        id: "strict-pool",
        name: "Strict Pool",
        isDefault: false,
        accountOrder: ["anthropic:plan"],
        strategy: { kind: "inherit" },
        allowedHarnesses: ["claude"],
      });
      const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC });

      // Explicit codex refused.
      const explicit = await resolveSessionStartTarget({
        agentId: "coder-a",
        cfg: {},
        poolScope: { projectId: project.id, agentId: "coder-a" },
        requestedHarness: "codex",
        store,
      });
      expect(explicit.kind).toBe("refused");
      if (explicit.kind === "refused") {
        expect(explicit.code).toBe("pool_harness_not_allowed");
      }

      // Rule prefers codex then claude: passes over codex with diagnostic and picks claude.
      writeRoutingTable({
        rules: [
          {
            id: "codex-then-claude",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: {
              models: ["anthropic/claude-opus-5-5[harness=codex]", "anthropic/claude-opus-5-5[harness=claude]"],
            },
          },
        ],
      });
      const fallback = await resolveSessionStartTarget({
        agentId: "coder-a",
        cfg: {},
        poolScope: { projectId: project.id, agentId: "coder-a" },
        store,
      });
      expect(fallback.kind).toBe("target");
      if (fallback.kind === "target") {
        expect(fallback.target.harness).toBe("claude");
        expect(fallback.diagnostics).toHaveLength(1);
        expect(fallback.diagnostics[0]?.harness).toBe("codex");
        expect(fallback.diagnostics[0]?.reason).toMatch(/does not allow Codex \(it allows Claude Code\)/u);
      }

      // Corrupt/empty allowed_harnesses_json fails closed even on Auto!
      const handle = openRoutingStoreHandle();
      handle?.db.prepare("UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = ?").run("[]", "strict-pool");
      writeRoutingTable({ rules: [] });
      const corrupt = await resolveSessionStartTarget({
        agentId: "coder-a",
        cfg: {},
        poolScope: { projectId: project.id, agentId: "coder-a" },
        store,
      });
      expect(corrupt.kind).toBe("refused");
      if (corrupt.kind === "refused") {
        expect(corrupt.code).toBe("pool_allowed_harnesses_invalid");
      }
    },
  );

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "enforces all three reach guards (folder, readOnly, models allowlist) plus Sidekick serversInSession guard",
    async () => {
      await addSidekickMachine("dev-box", "node-dev-box-0004");
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:plan", "openai-codex:plan"],
        strategy: { kind: "inherit" },
      });
      const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC, "openai-codex:plan": PLAN_CODEX });

      // 1. reach: "folder" agent cannot switch to kimi/opencode/copilot (no reach.folder), CAN switch to codex.
      await setAgentHarness({ ...defaultAgentHarnessRow("folder-agent", "claude"), reach: "folder" });
      for (const target of ["kimi", "opencode", "copilot"] as const) {
        const refused = await resolveSessionStartTarget({
          agentId: "folder-agent",
          cfg: {},
          requestedHarness: target,
          store,
        });
        expect(refused.kind).toBe("refused");
        if (refused.kind === "refused") {
          expect(refused.code).toBe("harness_folder_reach_unsupported");
        }
      }
      const codexOk = await resolveSessionStartTarget({
        agentId: "folder-agent",
        cfg: {},
        requestedHarness: "codex",
        store,
      });
      expect(codexOk.kind).toBe("target");

      // 2. readOnly: true agent cannot switch to codex (no reach.readOnly), CAN switch to kimi when reach is computer on gateway.
      await setAgentHarness({
        ...defaultAgentHarnessRow("ro-agent", "claude"),
        reach: "computer",
        readOnly: true,
      });
      const roCodex = await resolveSessionStartTarget({
        agentId: "ro-agent",
        cfg: {},
        requestedHarness: "codex",
        store,
      });
      expect(roCodex.kind).toBe("refused");
      if (roCodex.kind === "refused") {
        expect(roCodex.code).toBe("harness_read_only_unsupported");
      }
      const roKimi = await resolveSessionStartTarget({
        agentId: "ro-agent",
        cfg: {},
        requestedHarness: "kimi",
        store,
      });
      expect(roKimi.kind).toBe("target");

      // 3. Non-empty row.models allowlist still binds routing entries.
      await setAgentHarness({
        ...defaultAgentHarnessRow("pinned-models", "claude"),
        reach: "computer",
        models: ["anthropic/claude-opus-5-5"],
      });
      writeRoutingTable({
        rules: [
          {
            id: "disallowed-model-first",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: {
              models: ["openai-codex/gpt-5.3-codex[harness=codex]", "anthropic/claude-opus-5-5[harness=codex]"],
            },
          },
        ],
      });
      const allowlistRes = await resolveSessionStartTarget({
        agentId: "pinned-models",
        cfg: {},
        store,
      });
      expect(allowlistRes.kind).toBe("target");
      if (allowlistRes.kind === "target") {
        expect(allowlistRes.target.entryModel).toBe("anthropic/claude-opus-5-5");
        expect(allowlistRes.diagnostics).toHaveLength(1);
        expect(allowlistRes.diagnostics[0]?.reason).toMatch(/allowed models/i);
      }

      // 4. Sidekick computer: refuse kimi (stdio-bridge without serversInSession) even when reach is computer.
      await setAgentHarness({
        ...defaultAgentHarnessRow("pc-computer", "claude"),
        machine: "dev-box",
        reach: "computer",
      });
      const pcKimi = await resolveSessionStartTarget({
        agentId: "pc-computer",
        cfg: {},
        requestedHarness: "kimi",
        store,
      });
      expect(pcKimi.kind).toBe("refused");
      if (pcKimi.kind === "refused") {
        expect(pcKimi.code).toBe("harness_sidekick_session_isolation_unsupported");
      }
    },
  );

  it("starts on another harness with no pool bound only on accounts not taken out of that harness's list", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "computer" });
    writeHarnessPoolValue("claude", { accounts: [], out: ["anthropic:gone"] });
    writeRoutingTable({
      rules: [
        {
          id: "on-codex",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const start = () =>
      resolveSessionStartTarget(
        {
          agentId: "coder-a",
          cfg: {},
          poolScope: { agentId: "coder-a" },
          store: makeStore({ "openai-codex:plan": PLAN_CODEX }),
        },
        { familyHarnessesOf: (provider) => (provider === "openai-codex" ? ["codex"] : []) },
      );
    expect(await start()).toMatchObject({ kind: "target", target: { harness: "codex" } });

    writeHarnessPoolValue("codex", { accounts: [], out: ["openai-codex:plan"] });
    expect(await start()).toMatchObject({ kind: "refused", code: "pool_no_usable_account" });

    writeHarnessPoolValue("codex", { accounts: [], out: "openai-codex:plan" });
    expect(await start()).toMatchObject({
      kind: "refused",
      code: "pool_unreadable",
      error: expect.stringMatching(/saved settings are damaged\. The operator can reset these settings/u),
    });
  });

  it("ignores legacy per-harness yes from another harness, enforces agentsMayUseAccount, and starts another harness on a key that is on for chat inside the same pool", async () => {
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "computer" });
    writeAccountPool({
      id: "bill-pool",
      name: "Bill Pool",
      isDefault: false,
      accountOrder: ["anthropic:api-key"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder-a", "bill-pool");

    // A billable Anthropic key NOT routable for chat, with legacy yes recorded ONLY on codex.
    const unroutableStore = makeStore(
      { "anthropic:api-key": BILLABLE_ANTHROPIC_KEY },
      { accountPlace: { "anthropic:api-key": "not_routable" } },
    );
    writeHarnessPoolValue("codex", {
      accounts: [
        {
          profileId: "anthropic:api-key",
          yes: {
            at: "2026-12-01T00:00:00.000Z",
            via: "page",
            phrase: "bills per token",
            fingerprint: credentialIdentity(unroutableStore, "anthropic:api-key"),
          },
        },
      ],
    });
    writeRoutingTable({
      rules: [
        {
          id: "codex-anthropic",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["anthropic/claude-opus-5-5[harness=codex]"] },
        },
      ],
    });

    // Legacy yes on codex MUST NOT carry over to a claude agent switched to codex!
    const blockedLegacyYes = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { agentId: "coder-a" },
      store: unroutableStore,
    });
    expect(blockedLegacyYes.kind).toBe("refused");

    // Now make the Anthropic API key chat-routable in the same pool (operator consented for chat in the pool).
    // Switched on, it starts codex inside bill-pool.
    const routableStore = makeStore(
      { "anthropic:api-key": BILLABLE_ANTHROPIC_KEY },
      { accountPlace: { "anthropic:api-key": "routable" } },
    );
    const codexOnBillable = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { agentId: "coder-a" },
      store: routableStore,
    });
    expect(codexOnBillable.kind).toBe("target");
    if (codexOnBillable.kind === "target") {
      expect(codexOnBillable.target.harness).toBe("codex");
      expect(codexOnBillable.target.settledPool?.poolId).toBe("bill-pool");
    }

    // With agentsMayUseAccount off on an OAuth subscription account, forAgent: true (teammate start) must refuse it.
    writeAccountPool({
      id: "sub-pool",
      name: "Sub Pool",
      isDefault: false,
      accountOrder: ["openai-codex:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder-a", "sub-pool");
    writeRoutingTable({
      rules: [
        {
          id: "codex-sub",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });
    const agentUseOffStore = makeStore(
      { "openai-codex:plan": PLAN_CODEX },
      {
        agentUse: { "openai-codex:plan": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
      },
    );
    const agentUseRefused = await resolveSessionStartTarget({
      agentId: "coder-a",
      cfg: {},
      poolScope: { agentId: "coder-a" },
      forAgent: true,
      store: agentUseOffStore,
    });
    expect(agentUseRefused.kind).toBe("refused");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "refuses when cfg.acp.allowedAgents excludes the target harness, and falls back along the rule chain",
    async () => {
      await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), reach: "folder" });
      writeAccountPool({
        id: DEFAULT_ACCOUNT_POOL_ID,
        name: "Default Pool",
        isDefault: true,
        accountOrder: ["anthropic:plan"],
        strategy: { kind: "inherit" },
      });
      writeRoutingTable({
        rules: [
          {
            id: "kimi-then-codex",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: {
              models: ["anthropic/claude-opus-5-5[harness=kimi]", "anthropic/claude-opus-5-5[harness=codex]"],
            },
          },
        ],
      });
      const store = makeStore({ "anthropic:plan": PLAN_ANTHROPIC });
      const cfg: PlayerOneConfig = { acp: { allowedAgents: ["claude", "codex"] } };
      const res = await resolveSessionStartTarget({
        agentId: "coder-a",
        cfg,
        store,
      });
      expect(res.kind).toBe("target");
      if (res.kind === "target") {
        expect(res.target.harness).toBe("codex");
        expect(res.diagnostics).toHaveLength(1);
        expect(res.diagnostics[0]?.harness).toBe("kimi");
      }

      // Home path verified unchanged.
      if (res.kind === "target") {
        expect(res.target.home).toBe(playerOneWorkspaceDir("coder-a"));
      }
    },
  );
});

describe("resolveSessionStartTarget: removed_accounts refusal", () => {
  const REMOVED_ACC = "anthropic:via:cliproxy:a2";

  it("refuses when the harness agent's chosen model names an account with a removal record", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-dead-model", "claude"),
      model: `anthropic/claude-opus-5-5@${REMOVED_ACC}`,
      modelSetBy: "operator",
    });
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const res = await resolveSessionStartTarget({
      agentId: "coder-dead-model",
      cfg: {},
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") {
      expect(res.code).toBe("removed_account");
      expect(res.error).toContain("coder-dead-model's chosen model anthropic/claude-opus-5-5 is on removed");
      expect(res.error).toContain("change it on the agent's page");
    }
  });

  it("refuses when the harness agent's allowed models list only names removed accounts", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-dead-list", "claude"),
      model: null,
      models: [`anthropic/claude-opus-5-5@${REMOVED_ACC}`],
    });
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const res = await resolveSessionStartTarget({
      agentId: "coder-dead-list",
      cfg: {},
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") {
      expect(res.code).toBe("removed_account");
      expect(res.error).toContain("coder-dead-list's allowed models list only names removed");
    }
  });

  it("does not refuse when the missing account has no removal record", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-unrecorded", "claude"),
      model: `anthropic/claude-opus-5-5@${REMOVED_ACC}`,
      modelSetBy: "operator",
    });
    const res = await resolveSessionStartTarget({
      agentId: "coder-unrecorded",
      cfg: {},
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res.kind).toBe("target");
  });

  it("stops a harness agent when its first routing entry names a removed account and names no id or email", async () => {
    const emailAcc = "anthropic:alice@example.com";
    await setAgentHarness(defaultAgentHarnessRow("coder-route-first", "claude"));
    recordRemovedAccounts([emailAcc], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      rules: [
        {
          id: "claude-route",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: {
            models: [
              `anthropic/claude-opus-5-5@${emailAcc}[harness=claude]`,
              "anthropic/claude-sonnet-5@anthropic:plan[harness=claude]",
            ],
          },
        },
      ],
    });
    const res = await resolveSessionStartTarget({
      agentId: "coder-route-first",
      cfg: { acp: { allowedAgents: ["claude"] } },
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") {
      expect(res.code).toBe("removed_account");
      expect(res.error).toContain("coder-route-first");
      expect(res.error).toContain("anthropic/claude-opus-5-5");
      expect(res.error).toContain("first routing entry");
      expect(res.error).toContain("was removed");
      expect(res.error).toContain("Routing");
      expect(res.error).toContain("Change that entry in Routing.");
      expect(res.error).not.toContain("reconnect");
      expect(res.error).not.toContain("alice@example.com");
      expect(res.error).not.toContain(emailAcc);
    }
  });

  it("stops an ordinary agent routed onto a harness when its first routing entry names a removed account", async () => {
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    writeRoutingTable({
      rules: [
        {
          id: "ordinary-harness-route",
          when: [{ provider: "agent", value: "ordinary-a" }],
          use: {
            models: [
              `anthropic/claude-opus-5-5@${REMOVED_ACC}[harness=claude]`,
              "anthropic/claude-sonnet-5@anthropic:plan[harness=claude]",
            ],
          },
        },
      ],
    });
    const res = await resolveSessionStartTarget({
      agentId: "ordinary-a",
      cfg: { acp: { allowedAgents: ["claude"] } },
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res.kind).toBe("refused");
    if (res.kind === "refused") {
      expect(res.code).toBe("removed_account");
      expect(res.error).toContain("ordinary-a");
      expect(res.error).toContain("anthropic/claude-opus-5-5");
      expect(res.error).toContain("first routing entry");
      expect(res.error).not.toContain("a2");
      expect(res.error).not.toContain(REMOVED_ACC);
    }
  });

  itWithPlan(
    "passes over a later routing entry naming a removed account and starts on the next healthy entry",
    async () => {
      await setAgentHarness(defaultAgentHarnessRow("coder-route-later", "claude"));
      recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
      writeRoutingTable({
        rules: [
          {
            id: "later-removed",
            when: [{ provider: "scope", value: "harness:claude" }],
            use: {
              models: [
                "anthropic/claude-opus-5-5[harness=kimi]",
                `anthropic/claude-opus-5-5@${REMOVED_ACC}[harness=claude]`,
                "anthropic/claude-sonnet-5@anthropic:plan[harness=claude]",
              ],
            },
          },
        ],
      });
      const res = await resolveSessionStartTarget(
        {
          agentId: "coder-route-later",
          cfg: { acp: { allowedAgents: ["claude"] } },
          store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
        },
        CLAUDE_FAMILY,
      );
      expect(res.kind).toBe("target");
      if (res.kind === "target") {
        expect(res.target.harness).toBe("claude");
        expect(res.target.entryModel).toBe("anthropic/claude-sonnet-5");
        expect(res.target.entryProfileId).toBe("anthropic:plan");
      }
    },
  );

  it("ends an ordinary agent's start at a first entry on Arc naming a removed account, when Arc is refused", async () => {
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    writeAccountPool({
      id: "no-arc",
      name: "No Arc",
      isDefault: false,
      accountOrder: ["anthropic:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    writeAgentPool("robin", "no-arc");
    const run = (first: string) =>
      resolveSessionStartTarget({
        agentId: "robin",
        cfg: {},
        poolScope: { agentId: "robin" },
        store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
        routingEntries: [first, "anthropic/claude-sonnet-5[harness=claude]"],
      });
    const ended = await run(`anthropic/claude-opus-5-5@${REMOVED_ACC}`);
    expect(ended).toMatchObject({
      kind: "refused",
      code: "pool_harness_not_allowed",
      error: expect.stringContaining("names an account, so no later entry was tried in its place"),
    });
    expect(ended.kind === "refused" && ended.diagnostics).toHaveLength(1);
    const wentOn = await run("anthropic/claude-opus-5-5");
    expect(wentOn.kind === "refused" && wentOn.diagnostics).toHaveLength(2);
  });

  it("passes over an ordinary agent's later routing entry naming a removed account", async () => {
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const run = (account: string) =>
      resolveSessionStartTarget({
        agentId: "robin",
        cfg: {},
        store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
        routingEntries: [
          "anthropic/claude-opus-5-5[harness=claude]",
          `anthropic/claude-opus-5-5@${account}[harness=claude]`,
          "anthropic/claude-sonnet-5[harness=arc]",
        ],
      });
    expect(await run(REMOVED_ACC)).toMatchObject({ kind: "none" });
    expect(await run("anthropic:plan")).toMatchObject({ kind: "refused", code: "ordinary_agent_not_local" });
  });

  itWithPlan("starts on the first routing entry while its account is at its limit", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-route-cooldown", "claude"));
    const now = Date.UTC(2026, 11, 22, 10, 0, 0);
    const store = makeStore({
      "anthropic:busy": PLAN_ANTHROPIC,
      "anthropic:backup": PLAN_ANTHROPIC,
    });
    store.usageStats = {
      "anthropic:busy": { cooldownUntil: now + 60_000 },
    };
    writeRoutingTable({
      rules: [
        {
          id: "cooldown-first",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: {
            models: [
              "anthropic/claude-opus-5-5@anthropic:busy[harness=claude]",
              "anthropic/claude-sonnet-5@anthropic:backup[harness=claude]",
            ],
          },
        },
      ],
    });
    // A resting plan account still routes its harness (`harnessListServes`), so a later entry isn't asked.
    const res = await resolveSessionStartTarget(
      { agentId: "coder-route-cooldown", cfg: { acp: { allowedAgents: ["claude"] } }, store, now },
      CLAUDE_FAMILY,
    );
    expect(res.kind).toBe("target");
    if (res.kind === "target") {
      expect(res.target.harness).toBe("claude");
      expect(res.target.entryModel).toBe("anthropic/claude-opus-5-5");
      expect(res.target.entryProfileId).toBe("anthropic:busy");
    }
  });

  it("stops for a first entry that names its model without a provider", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-bare-model", "claude"));
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const res = await resolveSessionStartTarget({
      agentId: "coder-bare-model",
      cfg: {},
      routingEntries: [
        `claude-opus-5-5@${REMOVED_ACC}[harness=claude]`,
        "anthropic/claude-sonnet-5@anthropic:plan[harness=claude]",
      ],
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res).toMatchObject({ kind: "refused", code: "removed_account" });
  });

  it("stops when the first entry names no harness and the agent has no model of its own", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-own-harness", "claude"));
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const res = await resolveSessionStartTarget({
      agentId: "coder-own-harness",
      cfg: {},
      routingEntries: [`anthropic/claude-opus-5-5@${REMOVED_ACC}`, "anthropic/claude-sonnet-5"],
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res).toMatchObject({ kind: "refused", code: "removed_account" });
  });

  it("starts an agent on a model of its own when its entries name no harness", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder-own-model", "claude"),
      model: "anthropic/claude-opus-5-5",
      modelSetBy: "operator",
    });
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const res = await resolveSessionStartTarget({
      agentId: "coder-own-model",
      cfg: {},
      routingEntries: [`anthropic/claude-sonnet-5@${REMOVED_ACC}`],
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res.kind).toBe("target");
  });

  it("leaves an ordinary agent's first entry on Arc to the router", async () => {
    recordRemovedAccounts([REMOVED_ACC], "operator", Date.UTC(2026, 11, 21));
    const res = await resolveSessionStartTarget({
      agentId: "ordinary-arc-first",
      cfg: { acp: { allowedAgents: ["claude"] } },
      routingEntries: [
        `anthropic/claude-opus-5-5@${REMOVED_ACC}`,
        "anthropic/claude-sonnet-5@anthropic:plan[harness=claude]",
      ],
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
    expect(res).toEqual({ kind: "none" });
  });
});

describe("resolveSessionStartTarget: a passed-over harness", () => {
  const MODEL = "anthropic/claude-opus-5-5";
  const AGENT = "coder-passed-over";
  beforeEach(async () => {
    await setAgentHarness(defaultAgentHarnessRow(AGENT, "claude"));
    writeAccountPool({
      id: "passed-over-pool",
      name: "Passed Over Pool",
      isDefault: false,
      accountOrder: ["anthropic:plan"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool(AGENT, "passed-over-pool");
  });
  const start = (...routingEntries: string[]) =>
    resolveSessionStartTarget({
      agentId: AGENT,
      cfg: { acp: { allowedAgents: ["claude"] } },
      routingEntries,
      store: makeStore({ "anthropic:plan": PLAN_ANTHROPIC }),
    });
  const passedOver =
    /^This chat runs on (Arc|Claude Code): ACP agent "codex" is not allowed by policy\. To run on Codex in a new chat, /;

  itWithPlan(
    "is told where a harness agent's chat lands, on Arc or on a harness, with the entry that runs unchanged",
    async () => {
      const onArc = await start(`${MODEL}[harness=codex]`, `${MODEL}[harness=arc]`);
      expect(onArc).toMatchObject({ kind: "native", entryModel: MODEL });
      expect(onArc).toHaveProperty("passedOverHarnessNote", expect.stringMatching(passedOver));
      const onClaude = await start(`${MODEL}[harness=codex]`, `${MODEL}[harness=claude]`);
      expect(onClaude, JSON.stringify(onClaude)).toMatchObject({
        kind: "target",
        target: { harness: "claude", passedOverHarnessNote: expect.stringMatching(passedOver) },
      });
    },
  );

  itWithPlan("is not told when the first entry's harness runs", async () => {
    const own = await start(`${MODEL}[harness=claude]`, `${MODEL}[harness=codex]`);
    expect(own.kind, JSON.stringify(own)).toBe("target");
    expect(own.kind === "target" && own.target.passedOverHarnessNote).toBeUndefined();
  });
});

describe("resolveSessionStartTarget: an account used only when picked", () => {
  it("says that is why nothing in the pool can serve, and where to switch the account on", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder-kept", "claude"));
    writeAccountPool({
      id: "kept",
      name: "Kept",
      isDefault: false,
      accountOrder: ["openai-codex:kept"],
      strategy: { kind: "inherit" },
    });
    const store = makeStore(
      { "openai-codex:kept": PLAN_CODEX, "openai-codex:on": PLAN_CODEX },
      { accountPlace: { "openai-codex:kept": "not_routable" } },
    );
    const start = (model: string) =>
      resolveSessionStartTarget({
        agentId: "coder-kept",
        cfg: {},
        poolScope: { sessionPoolId: "kept", sessionPoolAssignedBy: "operator" },
        routingEntries: [`${model}[harness=codex]`],
        store,
      });

    const kept = await start("openai-codex/gpt-6.2-sol");
    expect(kept).toMatchObject({ kind: "refused", code: "pool_no_usable_account" });
    expect(kept.kind === "refused" ? kept.error : "").toMatch(/is used only when picked.*Switch Chat on/su);
  });

  it("marks entries from an agent-attached routing profile or list rule as not by a person", () => {
    const ref = "openai-codex/gpt-6.2-sol@openai-codex:kept";
    const table = {
      lists: { "op-list": { models: [ref] } },
      rules: [{ id: "r1", when: [{ provider: "agent", value: "scout" }], use: { list: "op-list" } }],
      agentNamed: { "rule:r1": [ref] },
    };
    expect(
      readStartCandidateEntries({
        agentId: "coder",
        harness: "codex",
        routingProfile: "op-list",
        routingProfileSetBy: "agent",
        table,
      }),
    ).toEqual([{ raw: ref, notByPerson: true }]);
    expect(
      readStartCandidateEntries({
        agentId: "coder",
        harness: "codex",
        routingProfile: "op-list",
        routingProfileSetBy: "operator",
        table,
      }),
    ).toEqual([{ raw: ref }]);
    // The rule names this agent alone, so it is the agent's own route, whoever wrote it.
    expect(readStartCandidateEntries({ agentId: "scout", table })).toEqual([
      {
        raw: ref,
        notByPerson: true,
        ownRoute: true,
        rule: { ruleId: "r1", when: [{ provider: "agent", value: "scout" }] },
      },
    ]);
  });
});
