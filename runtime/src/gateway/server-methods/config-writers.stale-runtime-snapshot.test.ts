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
vi.mock("../../browser/trash.js", () => ({
  movePathToTrash: vi.fn(async (targetPath: string) => targetPath),
}));
vi.mock("../../browser/chrome.js", () => ({
  resolvePlayerOneUserDataDir: vi.fn(() => "/tmp/player-one-stale-snapshot/player-one/user-data"),
}));

import { realCatalogue } from "../../../test/helpers/models.js";
import { resolveBrowserConfig } from "../../browser/config.js";
import { createBrowserProfilesService } from "../../browser/profiles-service.js";
import type { BrowserRouteContext, BrowserServerState } from "../../browser/server-context.js";
import { curatedAliasFor } from "../../catalog/curated-models.js";
import { disableHook, enableHook } from "../../cli/hooks-cli.js";
import { agentsBindCommand, agentsUnbindCommand } from "../../commands/agents.commands.bind.js";
import { agentsPinDeliveryCommand } from "../../commands/agents.commands.delivery.js";
import { modelsSetCommand } from "../../commands/models/set.js";
import { applyDefaultModelPrimaryUpdate, loadValidConfigOrThrow, updateConfig } from "../../commands/models/shared.js";
import { createTestRuntime } from "../../commands/test-runtime-config-helpers.js";
import { agentFilePath } from "../../config/agent-files.js";
import * as io from "../../config/io.js";
import { setRuntimeConfigSnapshotRefreshHandler } from "../../config/io.js";
import { mutateConfigFile } from "../../config/mutate.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { agentsHandlers } from "./agents.js";
import { deliveryLinkHandlers } from "./delivery-links.js";
import { skillsHandlers } from "./skills.js";
import type { GatewayRequestHandlers } from "./types.js";

afterEach(() => {
  vi.restoreAllMocks();
  setRuntimeConfigSnapshotRefreshHandler(null);
});

