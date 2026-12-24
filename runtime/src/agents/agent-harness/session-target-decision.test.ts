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
import { createProject } from "../../projects/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeHarnessPoolValue,
  writeRoutingTable,
} from "../routing/store.js";
import {
  resolveSessionStartTarget as rawResolveSessionStartTarget,
  type SessionStartTargetDeps,
  type SessionStartTargetParams,
} from "./session-target-decision.js";

const resolveSessionStartTarget = (params: SessionStartTargetParams, deps?: SessionStartTargetDeps) =>
  rawResolveSessionStartTarget(params, { familyHarnessesOf: () => [], ...deps });
import { resolveHarnessAgentTarget } from "./start-target.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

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

  it("goes on to the next entry when the account of the first cannot serve", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-claude", "claude"));
    writeWorkPool("pc-claude");
    const unusable = "openai-codex/gpt-5.3-codex@openai-codex:other[harness=codex]";
    expect(await decide("pc-claude", [unusable, NEXT_ENTRY])).toMatchObject({
      kind: "target",
      target: { harness: "codex" },
      diagnostics: [{ entry: unusable, code: "pool_no_usable_account" }],
    });
  });

  it("starts on the other harness when the entry names no account", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-claude", "claude"));
    writeWorkPool("pc-claude");
    expect(await decide("pc-claude", [NEXT_ENTRY])).toMatchObject({ kind: "target", target: { harness: "codex" } });
  });

  it("starts when the entry names an account on the agent's own harness", async () => {
    await setAgentHarness(defaultAgentHarnessRow("pc-codex", "codex"));
    writeWorkPool("pc-codex");
    expect(await decide("pc-codex", [CODEX_ENTRY])).toMatchObject({
      kind: "target",
      target: { harness: "codex", switched: false, entryProfileId: "openai-codex:plan" },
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
        expect(fallback.diagnostics[0]?.reason).toMatch(/allowed harnesses/i);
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

  it("ignores legacy per-harness yes from another harness, enforces agentsMayUseAccount, and pins cross-harness own-family billing inside the same pool", async () => {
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
    // Own-family rule: claude cannot start on a billable Anthropic key alone, whereas codex (foreign family) CAN inside bill-pool.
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
