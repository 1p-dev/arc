import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { DEFAULT_PROJECT_ID, PROJECT_MAX_DEPTH, listProjects, setSystemAgentIds } from "../../projects/store.js";
import { projectSetupHandlers } from "./project-setup.js";
import { projectsHandlers } from "./projects.js";
import type { GatewayRequestHandlers } from "./types.js";

let directory = "";
let previousWorkspaceBase: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-project-parents-rpc-"));
  previousWorkspaceBase = process.env.WORKSPACE_BASE_PATH;
  process.env.WORKSPACE_BASE_PATH = join(directory, "workspace-base");
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
});

afterEach(() => {
  setSystemAgentIds([]);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (previousWorkspaceBase === undefined) {
    delete process.env.WORKSPACE_BASE_PATH;
  } else {
    process.env.WORKSPACE_BASE_PATH = previousWorkspaceBase;
  }
  rmSync(directory, { recursive: true, force: true });
});

type Answer = { ok: boolean; payload?: unknown; error?: { message?: string } };

async function callOn(handlers: GatewayRequestHandlers, method: string, params: Record<string, unknown>) {
  let result: Answer | undefined;
  await handlers[method]({
    params,
    respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
      result = { ok, payload, error };
    },
  } as never);
  if (!result) {
    throw new Error(`${method} did not respond`);
  }
  return result;
}

const call = (method: string, params: Record<string, unknown> = {}) => callOn(projectsHandlers, method, params);

async function create(name: string, parentId?: string | null): Promise<string> {
  const result = await call("project.create", { name, ...(parentId !== undefined ? { parentId } : {}) });
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return (result.payload as { project: { id: string } }).project.id;
}

describe("project parents over the gateway", () => {
  it("project.create and project.update take parentId and answer refusals with a code and a sentence", async () => {
    const g1 = await create("Northwind Holding");
    const europe = await create("Europe", g1);
    const acme = await create("Acme Ltd", europe);
    expect(await call("project.update", { projectId: europe, parentId: null })).toMatchObject({
      ok: true,
      payload: { project: { id: europe, parentId: null } },
    });
    expect(await call("project.update", { projectId: europe, parentId: g1 })).toMatchObject({
      ok: true,
      payload: { project: { parentId: g1 } },
    });

    const refusals: Array<[string, Record<string, unknown>, string, RegExp]> = [
      [
        "project.create",
        { name: "Too Deep", parentId: acme },
        "project_parent_too_deep",
        /^Projects go at most 3 levels deep\. Acme Ltd is at level 3, so Too Deep would reach level 4\.$/,
      ],
      ["project.update", { projectId: g1, parentId: acme }, "project_parent_cycle", /sub-projects/],
      ["project.update", { projectId: g1, parentId: g1 }, "project_parent_cycle", /own parent/],
      ["project.update", { projectId: g1, parentId: DEFAULT_PROJECT_ID }, "project_parent_default_project", /Default/],
      ["project.create", { name: "Ghost", parentId: "../../etc/passwd" }, "project_parent_invalid", /not found/],
      ["project.create", { name: "Typed", parentId: 7 }, "project_parent_invalid", /not found/],
      ["project.delete", { projectId: g1 }, "project_has_children", /^Move Europe out of Northwind Holding first\.$/],
    ];
    for (const [method, params, code, sentence] of refusals) {
      const result = await call(method, params);
      expect(result.ok, `${method} ${code}`).toBe(false);
      expect(result.payload, `${method} ${code}`).toMatchObject({
        error: code,
        message: expect.stringMatching(sentence),
      });
    }
    expect(listProjects().map((project) => project.name)).not.toContain("Too Deep");
  });

  it("project.list carries parentId and maxProjectDepth", async () => {
    const g1 = await create("Northwind Holding");
    const europe = await create("Europe", g1);
    const result = await call("project.list");
    expect(result.ok).toBe(true);
    const payload = result.payload as {
      projects: Array<{ id: string; parentId: string | null }>;
      maxProjectDepth: number;
    };
    expect(payload.maxProjectDepth).toBe(PROJECT_MAX_DEPTH);
    expect(payload.projects.find((project) => project.id === europe)?.parentId).toBe(g1);
    expect(payload.projects.find((project) => project.id === DEFAULT_PROJECT_ID)?.parentId).toBeNull();
  });

  it("project.get returns ancestors nearest first and children", async () => {
    const g1 = await create("Northwind Holding");
    const europe = await create("Europe", g1);
    const acme = await create("Acme Ltd", europe);
    const beta = await create("Beta GmbH", g1);
    expect((await call("project.get", { projectId: acme })).payload).toMatchObject({
      ancestors: [
        { id: europe, name: "Europe", depth: 1 },
        { id: g1, name: "Northwind Holding", depth: 2 },
      ],
      children: [],
    });
    expect((await call("project.get", { projectId: g1 })).payload).toMatchObject({
      ancestors: [],
      children: [
        { id: beta, name: "Beta GmbH" },
        { id: europe, name: "Europe" },
      ],
    });
  });

  it("project.setup.create refuses a bad parent before provisioning", async () => {
    const g1 = await create("Northwind Holding");
    const europe = await create("Europe", g1);
    const acme = await create("Acme Ltd", europe);
    const result = await callOn(projectSetupHandlers, "project.setup.create", { name: "Lisbon", parentId: acme });
    expect(result).toMatchObject({
      ok: false,
      payload: { error: "project_parent_too_deep", message: expect.stringMatching(/at most 3 levels/) },
    });
    expect(listProjects().map((project) => project.name)).not.toContain("Lisbon");
  });
});
