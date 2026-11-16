import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";

/**
 * The name and description a spawning agent gives the helper chat it creates.
 *
 * Asserted at the spawn function rather than at the tool, because this is the
 * funnel all three subagent spawners land on (the tool, `/subagents spawn` and
 * the plugin RPC), and it is where the fallback lives.
 */

const callGatewayMock = vi.fn();
const updateSessionStoreMock = vi.fn();

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: { defaults: { workspace: os.tmpdir() } },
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
      storePath: "/tmp/subagent-spawn-title.json",
      canonicalKey: params.key,
      storeKeys: [params.key],
    }),
    pruneLegacyStoreKeys: () => {},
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

type GatewayCall = { method?: string; params?: Record<string, unknown> };

function callsTo(method: string): Array<Record<string, unknown>> {
  return callGatewayMock.mock.calls
    .map(([opts]) => opts as GatewayCall)
    .filter((opts) => opts.method === method)
    .map((opts) => opts.params ?? {});
}

describe("a spawned helper chat is named by its spawner", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests();
    callGatewayMock.mockReset();
    updateSessionStoreMock.mockReset();
    callGatewayMock.mockImplementation(async (opts: GatewayCall) => {
      if (opts.method === "agent") {
        return { runId: "run-1", status: "accepted", acceptedAt: 1000 };
      }
      return { ok: true };
    });
    updateSessionStoreMock.mockImplementation(
      async ({ mutate }: { mutate: (store: Record<string, Record<string, unknown>>) => unknown }) => {
        const store: Record<string, Record<string, unknown>> = {};
        await mutate(store);
        return store;
      },
    );
  });

  it("writes the title and the description it was given", async () => {
    const result = await spawnSubagentDirect(
      {
        task: "Rewrite the settings page so it stops flashing on load.",
        title: "Working on UI",
        description: "Rebuilding the settings page so it loads without a flash.",
      },
      { agentSessionKey: "agent:main:main" },
    );
    expect(result).toMatchObject({ status: "accepted" });

    // The description rides the patch that creates the row.
    expect(
      callsTo("sessions.patch").some(
        (params) => params.description === "Rebuilding the settings page so it loads without a flash.",
      ),
    ).toBe(true);
    // The title goes through the title authority, with a provenance the
    // auto-titler cannot replace.
    expect(callsTo("sessions.title.set")).toEqual([
      expect.objectContaining({ title: "Working on UI", source: "auto" }),
    ]);
    // The first task is the starting session's message, said so: a caller that
    // declares nothing left it to the agent method, which took it for a
    // person's and the new chat for one a person had written in.
    expect(callsTo("agent")).toEqual([
      expect.objectContaining({
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "sessions_spawn" },
      }),
    ]);
  });

  it("falls back to the first line of the task, so the chat is never untitled", async () => {
    await spawnSubagentDirect(
      { task: "Chase the login bug\nStart with the session cookie." },
      { agentSessionKey: "agent:main:main" },
    );
    expect(callsTo("sessions.title.set")).toEqual([
      expect.objectContaining({ title: "Chase the login bug", source: "auto" }),
    ]);
    expect(callsTo("sessions.patch").every((params) => params.description === undefined)).toBe(true);
  });
});
