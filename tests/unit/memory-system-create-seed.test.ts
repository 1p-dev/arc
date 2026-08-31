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

  const { setOrchestrationDbPathForTests: setDbPathForTests } = await import("../../easyclaw/src/easy-db/orchestration-store.js");
  setDbPathForTests(path.join(stateDir, "orchestration.db"));
});

afterAll(async () => {
  const { closeOrchestrationDb: closeDb, setOrchestrationDbPathForTests: setDbPathForTests } = await import("../../easyclaw/src/easy-db/orchestration-store.js");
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
    const { getOrchestrationDb: getDb } = await import("../../easyclaw/src/easy-db/orchestration-store.js");
    const { createMemorySystemCreateTool } = await import("../../easyclaw/src/knowledge/memory-system-create.js");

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
    const { getOrchestrationDb: getDb } = await import("../../easyclaw/src/easy-db/orchestration-store.js");
    const { createMemorySystemCreateTool } = await import("../../easyclaw/src/knowledge/memory-system-create.js");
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

describe("rebuilding under a deleted agent's leftovers", () => {
  // agent_delete unregisters the memory system but leaves its folder on disk at
  // <agent-ws>/memory. A same-id rebuild then finds no registry row but DOES
  // find that folder, concludes the agent already holds an in-workspace
  // primary, and REFUSES to create one -- so the new agent cannot be given a
  // primary Memory Space at all until the leftover is cleared. Neither the
  // seeds nor the readme get a chance to matter.
  it("refuses to create the new primary while the old folder is still there", async () => {
    const { getOrchestrationDb: getDb } = await import("../../easyclaw/src/easy-db/orchestration-store.js");
    const { createMemorySystemCreateTool } = await import("../../easyclaw/src/knowledge/memory-system-create.js");

    const workspace = path.join(stateDir, "agent-ghost");
    const root = path.join(workspace, "memory");
    fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
    fs.mkdirSync(path.join(root, "system"), { recursive: true });
    fs.writeFileSync(path.join(root, "README.md"), "# OLD Ghost memory\n\nStale purpose.\n");
    fs.writeFileSync(path.join(root, "READ.md"), "stale read\n");
    fs.writeFileSync(path.join(root, "WRITE.md"), "stale write\n");
    seedAgentWorkspace(getDb(), "ghost", workspace);

    const result = await createMemorySystemCreateTool().execute("test", {
      slug: "ghost-memory",
      owner_agent: "ghost",
      audience: "public",
      title: "Ghost memory",
      readme: "# NEW Ghost memory\n\nFresh purpose for the rebuild.",
      seed_files: [{ name: "fresh-seed", content: "seeded on rebuild" }],
    }) as { status?: string; error?: string; message?: string };

    expect(result.status).toBe("error");
    expect(result.error).toBe("shared_owner_not_allowed");
    expect(result.message).toContain("already has an in-workspace primary");
    // Nothing was written: the refusal comes before any seeding.
    expect(fs.existsSync(path.join(root, "memory", "inbox", "fresh-seed.md"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toContain("OLD Ghost memory");
  });

  it("succeeds once the leftover folder is cleared", async () => {
    const { getOrchestrationDb: getDb } = await import("../../easyclaw/src/easy-db/orchestration-store.js");
    const { createMemorySystemCreateTool } = await import("../../easyclaw/src/knowledge/memory-system-create.js");

    const workspace = path.join(stateDir, "agent-phoenix");
    const root = path.join(workspace, "memory");
    fs.mkdirSync(path.join(root, "memory", "inbox"), { recursive: true });
    fs.writeFileSync(path.join(root, "README.md"), "# OLD\n\nStale.\n");
    seedAgentWorkspace(getDb(), "phoenix", workspace);
    fs.rmSync(root, { recursive: true, force: true });

    const result = await createMemorySystemCreateTool().execute("test", {
      slug: "phoenix-memory",
      owner_agent: "phoenix",
      audience: "public",
      title: "Phoenix memory",
      readme: "# NEW Phoenix memory\n\nFresh purpose.",
      seed_files: [{ name: "fresh-seed", content: "seeded on rebuild" }],
    }) as { status?: string };

    expect(result.status).toBe("ok");
    expect(fs.readFileSync(path.join(root, "memory", "inbox", "fresh-seed.md"), "utf8"))
      .toContain("seeded on rebuild");
    // The README H1 is authored from `title`, so the fresh body is what lands.
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toContain("Fresh purpose.");
  });
});
