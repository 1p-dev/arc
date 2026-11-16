/**
 * `job.workspace.list`, `job.workspace.search`, `job.workspace.download` and
 * `job.workspace.upload` use a job's Workspace. Like the Files page's own RPCs, none of them may name or
 * return anything that sits outside the Workspace root, however it is reached
 * through a symbolic link. A link that stays inside is read as before.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { saveJob } from "../../runtime/src/jobs/store/jobs.js";
import { registerJobRpcs } from "../../runtime/src/jobs/rpc-job.js";
import type { Job } from "../../runtime/src/orchestration/types.js";

let directory: string;
let workspaceDir: string;
let outsideDir: string;
let handlers: Map<string, (ctx: any) => unknown>;

function makeJob(id: string, uri: string): Job {
  return {
    id,
    title: `Probe ${id}`,
    description: "...",
    status: "active",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    workspaces: [{ provider: "local", uri }],
    team: {
      coordinator: { agentId: "coordinator", role: "Coordinator", mode: "normal" },
      members: [],
      config: { planApproval: false },
    },
    runs: [],
  } as Job;
}

async function call(method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: any } | undefined;
  await handlers.get(method)?.({
    params,
    respond: (ok: boolean, payload: unknown) => {
      response = { ok, payload };
    },
  });
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "job-workspace-links-"));
  workspaceDir = path.join(directory, "ws");
  outsideDir = path.join(directory, "outside");
  fs.mkdirSync(path.join(workspaceDir, "docs"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, "docs", "inner-needle.md"), "needle\n");
  fs.writeFileSync(path.join(outsideDir, "outer-needle.md"), "needle\n");
  fs.symlinkSync(outsideDir, path.join(workspaceDir, "out"));
  fs.symlinkSync(path.join(outsideDir, "outer-needle.md"), path.join(workspaceDir, "out-file.md"));
  fs.symlinkSync(path.join(workspaceDir, "docs"), path.join(workspaceDir, "in"));
  setDbPathForTests(path.join(directory, "orchestration.db"));
  handlers = new Map();
  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: (ctx: any) => unknown) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn() },
  } as never);
  await saveJob(makeJob("linked", workspaceDir));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("a job workspace read never reaches outside the root through a link", () => {
  it("list skips entries that link outside, keeps one that stays inside, and refuses a path that links out", async () => {
    const listed = await call("job.workspace.list", { jobId: "linked", path: "" });
    expect(listed.ok).toBe(true);
    const names = listed.payload.entries.map((entry: { name: string }) => entry.name);
    expect(names).not.toContain("out");
    expect(names).not.toContain("out-file.md");
    expect(names).toEqual(expect.arrayContaining(["docs", "in"]));

    const refused = await call("job.workspace.list", { jobId: "linked", path: "out" });
    expect(refused.ok).toBe(false);
    expect(refused.payload.error).toBe("workspace_error");
  });

  it("search names nothing from outside, refuses a start path that links out and searches one that stays inside", async () => {
    const root = await call("job.workspace.search", { jobId: "linked", query: "needle" });
    expect(root.ok).toBe(true);
    expect(root.payload.hits.map((hit: { path: string }) => hit.path)).toEqual(["docs/inner-needle.md"]);

    const refused = await call("job.workspace.search", { jobId: "linked", query: "needle", path: "out" });
    expect(refused.ok).toBe(false);

    const inside = await call("job.workspace.search", { jobId: "linked", query: "needle", path: "in" });
    expect(inside.ok).toBe(true);
    expect(inside.payload.hits).toHaveLength(1);
  });

  it("download refuses a file that is a link out, or sits under one, and returns no bytes", async () => {
    for (const file of ["out-file.md", "out/outer-needle.md"]) {
      const refused = await call("job.workspace.download", { jobId: "linked", path: file });
      expect(refused.ok, file).toBe(false);
      expect(JSON.stringify(refused.payload), file).not.toContain("contentBase64");
    }
    const plain = await call("job.workspace.download", { jobId: "linked", path: "docs/inner-needle.md" });
    expect(plain.ok).toBe(true);
    expect(Buffer.from(plain.payload.contentBase64, "base64").toString("utf8")).toBe("needle\n");
  });

  it("upload refuses a file that is a link out, or sits under one, and writes nothing outside", async () => {
    const bytes = Buffer.from("overwritten\n").toString("base64");
    for (const file of ["out-file.md", "out/outer-needle.md", "out/new.md"]) {
      const refused = await call("job.workspace.upload", { jobId: "linked", path: file, contentBase64: bytes });
      expect(refused.ok, file).toBe(false);
    }
    expect(fs.readFileSync(path.join(outsideDir, "outer-needle.md"), "utf8")).toBe("needle\n");
    expect(fs.existsSync(path.join(outsideDir, "new.md"))).toBe(false);

    const plain = await call("job.workspace.upload", { jobId: "linked", path: "docs/fresh.md", contentBase64: bytes });
    expect(plain.ok).toBe(true);
    expect(fs.readFileSync(path.join(workspaceDir, "docs", "fresh.md"), "utf8")).toBe("overwritten\n");
  });
});
