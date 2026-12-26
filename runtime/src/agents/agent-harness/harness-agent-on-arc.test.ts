import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isOptionalAddonPresent } from "../../../test/helpers/optional-addons.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { createSessionTarget, readSessionTarget } from "../../sessions/session-target.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { harnessSessionKeyAuthority } from "../harness-permissions/index.js";
import { writeAccountPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { isAuthorizedSessionAgent } from "../session-agent-authority.js";
import { openHarnessAgentChat } from "./open-chat.js";
import { eligibleHarnessesForEntry, resolveSessionStartTarget } from "./session-target-decision.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

const PREV_STATE_DIR = process.env.PLAYER_ONE_STATE_DIR;
const PREV_HOME = process.env.PLAYER_ONE_HOME;

let scratch = "";
let cfg: PlayerOneConfig = {};

function makeStore(profiles: AuthProfileStore["profiles"], agentUse?: AuthProfileStore["agentUse"]): AuthProfileStore {
  return {
    version: 1,
    profiles,
    usageStats: {},
    accountPlace: Object.fromEntries(Object.keys(profiles).map((id) => [id, "routable" as const])),
    ...(agentUse ? { agentUse } : {}),
  };
}

beforeEach(async () => {
  closeRoutingStore();
  closePlayerOneDb();
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "arc-harness-on-arc-"));
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();

  cfg = {
    acp: { enabled: true },
    session: { store: path.join(scratch, "state", "agents", "{agentId}", "sessions", "sessions.json") },
    agents: {
      list: [{ id: "coder-a" }],
    },
  };
  await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (PREV_STATE_DIR === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = PREV_STATE_DIR;
  }
  if (PREV_HOME === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = PREV_HOME;
  }
  if (scratch) {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

describe("Commit 7: harness agent running natively on Arc (harness=arc)", () => {
  it("resolves harness=arc for a harness agent, enforces pool allowedHarnesses, agent model allowlist, and usable accounts, and keeps Auto unchanged", async () => {
    const store = makeStore(
      {
        "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
      },
      { "anthropic:sub": { allowed: true, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    );
    saveAuthProfileStore(store);

    const project = createProject({ name: "Native Arc Proj" });
    writeAccountPool({
      id: "arc-pool",
      name: "Arc Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc", "claude"],
    });
    updateProject(project.id, { defaultPoolId: "arc-pool", allowedPools: ["arc-pool"] });

    // Auto (no explicit harness) stays on Claude Code unchanged.
    const auto = await resolveSessionStartTarget(
      {
        agentId: "coder-a",
        cfg,
        poolScope: { projectId: project.id },
        routingEntries: ["anthropic/claude-opus-4-6"],
        store,
      },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(auto.kind).toBe("target");
    if (auto.kind === "target") {
      expect(auto.target.harness).toBe("claude");
    }

    // Saved [harness=arc] resolves to kind: "native" on settled pool.
    const routedNative = await resolveSessionStartTarget(
      {
        agentId: "coder-a",
        cfg,
        poolScope: { projectId: project.id },
        routingEntries: ["anthropic/claude-opus-4-6[high,harness=arc]"],
        store,
      },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(routedNative).toMatchObject({
      kind: "native",
      agentId: "coder-a",
      harness: "arc",
      settledPool: { poolId: "arc-pool", source: "project" },
      entryModel: "anthropic/claude-opus-4-6",
      entryThinking: "high",
    });

    // eligibleHarnessesForEntry reports arc eligible.
    const eligible = eligibleHarnessesForEntry(
      { cfg, agentId: "coder-a", projectId: project.id, entry: "anthropic/claude-opus-4-6", store },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(eligible.harnesses.find((h) => h.harness === "arc")?.eligible).toBe(true);

    // Agent models allowlist still binds on harness=arc.
    await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), models: ["openai/gpt-5.4"] });
    const modelDenied = await resolveSessionStartTarget(
      {
        agentId: "coder-a",
        cfg,
        poolScope: { projectId: project.id },
        routingEntries: ["anthropic/claude-opus-4-6[harness=arc]"],
        store,
      },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(modelDenied).toMatchObject({ kind: "refused", code: "agent_model_not_allowed" });
    await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));

    // Account with "Use in Arc" turned off is refused for harness=arc.
    const arcUseOffStore: AuthProfileStore = {
      ...store,
      arcUse: { "anthropic:sub": { allowed: false, by: "operator", at: "2026-12-01T00:00:00.000Z" } },
    };
    const arcUseDenied = await resolveSessionStartTarget(
      {
        agentId: "coder-a",
        cfg,
        poolScope: { projectId: project.id },
        routingEntries: ["anthropic/claude-opus-4-6[harness=arc]"],
        store: arcUseOffStore,
      },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(arcUseDenied).toMatchObject({ kind: "refused", code: "pool_no_usable_account" });

    // Pool allowedHarnesses excluding "arc" refuses harness=arc.
    writeAccountPool({
      id: "arc-pool",
      name: "Arc Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["claude"],
    });
    const poolDenied = await resolveSessionStartTarget(
      { agentId: "coder-a", cfg, poolScope: { projectId: project.id }, requestedHarness: "arc", store },
      { familyHarnessesOf: () => ["claude"] },
    );
    expect(poolDenied).toMatchObject({ kind: "refused", code: "pool_harness_not_allowed" });
  });

  it("authorizes a harness agent's non-ACP key only when runtime-recorded native sessionTarget exists and agent_harness is readable", () => {
    const key = "agent:coder-a:chat:11111111-1111-4111-8111-111111111111";
    const nativeTarget = createSessionTarget({
      sessionKey: key,
      kind: "native",
      harness: "arc",
      recordedAt: 1,
    });
    expect(nativeTarget.ok).toBe(true);
    if (!nativeTarget.ok) {
      return;
    }

    // Without recorded native sessionTarget -> refused (existing security contract).
    expect(
      harnessSessionKeyAuthority({
        sessionKey: key,
        entry: { sessionId: "s-1", updatedAt: 1 },
        agentId: "coder-a",
        cfg,
      }),
    ).toBe("refused");

    // With recorded native sessionTarget -> allowed via isAuthorizedSessionAgent for registered agent.
    const nativeEntry: SessionEntry = { sessionId: "s-1", updatedAt: 1, sessionTarget: nativeTarget.target };
    expect(harnessSessionKeyAuthority({ sessionKey: key, entry: nativeEntry, agentId: "coder-a", cfg })).toBe(
      "not_a_harness_key",
    );
    expect(isAuthorizedSessionAgent({ cfg, sessionKey: key, entry: nativeEntry })).toBe(true);
    expect(isAuthorizedSessionAgent({ cfg: { agents: { list: [] } }, sessionKey: key, entry: nativeEntry })).toBe(
      false,
    );

    // Unreadable agent_harness table fails closed even with native sessionTarget.
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(harnessSessionKeyAuthority({ sessionKey: key, entry: nativeEntry, agentId: "coder-a", cfg })).toBe(
      "refused",
    );
  });

  it("opens a native Arc chat for a harness agent on a non-ACP key, enforces pool allowedHarnesses on resume, and refuses native on an ACP key", async () => {
    const store = makeStore({
      "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
    });
    saveAuthProfileStore(store);

    const project = createProject({ name: "Native Open Proj" });
    writeAccountPool({
      id: "arc-pool",
      name: "Arc Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc", "claude"],
    });
    updateProject(project.id, { defaultPoolId: "arc-pool", allowedPools: ["arc-pool"] });
    writeRoutingTable({
      rules: [
        {
          id: "rule-proj-arc",
          when: [{ provider: "project", value: project.id }],
          use: { models: ["anthropic/claude-opus-4-6[harness=arc]"] },
        },
      ],
    });

    const nativeKey = "agent:coder-a:chat:22222222-2222-4222-8222-222222222222";
    const acpKey = "agent:coder-a:acp:33333333-3333-4333-8333-333333333333";
    setSessionProjectId(nativeKey, project.id);
    setSessionProjectId(acpKey, project.id);

    const acpInitCalled: string[] = [];
    const opened = await openHarnessAgentChat(
      { cfg, sessionKey: nativeKey, readEntry: () => undefined, byPerson: true },
      {
        initialize: async (p) => {
          acpInitCalled.push(p.sessionKey);
        },
        store,
      },
    );
    expect(opened).toEqual({ kind: "opened" });
    expect(acpInitCalled).toHaveLength(0);

    const storePath = resolveStorePath(cfg.session?.store, { agentId: "coder-a" });
    const savedRow = SessionStore.get(storePath, nativeKey);
    const readTarget = readSessionTarget({ sessionKey: nativeKey, entry: savedRow });
    expect(readTarget).toMatchObject({
      status: "valid",
      target: { kind: "native", harness: "arc", sessionKey: nativeKey, agentId: "coder-a" },
    });
    expect(savedRow?.harnessChosenBy).toEqual({ by: "rule", ruleId: "rule-proj-arc" });

    // Resume on same native chat passes while "arc" is allowed, returning kind: "none" so native runner handles it.
    const resumed = await openHarnessAgentChat(
      { cfg, sessionKey: nativeKey, readEntry: () => savedRow, byPerson: true },
      { initialize: async () => {}, store },
    );
    expect(resumed).toEqual({ kind: "none" });

    // Remove "arc" from pool allowedHarnesses -> resume refused!
    writeAccountPool({
      id: "arc-pool",
      name: "Arc Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["claude"],
    });
    const revoked = await openHarnessAgentChat(
      { cfg, sessionKey: nativeKey, readEntry: () => savedRow, byPerson: true },
      { initialize: async () => {}, store },
    );
    expect(revoked.kind).toBe("refused");

    // Re-allow "arc": opening an :acp: key when rule picks harness=arc is refused plainly.
    writeAccountPool({
      id: "arc-pool",
      name: "Arc Pool",
      isDefault: false,
      strategy: { kind: "inherit" },
      accountOrder: ["anthropic:sub"],
      allowedHarnesses: ["arc", "claude"],
    });
    const acpRefused = await openHarnessAgentChat(
      { cfg, sessionKey: acpKey, readEntry: () => undefined, byPerson: true },
      { initialize: async () => {}, store },
    );
    expect(acpRefused.kind).toBe("refused");
  });

  it.skipIf(!isOptionalAddonPresent("anthropic-subscription"))(
    "refuses Arc starts, eligibility, native session authority, and resume for a read-only harness agent while keeping folder-reach agents allowed",
    async () => {
      const store = makeStore({
        "anthropic:sub": { type: "oauth", provider: "anthropic", access: "tok", expires: Date.now() + 3600_000 },
      });
      saveAuthProfileStore(store);

      const project = createProject({ name: "Read-Only Arc Check" });
      writeAccountPool({
        id: "arc-pool",
        name: "Arc Pool",
        isDefault: false,
        strategy: { kind: "inherit" },
        accountOrder: ["anthropic:sub"],
        allowedHarnesses: ["arc", "claude"],
      });
      updateProject(project.id, { defaultPoolId: "arc-pool", allowedPools: ["arc-pool"] });
      writeRoutingTable({
        rules: [
          {
            id: "rule-proj-arc",
            when: [{ provider: "project", value: project.id }],
            use: { models: ["anthropic/claude-opus-4-6[harness=arc]"] },
          },
        ],
      });

      // Default (folder) harness agent starts and runs on Arc as before.
      const folderStart = await resolveSessionStartTarget(
        { agentId: "coder-a", cfg, poolScope: { projectId: project.id }, requestedHarness: "arc", store },
        { familyHarnessesOf: () => ["claude"] },
      );
      expect(folderStart.kind).toBe("native");

      const nativeKey = "agent:coder-a:chat:44444444-4444-4444-8444-444444444444";
      setSessionProjectId(nativeKey, project.id);
      const openedWhileFolder = await openHarnessAgentChat(
        { cfg, sessionKey: nativeKey, readEntry: () => undefined, byPerson: true, requestedHarness: "arc" },
        { initialize: async () => {}, store },
      );
      expect(openedWhileFolder).toEqual({ kind: "opened" });
      const storePath = resolveStorePath(cfg.session?.store, { agentId: "coder-a" });
      const savedRow = SessionStore.get(storePath, nativeKey);

      // Switch the agent to read-only (mayChange: "nothing").
      await setAgentHarness({ ...defaultAgentHarnessRow("coder-a", "claude"), readOnly: true });

      // Explicit runOn: "arc" is refused with the coding app and setting to choose instead.
      const explicitDenied = await resolveSessionStartTarget(
        { agentId: "coder-a", cfg, poolScope: { projectId: project.id }, requestedHarness: "arc", store },
        { familyHarnessesOf: () => ["claude"] },
      );
      expect(explicitDenied).toMatchObject({ kind: "refused", code: "harness_read_only_unsupported" });
      if (explicitDenied.kind === "refused") {
        expect(explicitDenied.error).toContain("coder-a");
        expect(explicitDenied.error).toContain("change nothing");
        expect(explicitDenied.error).toContain("Claude Code");
        expect(explicitDenied.error).toContain("What it may change");
        expect(explicitDenied.error).toContain("Its folder");
      }

      // Routing rule with only [harness=arc] is refused; a fallback coding-harness entry is chosen instead.
      const routedOnlyArc = await resolveSessionStartTarget(
        {
          agentId: "coder-a",
          cfg,
          poolScope: { projectId: project.id },
          routingEntries: ["anthropic/claude-opus-4-6[harness=arc]"],
          store,
        },
        { familyHarnessesOf: () => ["claude"] },
      );
      expect(routedOnlyArc).toMatchObject({ kind: "refused", code: "harness_read_only_unsupported" });

      const routedFallback = await resolveSessionStartTarget(
        {
          agentId: "coder-a",
          cfg,
          poolScope: { projectId: project.id },
          routingEntries: ["anthropic/claude-opus-4-6[harness=arc]", "anthropic/claude-opus-4-6[harness=claude]"],
          store,
        },
        { familyHarnessesOf: () => ["claude"] },
      );
      expect(routedFallback.kind).toBe("target");
      if (routedFallback.kind === "target") {
        expect(routedFallback.target.harness).toBe("claude");
      }

      // An Arc entry that names an account ends the start: the fallback could run on another account.
      const accountOnArc = "anthropic/claude-opus-4-6@anthropic:sub[harness=arc]";
      const routedNamedAccount = await resolveSessionStartTarget(
        {
          agentId: "coder-a",
          cfg,
          poolScope: { projectId: project.id },
          routingEntries: [accountOnArc, "anthropic/claude-opus-4-6[harness=claude]"],
          store,
        },
        { familyHarnessesOf: () => ["claude"] },
      );
      expect(routedNamedAccount).toMatchObject({ kind: "refused", code: "harness_read_only_unsupported" });
      if (routedNamedAccount.kind === "refused") {
        expect(routedNamedAccount.error).toContain("change nothing");
        expect(routedNamedAccount.error).toContain("no later entry was tried");
        expect(routedNamedAccount.error).not.toContain("anthropic:sub");
        expect(routedNamedAccount.diagnostics).toHaveLength(1);
      }

      // Run on eligibility marks Arc ineligible with the same code and message.
      const eligible = eligibleHarnessesForEntry(
        { cfg, agentId: "coder-a", projectId: project.id, entry: "anthropic/claude-opus-4-6", store },
        { familyHarnessesOf: () => ["claude"] },
      );
      const arcOption = eligible.harnesses.find((h) => h.harness === "arc");
      expect(arcOption).toMatchObject({ eligible: false, code: "harness_read_only_unsupported" });
      expect(arcOption?.reason).toContain("Claude Code");
      expect(arcOption?.reason).toContain("Its folder");

      // Opening a new Arc chat via openHarnessAgentChat is refused for both explicit runOn and a [harness=arc] rule.
      const freshKey = "agent:coder-a:chat:55555555-5555-4555-8555-555555555555";
      setSessionProjectId(freshKey, project.id);
      for (const req of [{ requestedHarness: "arc" as const }, {}]) {
        const refusedOpen = await openHarnessAgentChat(
          { cfg, sessionKey: freshKey, readEntry: () => undefined, byPerson: true, ...req },
          { initialize: async () => {}, store },
        );
        expect(refusedOpen.kind).toBe("refused");
        if (refusedOpen.kind === "refused") {
          expect(refusedOpen.message).toContain("change nothing");
          expect(refusedOpen.message).toContain("Claude Code");
          expect(refusedOpen.message).toContain("Its folder");
        }
      }

      // Resuming an existing native Arc chat after the agent becomes read-only is refused too.
      const refusedResume = await openHarnessAgentChat(
        { cfg, sessionKey: nativeKey, readEntry: () => savedRow, byPerson: true },
        { initialize: async () => {}, store },
      );
      expect(refusedResume.kind).toBe("refused");
      if (refusedResume.kind === "refused") {
        expect(refusedResume.message).toContain("change nothing");
        expect(refusedResume.message).toContain("Claude Code");
        expect(refusedResume.message).toContain("Open a new chat.");
      }

      // Native session authority refuses the native target row while read-only, and allows it once back on folder.
      expect(harnessSessionKeyAuthority({ sessionKey: nativeKey, entry: savedRow, agentId: "coder-a", cfg })).toBe(
        "refused",
      );
      expect(isAuthorizedSessionAgent({ cfg, sessionKey: nativeKey, entry: savedRow })).toBe(false);

      await setAgentHarness(defaultAgentHarnessRow("coder-a", "claude"));
      expect(harnessSessionKeyAuthority({ sessionKey: nativeKey, entry: savedRow, agentId: "coder-a", cfg })).toBe(
        "not_a_harness_key",
      );
      expect(isAuthorizedSessionAgent({ cfg, sessionKey: nativeKey, entry: savedRow })).toBe(true);
    },
  );
});
