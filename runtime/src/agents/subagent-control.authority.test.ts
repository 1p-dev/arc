import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { __testing as runsTesting, setActiveEmbeddedRun } from "./pi-embedded-runner/runs.js";
import { setSubagentsConfigOverride } from "./player-one-tools.subagents.test-harness.js";
import {
  buildSpawnedSessionRunView,
  killControlledSubagentRun,
  resolveSubagentController,
  steerControlledSubagentRun,
} from "./subagent-control.js";
import type { SubagentReach } from "./subagent-reach.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
} from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { createSubagentsTool } from "./tools/subagents-tool.js";

/**
 * Authority by position (arc): any session above may steer or stop a session
 * below it, proved by the stored spawnedBy / parentSessionKey links, and
 * nothing else widens. Driven against a real session store, through the real
 * ownership check and the real ancestry reader, never a mock of either.
 *
 *   MAIN > MANAGER > WORKER > HELPER (a teammate helper: no registry run)
 *   MAIN > SIBLING > NEPHEW
 *   OTHER_ROOT > OTHER_CHILD
 */

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:writer:subagent:a2a-helper";
const SIBLING = "agent:main:subagent:sibling";
const NEPHEW = "agent:main:subagent:nephew";
const OTHER_ROOT = "agent:main:dashboard:other";
const OTHER_CHILD = "agent:main:subagent:other-child";
/** Stamped as if it sat under MANAGER; its link says SIBLING. */
const FORGED_STAMPS = "agent:main:subagent:forged-stamps";
/** Keyed as if nested under MANAGER; its link says SIBLING. */
const FORGED_KEY = `${MANAGER}:subagent:forged-key`;
/** What an embedded run says about itself: not sandboxed, and which run it is. */
const OWN_RUN = { sandboxed: false, runId: "run-own" } as const;
/** Each names the other as its spawner: a corrupt pair. */
const CYCLE_A = "agent:main:subagent:cycle-a";
const CYCLE_B = "agent:main:subagent:cycle-b";
/** A scheduled run started from MANAGER: lineage files it as a root of its own, never a helper. */
const SCHEDULED = "agent:main:cron:nightly:run:1";

const STORE: Record<string, Partial<SessionEntry>> = {
  [MAIN]: {},
  [MANAGER]: { spawnedBy: MAIN },
  [WORKER]: { spawnedBy: MANAGER },
  [HELPER]: { spawnedBy: WORKER, parentSessionKey: WORKER, label: "helper-label" },
  [SIBLING]: { spawnedBy: MAIN },
  [NEPHEW]: { spawnedBy: SIBLING },
  [OTHER_ROOT]: {},
  [OTHER_CHILD]: { spawnedBy: OTHER_ROOT },
  [FORGED_STAMPS]: { spawnedBy: SIBLING, rootSessionKey: MANAGER, spawnDepth: 1 },
  [FORGED_KEY]: { spawnedBy: SIBLING },
  [CYCLE_A]: { spawnedBy: CYCLE_B },
  [CYCLE_B]: { spawnedBy: CYCLE_A },
  [SCHEDULED]: { spawnedBy: MANAGER },
};

/** Who the registry says spawned each run, as subagent-spawn records it. */
const REGISTRY: Record<string, string> = {
  [MANAGER]: MAIN,
  [WORKER]: MANAGER,
  [SIBLING]: MAIN,
  [NEPHEW]: SIBLING,
  [OTHER_CHILD]: OTHER_ROOT,
  [FORGED_STAMPS]: SIBLING,
  [FORGED_KEY]: SIBLING,
};

let directory = "";
let cfg: PlayerOneConfig;

function activeHandle() {
  return {
    queueMessage: async () => {},
    steerCustom: (message: unknown) => message as object,
    steerMessage: (message: unknown) => message as object,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
  } as Parameters<typeof setActiveEmbeddedRun>[1];
}

