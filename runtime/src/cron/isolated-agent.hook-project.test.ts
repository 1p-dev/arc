/**
 * End-to-end hook session Project placement inside `runCronIsolatedAgentTurn`
 * (T-1211 / T-f1a4b0e66833).
 *
 * Drives the real `runCronIsolatedAgentTurn` entry point with `messageOrigin: "hook"`
 * against a real SQLite Project store and verifies that BEFORE the embedded agent
 * turn executes, `agent:<agentId>:hook:*` is already filed in the agent's Project
 * (or the explicit producer-configured Project), so `resolveAgentProjectScope`
 * exposes approved `outsideRelayTargets` in that Project without widening relay
 * rights.
 */
import "./isolated-agent.mocks.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentProjectScope } from "../agents/agent-project-scope.js";
import { clearAllBootstrapSnapshots } from "../agents/bootstrap-cache.js";
import { runEmbeddedPiAgent } from "../agents/pi-embedded.js";
import type { PlayerOneConfig } from "../config/config.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store.js";
import { resetAgentRunContextForTest } from "../infra/agent-events.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { registerProjectEntityPresenceCheck } from "../projects/entity-presence.js";
import {
  DEFAULT_PROJECT_ID,
  createProject,
  ensureEntityLinked,
  getSessionProjectId,
  hasSessionProjectAssignment,
  setSessionProjectId,
  setSystemAgentIds,
} from "../projects/store.js";
import { createCliDeps } from "./isolated-agent.delivery.test-helpers.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent.js";
import { makeCfg, makeJob, withTempCronHome, writeSessionStoreEntries } from "./isolated-agent.test-harness.js";

const envSnapshot = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  HOMEDRIVE: process.env.HOMEDRIVE,
  HOMEPATH: process.env.HOMEPATH,
  PLAYER_ONE_HOME: process.env.PLAYER_ONE_HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_TEST_FAST: process.env.PLAYER_ONE_TEST_FAST,
} as const;

