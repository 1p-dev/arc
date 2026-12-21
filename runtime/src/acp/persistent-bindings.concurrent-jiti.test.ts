import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import type { AcpRuntime } from "./runtime/types.js";

/**
 * Concurrent ACP binding opens and lazy runtime loaders on a cold jiti module graph (`tryNative: false`).
 *
 * When a plugin or source graph loads modules through jiti without native ESM coalescing, two concurrent
 * `import("./foo.js")` calls before the first finishes let the second caller observe the module's hoisted exports
 * before its top-level awaits finish (for example reading `readAcpSessionEntry` from an undefined namespace).
 * Single-flighting each lazy dynamic import ensures concurrent callers await the same in-flight promise.
 */

type PersistentBindingsLifecycleModule = typeof import("./persistent-bindings.lifecycle.js");
type AcpRuntimeRegistryModule = typeof import("./runtime/registry.js");
type HarnessEndpointModule = typeof import("./control-plane/harness-endpoint.js");
type ManagerTypesModule = typeof import("./control-plane/manager.types.js");

const ENV_KEYS = ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"] as const;

let scratchDir: string;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

function createColdJiti() {
  const testFile = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(testFile);
  return createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
}

function createStandInRuntime(backendId: string): AcpRuntime {
  return {
    ensureSession: async (input) => ({
      sessionKey: input.sessionKey,
      backend: backendId,
      runtimeSessionName: `standin:${input.sessionKey}`,
      cwd: input.cwd,
    }),
    runTurn: async function* () {},
    cancel: async () => {},
    close: async () => {},
  };
}

beforeEach(() => {
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-concurrent-jiti-"));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PLAYER_ONE_HOME = scratchDir;
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratchDir, "state");
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(scratchDir, "1p.json");
  fs.mkdirSync(path.join(scratchDir, ".1p"), { recursive: true });
  fs.mkdirSync(path.join(scratchDir, "state"), { recursive: true });
  fs.writeFileSync(path.join(scratchDir, "1p.json"), "{}\n", "utf8");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

describe("concurrent ACP binding opens on a cold jiti graph", () => {
  it("opens two configured ACP bindings concurrently without failing on lazy hand-over imports", async () => {
    const jiti = createColdJiti();
    const acpDir = path.dirname(fileURLToPath(import.meta.url));
    const registry = await jiti.import<AcpRuntimeRegistryModule>(path.join(acpDir, "runtime", "registry.ts"));
    const lifecycle = await jiti.import<PersistentBindingsLifecycleModule>(
      path.join(acpDir, "persistent-bindings.lifecycle.ts"),
    );

    const backendId = "standin-concurrent-jiti";
    registry.registerAcpRuntimeBackend({
      id: backendId,
      runtime: createStandInRuntime(backendId),
    });

    const cfg: PlayerOneConfig = {
      acp: { backend: backendId },
      session: { mainKey: "main", scope: "per-sender" },
    };

    try {
      const [first, second] = await Promise.all([
        lifecycle.ensureConfiguredAcpBindingSession({
          cfg,
          spec: {
            channel: "telegram",
            accountId: "default",
            conversationId: "chat-concurrent-1",
            agentId: "standin",
            mode: "persistent",
            backend: backendId,
          },
        }),
        lifecycle.ensureConfiguredAcpBindingSession({
          cfg,
          spec: {
            channel: "telegram",
            accountId: "default",
            conversationId: "chat-concurrent-2",
            agentId: "standin",
            mode: "persistent",
            backend: backendId,
          },
        }),
      ]);

      expect(first.ok, first.ok ? undefined : first.error).toBe(true);
      expect(second.ok, second.ok ? undefined : second.error).toBe(true);
    } finally {
      registry.unregisterAcpRuntimeBackend(backendId);
    }
  });

  it("single-flights concurrent harness-endpoint lazy runtime loads on a cold jiti graph", async () => {
    const haltedAt = 1_700_000_000_000;
    const sessionA = "agent:claude:acp:concurrent-route-1";
    const sessionB = "agent:claude:acp:concurrent-route-2";
    const sessionsDir = path.join(scratchDir, "state", "agents", "claude", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "sessions.json"),
      JSON.stringify({
        [sessionA]: { sessionId: "route-1", updatedAt: haltedAt, haltedAt },
        [sessionB]: { sessionId: "route-2", updatedAt: haltedAt, haltedAt },
      }),
      "utf8",
    );

    const jiti = createColdJiti();
    const controlPlaneDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "control-plane");
    const endpoint = await jiti.import<HarnessEndpointModule>(path.join(controlPlaneDir, "harness-endpoint.ts"));

    const cfg: PlayerOneConfig = {};
    const [routedA, routedB, poolA, poolB, stopA, stopB] = await Promise.all([
      endpoint.DEFAULT_HARNESS_ENDPOINT_DEPS.wasRouted(sessionA),
      endpoint.DEFAULT_HARNESS_ENDPOINT_DEPS.wasRouted(sessionB),
      endpoint.DEFAULT_HARNESS_ENDPOINT_DEPS.poolAllowed?.({
        harness: "claude",
        cfg,
        sessionKey: sessionA,
      }),
      endpoint.DEFAULT_HARNESS_ENDPOINT_DEPS.poolAllowed?.({
        harness: "claude",
        cfg,
        sessionKey: sessionB,
      }),
      endpoint.DEFAULT_HARNESS_ENDPOINT_DEPS.stopOf?.(sessionA),
      endpoint.DEFAULT_HARNESS_ENDPOINT_DEPS.stopOf?.(sessionB),
    ]);

    expect(routedA).toBe(false);
    expect(routedB).toBe(false);
    expect(poolA?.ok).toBe(true);
    expect(poolB?.ok).toBe(true);
    expect(stopA).toEqual({ haltedAt });
    expect(stopB).toEqual({ haltedAt });
  });

  it("single-flights concurrent manager default dep lazy loaders on a cold jiti graph", async () => {
    const skillDir = path.join(scratchDir, ".1p", "skill-data", "arc-worker");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# Working in an arc\n\nTest worker skill.\n", "utf8");

    const jiti = createColdJiti();
    const controlPlaneDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "control-plane");
    const managerTypes = await jiti.import<ManagerTypesModule>(path.join(controlPlaneDir, "manager.types.ts"));

    const [skillA, skillB] = await Promise.all([
      managerTypes.DEFAULT_DEPS.loadArcWorkerSkill("agent:claude:acp:concurrent-dep-1"),
      managerTypes.DEFAULT_DEPS.loadArcWorkerSkill("agent:claude:acp:concurrent-dep-2"),
    ]);

    expect(skillA).toContain("# Working in an arc");
    expect(skillB).toContain("# Working in an arc");
  });
});
