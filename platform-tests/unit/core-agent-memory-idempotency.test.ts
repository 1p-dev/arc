import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_HOME_ENV, PLAYER_ONE_STATE_DIR_ENV } from "../../runtime/src/canon/env-names.js";

const mem = vi.hoisted(() => ({
  registered: new Map<string, unknown>(),
  getMemorySystem: vi.fn((slug: string) => undefined as unknown),
  registerMemorySystem: vi.fn(),
  attachFold: vi.fn(async () => {}),
  workspacePath: vi.fn((_id: string) => undefined as string | undefined),
  config: {} as Record<string, unknown>,
}));

// Doubles follow the code: the moved module imports these runtime modules
// directly, so a double on the player-one-knowledge seam would be inert.
vi.mock("../../runtime/src/knowledge/memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getMemorySystem: mem.getMemorySystem,
  registerMemorySystem: mem.registerMemorySystem,
}));
vi.mock("../../runtime/src/workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentWorkspacePathSync: mem.workspacePath,
  workspaceFindByLocalPath: vi.fn(async () => null),
  workspaceUpdate: vi.fn(async () => {}),
}));
vi.mock("../../runtime/src/knowledge/fold-manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attachFoldToMemorySystem: mem.attachFold,
}));
vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitMemorySystemsUpdated: vi.fn(),
}));
vi.mock("../../runtime/src/config/config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => mem.config,
}));

import { provisionCoreAgentMemory } from "../../runtime/src/agents/memory/core-provision.js";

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
  for (const key of ["HOME", PLAYER_ONE_STATE_DIR_ENV.easy, PLAYER_ONE_STATE_DIR_ENV.legacy, PLAYER_ONE_HOME_ENV.easy, PLAYER_ONE_HOME_ENV.legacy]) {
    savedEnv.set(key, process.env[key]);
  }
  delete process.env[PLAYER_ONE_HOME_ENV.easy];
  delete process.env[PLAYER_ONE_HOME_ENV.legacy];
  process.env.HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, ".1p");
  mem.config = {};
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

  it("follows the config's workspace before a registration exists, never the PLAYER_ONE_HOME convention (verify-61 item 4)", async () => {
    // The incident: PLAYER_ONE_HOME pointed at an alt tree, main had no registered
    // workspace row yet at boot, and the old `playerOneWorkspaceDir(id)` fallback
    // provisioned main's Memory Space under `<alt>/.1p/workspaces/main`
    // while the config's literal workspace kept the REAL workspace in the
    // default tree -- a memory the agent never reads.
    const altHome = path.join(home, "alt-tree");
    fs.mkdirSync(path.join(altHome, ".1p"), { recursive: true });
    process.env.PLAYER_ONE_HOME = altHome;
    const realWs = path.join(home, "real-tree", "workspaces", "main");
    mem.config = { agents: { defaults: { workspace: realWs } } };
    // Early bootstrap: nothing registered for anyone.
    mem.workspacePath.mockReturnValue(undefined);

    await provisionCoreAgentMemory(log);

    // Main's memory landed inside the config-resolved workspace...
    expect(fs.existsSync(path.join(realWs, "memory", "README.md"))).toBe(true);
    // ...and NOTHING was provisioned under the PLAYER_ONE_HOME convention tree.
    expect(fs.existsSync(path.join(altHome, ".1p", "workspaces"))).toBe(false);
    // The config rung says so out loud, so an alt-tree boot is diagnosable.
    expect(
      log.info.mock.calls.some(([m]) => String(m).includes("config-resolved workspace")),
    ).toBe(true);
  });

  it("refuses by name for an unregistered non-default core agent, then places it at the registered workspace (image proof #2 D2)", async () => {
    // The fault: on a fresh store, provisioning ran before agent registration
    // and the config resolver's last rung answered the bare
    // `<stateDir>/workspace-<id>` convention for coordinator and general --
    // memory trees under /data/state while their real workspaces registered
    // under the config home. The config names only main here (the seed shape).
    const realMainWs = path.join(home, "real-tree", "workspaces", "main");
    mem.config = { agents: { defaults: { workspace: realMainWs } } };
    mem.workspacePath.mockReturnValue(undefined);

    await provisionCoreAgentMemory(log);

    // Main follows the config; the other two refuse by name -- and NOTHING
    // lands under the state-dir convention.
    expect(fs.existsSync(path.join(realMainWs, "memory", "README.md"))).toBe(true);
    for (const id of ["coordinator", "general"]) {
      expect(
        log.warn.mock.calls.some(([m]) =>
          String(m).includes(`core_memory_workspace_unresolved:${id}`),
        ),
        id,
      ).toBe(true);
      expect(fs.existsSync(path.join(home, ".1p", `workspace-${id}`))).toBe(false);
    }

    // Provisioning registers the workspaces; the retry places both correctly.
    mem.getMemorySystem.mockImplementation((slug: string) =>
      slug.includes("main") ? { slug } : undefined,
    );
    mem.workspacePath.mockImplementation((id: string) =>
      id === "main" ? realMainWs : path.join(home, "registered", id),
    );
    await provisionCoreAgentMemory(log);
    for (const id of ["coordinator", "general"]) {
      expect(fs.existsSync(path.join(home, "registered", id, "memory", "README.md")), id).toBe(
        true,
      );
    }
  });

  it("refuses loudly when neither a registration nor the config can answer", async () => {
    mem.workspacePath.mockReturnValue(undefined);
    const explode = () => {
      throw new Error("config unreadable");
    };
    mem.config = new Proxy({}, { get: explode, ownKeys: explode }) as Record<string, unknown>;

    // The per-spec catch keeps boot alive; the warn names the refusal.
    await expect(provisionCoreAgentMemory(log)).resolves.toBeUndefined();
    expect(
      log.warn.mock.calls.some(([m]) => String(m).includes("core_memory_workspace_unresolved")),
    ).toBe(true);
    expect(mem.registerMemorySystem).not.toHaveBeenCalled();
  });
});
