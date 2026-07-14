import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, getDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  getAgentMemorySystemSourceIds,
  upsertSource,
} from "../../plugin/src/context-sources.js";
import { createProject, setEntityProjects } from "../../plugin/src/projects.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "project-memory-sources-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("project-aware memory source fan-out", () => {
  it("filters linked memory spaces before applying the existing agent ACL", () => {
    const one = createProject({ name: "Memory one" });
    const two = createProject({ name: "Memory two" });
    const db = getDb();
    const now = new Date().toISOString();
    const insert = db.prepare(`INSERT INTO memory_systems (
      slug, workspace_path, system_root, audience, purpose, categories, access_json,
      fold_project, fold_project_id, is_legacy_engram, created_at, updated_at
    ) VALUES (?, ?, ?, 'internal', NULL, '[]', ?, ?, ?, 0, ?, ?)`);
    for (const [slug, foldId, owners] of [
      ["memory-one", "fold-one", ["main"]],
      ["memory-two", "fold-two", ["main"]],
      ["denied", "fold-denied", ["other"]],
    ] as const) {
      insert.run(
        slug,
        join(directory, slug, "workspace"),
        join(directory, slug, "memory"),
        JSON.stringify({ audience: "internal", owners, agents: { "*": { r: false, w: false, s: false } } }),
        slug,
        foldId,
        now,
        now,
      );
      upsertSource({ id: `fold:${slug}`, type: "fold", name: slug, config: { projectId: foldId } });
    }
    setEntityProjects("memory", "memory-one", [one.id]);
    setEntityProjects("memory", "memory-two", [two.id]);
    setEntityProjects("memory", "denied", [one.id]);

    expect(getAgentMemorySystemSourceIds("main")).toEqual(["fold:memory-one", "fold:memory-two"]);
    expect(getAgentMemorySystemSourceIds("main", one.id)).toEqual(["fold:memory-one"]);
    expect(getAgentMemorySystemSourceIds("main", two.id)).toEqual(["fold:memory-two"]);
  });
});
