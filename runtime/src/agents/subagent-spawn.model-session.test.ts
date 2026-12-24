import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";

const callGatewayMock = vi.fn();
const updateSessionStoreMock = vi.fn();
const pruneLegacyStoreKeysMock = vi.fn();

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: {
        mainKey: "main",
        scope: "per-sender",
      },
      agents: {
        defaults: {
          workspace: os.tmpdir(),
        },
      },
    }),
  };
});

vi.mock("../config/sessions.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions.js")>();
  return {
    ...actual,
    updateSessionStoreKeys: (...args: unknown[]) => updateSessionStoreMock(...args),
  };
});

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...actual,
    resolveGatewaySessionStoreTarget: (params: { key: string }) => ({
      agentId: "main",
      storePath: "/tmp/subagent-spawn-model-session.json",
      canonicalKey: params.key,
      storeKeys: [params.key],
    }),
    pruneLegacyStoreKeys: (...args: unknown[]) => pruneLegacyStoreKeysMock(...args),
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return {
    ...actual,
    countActiveRunsForSession: () => 0,
    registerSubagentRun: () => {},
  };
});

vi.mock("./subagent-announce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-announce.js")>();
  return {
    ...actual,
    buildSubagentSystemPrompt: () => "system-prompt",
  };
});

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

