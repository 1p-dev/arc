import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions/types.js";

const released = vi.hoisted(() => ({
  releaseRestartPause: vi.fn(async () => ({ status: "released" as const, label: "worker", text: "released" })),
}));

vi.mock("../gateway/restart-release.js", () => released);

import { setSubagentsConfigOverride } from "./player-one-tools.subagents.test-harness.js";
import {
  buildSpawnedSessionRunView,
  releaseControlledSubagentRestart,
  resolveSubagentController,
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
 * Who may release a session the restart-loop safeguard paused (A-1125-32): the
 * same position the control calls use, a session above the target, proved by
 * the stored lineage. Mai is the root, so she is above every session of her
 * arc. Nobody else, and no session for itself.
 *
 *   MAIN > MANAGER > WORKER > HELPER
 *   MAIN > SIBLING
 *   OTHER_ROOT > OTHER_CHILD
 */

const MAIN = "agent:main:main";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:writer:subagent:a2a-helper";
const SIBLING = "agent:main:subagent:sibling";
const OTHER_ROOT = "agent:main:dashboard:other";
const OTHER_CHILD = "agent:main:subagent:other-child";

const STORE: Record<string, Partial<SessionEntry>> = {
  [MAIN]: {},
  [MANAGER]: { spawnedBy: MAIN },
  [WORKER]: { spawnedBy: MANAGER },
  [HELPER]: { spawnedBy: WORKER, parentSessionKey: WORKER, label: "helper-label" },
  [SIBLING]: { spawnedBy: MAIN },
  [OTHER_ROOT]: {},
  [OTHER_CHILD]: { spawnedBy: OTHER_ROOT },
};
const REGISTRY: Record<string, string> = {
  [MANAGER]: MAIN,
  [WORKER]: MANAGER,
  [SIBLING]: MAIN,
  [OTHER_CHILD]: OTHER_ROOT,
};

let directory = "";
let cfg: PlayerOneConfig;

beforeEach(() => {
  released.releaseRestartPause.mockClear();
  resetSubagentRegistryForTests({ persist: false });
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-subagent-release-"));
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
  }
});

afterEach(() => {
  resetSubagentRegistryForTests({ persist: false });
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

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

const controllerOf = (key: string, reach: SubagentReach | undefined = "descendants") =>
  resolveSubagentController({ cfg, agentSessionKey: key, reach });

describe("who may release a paused session", () => {
  it.each([
    ["its lead", MANAGER, WORKER],
    ["the root chat (Mai), two levels up", MAIN, WORKER],
    ["the root chat, a teammate helper three levels down", MAIN, HELPER],
  ])("%s: allowed, and the runtime is asked with the caller's own session key", async (_who, controller, target) => {
    const result = await releaseControlledSubagentRestart({
      cfg,
      controller: controllerOf(controller),
      entry: runOf(target),
      reason: "Frank said continue",
    });
    expect(result.status).toBe("released");
    expect(released.releaseRestartPause).toHaveBeenCalledWith({
      controllerSessionKey: controller,
      targetSessionKey: target,
      reason: "Frank said continue",
    });
  });

  it.each([
    ["a sibling", SIBLING, WORKER],
    ["a descendant, over its lead", WORKER, MANAGER],
    ["a helper, over the root", HELPER, MAIN],
    ["a session in another tree", OTHER_ROOT, WORKER],
    ["a session in another tree, over a root", OTHER_CHILD, MAIN],
  ])("%s: refused, and nothing is released", async (_who, controller, target) => {
    const result = await releaseControlledSubagentRestart({
      cfg,
      controller: controllerOf(controller),
      entry: runOf(target),
      reason: "let it go",
    });
    expect(result.status).toBe("forbidden");
    expect(released.releaseRestartPause).not.toHaveBeenCalled();
  });

  it("a session cannot release itself", async () => {
    const result = await releaseControlledSubagentRestart({
      cfg,
      controller: controllerOf(WORKER),
      entry: runOf(WORKER),
      reason: "let me go",
    });
    expect(result.status).toBe("forbidden");
    expect(released.releaseRestartPause).not.toHaveBeenCalled();
  });

  it("without positional reach only the spawner may, as for kill and steer", async () => {
    const grandchild = await releaseControlledSubagentRestart({
      cfg,
      controller: controllerOf(MAIN, "children"),
      entry: runOf(WORKER),
      reason: "go on",
    });
    expect(grandchild.status).toBe("forbidden");
    const child = await releaseControlledSubagentRestart({
      cfg,
      controller: controllerOf(MAIN, "children"),
      entry: runOf(MANAGER),
      reason: "go on",
    });
    expect(child.status).toBe("released");
  });
});

describe("the oc_subagents tool's release action", () => {
  const OWN_RUN = { sandboxed: false, runId: "run-own" } as const;

  it("releases a session below the caller, taking the reason from message", async () => {
    const result = await createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN }).execute("call-release", {
      action: "release",
      target: WORKER,
      message: "Frank said continue at 15:10",
    });
    expect(result.details).toMatchObject({ status: "released", action: "release", sessionKey: WORKER });
    expect(released.releaseRestartPause).toHaveBeenCalledWith({
      controllerSessionKey: MANAGER,
      targetSessionKey: WORKER,
      reason: "Frank said continue at 15:10",
    });
  });

  it("needs a target and a reason, and releases nothing without them", async () => {
    const tool = createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN });
    await expect(tool.execute("call-no-target", { action: "release", message: "go on" })).rejects.toThrow(/target/i);
    await expect(tool.execute("call-no-reason", { action: "release", target: WORKER })).rejects.toThrow(/message/i);
    expect(released.releaseRestartPause).not.toHaveBeenCalled();
  });

  it("refuses a session that is not below the caller", async () => {
    const result = await createSubagentsTool({ agentSessionKey: SIBLING, ...OWN_RUN }).execute("call-sibling", {
      action: "release",
      target: WORKER,
      message: "go on",
    });
    expect(result.details).toMatchObject({ status: "error", action: "release" });
    expect(released.releaseRestartPause).not.toHaveBeenCalled();
  });

  it("a sandboxed session reaches only its own children, here as for kill", async () => {
    const result = await createSubagentsTool({
      agentSessionKey: MAIN,
      sandboxed: true,
      runId: OWN_RUN.runId,
    }).execute("call-sandboxed", { action: "release", target: WORKER, message: "go on" });
    expect(result.details).toMatchObject({ status: "error", action: "release" });
    expect(released.releaseRestartPause).not.toHaveBeenCalled();
  });

  it("names the action in its schema and its description", () => {
    const tool = createSubagentsTool({ agentSessionKey: MANAGER, ...OWN_RUN });
    const action = JSON.stringify((tool.parameters as { properties: Record<string, unknown> }).properties.action);
    expect(action).toContain("release");
    expect(tool.description).toMatch(/release/i);
  });
});
