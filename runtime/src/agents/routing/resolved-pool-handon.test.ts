/**
 * Resolved-pool hand-on, provenance forwarding, fail-closed lookup, and
 * external-boundary isolation tests.
 *
 * Verifies that:
 * 1. Every case in the unified pool rule table (ordinary chats and endpoint
 *    harnesses) is idempotent when its resolved `{ poolId, source }` is handed
 *    to downstream callers (`resolveActivePoolForContext`, `resolveRoute`,
 *    `resolveNeedPickOnAccount`, `resolveModelForJob`, `jobAccount`,
 *    `createHelperModelChooser`, `autoProvidersInRoutingOrder`,
 *    `resolveRunModelFallbacksOverride`, and `resolveEffectiveHarnessPool`),
 *    preserving `ResolvedRoute.poolSource`.
 * 2. A resolved pool fails closed when missing, unreadable, or behind an
 *    unavailable fenced store.
 * 3. A bare `poolId` without `resolvedPool` or operator provenance gets no
 *    extra trust and is still judged under Rule 2.
 * 4. External input (`sanitizeContext`) cannot supply `poolId`, `resolvedPool`,
 *    or session pool provenance fields.
 * 5. Row-reading reply and cron helpers (`resolveDefaultModel`,
 *    `cronRoutingContext`) honour operator-picked and operator-covered child
 *    pools outside the project's allowed list.
 * 6. `askAutoModel` does not leak an ignored `sessionEntry.poolId` on unseeded
 *    Default Pool routes and honours a resolved operator-picked pool outside
 *    the project's allowed list.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";
import { resolveDefaultModel } from "../../auto-reply/reply/directive-handling.defaults.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { cronRoutingContext } from "../../cron/isolated-agent/model-selection.js";
import { resolveEffectiveHarnessPool } from "../../gateway/harness-pool/effective-pool.js";
import { writeHarnessPoolRecord } from "../../gateway/harness-pool/list-store.js";
import { sanitizeContext } from "../../gateway/server-methods/routing.js";
import { applySessionsPatchToStore } from "../../gateway/sessions-patch.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID, createProject, setSessionProjectId, updateProject } from "../../projects/store.js";
import { reconcileSessionModelPinDetailed } from "../../sessions/reconcile-model-pin.js";
import { resolveRunModelFallbacksOverride } from "../agent-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import { askAutoBeforeTurn } from "../auto-model/ask.js";
import { jobAccount, resolveModelForJob } from "../model-selection.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { type ActivePoolSource, UNREADABLE_ACTIVE_POOL_ID, resolveActivePoolForContext } from "./active-pool.js";
import { createHelperModelChooser } from "./helper-model.runtime.js";
import { DEFAULT_ACCOUNT_POOL_ID, DEFAULT_ACCOUNT_POOL_NAME, writeAccountPool, writeAgentPool } from "./pools-store.js";
import {
  type ResolvedRoute,
  autoProvidersInRoutingOrder,
  flushRouterCaches,
  resolveNeedPickOnAccount,
  resolveRoute,
} from "./router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

useFixtureCatalogue();

type PoolSetup = {
  poolId: string;
  provider: string;
  profileId: string;
  model: string;
};

const POOLS: Record<string, PoolSetup> = {
  default: {
    poolId: DEFAULT_ACCOUNT_POOL_ID,
    provider: "fx-default",
    profileId: "fx-default:acct",
    model: "alpha",
  },
  "pool-allowed": {
    poolId: "pool-allowed",
    provider: "fx-allowed",
    profileId: "fx-allowed:acct",
    model: "alpha",
  },
  "pool-outside": {
    poolId: "pool-outside",
    provider: "player-one-fixture-plan",
    profileId: "player-one-fixture-plan:acct",
    model: "plan-default",
  },
  "pool-agent": {
    poolId: "pool-agent",
    provider: "fx-agent",
    profileId: "fx-agent:acct",
    model: "alpha",
  },
  "pool-first": {
    poolId: "pool-first",
    provider: "fx-first",
    profileId: "fx-first:acct",
    model: "alpha",
  },
  "pool-harness": {
    poolId: "pool-harness",
    provider: "fx-harness",
    profileId: "fx-harness:acct",
    model: "alpha",
  },
};

function makeFixtureCfg(): PlayerOneConfig {
  const providers: Record<string, unknown> = {};
  for (const setup of Object.values(POOLS)) {
    providers[setup.provider] = {
      baseUrl: "http://127.0.0.1:1/v1",
      api: "openai-completions",
      models: [
        {
          id: setup.model,
          name: `${setup.provider} alpha`,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
        {
          id: "fast",
          name: `${setup.provider} fast`,
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4096,
        },
      ],
    };
  }
  return { models: { providers } } as unknown as PlayerOneConfig;
}

describe("resolved-pool hand-on and provenance", () => {
  let root = "";
  let prevStateDir: string | undefined;
  let prevAgentDir: string | undefined;
  let cfg: PlayerOneConfig;

  let projListAndDefault = "";
  let projDefaultOnly = "";
  let projListNoDefault = "";
  let projUnfenced = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "p1-resolved-pool-"));
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;
    process.env.PLAYER_ONE_STATE_DIR = root;
    process.env.PLAYER_ONE_AGENT_DIR = path.join(root, "agent");
    fs.mkdirSync(process.env.PLAYER_ONE_AGENT_DIR, { recursive: true });

    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    setPlayerOneDbPathForTests(path.join(root, "1p.db"));
    flushRouterCaches();

    cfg = makeFixtureCfg();

    // Seed providers, profiles, pools, routing table, harness fallback, and projects.
    const profiles: Record<string, { type: "api_key"; provider: string; key: string }> = {};
    for (const setup of Object.values(POOLS)) {
      upsertProvider({ id: setup.provider, type: "openai-compatible", enabled: true, discovery: false }, "operator");
      profiles[setup.profileId] = { type: "api_key", provider: setup.provider, key: `key-${setup.poolId}` };
    }
    // Also add one codex account to each pool so harness resolution succeeds cleanly.
    upsertProvider({ id: "openai-codex", type: "openai-codex", enabled: true, discovery: false }, "operator");
    for (const setup of Object.values(POOLS)) {
      const codexProfile = `openai-codex:${setup.poolId}`;
      profiles[codexProfile] = { type: "api_key", provider: "openai-codex", key: `codex-${setup.poolId}` };
      writeAccountPool({
        id: setup.poolId,
        name: setup.poolId === DEFAULT_ACCOUNT_POOL_ID ? DEFAULT_ACCOUNT_POOL_NAME : setup.poolId,
        isDefault: setup.poolId === DEFAULT_ACCOUNT_POOL_ID,
        accountOrder: [setup.profileId, codexProfile],
        strategy: { kind: "inherit" },
      });
    }
    saveAuthProfileStore({ version: 1, profiles }, process.env.PLAYER_ONE_AGENT_DIR);
    clearRuntimeAuthProfileStoreSnapshots();

    writeRoutingTable({
      providerOrder: Object.values(POOLS).map((p) => p.provider),
      default: { models: Object.values(POOLS).map((p) => `${p.provider}/${p.model}`) },
      rules: [],
    });

    // Harness fallback binding (Rule 5 for codex).
    writeHarnessPoolRecord("codex", { poolId: "pool-harness", accounts: [] });

    // Agent pool bindings.
    writeAgentPool("agent-in-allowed", "pool-allowed");
    writeAgentPool("agent-in-agent-pool", "pool-agent");
    writeAgentPool("agent-outside", "pool-outside");

    // Projects covering every policy shape.
    projListAndDefault = createProject({ name: "List And Default" }).id;
    updateProject(projListAndDefault, {
      defaultPoolId: "pool-allowed",
      allowedPools: ["pool-allowed", "pool-agent"],
    });

    projDefaultOnly = createProject({ name: "Default Only" }).id;
    updateProject(projDefaultOnly, { defaultPoolId: "pool-allowed", allowedPools: [] });

    projListNoDefault = createProject({ name: "List No Default" }).id;
    updateProject(projListNoDefault, { allowedPools: ["pool-first", "pool-allowed"] });

    projUnfenced = createProject({ name: "Unfenced Project" }).id;

    flushRouterCaches();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    flushRouterCaches();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevAgentDir === undefined) {
      delete process.env.PLAYER_ONE_AGENT_DIR;
    } else {
      process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
    }
    if (root) {
      fs.rmSync(root, { recursive: true, force: true });
      root = "";
    }
  });

  it("is idempotent across every case-table row for ordinary chats and harness sessions through all downstream callers", () => {
    type CaseRow = {
      label: string;
      input: {
        sessionPoolId?: string;
        sessionPoolAssignedBy?: "operator" | "inherited" | "agent";
        sessionPoolInheritedFromOperator?: true;
        agentId?: string;
        projectId: string;
      };
      expectedChatPoolId: string;
      expectedChatSource: ActivePoolSource;
      expectedHarnessPoolId: string;
      expectedHarnessSource: "session" | "agent" | "project" | "harness";
      expectedHarnessActiveSource: ActivePoolSource;
    };

    const rows: CaseRow[] = [
      {
        label: "operator-picked inside allowed pools",
        input: {
          sessionPoolId: "pool-agent",
          sessionPoolAssignedBy: "operator",
          agentId: "main",
          projectId: projListAndDefault,
        },
        expectedChatPoolId: "pool-agent",
        expectedChatSource: "session_explicit",
        expectedHarnessPoolId: "pool-agent",
        expectedHarnessSource: "session",
        expectedHarnessActiveSource: "session_explicit",
      },
      {
        label: "operator-picked outside allowed pools",
        input: {
          sessionPoolId: "pool-outside",
          sessionPoolAssignedBy: "operator",
          agentId: "main",
          projectId: projListAndDefault,
        },
        expectedChatPoolId: "pool-outside",
        expectedChatSource: "session_explicit",
        expectedHarnessPoolId: "pool-outside",
        expectedHarnessSource: "session",
        expectedHarnessActiveSource: "session_explicit",
      },
      {
        label: "operator-covered child outside allowed pools",
        input: {
          sessionPoolId: "pool-outside",
          sessionPoolAssignedBy: "inherited",
          sessionPoolInheritedFromOperator: true,
          agentId: "main",
          projectId: projListAndDefault,
        },
        expectedChatPoolId: "pool-outside",
        expectedChatSource: "session_inherited",
        expectedHarnessPoolId: "pool-outside",
        expectedHarnessSource: "session",
        expectedHarnessActiveSource: "session_inherited",
      },
      {
        label: "inherited inside allowed pools",
        input: {
          sessionPoolId: "pool-agent",
          sessionPoolAssignedBy: "inherited",
          agentId: "main",
          projectId: projListAndDefault,
        },
        expectedChatPoolId: "pool-agent",
        expectedChatSource: "session_inherited",
        expectedHarnessPoolId: "pool-agent",
        expectedHarnessSource: "session",
        expectedHarnessActiveSource: "session_inherited",
      },
      {
        label: "inherited outside allowed pools falls to project",
        input: {
          sessionPoolId: "pool-outside",
          sessionPoolAssignedBy: "inherited",
          agentId: "main",
          projectId: projListAndDefault,
        },
        expectedChatPoolId: "pool-allowed",
        expectedChatSource: "project",
        expectedHarnessPoolId: "pool-allowed",
        expectedHarnessSource: "project",
        expectedHarnessActiveSource: "project",
      },
      {
        label: "agent pool inside allowed pools",
        input: { agentId: "agent-in-agent-pool", projectId: projListAndDefault },
        expectedChatPoolId: "pool-agent",
        expectedChatSource: "agent",
        expectedHarnessPoolId: "pool-agent",
        expectedHarnessSource: "agent",
        expectedHarnessActiveSource: "agent",
      },
      {
        label: "agent pool outside allowed pools falls to project",
        input: { agentId: "agent-outside", projectId: projListAndDefault },
        expectedChatPoolId: "pool-allowed",
        expectedChatSource: "project",
        expectedHarnessPoolId: "pool-allowed",
        expectedHarnessSource: "project",
        expectedHarnessActiveSource: "project",
      },
      {
        label: "agent pool in project with no pool settings",
        input: { agentId: "agent-in-agent-pool", projectId: projUnfenced },
        expectedChatPoolId: "pool-agent",
        expectedChatSource: "agent",
        expectedHarnessPoolId: "pool-agent",
        expectedHarnessSource: "agent",
        expectedHarnessActiveSource: "agent",
      },
      {
        label: "project with default and no allowed list",
        input: { agentId: "main", projectId: projDefaultOnly },
        expectedChatPoolId: "pool-allowed",
        expectedChatSource: "project",
        expectedHarnessPoolId: "pool-allowed",
        expectedHarnessSource: "project",
        expectedHarnessActiveSource: "project",
      },
      {
        label: "project with allowed list and no default uses first entry",
        input: { agentId: "main", projectId: projListNoDefault },
        expectedChatPoolId: "pool-first",
        expectedChatSource: "project",
        expectedHarnessPoolId: "pool-first",
        expectedHarnessSource: "project",
        expectedHarnessActiveSource: "project",
      },
      {
        label: "project with no pool settings and no agent pool uses Rule 5 fallback",
        input: { agentId: "main", projectId: projUnfenced },
        expectedChatPoolId: DEFAULT_ACCOUNT_POOL_ID,
        expectedChatSource: "default",
        expectedHarnessPoolId: "pool-harness",
        expectedHarnessSource: "harness",
        expectedHarnessActiveSource: "default",
      },
    ];

    const store = ensureAuthProfileStore(process.env.PLAYER_ONE_AGENT_DIR, { allowKeychainPrompt: false });

    for (const row of rows) {
      // 1) Ordinary chat resolution.
      const chatResolved = resolveActivePoolForContext(row.input);
      expect(chatResolved.poolId, `chat poolId: ${row.label}`).toBe(row.expectedChatPoolId);
      expect(chatResolved.source, `chat source: ${row.label}`).toBe(row.expectedChatSource);

      const chatRef = { poolId: chatResolved.poolId, source: chatResolved.source };
      const expectedChatProvider = POOLS[row.expectedChatPoolId].provider;

      // Re-pass resolvedPool into resolveActivePoolForContext.
      const reChat = resolveActivePoolForContext({
        resolvedPool: chatRef,
        agentId: row.input.agentId,
        projectId: row.input.projectId,
      } as Parameters<typeof resolveActivePoolForContext>[0]);
      expect(reChat.poolId, `re-resolved chat poolId: ${row.label}`).toBe(row.expectedChatPoolId);
      expect(reChat.source, `re-resolved chat source: ${row.label}`).toBe(row.expectedChatSource);

      // Re-pass into resolveRoute (preserves both poolId and poolSource).
      const route = resolveRoute({
        cfg,
        context: {
          resolvedPool: chatRef,
          agentId: row.input.agentId,
          projectId: row.input.projectId,
        } as Parameters<typeof resolveRoute>[0]["context"],
      });
      expect(route.poolId, `route poolId: ${row.label}`).toBe(row.expectedChatPoolId);
      expect(route.poolSource, `route poolSource: ${row.label}`).toBe(row.expectedChatSource);
      expect(route.primary?.provider, `route primary provider: ${row.label}`).toBe(expectedChatProvider);

      // Re-pass into resolveNeedPickOnAccount (need pick on the session's account).
      const expectedChatModel = POOLS[row.expectedChatPoolId].model;
      const needPick = resolveNeedPickOnAccount({
        cfg,
        need: "fast",
        account: { provider: expectedChatProvider, model: expectedChatModel },
        attended: true,
        resolvedPool: chatRef,
        agentId: row.input.agentId,
        projectId: row.input.projectId,
      } as Parameters<typeof resolveNeedPickOnAccount>[0]);
      expect(needPick.refs[0]?.provider, `needPick provider: ${row.label}`).toBe(expectedChatProvider);

      // Re-pass into resolveModelForJob (job by need).
      const job = resolveModelForJob({
        cfg,
        need: "fast",
        account: { provider: expectedChatProvider, model: expectedChatModel },
        attended: true,
        resolvedPool: chatRef,
        agentId: row.input.agentId,
        projectId: row.input.projectId,
      } as Parameters<typeof resolveModelForJob>[0]);
      expect(job?.ref?.provider, `job provider: ${row.label}`).toBe(expectedChatProvider);

      // Re-pass into jobAccount (titler & helper base account).
      const account = jobAccount({
        cfg,
        agentId: row.input.agentId,
        projectId: row.input.projectId,
        resolvedPool: chatRef,
      } as Parameters<typeof jobAccount>[0]);
      expect(account?.account.provider, `jobAccount provider: ${row.label}`).toBe(expectedChatProvider);

      // Re-pass into createHelperModelChooser (helper path).
      const helperChoice = createHelperModelChooser(
        {
          agentId: row.input.agentId ?? "main",
          projectId: row.input.projectId,
          config: cfg,
          resolvedPool: chatRef,
        } as Parameters<typeof createHelperModelChooser>[0],
        { scope: "search-ranking", label: "search ranking", judgement: false },
      ).choose();
      expect(helperChoice?.provider, `helper provider: ${row.label}`).toBe(expectedChatProvider);

      // Re-pass into autoProvidersInRoutingOrder (Auto's provider order).
      const auto = autoProvidersInRoutingOrder(cfg, {
        resolvedPool: chatRef,
        agentId: row.input.agentId,
        projectId: row.input.projectId,
      } as Parameters<typeof autoProvidersInRoutingOrder>[1]);
      expect(auto.pool?.id, `auto pool: ${row.label}`).toBe(row.expectedChatPoolId);
      expect(auto.providers, `auto providers: ${row.label}`).toEqual([expectedChatProvider]);

      // Re-pass into resolveRunModelFallbacksOverride (fallback chain).
      const fallbacks = resolveRunModelFallbacksOverride({
        cfg,
        agentId: row.input.agentId,
        sessionKey: `agent:${row.input.agentId ?? "main"}:web:1`,
        resolvedPool: chatRef,
      } as Parameters<typeof resolveRunModelFallbacksOverride>[0]);
      expect(fallbacks, `fallbacks: ${row.label}`).toBeDefined();

      // 2) Harness session resolution.
      const harnessResolved = resolveEffectiveHarnessPool({
        harness: "codex",
        scope: row.input,
        store,
        cfg,
      });
      expect(harnessResolved.unreadable, `harness readable: ${row.label}`).toBe(false);
      if (!harnessResolved.unreadable && harnessResolved.source !== "legacy") {
        expect(harnessResolved.poolId, `harness poolId: ${row.label}`).toBe(row.expectedHarnessPoolId);
        expect(harnessResolved.source, `harness source: ${row.label}`).toBe(row.expectedHarnessSource);

        // When Rules 1-4 select a pool for a harness session, passing it through
        // resolveRoute / Auto / jobAccount with its ActivePoolSource stays idempotent.
        if (harnessResolved.source !== "harness") {
          const harnessSourceRef: ActivePoolSource =
            harnessResolved.source === "session"
              ? row.input.sessionPoolAssignedBy === "inherited"
                ? "session_inherited"
                : "session_explicit"
              : harnessResolved.source;
          const harnessRef = { poolId: harnessResolved.poolId, source: harnessSourceRef };
          const expectedHarnessProvider = POOLS[row.expectedHarnessPoolId].provider;

          const harnessRoute = resolveRoute({
            cfg,
            context: {
              resolvedPool: harnessRef,
              agentId: row.input.agentId,
              projectId: row.input.projectId,
            },
          });
          expect(harnessRoute.poolId, `harness route poolId: ${row.label}`).toBe(row.expectedHarnessPoolId);
          expect(harnessRoute.poolSource, `harness route poolSource: ${row.label}`).toBe(
            row.expectedHarnessActiveSource,
          );
          expect(harnessRoute.primary?.provider, `harness route provider: ${row.label}`).toBe(expectedHarnessProvider);

          const harnessAuto = autoProvidersInRoutingOrder(cfg, {
            resolvedPool: harnessRef,
            agentId: row.input.agentId,
            projectId: row.input.projectId,
          });
          expect(harnessAuto.pool?.id, `harness auto pool: ${row.label}`).toBe(row.expectedHarnessPoolId);
          expect(harnessAuto.providers, `harness auto providers: ${row.label}`).toEqual([expectedHarnessProvider]);

          const harnessJobAccount = jobAccount({
            cfg,
            agentId: row.input.agentId,
            projectId: row.input.projectId,
            resolvedPool: harnessRef,
          });
          expect(harnessJobAccount?.account.provider, `harness jobAccount: ${row.label}`).toBe(expectedHarnessProvider);
        }
      }
    }
  });

  it("fails closed when resolvedPool is missing, unreadable, or behind an unavailable fenced store", () => {
    const missing = resolveActivePoolForContext({
      resolvedPool: { poolId: "pool-missing", source: "project" },
      projectId: projListAndDefault,
    } as Parameters<typeof resolveActivePoolForContext>[0]);
    expect(missing.poolId).toBe("pool-missing");
    expect(missing.source).toBe("project");
    expect(missing.exists).toBe(false);
    expect(missing.pool?.accountOrder).toEqual([]);

    const missingRoute = resolveRoute({
      cfg,
      context: {
        resolvedPool: { poolId: "pool-missing", source: "project" },
        projectId: projListAndDefault,
      } as Parameters<typeof resolveRoute>[0]["context"],
    });
    expect(missingRoute.source).toBe("none");
    expect(missingRoute.poolId).toBe("pool-missing");
    expect(missingRoute.poolSource).toBe("project");
    expect(missingRoute.poolExists).toBe(false);

    const missingAuto = autoProvidersInRoutingOrder(cfg, {
      resolvedPool: { poolId: "pool-missing", source: "project" },
      projectId: projListAndDefault,
    } as Parameters<typeof autoProvidersInRoutingOrder>[1]);
    expect(missingAuto.providers).toEqual([]);

    const missingNeed = resolveNeedPickOnAccount({
      cfg,
      need: "fast",
      account: { provider: "fx-allowed", model: "alpha" },
      attended: true,
      resolvedPool: { poolId: "pool-missing", source: "project" },
      projectId: projListAndDefault,
    } as Parameters<typeof resolveNeedPickOnAccount>[0]);
    expect(missingNeed.refs).toEqual([]);

    const unreadable = resolveActivePoolForContext(
      {
        resolvedPool: { poolId: "pool-outside", source: "session_explicit" },
        projectId: projListAndDefault,
      } as Parameters<typeof resolveActivePoolForContext>[0],
      {
        readPool: () => {
          throw new Error("sqlite busy");
        },
      },
    );
    expect(unreadable.poolId).toBe(UNREADABLE_ACTIVE_POOL_ID);
    expect(unreadable.source).toBe("session_explicit");
    expect(unreadable.exists).toBe(false);
    expect(unreadable.pool?.accountOrder).toEqual([]);

    const unavailableFenced = resolveActivePoolForContext(
      {
        resolvedPool: { poolId: DEFAULT_ACCOUNT_POOL_ID, source: "default" },
        projectId: projUnfenced,
      } as Parameters<typeof resolveActivePoolForContext>[0],
      {
        readPool: () => undefined,
        isRoutingStoreAvailable: () => false,
        isPoolFenceSeen: () => true,
      },
    );
    expect(unavailableFenced.storeUnavailableFenced).toBe(true);
    expect(unavailableFenced.pool?.accountOrder).toEqual([]);
  });

  it("still judges a bare poolId without resolvedPool or operator provenance under Rule 2", () => {
    const bareRoute = resolveRoute({
      cfg,
      context: { poolId: "pool-outside", agentId: "main", projectId: projListAndDefault },
    });
    expect(bareRoute.poolId).toBe("pool-allowed");
    expect(bareRoute.poolSource).toBe("project");

    const bareAuto = autoProvidersInRoutingOrder(cfg, {
      poolId: "pool-outside",
      agentId: "main",
      projectId: projListAndDefault,
    });
    expect(bareAuto.pool?.id).toBe("pool-allowed");

    // Harness resolver always judges against the project's allowed pools regardless of extra scope fields.
    const store = ensureAuthProfileStore(process.env.PLAYER_ONE_AGENT_DIR, { allowKeychainPrompt: false });
    const harnessJudged = resolveEffectiveHarnessPool({
      harness: "codex",
      scope: {
        sessionPoolId: "pool-outside",
        sessionPoolAssignedBy: "inherited",
        resolvedPool: { poolId: "pool-outside", source: "session_explicit" },
        agentId: "main",
        projectId: projListAndDefault,
      } as Parameters<typeof resolveEffectiveHarnessPool>[0]["scope"],
      store,
      cfg,
    });
    expect(harnessJudged.unreadable).toBe(false);
    if (!harnessJudged.unreadable && harnessJudged.source !== "legacy") {
      expect(harnessJudged.poolId).toBe("pool-allowed");
      expect(harnessJudged.source).toBe("project");
    }
  });

  it("keeps a side job on the operator's pick in a project with no pool settings only when the pool goes on as resolved", () => {
    // What the slug and spoken-summary jobs do: resolve the chat's pool with its provenance, then hand it on.
    const resolved = resolveActivePoolForContext({
      sessionPoolId: "pool-outside",
      sessionPoolAssignedBy: "operator",
      agentId: "main",
      projectId: projUnfenced,
    });
    expect(resolved).toMatchObject({ poolId: "pool-outside", source: "session_explicit" });

    const handedOn = resolveModelForJob({
      cfg,
      agentId: "main",
      need: "cheap",
      resolvedPool: { poolId: resolved.poolId, source: resolved.source },
      poolId: resolved.poolId,
      projectId: projUnfenced,
    });
    expect(handedOn?.ref?.provider).toBe(POOLS["pool-outside"].provider);

    // A bare pool is judged again under Rule 2, where Default Pool alone is allowed: the operator's pick is lost.
    const bare = resolveModelForJob({
      cfg,
      agentId: "main",
      need: "cheap",
      poolId: resolved.poolId,
      projectId: projUnfenced,
    });
    expect(bare?.ref?.provider).not.toBe(POOLS["pool-outside"].provider);
  });

  it("drops poolId, resolvedPool, and session pool provenance in sanitizeContext", () => {
    const sanitized = sanitizeContext({
      agentId: "main",
      projectId: projListAndDefault,
      poolId: "pool-outside",
      resolvedPool: { poolId: "pool-outside", source: "session_explicit" },
      sessionPoolAssignedBy: "operator",
      sessionPoolInheritedFromOperator: true,
    }) as Record<string, unknown>;
    expect(sanitized.agentId).toBe("main");
    expect(sanitized.projectId).toBe(projListAndDefault);
    expect(sanitized.poolId).toBeUndefined();
    expect(sanitized.resolvedPool).toBeUndefined();
    expect(sanitized.sessionPoolAssignedBy).toBeUndefined();
    expect(sanitized.sessionPoolInheritedFromOperator).toBeUndefined();
  });

  it("honours operator-picked and operator-covered child pools in resolveDefaultModel and cronRoutingContext", () => {
    const sessionKey = "agent:main:telegram:dm:1";
    setSessionProjectId(sessionKey, projListAndDefault);

    // Reply path: operator-picked pool outside project's allowed pools.
    const replyOp = resolveDefaultModel({
      cfg,
      agentId: "main",
      sessionKey,
      poolId: "pool-outside",
      sessionPoolAssignedBy: "operator",
    } as Parameters<typeof resolveDefaultModel>[0]);
    expect(replyOp.route.poolId).toBe("pool-outside");
    expect(replyOp.route.poolSource).toBe("session_explicit");

    // Reply path: operator-covered child pool outside project's allowed pools.
    const replyChild = resolveDefaultModel({
      cfg,
      agentId: "main",
      sessionKey,
      poolId: "pool-outside",
      sessionPoolAssignedBy: "inherited",
      sessionPoolInheritedFromOperator: true,
    } as Parameters<typeof resolveDefaultModel>[0]);
    expect(replyChild.route.poolId).toBe("pool-outside");
    expect(replyChild.route.poolSource).toBe("session_inherited");

    // Cron path: operator-picked pool outside project's allowed pools.
    const cronOpCtx = cronRoutingContext({
      agentId: "main",
      sessionKey,
      fromScheduler: true,
      poolId: "pool-outside",
      sessionPoolAssignedBy: "operator",
      projectId: projListAndDefault,
    } as Parameters<typeof cronRoutingContext>[0]);
    const cronOpRoute = resolveRoute({ cfg, context: cronOpCtx });
    expect(cronOpRoute.poolId).toBe("pool-outside");
    expect(cronOpRoute.poolSource).toBe("session_explicit");

    // Cron path: operator-covered child pool outside project's allowed pools.
    const cronChildCtx = cronRoutingContext({
      agentId: "main",
      sessionKey,
      fromScheduler: true,
      poolId: "pool-outside",
      sessionPoolAssignedBy: "inherited",
      sessionPoolInheritedFromOperator: true,
      projectId: projListAndDefault,
    } as Parameters<typeof cronRoutingContext>[0]);
    const cronChildRoute = resolveRoute({ cfg, context: cronChildCtx });
    expect(cronChildRoute.poolId).toBe("pool-outside");
    expect(cronChildRoute.poolSource).toBe("session_inherited");
  });

  it("keeps askAutoModel on the resolved pool without leaking an ignored sessionEntry.poolId or re-judging Rule 1", async () => {
    // 1) Operator-picked pool outside project's list: project's own pool has NO chat accounts,
    //    while operator-picked pool-outside DOES have routable chat accounts.
    writeAccountPool({
      id: "pool-allowed",
      name: "pool-allowed",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    const opEntry: SessionEntry = {
      sessionId: "auto-op",
      updatedAt: Date.now(),
      poolId: "pool-outside",
      poolAssignedBy: "operator",
      autoModelPending: true,
    };
    const opRoutingCtx = {
      agentId: "main",
      sessionId: "agent:main:aa:auto-op",
      poolId: "pool-outside",
      sessionPoolAssignedBy: "operator" as const,
      projectId: projListAndDefault,
    };
    const opRoute = resolveRoute({ cfg, context: opRoutingCtx });
    expect(opRoute.poolId).toBe("pool-outside");
    expect(opRoute.poolSource).toBe("session_explicit");

    // Even when autoHasRoutableChoice runs inside askAutoBeforeTurn, it must see pool-outside's routable provider,
    // so autoModelPending is spent (autoCanStart === true) instead of being blocked by empty pool-allowed.
    const logInfo = vi.fn();
    await askAutoBeforeTurn({
      cfg,
      agentId: "main",
      agentDir: process.env.PLAYER_ONE_AGENT_DIR!,
      sessionKey: "agent:main:aa:auto-op",
      entry: opEntry,
      route: opRoute,
      routingContext: opRoutingCtx,
      prompt: "hello",
      callerNamedModel: false,
      canPersist: true,
      persist: async () => {},
      log: { info: logInfo, warn: () => {} } as never,
      autoLog: { info: () => {} } as never,
    });
    expect(opEntry.autoModelPending).toBeUndefined();

    // 2) Unseeded Default Pool route (route.poolId === undefined) with an ignored out-of-fence
    //    inherited sessionEntry.poolId: Auto must NOT fall back to sessionEntry.poolId!
    //    Disable fx-default so Default Pool has zero routable providers, while pool-outside has one.
    upsertProvider({ id: "fx-default", type: "openai-compatible", enabled: false, discovery: false }, "operator");
    flushRouterCaches();

    const leakedEntry: SessionEntry = {
      sessionId: "auto-leak",
      updatedAt: Date.now(),
      poolId: "pool-outside",
      poolAssignedBy: "inherited",
      autoModelPending: true,
    };
    const unseededRoute: ResolvedRoute = {
      source: "none",
      fallbacks: [],
      reason: "no provider connected",
      poolId: undefined,
      poolSource: "default",
      poolExists: true,
    };
    await askAutoBeforeTurn({
      cfg,
      agentId: "main",
      agentDir: process.env.PLAYER_ONE_AGENT_DIR!,
      sessionKey: "agent:main:aa:auto-leak",
      entry: leakedEntry,
      route: unseededRoute,
      routingContext: {
        agentId: "main",
        sessionId: "agent:main:aa:auto-leak",
        poolId: "pool-outside",
        sessionPoolAssignedBy: "inherited",
        projectId: DEFAULT_PROJECT_ID,
      },
      prompt: "hello",
      callerNamedModel: false,
      canPersist: true,
      persist: async () => {},
      log: { info: () => {}, warn: () => {} } as never,
      autoLog: { info: () => {} } as never,
    });
    // Because Default Pool has no routable provider, Auto must NOT start (and must NOT spend autoModelPending)
    // by leaking sessionEntry.poolId ("pool-outside").
    expect(leakedEntry.autoModelPending).toBe(true);
  });

  it("checks Auto availability in sessions.patch against an operator-picked pool outside the project's list", async () => {
    // Project's allowed pool has NO accounts; operator-picked pool-outside DOES have a routable chat account.
    writeAccountPool({
      id: "pool-allowed",
      name: "pool-allowed",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    flushRouterCaches();

    const sessionKey = "agent:main:web:auto-patch-op";
    setSessionProjectId(sessionKey, projListAndDefault);
    const store: Record<string, SessionEntry> = {
      [sessionKey]: {
        sessionId: "auto-patch-op",
        updatedAt: Date.now(),
        poolId: "pool-outside",
        poolAssignedBy: "operator",
      },
    };

    const res = await applySessionsPatchToStore({
      cfg,
      store,
      storeKey: sessionKey,
      patch: { key: sessionKey, autoModel: true },
    });
    // Must not fail with AUTO_NEEDS_ROUTABLE_MODEL (decision-model refusal is acceptable if no judge is set,
    // because routability itself passed on pool-outside rather than failing on empty pool-allowed).
    if (!res.ok) {
      expect(res.error.message).not.toMatch(/Auto chooses only among chat models used automatically/);
    }
  });

  it("drops row provenance when a different bare poolId is passed to reconcileSessionModelPinDetailed", () => {
    // Project allows ["pool-allowed", "pool-agent"] (default "pool-allowed").
    // Row carries operator-picked pool A ("pool-agent") and a stale pin on fx-default/alpha (not in pool-agent/pool-outside/pool-allowed).
    // Passing a DIFFERENT bare pool B ("pool-outside", outside the project's allowed list) must NOT borrow
    // the row's sessionPoolAssignedBy="operator" or poolInheritedFromOperator=true!
    const sessionKeyOp = "agent:main:web:repin-bare-op";
    setSessionProjectId(sessionKeyOp, projListAndDefault);
    const opEntry: SessionEntry = {
      sessionId: "repin-bare-op",
      updatedAt: Date.now(),
      poolId: "pool-agent",
      poolAssignedBy: "operator",
      providerOverride: "fx-default",
      modelOverride: "alpha",
    };
    const opResult = reconcileSessionModelPinDetailed({
      entry: opEntry,
      cfg,
      sessionKey: sessionKeyOp,
      poolId: "pool-outside",
    });
    expect(opResult.repinned).toBe(true);
    // Must repin to project's pool-allowed (fx-allowed), NEVER to pool-outside (player-one-fixture-plan).
    expect(opEntry.providerOverride).toBe("fx-allowed");

    // Same when the row carries server-verified operator-covering child provenance.
    const sessionKeyChild = "agent:main:web:repin-bare-child";
    setSessionProjectId(sessionKeyChild, projListAndDefault);
    const childEntry: SessionEntry = {
      sessionId: "repin-bare-child",
      updatedAt: Date.now(),
      poolId: "pool-agent",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
      providerOverride: "fx-default",
      modelOverride: "alpha",
    };
    const childResult = reconcileSessionModelPinDetailed({
      entry: childEntry,
      cfg,
      sessionKey: sessionKeyChild,
      poolId: "pool-outside",
    });
    expect(childResult.repinned).toBe(true);
    expect(childEntry.providerOverride).toBe("fx-allowed");
  });
});
