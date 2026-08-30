import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mem = vi.hoisted(() => ({
  registered: new Map<string, unknown>(),
  getMemorySystem: vi.fn((slug: string) => undefined as unknown),
  registerMemorySystem: vi.fn(),
  attachFold: vi.fn(async () => {}),
  workspacePath: vi.fn((_id: string) => undefined as string | undefined),
}));

// Doubles follow the code: the moved module imports these gateway modules
// directly, so a double on the easy-knowledge seam would be inert.
vi.mock("../../easyclaw/src/knowledge/memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getMemorySystem: mem.getMemorySystem,
  registerMemorySystem: mem.registerMemorySystem,
}));
vi.mock("../../easyclaw/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentWorkspacePathSync: mem.workspacePath,
  workspaceFindByLocalPath: vi.fn(async () => null),
  workspaceUpdate: vi.fn(async () => {}),
}));
vi.mock("../../easyclaw/src/knowledge/fold-manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attachFoldToMemorySystem: mem.attachFold,
}));
vi.mock("../../easyclaw/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitMemorySystemsUpdated: vi.fn(),
}));

import { provisionCoreAgentMemory } from "../../easyclaw/src/agents/memory/core-provision.js";

/**
 * CHUNK 13 PIN -- core-agent memory provisioning, which had no test.
 *
 * This runs on every boot and CREATES memory systems. Its whole safety
 * property is that it does nothing on the second run and nothing on an
 * upgraded install -- and both failure modes are silent and expensive: a
 * broken canonical-slug check registers a duplicate system every boot, and a
 * broken legacy-alt-slug check gives an upgraded `main` a SECOND memory
 * alongside the `engram` one it already has, splitting the agent's memory in
 * two with nothing erroring.
 *
 * The contract files are the other half: `writeIfMissing`, never overwrite. A
 * regression there would reset an operator's edited README on every boot.
 */

let home: string;
const savedEnv = new Map<string, string | undefined>();
const log = { info: vi.fn(), warn: vi.fn() };

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "core-memory-"));
  for (const key of ["HOME", "OPENCLAW_STATE_DIR"]) savedEnv.set(key, process.env[key]);
  process.env.HOME = home;
  process.env.OPENCLAW_STATE_DIR = path.join(home, ".openclaw");
  log.info.mockReset();
  log.warn.mockReset();
  mem.getMemorySystem.mockReset().mockReturnValue(undefined);
  mem.registerMemorySystem.mockReset();
  mem.attachFold.mockReset().mockResolvedValue(undefined);
  mem.workspacePath.mockReset().mockImplementation((id: string) => path.join(home, "ws", id));
});

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

describe("core-agent memory provisioning", () => {
  it("provisions every core agent on a fresh install", async () => {
    await provisionCoreAgentMemory(log);
    expect(mem.registerMemorySystem.mock.calls.length).toBeGreaterThan(0);
    // The systems land inside each agent's OWN workspace, at <ws>/memory.
    // The canonical slugs, pinned by name: they are what the legacy-skip below
    // and every upgraded install are keyed on.
    const slugs = mem.registerMemorySystem.mock.calls.map((c) => (c[0] as any).slug);
    expect(slugs).toContain("main-mem");
    expect(slugs).toContain("coordinator-mem");
  });

  it("registers NOTHING when every canonical slug already exists", async () => {
    mem.getMemorySystem.mockReturnValue({ slug: "already-there" });
    await provisionCoreAgentMemory(log);
    expect(mem.registerMemorySystem).not.toHaveBeenCalled();
  });

  it("skips an owner whose LEGACY slug is registered, so an upgrade gets no second memory", async () => {
    // The upgrade path: `main` already has `engram` from a v0.2.2 install.
    // Registering `main-memory` alongside it would split main's memory in two.
    mem.getMemorySystem.mockImplementation((slug: string) =>
      slug === "engram" ? { slug: "engram" } : undefined,
    );
    await provisionCoreAgentMemory(log);

    const slugs = mem.registerMemorySystem.mock.calls.map((c) => (c[0] as any).slug);
    expect(slugs).not.toContain("main-mem");
    expect(log.info.mock.calls.some(([m]) => String(m).includes("engram"))).toBe(true);
  });

  it("never overwrites contract files an operator has edited", async () => {
    await provisionCoreAgentMemory(log);
    const readme = path.join(home, "ws", "main", "memory", "README.md");
    expect(fs.existsSync(readme)).toBe(true);

    fs.writeFileSync(readme, "# operator's own words\n");
    mem.getMemorySystem.mockReturnValue(undefined); // force the body to run again
    await provisionCoreAgentMemory(log);
    expect(fs.readFileSync(readme, "utf8")).toBe("# operator's own words\n");
  });

  it("keeps going when one spec fails, and never throws at boot", async () => {
    // Boot must not die because one memory system could not be created.
    let calls = 0;
    mem.registerMemorySystem.mockImplementation(() => {
      calls += 1;
      if (calls === 1) throw new Error("disk full");
    });
    await expect(provisionCoreAgentMemory(log)).resolves.toBeUndefined();
    expect(calls).toBeGreaterThan(1);
    expect(log.warn.mock.calls.some(([m]) => String(m).includes("disk full"))).toBe(true);
  });
});
