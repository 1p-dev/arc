import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A job's basePath entitlement matches the job's persisted workspace refs
 * against the Workspace record. A ref that names no workspaceId is matched by
 * its `uri`: the path the job row stored when it was created, against the
 * localPath the Workspace record carries now. Two routes to one directory, so
 * the comparison was in the resolve-then-equality backlog -- an alias or a
 * symlinked component on either side made one directory read as two and the
 * caller lost an entitlement it holds.
 *
 * The symlink here is real; only the two stores and the db behind them are
 * doubled.
 */

const fixture = vi.hoisted(() => ({
  workspace: undefined as Record<string, unknown> | undefined,
  jobWorkspaces: "[]",
}));

vi.mock("./manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  workspaceGet: async () => fixture.workspace,
  workspaceList: async () => (fixture.workspace ? [fixture.workspace] : []),
}));

vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSessionProjectId: () => null,
  getGlobalLink: () => null,
  listProjectsForEntity: () => [],
  getProjectLink: () => null,
  resolveEntityLinks: (input: { entityType: string }) =>
    input.entityType === "job"
      ? [
          {
            entityType: "job" as const,
            entityId: "job-1",
            access: "manage" as const,
            projectAccess: "manage" as const,
            globalAccess: null,
            projectIds: ["p-1"],
            global: false,
          },
        ]
      : [],
}));

vi.mock("../player-one-db/orchestration-store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getOrchestrationDb: () => ({
    prepare: () => ({
      get: () => ({ id: "job-1", workspaces: fixture.jobWorkspaces }),
    }),
  }),
}));

import { requireWorkspaceBasePathAccess } from "./access.js";

let scratch = "";
let realRoot = "";
let aliasedRoot = "";

const context = { projectId: "p-1", sandboxed: true } as const;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-job-ref-"));
  realRoot = path.join(scratch, "real", "ws");
  fs.mkdirSync(path.join(realRoot, "job-1"), { recursive: true });
  // The other spelling of the same directory, exactly as an aliased config home
  // gives a persisted row and a derived one two names for one place.
  aliasedRoot = path.join(scratch, "alias");
  fs.symlinkSync(path.join(scratch, "real"), aliasedRoot);
  fixture.workspace = { id: "ws-1", kind: "project", localPath: realRoot };
  fixture.jobWorkspaces = "[]";
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("a job workspace ref matches the Workspace by where its uri lands", () => {
  it("entitles the caller when the ref carries the other spelling of the root", async () => {
    fixture.jobWorkspaces = JSON.stringify([{ uri: path.join(aliasedRoot, "ws"), path: "job-1" }]);

    const access = await requireWorkspaceBasePathAccess("ws-1", "job-1", context, "use");

    expect(access.entitlement).toBe("job");
    expect(access.basePath).toBe("job-1");
  });

  it("entitles the caller when the ref carries the root itself", async () => {
    fixture.jobWorkspaces = JSON.stringify([{ uri: realRoot, path: "job-1" }]);

    const access = await requireWorkspaceBasePathAccess("ws-1", "job-1", context, "use");

    expect(access.entitlement).toBe("job");
  });

  // The control: a ref that names a genuinely different directory is still no
  // entitlement, which is what the comparison is there for.
  it("refuses a ref that points somewhere else", async () => {
    fixture.jobWorkspaces = JSON.stringify([{ uri: path.join(scratch, "real", "other"), path: "job-1" }]);

    await expect(requireWorkspaceBasePathAccess("ws-1", "job-1", context, "use")).rejects.toThrow();
  });
});