beforeEach(() => {
  resetSubagentRegistryForTests({ persist: false });
  runsTesting.resetActiveEmbeddedRuns();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-subagent-authority-"));
  const storePath = path.join(directory, "sessions.json");
  const rows = Object.fromEntries(
    Object.entries(STORE).map(([key, links]) => [key, { sessionId: `sid-${key}`, updatedAt: 1, ...links }]),
  );
  fs.writeFileSync(storePath, JSON.stringify(rows, null, 2), "utf-8");
  cfg = { session: { mainKey: "main", scope: "per-sender", store: storePath } } as PlayerOneConfig;
  setSubagentsConfigOverride(cfg);
  setChatCatalogDbPathForTests(path.join(directory, "1p.db"));
  for (const [child, controller] of Object.entries(REGISTRY)) {
    addSubagentRunForTests({
      runId: `run-${child}`,
      childSessionKey: child,
      controllerSessionKey: controller,
      requesterSessionKey: controller,
      requesterDisplayKey: controller,
      task: `work for ${child}`,
      cleanup: "keep",
      createdAt: 1,
      startedAt: 1,
    } as SubagentRunRecord);
    setActiveEmbeddedRun(`sid-${child}`, activeHandle(), child, "main");
  }
  setActiveEmbeddedRun(`sid-${HELPER}`, activeHandle(), HELPER, "writer");
});

