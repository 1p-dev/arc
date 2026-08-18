import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The Sandy incident (2026-08-18): main created a sandboxed agent's primary
// Memory Space and was then (correctly) denied the save_memory seed -- a
// primary follows its canonical owner, and the jailed owner cannot receive a
// paste from its creator either. `seed_files` is the supported create-time
// channel for that initial content: written into memory/inbox/ as the Space
// is born, before the ownership contract has anyone to exclude.

let stateDir: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-seed-"));
  for (const key of ["OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "FOLD_URL", "FOLD_TOKEN"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = path.join(stateDir, "missing-openclaw.json");
  delete process.env.FOLD_URL;
  delete process.env.FOLD_TOKEN;

  const { setDbPathForTests } = await import("../../plugin/src/db.js");
  setDbPathForTests(path.join(stateDir, "orchestration.db"));
});

afterAll(async () => {
  const { closeDb, setDbPathForTests } = await import("../../plugin/src/db.js");
  closeDb();
  setDbPathForTests(null);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function seedAgentWorkspace(db: DatabaseSync, agentId: string, localPath: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO workspaces
       (id, slug, name, localPath, isDefault, isManual, isPinned,
        createdAt, updatedAt, agentId, kind)
     VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 'agent')`,
  ).run(`ws-${agentId}`, agentId, agentId, localPath, now, now, agentId);
}

describe("memory_system_create seed_files", () => {
  it("writes seeds into memory/inbox at create time for another agent's primary", async () => {
    const { getDb } = await import("../../plugin/src/db.js");
    const { createMemorySystemCreateTool } = await import("../../plugin/src/tools/memory-system-create.js");

    const workspace = path.join(stateDir, "agent-sandy");
    seedAgentWorkspace(getDb(), "sandy", workspace);
    const result = await createMemorySystemCreateTool().execute("test", {
      slug: "sandy-memory",
      owner_agent: "sandy",
      audience: "public",
      title: "Sandy Test Memory",
      readme: "# Sandy Test Memory\n\nCustomer-safe diagnostic context.",
      seed_files: [
        { name: "diagnostic-contract", content: "# Diagnostic contract\n\nWhat Sandy may disclose." },
        { name: "notes.txt", content: "plain text seed" },
      ],
    }) as { status?: string; wrote?: string[] };

    expect(result.status).toBe("ok");
    const inbox = path.join(workspace, "memory", "memory", "inbox");
    expect(fs.readFileSync(path.join(inbox, "diagnostic-contract.md"), "utf8"))
      .toContain("What Sandy may disclose.");
    expect(fs.readFileSync(path.join(inbox, "notes.txt"), "utf8")).toBe("plain text seed\n");
    expect(result.wrote).toContain(path.join("memory", "inbox", "diagnostic-contract.md"));
  });

  it("rejects path-shaped and oversized seed names, and reports refresh skips", async () => {
    const { getDb } = await import("../../plugin/src/db.js");
    const { createMemorySystemCreateTool } = await import("../../plugin/src/tools/memory-system-create.js");
    const tool = createMemorySystemCreateTool();

    seedAgentWorkspace(getDb(), "reject", path.join(stateDir, "agent-reject"));
    const traversal = await tool.execute("test", {
      slug: "seed-reject",
      owner_agent: "reject",
      title: "Seed reject",
      audience: "internal",
      readme: "# Seed reject\n\nPurpose.",
      seed_files: [{ name: "../escape", content: "nope" }],
    }) as { status?: string; error?: string };
    expect(traversal.status).toBe("error");
    expect(traversal.error).toBe("invalid_seed_file");

    const refresh = await tool.execute("test", {
      slug: "sandy-memory",
      owner_agent: "sandy",
      audience: "public",
      title: "Sandy Test Memory",
      readme: "# Sandy Test Memory\n\nCustomer-safe diagnostic context.",
      seed_files: [{ name: "late-seed", content: "arrives after creation" }],
    }) as { status?: string; skipped?: string[] };
    expect(refresh.status).toBe("ok");
    expect((refresh.skipped ?? []).join("\n")).toContain("seed_files (1)");
    const lateSeed = path.join(stateDir, "agent-sandy", "memory", "memory", "inbox", "late-seed.md");
    expect(fs.existsSync(lateSeed)).toBe(false);
  });
});