function readRoot(configPath: string): {
  agents?: {
    defaults?: {
      model?: unknown;
      models?: Record<string, unknown>;
    };
  };
  tools?: { deny?: unknown };
  skills?: { entries?: Record<string, unknown> };
  browser?: { profiles?: Record<string, unknown> };
  bindings?: Array<{ type?: string; sessionKey?: string; match?: { channel?: string } }>;
  update?: { channel?: string };
  hooks?: { internal?: { enabled?: boolean; entries?: Record<string, { enabled?: boolean }> } };
} {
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

  it("browser/profiles.create keeps the other writer's change", async () => {
    await withBootedGateway(
      async ({ configPath }) => {
        const background = await backgroundWriteWithRefreshHeld(configPath);
        const state: BrowserServerState = {
          server: null as unknown as BrowserServerState["server"],
          port: 0,
          resolved: resolveBrowserConfig({ profiles: {} }),
          profiles: new Map(),
        };
        const ctx = {
          state: () => state,
          listProfiles: vi.fn(async () => []),
          forProfile: vi.fn(() => ({ stopRunningBrowser: vi.fn(async () => ({ stopped: true })) })),
        } as unknown as BrowserRouteContext;
        const service = createBrowserProfilesService(ctx);

        const created = service.createProfile({ name: "work" });
        try {
          await vi.waitFor(
            () => {
              expect(readRoot(configPath).browser?.profiles?.work).toBeDefined();
            },
            { timeout: 10_000, interval: 10 },
          );
        } finally {
          background.release();
        }
        await Promise.all([background.landed, created]);

        expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
        expect(readRoot(configPath).browser?.profiles?.work).toBeDefined();
      },
      { rootDocument: { browser: { profiles: {} } } },
    );
  });

  it("browser/profiles.delete keeps the other writer's change", async () => {
    const existing = { cdpPort: 18801, driver: "existing-session", color: "#4f46e5" } as const;
    await withBootedGateway(
      async ({ configPath }) => {
        const background = await backgroundWriteWithRefreshHeld(configPath);
        const state: BrowserServerState = {
          server: null as unknown as BrowserServerState["server"],
          port: 0,
          resolved: resolveBrowserConfig({ profiles: { work: { ...existing } } }),
          profiles: new Map(),
        };
        const ctx = {
          state: () => state,
          listProfiles: vi.fn(async () => []),
          forProfile: vi.fn(() => ({ stopRunningBrowser: vi.fn(async () => ({ stopped: true })) })),
        } as unknown as BrowserRouteContext;
        const service = createBrowserProfilesService(ctx);

        const deleted = service.deleteProfile("work");
        try {
          await vi.waitFor(
            () => {
              expect(readRoot(configPath).browser?.profiles?.work).toBeUndefined();
            },
            { timeout: 10_000, interval: 10 },
          );
        } finally {
          background.release();
        }
        await Promise.all([background.landed, deleted]);

        expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
        expect(readRoot(configPath).browser?.profiles?.work).toBeUndefined();
      },
      { rootDocument: { browser: { profiles: { work: { ...existing } } } } },
    );
  });

  it("config.delivery.unpin keeps the other writer's change during a held refresh", async () => {
    const mainKey = "agent:main:main";
    await withBootedGateway(
      async ({ configPath }) => {
        const background = await backgroundWriteWithRefreshHeld(configPath);

        const rpc = call(deliveryLinkHandlers, "config.delivery.unpin", {
          sessionKey: mainKey,
          acknowledged_skills_loaded: true,
        });
        try {
          await vi.waitFor(
            () => {
              expect(readRoot(configPath).bindings ?? []).toEqual([]);
            },
            { timeout: 10_000, interval: 10 },
          );
        } finally {
          background.release();
        }
        await Promise.all([background.landed, rpc.done]);

        expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
        expect(respondRefusals(rpc.respond)).toEqual([]);
        expect(rpc.respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, action: "removed" }));
      },
      {
        rootDocument: {
          bindings: [
            {
              type: "delivery",
              sessionKey: mainKey,
              destination: { channel: "telegram", accountId: "bot-a", to: "555000123" },
            },
          ],
        },
      },
    );
  });

  it("config.delivery.unpin serializes with a concurrent config writer instead of losing the CAS", async () => {
    const mainKey = "agent:main:main";
    await withBootedGateway(
      async ({ configPath }) => {
        const realRead = io.readConfigFileSnapshotForWrite;
        let interleaved: Promise<unknown> | null = null;
        vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
          const result = await realRead(...args);
          interleaved ??= mutateConfigFile(
            (config) => {
              config.tools = { ...config.tools, deny: ["background-key"] };
              return true;
            },
            { label: "background" },
          );
          return result;
        });

        const rpc = call(deliveryLinkHandlers, "config.delivery.unpin", {
          sessionKey: mainKey,
          acknowledged_skills_loaded: true,
        });
        await rpc.done;
        const started = interleaved as Promise<unknown> | null;
        expect(started, "the interleaved writer never started").not.toBeNull();
        if (started) {
          await started;
        }

        expect(respondRefusals(rpc.respond)).toEqual([]);
        expect(rpc.respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, action: "removed" }));
        expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
        expect(readRoot(configPath).bindings ?? []).toEqual([]);
      },
      {
        rootDocument: {
          bindings: [
            {
              type: "delivery",
              sessionKey: mainKey,
              destination: { channel: "telegram", accountId: "bot-a", to: "555000123" },
            },
          ],
        },
      },
    );
  });

  it("cli/models.update serializes with a concurrent config writer instead of losing the CAS", async () => {
    await withBootedGateway(async ({ configPath }) => {
      const realRead = io.readConfigFileSnapshot;
      let interleaved: Promise<unknown> | null = null;
      vi.spyOn(io, "readConfigFileSnapshot").mockImplementation(async (...args) => {
        const result = await realRead(...args);
        interleaved ??= mutateConfigFile(
          (config) => {
            config.tools = { ...config.tools, deny: ["background-key"] };
            return true;
          },
          { label: "background" },
        );
        return result;
      });

      await updateConfig((cfg) => ({ ...cfg, update: { ...cfg.update, channel: "beta" } }));
      const started = interleaved as Promise<unknown> | null;
      expect(started, "the interleaved writer never started").not.toBeNull();
      if (started) {
        await started;
      }

      expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
      expect(readRoot(configPath).update?.channel).toBe("beta");
    });
  });

  it("cli/agents.pin-delivery serializes with a concurrent config writer instead of losing the CAS", async () => {
    const mainKey = "agent:main:main";
    await withBootedGateway(async ({ configPath }) => {
      const realRead = io.readConfigFileSnapshotForWrite;
      let interleaved: Promise<unknown> | null = null;
      vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
        const result = await realRead(...args);
        interleaved ??= mutateConfigFile(
          (config) => {
            config.tools = { ...config.tools, deny: ["background-key"] };
            return true;
          },
          { label: "background" },
        );
        return result;
      });

      const runtime = createTestRuntime();
      await agentsPinDeliveryCommand(
        { session: mainKey, channel: "telegram", account: "bot-a", to: "555000123" },
        runtime as never,
      );
      const started = interleaved as Promise<unknown> | null;
      expect(started, "the interleaved writer never started").not.toBeNull();
      if (started) {
        await started;
      }

      expect(runtime.exit).not.toHaveBeenCalled();
      expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
      expect(readRoot(configPath).bindings).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "delivery", sessionKey: mainKey })]),
      );
    });
  });

  it("cli/agents.bind and cli/agents.unbind serialize with a concurrent config writer", async () => {
    await withBootedGateway(async ({ configPath }) => {
      const realRead = io.readConfigFileSnapshot;
      let interleavedBind: Promise<unknown> | null = null;
      vi.spyOn(io, "readConfigFileSnapshot").mockImplementation(async (...args) => {
        const result = await realRead(...args);
        interleavedBind ??= mutateConfigFile(
          (config) => {
            config.tools = { ...config.tools, deny: ["background-key"] };
            return true;
          },
          { label: "background" },
        );
        return result;
      });

      const bindRuntime = createTestRuntime();
      await agentsBindCommand({ agent: "main", bind: ["telegram:alpha"] }, bindRuntime as never);
      const startedBind = interleavedBind as Promise<unknown> | null;
      expect(startedBind, "the interleaved bind writer never started").not.toBeNull();
      if (startedBind) {
        await startedBind;
      }

      expect(bindRuntime.exit).not.toHaveBeenCalled();
      expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
      expect(readRoot(configPath).bindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "route", match: expect.objectContaining({ channel: "telegram" }) }),
        ]),
      );

      let interleavedUnbind: Promise<unknown> | null = null;
      vi.mocked(io.readConfigFileSnapshot).mockImplementation(async (...args) => {
        const result = await realRead(...args);
        interleavedUnbind ??= mutateConfigFile(
          (config) => {
            config.tools = { ...config.tools, deny: ["background-key", "second-key"] };
            return true;
          },
          { label: "background" },
        );
        return result;
      });

      const unbindRuntime = createTestRuntime();
      await agentsUnbindCommand({ agent: "main", bind: ["telegram:alpha"] }, unbindRuntime as never);
      const startedUnbind = interleavedUnbind as Promise<unknown> | null;
      expect(startedUnbind, "the interleaved unbind writer never started").not.toBeNull();
      if (startedUnbind) {
        await startedUnbind;
      }

      expect(unbindRuntime.exit).not.toHaveBeenCalled();
      expect(readRoot(configPath).tools?.deny).toEqual(["background-key", "second-key"]);
      expect(readRoot(configPath).bindings ?? []).toEqual([]);
    });
  });

  it("cli/hooks.enable and cli/hooks.disable keep the other writer's change during a held refresh", async () => {
    await withBootedGateway(async ({ root, configPath }) => {
      const hookDir = path.join(root, "workspaces", "main", "hooks", "test-hook");
      fsSync.mkdirSync(hookDir, { recursive: true });
      fsSync.writeFileSync(
        path.join(hookDir, "HOOK.md"),
        `---\nname: test-hook\ndescription: Test hook\nmetadata: '{"playerOne":{"events":["command:new"]}}'\n---\n`,
        "utf-8",
      );
      fsSync.writeFileSync(path.join(hookDir, "handler.js"), "export default () => {};\n", "utf-8");

      const background = await backgroundWriteWithRefreshHeld(configPath);
      const enabled = enableHook("test-hook");
      try {
        await vi.waitFor(
          () => {
            expect(readRoot(configPath).hooks?.internal?.entries?.["test-hook"]?.enabled).toBe(true);
          },
          { timeout: 10_000, interval: 10 },
        );
      } finally {
        background.release();
      }
      await Promise.all([background.landed, enabled]);
      expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);

      const background2 = await backgroundWriteWithRefreshHeld(configPath);
      const disabled = disableHook("test-hook");
      try {
        await vi.waitFor(
          () => {
            expect(readRoot(configPath).hooks?.internal?.entries?.["test-hook"]?.enabled).toBe(false);
          },
          { timeout: 10_000, interval: 10 },
        );
      } finally {
        background2.release();
      }
      await Promise.all([background2.landed, disabled]);
      expect(readRoot(configPath).tools?.deny).toEqual(["background-key"]);
    });
  });

  it("cli/models.set matches loadValidConfig normalization on a legacy-shaped config on disk", async () => {
    await withBootedGateway(async ({ configPath }) => {
      const curated = realCatalogue.where(
        "a catalogue model with a curated alias",
        (row) => !row.id.includes("/") && Boolean(curatedAliasFor(row.provider, row.id)),
      );
      const curatedRef = `${curated.provider}/${curated.id}`;
      const curatedAlias = curatedAliasFor(curated.provider, curated.id);
      expect(curatedAlias).toBeTruthy();
      if (!curatedAlias) {
        return;
      }

      const current = JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
      current.agents = {
        ...(current.agents as Record<string, unknown> | undefined),
        defaults: {
          model: "easy-proxy/easy-proxy-model",
          models: {
            "easy-proxy/easy-proxy-model": { alias: "legacy-proxy" },
            [curatedRef]: {},
          },
        },
      };
      const legacyRaw = `${JSON.stringify(current, null, 2)}\n`;
      fsSync.writeFileSync(configPath, legacyRaw, "utf-8");

      // Capture the exact on-disk and loaded result that main produced via
      // loadValidConfigOrThrow() -> applyDefaultModelPrimaryUpdate -> writeConfigFile().
      const baseline = await io.readConfigFileSnapshotForWrite();
      const baselineNext = applyDefaultModelPrimaryUpdate({
        cfg: baseline.snapshot.config,
        modelRaw: curatedAlias,
        field: "model",
      });
      await io.writeConfigFile(baselineNext, baseline.writeOptions);
      const mainDisk = readRoot(configPath);
      const mainLoaded = await loadValidConfigOrThrow();

      // Restore the exact legacy file on disk and run modelsSetCommand through mutateConfigFile.
      fsSync.writeFileSync(configPath, legacyRaw, "utf-8");
      const runtime = createTestRuntime();
      await modelsSetCommand(curatedAlias, runtime as never);

      const actualDisk = readRoot(configPath);
      const actualLoaded = await loadValidConfigOrThrow();
      expect(actualDisk.agents?.defaults).toEqual(mainDisk.agents?.defaults);
      expect(actualLoaded.agents?.defaults).toEqual(mainLoaded.agents?.defaults);
      expect(actualDisk.agents?.defaults?.model).toEqual({ primary: curatedRef });
      expect(actualLoaded.agents?.defaults?.models).toEqual({
        "player-one-proxy/player-one-proxy-model": { alias: "legacy-proxy" },
        [curatedRef]: { alias: curatedAlias },
      });
    });
  });

  it("cli/hooks.enable and cli/hooks.disable report a retry hint on ConfigWriteConflictError", async () => {
    await withBootedGateway(async ({ root, configPath }) => {
      const hookDir = path.join(root, "workspaces", "main", "hooks", "test-hook");
      fsSync.mkdirSync(hookDir, { recursive: true });
      fsSync.writeFileSync(
        path.join(hookDir, "HOOK.md"),
        `---\nname: test-hook\ndescription: Test hook\nmetadata: '{"playerOne":{"events":["command:new"]}}'\n---\n`,
        "utf-8",
      );
      fsSync.writeFileSync(path.join(hookDir, "handler.js"), "export default () => {};\n", "utf-8");

      const realReadForWrite = io.readConfigFileSnapshotForWrite;
      let tamperSeq = 0;
      let armed = true;
      vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (options) => {
        const result = await realReadForWrite(options);
        if (armed) {
          armed = false;
          tamperSeq += 1;
          const disk = JSON.parse(fsSync.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
          disk.hooks = {
            internal: {
              enabled: true,
              entries: {
                "test-hook": { enabled: tamperSeq % 2 === 1, env: { CONFLICT_SEQ: String(tamperSeq) } },
              },
            },
          };
          fsSync.writeFileSync(configPath, `${JSON.stringify(disk, null, 2)}\n`, "utf-8");
        }
        return result;
      });

      await expect(enableHook("test-hook")).rejects.toThrow(
        "Config changed while updating hooks. Reload the config and retry.",
      );

      armed = true;
      await expect(disableHook("test-hook")).rejects.toThrow(
        "Config changed while updating hooks. Reload the config and retry.",
      );
    });
  });
});