afterEach(() => {
  runsTesting.resetActiveEmbeddedRuns();
  resetSubagentRegistryForTests({ persist: false });
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

/** The run a control call acts on: the registry's, or the store view of a helper it has none for. */
function runOf(key: string): SubagentRunRecord {
  const run = getSubagentRunByChildSessionKey(key);
  if (run) {
    return run;
  }
  const parent = STORE[key]?.spawnedBy ?? MAIN;
  return buildSpawnedSessionRunView({
    childSessionKey: key,
    controllerSessionKey: parent,
    entry: { sessionId: `sid-${key}`, updatedAt: 1 } as SessionEntry & { sessionId: string },
  });
}

function controllerOf(key: string, reach: SubagentReach | undefined = "descendants") {
  return resolveSubagentController({ cfg, agentSessionKey: key, reach });
}

describe("authority by position: who may stop a session", () => {
  it.each([
    ["the spawner, its own child", MANAGER, WORKER],
    ["a grandparent, a grandchild", MAIN, WORKER],
    ["the root, a teammate helper three levels down", MAIN, HELPER],
    ["a parent, a teammate helper it did not spawn through the registry", WORKER, HELPER],
  ])("%s: allowed", async (_name, controller, target) => {
    const result = await killControlledSubagentRun({ cfg, controller: controllerOf(controller), entry: runOf(target) });
    expect(result.status).toBe("ok");
  });

  it.each([
    ["a sibling", SIBLING, MANAGER],
    ["a sibling, over the other's child", SIBLING, WORKER],
    ["a cousin, over the other line's helper", NEPHEW, HELPER],
    ["a descendant, over its parent", WORKER, MANAGER],
    ["a descendant, over the root", HELPER, MAIN],
    ["a session in another tree", OTHER_ROOT, WORKER],
    ["a session in another tree, over a root", OTHER_CHILD, MAIN],
    ["a session whose stamps claim the caller's tree", MANAGER, FORGED_STAMPS],
    ["a session whose key claims to be nested under the caller", MANAGER, FORGED_KEY],
  ])("%s: refused", async (_name, controller, target) => {
    const killed = await killControlledSubagentRun({ cfg, controller: controllerOf(controller), entry: runOf(target) });
    expect(killed.status).toBe("forbidden");
    const steered = await steerControlledSubagentRun({
      cfg,
      controller: controllerOf(controller),
      entry: runOf(target),
      message: "stop",
    });
    expect(steered.status).toBe("forbidden");
  });

  it("a stale catalogue row naming the caller as lead grants nothing", async () => {
    getChatCatalogDb()
      .prepare(
        `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
         VALUES (?, 'sid', 'main', ?, ?, 2, 0, '2026-11-10', '2026-11-10')`,
      )
      .run(NEPHEW, MANAGER, MAIN);
    const result = await killControlledSubagentRun({ cfg, controller: controllerOf(MANAGER), entry: runOf(NEPHEW) });
    expect(result.status).toBe("forbidden");
  });

  it("without positional reach only the spawner may: the rule before arc, word for word", async () => {
    const grandchild = await killControlledSubagentRun({
      cfg,
      controller: controllerOf(MAIN, "children"),
      entry: runOf(WORKER),
    });
    expect(grandchild).toMatchObject({
      status: "forbidden",
      error: "Subagents can only control runs spawned from their own session.",
    });
    const child = await killControlledSubagentRun({
      cfg,
      controller: controllerOf(MAIN, "children"),
      entry: runOf(MANAGER),
    });
    expect(child.status).toBe("ok");
  });

  it("a controller resolved without a reach keeps the rule before arc", async () => {
    const controller = resolveSubagentController({ cfg, agentSessionKey: MAIN });
    expect(controller.reach).toBeUndefined();
    const result = await killControlledSubagentRun({ cfg, controller, entry: runOf(WORKER) });
    expect(result.status).toBe("forbidden");
  });
});

describe("authority by position through the tree tool", () => {
  it("an ancestor stops a grandchild named by its session key", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, ...OWN_RUN }).execute("call-kill", {
      action: "kill",
      target: WORKER,
    });
    expect(result.details).toMatchObject({ status: "ok", action: "kill", sessionKey: WORKER });
  });

  it("a descendant naming its ancestor is refused, and the ancestor keeps running", async () => {
    const result = await createSubagentsTool({ agentSessionKey: WORKER, ...OWN_RUN }).execute("call-up", {
      action: "kill",
      target: MANAGER,
    });
    // Nothing below WORKER has that key, so it names nothing it may reach.
    expect(result.details).toMatchObject({ status: "error", action: "kill" });
    expect(getSubagentRunByChildSessionKey(MANAGER)?.endedAt).toBeUndefined();
  });

  it("a sandboxed session still reaches only its own children", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MAIN, sandboxed: true, runId: OWN_RUN.runId }).execute(
      "call-sandboxed",
      {
        action: "kill",
        target: WORKER,
      },
    );
    expect(result.details).toMatchObject({ status: "error", action: "kill" });
    expect(getSubagentRunByChildSessionKey(WORKER)?.endedAt).toBeUndefined();
  });

  it("a name below resolves when one session has it, and is refused naming them when two do", async () => {
    const seed = getChatCatalogDb().prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
    );
    seed.run(MAIN, "sid-main", null, MAIN, 0);
    seed.run(MANAGER, "sid-manager", MAIN, MAIN, 1);
    seed.run(WORKER, "sid-worker", MANAGER, MAIN, 2);
    seed.run(HELPER, "sid-helper", WORKER, MAIN, 3);
    seed.run(SIBLING, "sid-sibling", MAIN, MAIN, 1);
    seed.run(NEPHEW, "sid-nephew", SIBLING, MAIN, 2);
    for (const key of [WORKER, NEPHEW]) {
      const run = getSubagentRunByChildSessionKey(key);
      if (run) {
        run.label = "tester";
      }
    }

    const ambiguous = await createSubagentsTool({ agentSessionKey: MAIN, ...OWN_RUN }).execute("call-ambiguous", {
      action: "kill",
      target: "tester",
    });
    expect(ambiguous.details).toMatchObject({ status: "error", action: "kill" });
    expect(String((ambiguous.details as { error?: string }).error)).toContain(WORKER);

    const named = await createSubagentsTool({ agentSessionKey: MAIN, ...OWN_RUN }).execute("call-named", {
      action: "kill",
      target: "helper-label",
    });
    expect(named.details).toMatchObject({ status: "ok", action: "kill", sessionKey: HELPER });
  });

  it("a name no session below has is unknown, not a session key", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN }).execute("call-unknown", {
      action: "steer",
      target: "missing-label",
      message: "status?",
    });
    expect(result.details).toMatchObject({ status: "error", action: "steer" });
  });

  it.each([
    ["one of a cycle pair, over the other", CYCLE_A, CYCLE_B],
    ["a chat, over a scheduled run its stored link names it as spawner of", MANAGER, SCHEDULED],
  ])("a target's own stored spawner is no shortcut past the ancestry check: %s", async (_name, caller, target) => {
    const result = await createSubagentsTool({ agentSessionKey: caller, ...OWN_RUN }).execute("call-shortcut", {
      action: "kill",
      target,
    });
    expect(result.details).toMatchObject({ status: "error", action: "kill" });
  });

  it("a name a stale catalogue row puts below names nothing, and gives away no session", async () => {
    // The projection files NEPHEW under MANAGER; its stored link says SIBLING.
    const seed = getChatCatalogDb().prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
       VALUES (?, ?, 'main', ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
    );
    seed.run(MAIN, "sid-main", null, MAIN, 0);
    seed.run(MANAGER, "sid-manager", MAIN, MAIN, 1);
    seed.run(NEPHEW, "sid-nephew", MANAGER, MAIN, 2);
    const nephew = getSubagentRunByChildSessionKey(NEPHEW);
    if (nephew) {
      nephew.label = "nephew-label";
    }

    const result = await createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN }).execute("call-stale-name", {
      action: "kill",
      target: "nephew-label",
    });

    expect(result.details).toMatchObject({ status: "error", action: "kill" });
    expect(JSON.stringify(result.details)).not.toContain(NEPHEW);
    expect(getSubagentRunByChildSessionKey(NEPHEW)?.endedAt).toBeUndefined();
  });
});
