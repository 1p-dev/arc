import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../plugin/src/subagentRuntimeFallback.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import { registerMemorySystemsRpcs } from "../../plugin/src/rpc/memory-systems.js";
import { createMemorySystemListTool } from "../../plugin/src/tools/memory-system-manage.js";
import { createSaveMemoryTool } from "../../plugin/src/tools/save-memory.js";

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

describe("global Memory access RPCs", () => {
  it("lists bulk global state and enforces confirmation and shared-only scope", async () => {
    const handlers = new Map<string, (input: any) => Promise<void>>();
    registerMemorySystemsRpcs({
      logger: { info() {}, warn() {} },
      registerGatewayMethod(name: string, handler: (input: any) => Promise<void>) {
        handlers.set(name, handler);
      },
    } as any);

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
        global_access: { enabled: true, linkPolicy: "manage" },
      }),
      expect.objectContaining({
        slug: "primary",
        global_access: { enabled: false, linkPolicy: "use" },
      }),
    ]));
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
    expect(agentList.systems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: "shared",
          global_access: { enabled: true, linkPolicy: "manage" },
        }),
      ]),
    );
    expect(
      (agentList.systems as Array<Record<string, unknown>>).every(
        (system) => !("system_root" in system),
      ),
    ).toBe(true);
  });
});
