import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { routeHarnessSession } from "../../acp/control-plane/harness-endpoint.js";
import { checkHarnessSessionPoolAllowed } from "../../acp/control-plane/harness-endpoint.runtime.js";
import type { AcpRuntime } from "../../acp/runtime/types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import {
  closeRoutingStore,
  openRoutingStoreHandle,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../routing/store.js";
import { openHarnessAgentChat } from "./open-chat.js";
import {
  resolveSessionStartTarget as rawResolveSessionStartTarget,
  type SessionStartTargetDeps,
  type SessionStartTargetParams,
} from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

const resolveSessionStartTarget = (params: SessionStartTargetParams, deps?: SessionStartTargetDeps) =>
  rawResolveSessionStartTarget(params, { familyHarnessesOf: () => [], ...deps });

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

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

const PLAN_CODEX: AuthProfileStore["profiles"][string] = {
  type: "oauth",
  provider: "openai-codex",
  access: "tok-c",
  refresh: "ref-c",
  expires: Date.now() + 3_600_000,
};

function machineCred(nodeId: string): AuthProfileStore["profiles"][string] {
  return {
    type: "machine",
    provider: "google-antigravity",
    nodeId,
    status: "signed-in",
    statusAt: 1,
  };
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pool-sign-ins-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();
  await addSidekickMachine("dev-box", "node-dev-id-1111");
  await addSidekickMachine("other-box", "node-other-id-2222");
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
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("Commit 4: pool harnessSignInRefs enforcement for Antigravity", () => {
  it("Row 1: keeps an Antigravity agent's own Auto setting working without pool harnessSignInRefs membership", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-own", "antigravity"),
      machine: "dev-box",
      signInHome: "agy-home",
    });
    writeAccountPool({
      id: "empty-sign-ins",
      name: "Empty Sign-ins",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("agy-own", "empty-sign-ins");

    const decided = await resolveSessionStartTarget({
      agentId: "agy-own",
      cfg: {},
      poolScope: { agentId: "agy-own" },
      store: { version: 1, profiles: {} },
    });
    expect(decided.kind).toBe("target");
    if (decided.kind === "target") {
      expect(decided.target.harness).toBe("antigravity");
      expect(decided.target.switched).toBe(false);
      expect(decided.target.signInHome).toBe("agy-home");
    }
  });

  it("Rows 2-4: honors single pool sign-in on the agent's paired computer (named home and default home) and refuses ambiguous, wrong PC, gateway, unreadable, or agent-use-off", async () => {
    // Endpoint agent on dev-box (signInHome: null, as endpoint agents cannot store signInHome).
    await setAgentHarness({
      ...defaultAgentHarnessRow("pc-claude", "claude"),
      machine: "dev-box",
      reach: "computer",
    });
    // Gateway agent with no paired computer.
    await setAgentHarness({
      ...defaultAgentHarnessRow("gw-claude", "claude"),
      reach: "computer",
    });
    writeRoutingTable({
      rules: [
        {
          id: "to-agy",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: ["antigravity/gemini-4-neon[harness=antigravity]"] },
        },
      ],
    });

    // 1) Named home in pool.harnessSignInRefs on dev-box -> honored and passed through openHarnessAgentChat.
    const namedRef = "google-antigravity:node-dev-id-1111~agy2-home";
    const defaultRef = "google-antigravity:node-dev-id-1111";
    const otherBoxRef = "google-antigravity:node-other-id-2222";
    writeAccountPool({
      id: "agy-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "antigravity"],
      harnessSignInRefs: [namedRef, otherBoxRef],
    });
    writeAgentPool("pc-claude", "agy-pool");
    writeAgentPool("gw-claude", "agy-pool");
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [namedRef]: machineCred("node-dev-id-1111"), [defaultRef]: machineCred("node-dev-id-1111") },
      agentUse: {
        [namedRef]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
        [defaultRef]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" },
      },
    };

    const namedOk = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      store,
    });
    expect(namedOk.kind).toBe("target");
    if (namedOk.kind === "target") {
      expect(namedOk.target.harness).toBe("antigravity");
      expect(namedOk.target.switched).toBe(true);
      expect(namedOk.target.signInHome).toBe("agy2-home");
    }

    const initialize = vi.fn(async () => {});
    const opened = await openHarnessAgentChat(
      {
        cfg: {},
        sessionKey: "agent:pc-claude:acp:11111111-1111-4111-8111-111111111111",
        readEntry: () => undefined,
        byPerson: true,
      },
      { initialize, stampOperatorOrigin: async () => {}, store },
    );
    expect(opened).toEqual({ kind: "opened" });
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "antigravity",
        signInHome: "agy2-home",
      }),
    );

    // 2) Single entry for computer's default home in pool -> honored with signInHome undefined.
    writeAccountPool({
      id: "agy-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "antigravity"],
      harnessSignInRefs: [defaultRef],
    });
    const defaultHomeOk = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      store,
    });
    expect(defaultHomeOk.kind).toBe("target");
    if (defaultHomeOk.kind === "target") {
      expect(defaultHomeOk.target.harness).toBe("antigravity");
      expect(defaultHomeOk.target.signInHome).toBeUndefined();
    }

    // 3) Teammate start (forAgent: true) refuses when agentsMayUseAccount is off on that sign-in.
    const agentUseOffStore: AuthProfileStore = {
      version: 1,
      profiles: { [defaultRef]: machineCred("node-dev-id-1111") },
      agentUse: { [defaultRef]: { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    };
    const agentUseOff = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      forAgent: true,
      store: agentUseOffStore,
    });
    expect(agentUseOff.kind).toBe("refused");
    if (agentUseOff.kind === "refused") {
      expect(agentUseOff.code).toBe("pool_sign_in_agent_use_off");
      expect(agentUseOff.error).not.toContain("node-dev-id-1111");
    }

    // 4) Two entries on dev-box with no signInHome on agent -> refused as ambiguous, naming display choices, zero raw ids.
    writeAccountPool({
      id: "agy-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "antigravity"],
      harnessSignInRefs: [defaultRef, namedRef],
    });
    const ambiguous = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      store,
    });
    expect(ambiguous.kind).toBe("refused");
    if (ambiguous.kind === "refused") {
      expect(ambiguous.code).toBe("pool_sign_in_ambiguous");
      expect(ambiguous.error).toContain("dev-box (default home)");
      expect(ambiguous.error).toContain("dev-box (~/agy2-home)");
      expect(ambiguous.error).not.toContain("node-dev-id-1111");
      expect(ambiguous.error).not.toContain("google-antigravity:");
    }

    // 5) Only another computer's sign-in in pool -> refused, zero raw ids.
    writeAccountPool({
      id: "agy-pool",
      name: "Team Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "antigravity"],
      harnessSignInRefs: [otherBoxRef],
    });
    const wrongPc = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      store,
    });
    expect(wrongPc.kind).toBe("refused");
    if (wrongPc.kind === "refused") {
      expect(wrongPc.code).toBe("pool_sign_in_not_listed");
      expect(wrongPc.error).toContain("dev-box");
      expect(wrongPc.error).not.toContain("node-dev-id-1111");
      expect(wrongPc.error).not.toContain("node-other-id-2222");
    }

    // 6) Gateway agent (no paired computer) -> refused plainly.
    const gwRefused = await resolveSessionStartTarget({
      agentId: "gw-claude",
      cfg: {},
      poolScope: { agentId: "gw-claude" },
      store,
    });
    expect(gwRefused.kind).toBe("refused");
    if (gwRefused.kind === "refused") {
      expect(gwRefused.code).toBe("machine_signed_in_computer_missing");
      expect(gwRefused.error).not.toContain("node-");
    }

    // 7) Corrupt harness_sign_in_refs_json fails closed without leaking raw content.
    const handle = openRoutingStoreHandle();
    handle?.db
      .prepare("UPDATE account_pools SET harness_sign_in_refs_json = ? WHERE id = ?")
      .run("{bad-node-secret", "agy-pool");
    const unreadable = await resolveSessionStartTarget({
      agentId: "pc-claude",
      cfg: {},
      poolScope: { agentId: "pc-claude" },
      store,
    });
    expect(unreadable.kind).toBe("refused");
    if (unreadable.kind === "refused") {
      expect(unreadable.code).toBe("pool_sign_in_refs_unreadable");
      expect(unreadable.error).not.toContain("bad-node-secret");
    }
  });

  it("Row 5: allows an Antigravity agent to run a session on Codex inside its settled pool while enforcing agentsMayUseAccount and omitting signInHome", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("pc-agy", "antigravity"),
      machine: "dev-box",
      signInHome: "agy-home",
      reach: "computer",
    });
    writeAccountPool({
      id: "mixed-pool",
      name: "Mixed Pool",
      isDefault: false,
      accountOrder: ["openai-codex:plan"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["antigravity", "codex"],
    });
    writeAgentPool("pc-agy", "mixed-pool");
    writeRoutingTable({
      rules: [
        {
          id: "agy-to-codex",
          when: [{ provider: "scope", value: "harness:antigravity" }],
          use: { models: ["openai-codex/gpt-5.4[harness=codex]"] },
        },
      ],
    });

    const allowedStore: AuthProfileStore = {
      version: 1,
      profiles: { "openai-codex:plan": PLAN_CODEX },
      agentUse: { "openai-codex:plan": { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    };
    const ok = await resolveSessionStartTarget({
      agentId: "pc-agy",
      cfg: {},
      poolScope: { agentId: "pc-agy" },
      forAgent: true,
      store: allowedStore,
    });
    expect(ok.kind).toBe("target");
    if (ok.kind === "target") {
      expect(ok.target.harness).toBe("codex");
      expect(ok.target.switched).toBe(true);
      expect(ok.target.signInHome).toBeUndefined();
      expect(ok.target.settledPool?.poolId).toBe("mixed-pool");
    }

    const deniedStore: AuthProfileStore = {
      version: 1,
      profiles: { "openai-codex:plan": PLAN_CODEX },
      agentUse: { "openai-codex:plan": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    };
    const denied = await resolveSessionStartTarget({
      agentId: "pc-agy",
      cfg: {},
      poolScope: { agentId: "pc-agy" },
      forAgent: true,
      store: deniedStore,
    });
    expect(denied.kind).toBe("refused");
    if (denied.kind === "refused") {
      expect(denied.code).toBe("pool_no_usable_account");
    }
  });

  it("Row 6: refuses resume of a switched Antigravity session when either its sign-in or Antigravity is removed from the pool, leaving session history intact", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("pc-claude", "claude"),
      machine: "dev-box",
      reach: "computer",
    });
    const namedRef = "google-antigravity:node-dev-id-1111~agy2-home";
    writeAccountPool({
      id: "rev-pool",
      name: "Rev Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "antigravity"],
      harnessSignInRefs: [namedRef],
    });
    writeAgentPool("pc-claude", "rev-pool");
    const sessionKey = "agent:pc-claude:acp:22222222-2222-4222-8222-222222222222";
    const built = createSessionTarget({
      sessionKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "dev-box", nodeId: "node-dev-id-1111" },
      signIn: { provider: "google-antigravity", home: "agy2-home", profileId: namedRef },
      recordedAt: 1,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    const existing: SessionEntry = {
      sessionId: "s-agy-switched",
      updatedAt: 1,
      acp: {
        backend: "arc",
        agent: "antigravity",
        runtimeSessionName: sessionKey,
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1,
      },
      sessionTarget: built.target,
    };

    // Still allowed -> resumes cleanly.
    const ready = await openHarnessAgentChat(
      { cfg: {}, sessionKey, readEntry: () => existing, byPerson: true },
      { initialize: vi.fn(async () => {}) },
    );
    expect(ready).toEqual({ kind: "ready" });

    // Removal 1: operator removes the sign-in from pool.harnessSignInRefs.
    writeAccountPool({
      id: "rev-pool",
      name: "Rev Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude", "antigravity"],
      harnessSignInRefs: [],
    });
    const signInRemoved = await openHarnessAgentChat(
      { cfg: {}, sessionKey, readEntry: () => existing, byPerson: true },
      { initialize: vi.fn(async () => {}) },
    );
    expect(signInRemoved.kind).toBe("refused");
    if (signInRemoved.kind === "refused") {
      expect(signInRemoved.message).toMatch(/no longer holds/i);
      expect(signInRemoved.message).toMatch(/new chat/i);
      expect(signInRemoved.message).not.toContain("node-dev-id-1111");
      expect(signInRemoved.message).not.toContain("google-antigravity:");
    }
    // Session entry itself is never mutated or deleted (history stays readable).
    expect(existing.sessionTarget).toEqual(built.target);

    // Endpoint resume gate also refuses when sign-in removed.
    const runtime = { routesThroughEndpoint: () => false } as unknown as AcpRuntime;
    await expect(
      routeHarnessSession({
        cfg: {},
        sessionKey,
        agent: "antigravity",
        machine: "dev-box",
        signInHome: "agy2-home",
        runtime,
        deps: {
          routingAccount: async () => "routes",
          wasRouted: async () => false,
          servedModels: async () => ({ served: [] }),
          ensureKey: async () => false,
          endKey: async () => {},
          poolAllowed: async (p) => await checkHarnessSessionPoolAllowed({ ...p, entry: existing }),
        },
        starting: false,
      }),
    ).rejects.toThrow(/no longer holds/i);

    // Removal 2: restore sign-in, remove antigravity from pool.allowedHarnesses.
    writeAccountPool({
      id: "rev-pool",
      name: "Rev Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
      harnessSignInRefs: [namedRef],
    });
    const harnessRemoved = await openHarnessAgentChat(
      { cfg: {}, sessionKey, readEntry: () => existing, byPerson: true },
      { initialize: vi.fn(async () => {}) },
    );
    expect(harnessRemoved.kind).toBe("refused");
    if (harnessRemoved.kind === "refused") {
      expect(harnessRemoved.message).toMatch(/does not allow Antigravity/i);
      expect(harnessRemoved.message).not.toContain("node-dev-id-1111");
    }
    await expect(
      routeHarnessSession({
        cfg: {},
        sessionKey,
        agent: "antigravity",
        machine: "dev-box",
        signInHome: "agy2-home",
        runtime,
        deps: {
          routingAccount: async () => "routes",
          wasRouted: async () => false,
          servedModels: async () => ({ served: [] }),
          ensureKey: async () => false,
          endKey: async () => {},
          poolAllowed: async (p) => await checkHarnessSessionPoolAllowed({ ...p, entry: existing }),
        },
        starting: false,
      }),
    ).rejects.toThrow(/does not allow Antigravity/i);
  });
});