function restoreSnapshotEnv() {
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function makeProjectCfg(home: string, storePath: string): PlayerOneConfig {
  const base = makeCfg(home, storePath);
  return {
    ...base,
    agents: {
      ...base.agents,
      list: [{ id: "main", default: true }, { id: "local-lead" }, { id: "local-lead-platform" }, { id: "multi-lead" }],
    },
  };
}

let dbDir = "";

describe("runCronIsolatedAgentTurn hook session Project placement (T-1211)", () => {
  beforeEach(() => {
    delete process.env.PLAYER_ONE_TEST_FAST;
    vi.mocked(runEmbeddedPiAgent).mockClear();
    dbDir = mkdtempSync(join(tmpdir(), "player-one-hook-run-project-"));
    setPlayerOneDbPathForTests(join(dbDir, "1p.db"));
    setSystemAgentIds([]);
    registerProjectEntityPresenceCheck("agent", () => true);
  });

  afterEach(() => {
    setSystemAgentIds([]);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    rmSync(dbDir, { recursive: true, force: true });
    restoreSnapshotEnv();
    clearSessionStoreCacheForTest();
    resetAgentRunContextForTest();
    clearAllBootstrapSnapshots();
    vi.restoreAllMocks();
  });

  it("files a single-Project agent's hook session BEFORE the embedded turn runs so resolveAgentProjectScope sees teammates in that Project", async () => {
    await withTempCronHome(async (home) => {
      const storePath = await writeSessionStoreEntries(home, {});
      const cfg = makeProjectCfg(home, storePath);
      const localOne = createProject({ name: "Example Org" });
      ensureEntityLinked("agent", "local-lead", [localOne.id]);
      ensureEntityLinked("agent", "local-lead-platform", [localOne.id]);

      let projectSeenDuringTurn: string | undefined;
      let platformReachableDuringTurn = false;
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(async (params: { sessionKey?: string }) => {
        const key = params.sessionKey ?? "";
        projectSeenDuringTurn = getSessionProjectId(key);
        const scope = resolveAgentProjectScope({
          cfg,
          requesterSessionKey: key,
          requesterAgentId: "local-lead",
        });
        platformReachableDuringTurn = scope.agentIds.has("local-lead-platform");
        return {
          payloads: [{ text: "relayed" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s", provider: "openai", model: "gpt-5.2" } },
        } as never;
      });

      const res = await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: {
          ...makeJob({ kind: "agentTurn", message: "Grafana alert", deliver: false }),
          agentId: "local-lead",
        },
        message: "Grafana alert",
        sessionKey: "hook:ingress",
        messageOrigin: "hook",
        hookSourceId: "webhook:whk_8a497f16e00fad79b6263ff9",
      });

      expect(res.status).toBe("ok");
      expect(projectSeenDuringTurn).toBe(localOne.id);
      expect(platformReachableDuringTurn).toBe(true);
      expect(getSessionProjectId("agent:local-lead:hook:ingress")).toBe(localOne.id);
    });
  });

  it("honours explicit producer projectId for a multi-Project agent, fails closed for unauthorized projectId, and leaves non-hook chats untouched", async () => {
    await withTempCronHome(async (home) => {
      const storePath = await writeSessionStoreEntries(home, {});
      const cfg = makeProjectCfg(home, storePath);
      const localOne = createProject({ name: "Example Org" });
      const localTwo = createProject({ name: "Local Two" });
      const forbidden = createProject({ name: "Forbidden" });
      // multi-lead belongs to Example Org and Local Two, NOT Forbidden (whereas `main` is auto-linked to every Project).
      ensureEntityLinked("agent", "multi-lead", [localOne.id, localTwo.id]);

      const okTurn = () =>
        Promise.resolve({
          payloads: [{ text: "ok" }],
          meta: { durationMs: 5, agentMeta: { sessionId: "s", provider: "openai", model: "gpt-5.2" } },
        } as never);

      // 1. Explicit authorized projectId files agent:multi-lead:hook:explicit into Local Two.
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(okTurn);
      await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: { ...makeJob({ kind: "agentTurn", message: "m1", deliver: false }), agentId: "multi-lead" },
        message: "m1",
        sessionKey: "hook:explicit",
        messageOrigin: "hook",
        projectId: localTwo.id,
      });
      expect(getSessionProjectId("agent:multi-lead:hook:explicit")).toBe(localTwo.id);

      // 2. Explicit unauthorized projectId fails closed (leaves unfiled / Default).
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(okTurn);
      await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: { ...makeJob({ kind: "agentTurn", message: "m2", deliver: false }), agentId: "multi-lead" },
        message: "m2",
        sessionKey: "hook:unauthorized",
        messageOrigin: "hook",
        projectId: forbidden.id,
      });
      expect(hasSessionProjectAssignment("agent:multi-lead:hook:unauthorized")).toBe(false);
      expect(getSessionProjectId("agent:multi-lead:hook:unauthorized")).toBe(DEFAULT_PROJECT_ID);

      // 3. Mapping routing into a non-hook chat (`main`) does NOT stamp that chat's Project.
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(okTurn);
      await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: { ...makeJob({ kind: "agentTurn", message: "m3", deliver: false }), agentId: "multi-lead" },
        message: "m3",
        sessionKey: "main",
        messageOrigin: "hook",
        projectId: localOne.id,
      });
      expect(hasSessionProjectAssignment("agent:multi-lead:main")).toBe(false);

      // 4. Manual move via project_sessions stands across later hook POSTs.
      setSessionProjectId("agent:multi-lead:hook:explicit", localOne.id);
      vi.mocked(runEmbeddedPiAgent).mockImplementationOnce(okTurn);
      await runCronIsolatedAgentTurn({
        cfg,
        deps: createCliDeps(),
        job: { ...makeJob({ kind: "agentTurn", message: "m4", deliver: false }), agentId: "multi-lead" },
        message: "m4",
        sessionKey: "hook:explicit",
        messageOrigin: "hook",
        projectId: localTwo.id,
      });
      expect(getSessionProjectId("agent:multi-lead:hook:explicit")).toBe(localOne.id);
    });
  });
});
