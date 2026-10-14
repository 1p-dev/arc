/**
 * The silent update channel (`runtime/src/update-gate/agent-updates.ts`,
 * moved from `plugin/src/updates.ts` by plugin-migration chunk 23).
 *
 * Written in the move series rather than before it: the plugin module found
 * its `updates/` directory by walking up from its own location, so a pin
 * against it would have scanned -- and created -- `plugin/updates/` in the
 * checkout. The runtime module takes the directory as an argument (the canon's
 * answer is the default), which is what makes the logic pinnable at all.
 *
 * Pinned: the scan (only `.md` files, emergency first, then numeric-aware
 * filename order), delivery routing (system notes to the main agent only,
 * agent notes to every agent that has not had them), the `applied_updates`
 * record that survives a re-scan, completion moving a note under `completed/`
 * with a timestamp prefix (a system note at once, an agent note once no agent
 * is still waiting for it), the empty answers, and that boot fabricates no
 * directories (ruling R7, 2026-08-30).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  consumeUpdatesForAgent,
  hasPendingUpdates,
  initUpdates,
} from "../../runtime/src/update-gate/agent-updates.js";

const log = { info: vi.fn(), warn: vi.fn() };

let root: string;
let updatesDir: string;

function note(type: "system" | "agent", name: string, body = `# ${name}\n`): string {
  const dir = path.join(updatesDir, type);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

function completedNames(type: "system" | "agent"): string[] {
  const dir = path.join(updatesDir, type, "completed");
  return fs.existsSync(dir) ? fs.readdirSync(dir).toSorted() : [];
}

async function drain(): Promise<void> {
  // Reset the shared queues between cases: an init over an empty tree leaves
  // nothing pending, whatever a previous case left behind.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "agent-updates-empty-"));
  await initUpdates([], log, empty);
  fs.rmSync(empty, { recursive: true, force: true });
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-updates-"));
  updatesDir = path.join(root, "updates");
  setDbPathForTests(path.join(root, "orchestration.db"));
  log.info.mockClear();
  log.warn.mockClear();
});

afterEach(async () => {
  await drain();
  closeDb();
  setDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the silent update channel", () => {
  it("scans only markdown, emergency first, then in numeric-aware filename order", async () => {
    note("system", "0.10.0-later.md");
    note("system", "0.9.0-earlier.md");
    note("system", "0.2.0-EMERGENCY-hotfix.md");
    note("system", "notes.txt");
    await initUpdates(["main"], log, updatesDir);
    const text = await consumeUpdatesForAgent("main", true);
    expect(text).toBeDefined();
    const order = [...text!.matchAll(/^## (\S+)/gm)].map((m) => m[1]);
    expect(order).toEqual(["0.2.0-EMERGENCY-hotfix.md", "0.9.0-earlier.md", "0.10.0-later.md"]);
    expect(text).toContain("## 0.2.0-EMERGENCY-hotfix.md [EMERGENCY]");
    expect(text).not.toContain("notes.txt");
  });

  it("delivers system notes to the main agent only, and agent notes to every agent once", async () => {
    note("system", "1.0.0-system.md", "system body\n");
    note("agent", "1.0.0-agent.md", "agent body\n");
    await initUpdates(["main", "worker"], log, updatesDir);
    expect(hasPendingUpdates()).toBe(true);

    const worker = await consumeUpdatesForAgent("worker", false);
    expect(worker).toContain("# Agent Updates");
    expect(worker).toContain("agent body");
    expect(worker).not.toContain("System Updates");
    // The agent note is still owed to main, so it stays where it is.
    expect(completedNames("agent")).toEqual([]);

    const main = await consumeUpdatesForAgent("main", true);
    expect(main).toContain("# System Updates");
    expect(main).toContain("system body");
    expect(main).toContain("# Agent Updates");
    expect(main).toContain("agent body");
    // Nothing left for anyone; the notes moved under completed/ with a stamp.
    expect(hasPendingUpdates()).toBe(false);
    expect(completedNames("system")).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d-]+Z_1\.0\.0-system\.md$/)]);
    expect(completedNames("agent")).toEqual([expect.stringMatching(/_1\.0\.0-agent\.md$/)]);
    expect(fs.existsSync(path.join(updatesDir, "system", "1.0.0-system.md"))).toBe(false);
    expect(await consumeUpdatesForAgent("main", true)).toBeUndefined();
  });

  it("records delivery in applied_updates so a re-scan over restored files delivers nothing twice", async () => {
    const file = note("system", "2.0.0-once.md", "once\n");
    await initUpdates(["main"], log, updatesDir);
    expect(await consumeUpdatesForAgent("main", true)).toContain("once");
    // A redeploy restores the source file.
    fs.writeFileSync(file, "once\n");
    await initUpdates(["main"], log, updatesDir);
    expect(hasPendingUpdates()).toBe(false);
    expect(await consumeUpdatesForAgent("main", true)).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("(1 system already applied)"));
    // Control: the record is per agent -- a new agent still gets an agent note
    // another agent has had.
    note("agent", "2.0.0-per-agent.md", "per agent\n");
    await initUpdates(["main", "late-joiner"], log, updatesDir);
    expect(await consumeUpdatesForAgent("main", true)).toContain("per agent");
    expect(await consumeUpdatesForAgent("late-joiner", false)).toContain("per agent");
    expect(await consumeUpdatesForAgent("late-joiner", false)).toBeUndefined();
  });

  it("answers nothing for an agent it was not initialised with, and a non-main agent never sees system notes", async () => {
    note("system", "3.0.0-system.md", "system\n");
    await initUpdates(["main"], log, updatesDir);
    expect(await consumeUpdatesForAgent("stranger", false)).toBeUndefined();
    expect(await consumeUpdatesForAgent("main", false)).toBeUndefined();
    expect(hasPendingUpdates()).toBe(true);
    expect(await consumeUpdatesForAgent("main", true)).toContain("system");
  });

  it("treats a missing directory as nothing pending", async () => {
    await initUpdates(["main"], log, path.join(root, "absent"));
    expect(hasPendingUpdates()).toBe(false);
    expect(await consumeUpdatesForAgent("main", true)).toBeUndefined();
  });

  it("fabricates no directories at boot (R7); completion still creates completed/", async () => {
    // Nothing ships an updates tree, so a boot over an absent one must leave
    // the filesystem exactly as it found it.
    await initUpdates(["main"], log, updatesDir);
    expect(fs.existsSync(updatesDir)).toBe(false);
    expect(hasPendingUpdates()).toBe(false);
    // Control that the fixture root is writable at all, so the assertion
    // above cannot pass by permission accident.
    fs.mkdirSync(path.join(root, "control"));
    expect(fs.existsSync(path.join(root, "control"))).toBe(true);
    // Completion-time creation is untouched: delivering a note still moves it
    // under completed/ (pinned above in the delivery case).
  });
});
