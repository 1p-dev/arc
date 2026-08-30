import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../easyclaw/src/engram/coordinator-bridge.js", () => ({
  readCoordinatedMemoryState: vi.fn(async (slug: string) => ({
    settings: {
      sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 },
    },
    coordinator: {
      lastSleepAt: null,
      lastStartedAt: null,
      faultAt: slug === "shared" ? "2026-07-21T08:00:00.000Z" : null,
      faultReason: slug === "shared" ? "The inbox could not be cleared." : null,
    },
    queue: slug === "shared"
      ? {
          status: "running",
          sessionKey: "agent:engram:sleep:shared:queue-1",
          startedAt: 100,
          queuedAt: 50,
        }
      : null,
  })),
  readCoordinatedMemoryStates: vi.fn(async (slugs: string[]) => new Map(
    slugs.map((slug) => [slug, {
      settings: {
        sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 },
      },
      coordinator: {
        lastSleepAt: null,
        lastStartedAt: null,
        faultAt: slug === "shared" ? "2026-07-21T08:00:00.000Z" : null,
        faultReason: slug === "shared" ? "The inbox could not be cleared." : null,
      },
      queue: slug === "shared"
        ? {
            status: "running",
            sessionKey: "agent:engram:sleep:shared:queue-1",
            startedAt: 100,
            queuedAt: 50,
          }
        : null,
    }]),
  )),
  readCoordinatedMemorySettings: vi.fn(async () => ({
    sleep: { enabled: true, threshold_files: 10, threshold_minutes: 60 },
  })),
  triggerCoordinatedSleep: vi.fn(),
  writeCoordinatedMemorySettings: vi.fn(),
}));

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "easy/plugin-sdk/easy-orchestration-db";
import { memorySystemsHandlers } from "../../easyclaw/src/gateway/server-methods/memory-systems.js";
import {
  createMemorySystemGetTool,
  createMemorySystemListTool,
} from "../../easyclaw/src/knowledge/memory-system-manage.js";
import { createSaveMemoryTool } from "../../easyclaw/src/agents/memory/save-memory.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "memory-global-access-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  const now = new Date().toISOString();
  const insert = getDb().prepare(`INSERT INTO memory_systems (
    slug, workspace_path, system_root, audience, purpose, categories, access_json,
    is_legacy_engram, created_at, updated_at, space_kind, owner_agent_id
  ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, 0, ?, ?, ?, ?)`);
  insert.run(
    "shared",
    directory,
    join(directory, "shared"),
    JSON.stringify({ audience: "internal", owners: [], agents: { "*": { r: false, w: false, s: false } } }),
    now,
    now,
    "shared",
    null,
  );
  insert.run(
    "primary",
    directory,
    join(directory, "primary"),
    JSON.stringify({ audience: "internal", owners: ["main"], agents: { "*": { r: false, w: false, s: false } } }),
    now,
    now,
    "agent",
    "main",
  );
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

// `ok()` in memory-system-manage builds its payload from a Record<string,
// unknown>, so the result type keeps only `status`: the list has to be read back
// with a check, which also names the failure when the tool answers with an error.
function systemsOf(result: unknown): Array<Record<string, unknown>> {
  const systems = (result as { systems?: unknown }).systems;
  if (!Array.isArray(systems)) {
    throw new Error(`expected a systems list, got ${JSON.stringify(result)}`);
  }
  return systems as Array<Record<string, unknown>>;
}

describe("global Memory access RPCs", () => {
  it("lists bulk global state and enforces confirmation and shared-only scope", async () => {
    const handlers = new Map<string, (input: any) => Promise<void>>();
    // A core handler table now, not a plugin registrar: copy it in.
    for (const [name, handler] of Object.entries(memorySystemsHandlers)) {
      handlers.set(name, handler as (input: any) => Promise<void>);
    }

    const request = async (name: string, params: Record<string, unknown> = {}) => {
      let response: { ok: boolean; payload: any } | undefined;
      await handlers.get(name)!({
        params,
        respond(ok: boolean, payload: any) { response = { ok, payload }; },
      });
      return response!;
    };

    expect(await request("memory_systems.global_access_set", {
      slug: "shared",
      enabled: true,
      linkPolicy: "manage",
    })).toMatchObject({ ok: false });
    expect(await request("memory_systems.global_access_set", {
      slug: "shared",
      enabled: true,
      linkPolicy: "use",
    })).toEqual({
      ok: true,
      payload: { enabled: true, linkPolicy: "use" },
    });
    expect(await createSaveMemoryTool(undefined, { agentId: "worker" }).execute("call", {
      target_slug: "shared",
    })).toMatchObject({
      status: "error",
      error: "write_access_denied",
    });
    expect(await request("memory_systems.global_access_set", {
      slug: "shared",
      enabled: true,
      linkPolicy: "manage",
      confirmGlobalWrite: true,
    })).toEqual({
      ok: true,
      payload: { enabled: true, linkPolicy: "manage" },
    });
    expect(await request("memory_systems.global_access_get", { slug: "shared" })).toEqual({
      ok: true,
      payload: { enabled: true, linkPolicy: "manage" },
    });
    const listed = await request("memory_systems.list");
    expect(listed.payload.systems).toEqual(expect.arrayContaining([
      expect.objectContaining({
        slug: "shared",
        sleep_running: true,
        sleep_queue_status: "running",
        sleep_session_key: "agent:engram:sleep:shared:queue-1",
        sleep_fault_at: "2026-07-21T08:00:00.000Z",
        sleep_fault_reason: "The inbox could not be cleared.",
        global_access: { enabled: true, linkPolicy: "manage" },
      }),
      expect.objectContaining({
        slug: "primary",
        global_access: { enabled: false, linkPolicy: "use" },
      }),
    ]));
    expect(listed.payload).toMatchObject({
      running_slug: "shared",
      running_slugs: ["shared"],
      running_session_key: "agent:engram:sleep:shared:queue-1",
    });
    expect(await request("memory_systems.global_access_set", {
      slug: "primary",
      enabled: true,
      linkPolicy: "use",
    })).toMatchObject({ ok: false });
    expect(await request("memory_systems.update_access", {
      slug: "shared",
      access: {
        audience: "internal",
        owners: ["new-owner"],
        agents: { "*": { r: false, w: false, s: false } },
      },
    })).toMatchObject({
      ok: false,
      payload: { error: "owner_access_creation_disabled" },
    });

    const agentList = await createMemorySystemListTool().execute();
    expect(agentList).toMatchObject({ status: "ok", count: 2 });
    const listedSystems = systemsOf(agentList);
    expect(listedSystems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: "shared",
          sleep_running: true,
          sleep_queue_status: "running",
          global_access: { enabled: true, linkPolicy: "manage" },
        }),
      ]),
    );
    expect(listedSystems.every((system) => !("system_root" in system))).toBe(true);

    await expect(createMemorySystemGetTool().execute("call", { slug: "shared" })).resolves.toMatchObject({
      status: "ok",
      sleep_running: true,
      sleep_queue_status: "running",
      sleep_session_key: "agent:engram:sleep:shared:queue-1",
    });
  });
});
