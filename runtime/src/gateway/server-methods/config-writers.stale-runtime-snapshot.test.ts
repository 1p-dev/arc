// A config-writing RPC must not put back what another writer just committed.
//
// Since #879 the runtime snapshot is refreshed AFTER a writer releases the
// config lock, and at boot that refresh can take seconds. Inside that window the
// file is new and `loadConfig()` still returns the config from before the
// commit. The handlers below used to read a write baseline (fresh) and derive
// their candidate from `loadConfig()` (stale): the compare-and-swap passed, and
// the merge put the stale config back over the other writer's change while the
// RPC answered ok. Found by a probe on 2026-10-02 (`skills.update` lost a
// background writer's `tools.deny`), and true of every handler here.
//
// Each case holds a background writer's runtime refresh open -- its commit is
// on disk, its refresh has not run -- runs the RPC, waits for the RPC's own
// change to reach the file, and only then lets the refresh finish. The
// background writer's key must still be there, and the RPC must have answered
// ok. No sleeps: the waits are on states, not on time.
import fsSync from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Not what this file is about: bootstrap templates, the workspace row and the
// trash are the handlers' business after the config write.
vi.mock("../../agents/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/workspace.js")>()),
  ensureAgentWorkspace: vi.fn(async () => {}),
}));
vi.mock("../../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../workspaces/manager.js")>()),
  ensureAgentWorkspaces: vi.fn(async () => {}),
}));
vi.mock("../../agents/registry/trash-agent-data.js", () => ({
  trashAgentData: vi.fn(async () => ({ trashBase: "/state/.trash", moved: [], failed: [] })),
}));
vi.mock("../../agents/agent-record/remove.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-record/remove.js")>()),
  removeAgentRecord: vi.fn(async () => ({ steps: [] })),
}));

import { agentFilePath } from "../../config/agent-files.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../../config/io.js";
import { mutateConfigFile } from "../../config/mutate.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { agentsHandlers } from "./agents.js";
import { skillsHandlers } from "./skills.js";
import type { GatewayRequestHandlers } from "./types.js";

afterEach(() => {
  setRuntimeConfigSnapshotRefreshHandler(null);
});

function readRoot(configPath: string): { tools?: { deny?: unknown }; skills?: { entries?: Record<string, unknown> } } {
  return JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as ReturnType<typeof readRoot>;
}

/**
 * A background writer whose commit is on disk and whose runtime refresh is held
 * open: the window in which `loadConfig()` answers with the config from before it.
 */
async function backgroundWriteWithRefreshHeld(configPath: string): Promise<{
  release: () => void;
  landed: Promise<unknown>;
}> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markRefreshing!: () => void;
  const refreshing = new Promise<void>((resolve) => {
    markRefreshing = resolve;
  });
  setRuntimeConfigSnapshotRefreshHandler({
    refresh: async () => {
      markRefreshing();
      await gate;
      return false;
    },
  });
  const landed = mutateConfigFile(
    (config) => {
      config.tools = { ...config.tools, deny: ["background-key"] };
      return true;
    },
    { label: "background" },
  );
  await refreshing;
  expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
  return { release, landed };
}

function call(handlers: GatewayRequestHandlers, method: string, params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = handlers[method];
  if (!handler) {
    throw new Error(`${method} handler is unavailable`);
  }
  const done = Promise.resolve(
    handler({
      req: { type: "req", id: crypto.randomUUID(), method },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    }),
  );
  return { done, respond };
}

type Case = {
  method: string;
  handlers: GatewayRequestHandlers;
  params: (root: string) => Record<string, unknown>;
  /** True once the RPC's own change is on disk. */
  committed: (configPath: string) => boolean;
};

function agentModel(agentId: string): unknown {
  const parsed = JSON.parse(fsSync.readFileSync(agentFilePath(agentId), "utf-8")) as { agent?: { model?: unknown } };
  return parsed.agent?.model;
}

const CASES: Case[] = [
  {
    method: "skills.update",
    handlers: skillsHandlers,
    params: () => ({ skillKey: "web-search", enabled: true }),
    committed: (configPath) => readRoot(configPath).skills?.entries?.["web-search"] !== undefined,
  },
  {
    method: "agents.create",
    handlers: agentsHandlers,
    params: (root) => ({ name: "Work", workspace: path.join(root, "workspace-work") }),
    committed: () => fsSync.existsSync(agentFilePath("work")),
  },
  {
    method: "agents.update",
    handlers: agentsHandlers,
    // The model, which the update writes to the registration: a rename goes on the agent's contact card.
    params: () => ({ agentId: "helper", model: "anthropic/helper-model" }),
    committed: () => agentModel("helper") === "anthropic/helper-model",
  },
  {
    method: "agents.delete",
    handlers: agentsHandlers,
    params: () => ({ agentId: "helper" }),
    committed: () => !fsSync.existsSync(agentFilePath("helper")),
  },
];

describe("a config-writing RPC inside another writer's runtime refresh", () => {
  it.each(CASES.map((testCase) => [testCase.method, testCase] as const))(
    "%s keeps the other writer's change",
    async (_method, testCase) => {
      await withBootedGateway(async ({ root, configPath }) => {
        const background = await backgroundWriteWithRefreshHeld(configPath);

        const rpc = call(testCase.handlers, testCase.method, testCase.params(root));
        try {
          await vi.waitFor(
            () => {
              expect(testCase.committed(configPath)).toBe(true);
            },
            { timeout: 10_000, interval: 10 },
          );
        } finally {
          background.release();
        }
        await Promise.all([background.landed, rpc.done]);

        // The defect, asserted first: the other writer's key is gone.
        expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
        expect(respondRefusals(rpc.respond)).toEqual([]);
        expect(rpc.respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
      });
    },
  );
});