describe("spawnSubagentDirect runtime model persistence", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests();
    callGatewayMock.mockReset();
    updateSessionStoreMock.mockReset();
    pruneLegacyStoreKeysMock.mockReset();

    callGatewayMock.mockImplementation(async (opts: { method?: string }) => {
      if (opts.method === "sessions.patch") {
        return { ok: true };
      }
      if (opts.method === "sessions.delete") {
        return { ok: true };
      }
      if (opts.method === "agent") {
        return { runId: "run-1", status: "accepted", acceptedAt: 1000 };
      }
      return {};
    });

    updateSessionStoreMock.mockImplementation(
      async ({ mutate }: { mutate: (store: Record<string, Record<string, unknown>>) => unknown }) => {
        const store: Record<string, Record<string, unknown>> = {};
        await mutate(store);
        return store;
      },
    );
  });

  it("persists runtime model fields on the child session before starting the run", async () => {
    const operations: string[] = [];
    callGatewayMock.mockImplementation(async (opts: { method?: string }) => {
      operations.push(`gateway:${opts.method ?? "unknown"}`);
      if (opts.method === "sessions.patch") {
        return { ok: true };
      }
      if (opts.method === "agent") {
        return { runId: "run-1", status: "accepted", acceptedAt: 1000 };
      }
      if (opts.method === "sessions.delete") {
        return { ok: true };
      }
      return {};
    });
    let persistedStore: Record<string, Record<string, unknown>> | undefined;
    updateSessionStoreMock.mockImplementation(
      async ({ mutate }: { mutate: (store: Record<string, Record<string, unknown>>) => unknown }) => {
        operations.push("store:update");
        const store: Record<string, Record<string, unknown>> = {};
        await mutate(store);
        persistedStore = store;
        return store;
      },
    );

    const result = await spawnSubagentDirect(
      {
        task: "test",
        model: "openai-codex/gpt-5.4",
      },
      {
        agentSessionKey: "agent:main:main",
        agentChannel: "discord",
      },
    );

    expect(result).toMatchObject({
      status: "accepted",
      modelApplied: true,
    });
    expect(updateSessionStoreMock).toHaveBeenCalledTimes(1);
    const [persistedKey, persistedEntry] = Object.entries(persistedStore ?? {})[0] ?? [];
    expect(persistedKey).toMatch(/^agent:main:subagent:/);
    expect(persistedEntry).toMatchObject({
      modelProvider: "openai-codex",
      model: "gpt-5.4",
    });
    expect(pruneLegacyStoreKeysMock).toHaveBeenCalledTimes(1);
    expect(operations.indexOf("gateway:sessions.patch")).toBeGreaterThan(-1);
    expect(operations.indexOf("store:update")).toBeGreaterThan(operations.indexOf("gateway:sessions.patch"));
    expect(operations.indexOf("gateway:agent")).toBeGreaterThan(operations.indexOf("store:update"));
  });
  it("starts the child on Auto: the flag rides the first patch, and no model or effort is resolved", async () => {
    const patches: Record<string, unknown>[] = [];
    let agentParams: Record<string, unknown> | undefined;
    callGatewayMock.mockImplementation(async (opts: { method?: string; params?: Record<string, unknown> }) => {
      if (opts.method === "sessions.patch") {
        patches.push(opts.params ?? {});
        return { ok: true };
      }
      if (opts.method === "agent") {
        agentParams = opts.params;
        return { runId: "run-1", status: "accepted", acceptedAt: 1000 };
      }
      return { ok: true };
    });

    const result = await spawnSubagentDirect(
      { task: "Plan the migration", autoModel: true },
      { agentSessionKey: "agent:main:main", agentChannel: "discord" },
    );

    expect(result).toMatchObject({ status: "accepted" });
    const first = patches[0];
    expect(first).toMatchObject({ autoModel: true });
    expect(first).not.toHaveProperty("model");
    expect(first).not.toHaveProperty("thinkingLevel");
    expect(agentParams?.thinking).toBeUndefined();
  });

  it("refuses Auto beside a named model or effort, creating nothing", async () => {
    for (const named of [{ model: "openai-codex/gpt-5.4" }, { thinking: "high" }]) {
      const result = await spawnSubagentDirect(
        { task: "test", autoModel: true, ...named },
        { agentSessionKey: "agent:main:main", agentChannel: "discord" },
      );
      expect(result).toMatchObject({ status: "error" });
      expect(String((result as { error?: string }).error)).toContain("autoModel chooses the model and the effort");
    }
    expect(callGatewayMock).not.toHaveBeenCalled();
  });

  it("unwinds the half-made child when sessions.patch refuses Auto", async () => {
    const methods: string[] = [];
    callGatewayMock.mockImplementation(async (opts: { method?: string; params?: Record<string, unknown> }) => {
      methods.push(opts.method ?? "");
      if (opts.method === "sessions.patch" && opts.params?.autoModel === true) {
        throw new Error("Auto needs a decision model connected (Admin, Decision Models)");
      }
      return { ok: true };
    });

    const result = await spawnSubagentDirect(
      { task: "test", autoModel: true },
      { agentSessionKey: "agent:main:main", agentChannel: "discord" },
    );

    expect(result).toMatchObject({ status: "error" });
    expect(String((result as { error?: string }).error)).toContain("decision model");
    expect(methods).toContain("sessions.delete");
    expect(methods).not.toContain("agent");
  });
  it("labels an account its model names as the spawn's, so the child's row never reads it as a person's pick", async () => {
    const modelPatches = async (model: string) => {
      callGatewayMock.mockClear();
      const result = await spawnSubagentDirect(
        { task: "test", model },
        { agentSessionKey: "agent:main:main", agentChannel: "discord" },
      );
      expect(result).toMatchObject({ status: "accepted" });
      return callGatewayMock.mock.calls
        .map(([opts]) => opts as { method?: string; params?: Record<string, unknown> })
        .filter((opts) => opts.method === "sessions.patch" && typeof opts.params?.model === "string")
        .map((opts) => opts.params ?? {});
    };

    const withAccount = await modelPatches("openai-codex/gpt-5.4@openai-codex:work");
    expect(withAccount).toHaveLength(1);
    expect(withAccount[0]).toMatchObject({
      model: "openai-codex/gpt-5.4@openai-codex:work",
      accountPinSource: "spawn",
    });

    const withoutAccount = await modelPatches("openai-codex/gpt-5.4");
    expect(withoutAccount).toHaveLength(1);
    expect(withoutAccount[0]).not.toHaveProperty("accountPinSource");
  });
});
