import type * as Fs from "node:fs";
import * as fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every boot provisions the core agents' Memory Spaces (main, coordinator,
 * general) that are not registered yet, at `<agent-ws>/memory`: their folders,
 * README.md, SUMMARY.md, RECALL.md, READ.md, WRITE.md, system/access.json and
 * system/settings.json. That folder is in the agent's own workspace, where its
 * shell runs, so any of those names, and the folder itself, may be a link out
 * of it, or be swapped for one between a check and the write. Provisioning
 * checked each file with `fs.access` and wrote it by path, and made the
 * folders with a recursive mkdir that follows links: a README.md swapped for a
 * link to the state dir's 1p.json had the boot write over the live config,
 * which crash-loops the runtime. Every write now goes through no link
 * (`knowledge/memory-space-contract-write.ts`), and a Space that refuses is
 * skipped, logged once, and the others are provisioned: a refused Space never
 * fails the boot. The swaps are made from inside the file-system call the
 * write is about to make, the old code's by-path calls included.
 */

const swap = await vi.hoisted(async () => await import("../../knowledge/memory-space-fs-swap.test-helpers.js"));

/** The slugs registered, and the folder each agent's workspace is in, for the mocks below. */
const registry = vi.hoisted(() => ({ registered: [] as string[], workspaces: "" }));

// Provisioning and the scaffold import `fs/promises`, the writer `node:fs`: every spelling gets the hook.
vi.mock("node:fs", async (importOriginal) => swap.wrapFs(await importOriginal<typeof Fs>()));
vi.mock("fs", async (importOriginal) => swap.wrapFs(await importOriginal<typeof Fs>()));
vi.mock("node:fs/promises", async (importOriginal) => swap.wrapFsPromises(await importOriginal<typeof FsPromises>()));
vi.mock("fs/promises", async (importOriginal) => swap.wrapFsPromises(await importOriginal<typeof FsPromises>()));
// The registry is not what is under test: a Space that gets this far is recorded as registered.
vi.mock("../../knowledge/memory-systems.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getMemorySystem: () => undefined,
  registerMemorySystem: (input: { slug: string }) => {
    registry.registered.push(input.slug);
  },
  applySettingsToRow: () => undefined,
}));
vi.mock("../../workspaces/manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentWorkspacePathSync: (agentId: string) => `${registry.workspaces}/${agentId}`,
  workspaceFindByLocalPath: async () => null,
  workspaceUpdate: async () => undefined,
}));
vi.mock("../../knowledge/fold-manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attachFoldToMemorySystem: async () => null,
}));
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitMemorySystemsUpdated: () => undefined,
}));

const { provisionCoreAgentMemory, CORE_MEMORY_PROVISION_SKIPPED_EVENT } = await import("./core-provision.js");
const { __testing: descriptorWalk } = await import("../../knowledge/memory-space-descriptor-walk.js");

const { creates, names, relink, swapOnce } = swap;

const CONFIG = '{"gateway":{"mode":"local"}}\n';
const CORE_SLUGS = ["main-mem", "coordinator-mem", "general-mem"];

let home = "";
/** A stand-in for the state dir, outside every Space: nothing here may change. */
let state = "";
const lines: string[] = [];
const log = { info: () => undefined, warn: (message: string) => lines.push(message) };
const savedEnv = new Map<string, string | undefined>();

/** Main's Space folder, where the hostile names are put. */
function mainSpace(): string {
  return path.join(registry.workspaces, "main", "memory");
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "core-provision-hostile-"));
  for (const key of ["HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_HOME"]) {
    savedEnv.set(key, process.env[key]);
  }
  delete process.env.PLAYER_ONE_HOME;
  process.env.HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, ".1p");
  state = path.join(home, "state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "1p.json"), CONFIG);
  registry.workspaces = path.join(home, "ws");
  fs.mkdirSync(path.join(registry.workspaces, "main"), { recursive: true });
  registry.registered.length = 0;
  lines.length = 0;
});

afterEach(() => {
  swap.clearSwap();
  descriptorWalk.setDescriptorWalk(undefined);
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
});

function stateUnchanged(): void {
  expect(fs.readFileSync(path.join(state, "1p.json"), "utf8")).toBe(CONFIG);
  expect(fs.readdirSync(state)).toEqual(["1p.json"]);
}

/** Main's Space was skipped with one line naming the refused file, and the other two were provisioned. */
function mainSkippedOthersProvisioned(file: string): void {
  expect(registry.registered).toEqual(["coordinator-mem", "general-mem"]);
  const skips = lines.filter((line) => line.includes(`evt=${CORE_MEMORY_PROVISION_SKIPPED_EVENT} `));
  expect(skips).toEqual([
    `evt=core-memory-provision-skipped slug=main-mem reason=memory_space_file_unsafe file=${file}`,
  ]);
}

// The descriptor walk needs /proc: elsewhere only the checked walk runs.
const WALKS: Array<[string, boolean]> =
  process.platform === "linux"
    ? [
        ["the descriptor walk", true],
        ["the checked walk", false],
      ]
    : [["the checked walk", false]];

describe.each(WALKS)("the boot's core Spaces are never written through a link, on %s", (_walk, held) => {
  beforeEach(() => {
    descriptorWalk.setDescriptorWalk(held);
  });

  it("skips a core Space whose folder links out of the agent's workspace, logs it once and provisions the others", async () => {
    fs.symlinkSync(state, mainSpace());
    await expect(provisionCoreAgentMemory(log)).resolves.toBeUndefined();
    stateUnchanged();
    mainSkippedOthersProvisioned(".");
  });

  it.each(["README.md", "SUMMARY.md", "RECALL.md", "READ.md", "WRITE.md", "system/access.json"])(
    "skips a core Space with a link at %s, making nothing where it points",
    async (file) => {
      fs.mkdirSync(path.join(mainSpace(), "system"), { recursive: true });
      relink(path.join(mainSpace(), file), path.join(state, "planted"));
      await provisionCoreAgentMemory(log);
      stateUnchanged();
      mainSkippedOthersProvisioned(file);
    },
  );

  it("still provisions every core Space, each inside its agent's workspace", async () => {
    await provisionCoreAgentMemory(log);
    stateUnchanged();
    expect(registry.registered).toEqual(CORE_SLUGS);
    expect(fs.readdirSync(mainSpace()).toSorted()).toEqual([
      "READ.md",
      "README.md",
      "RECALL.md",
      "SUMMARY.md",
      "WRITE.md",
      "memory",
      "system",
    ]);
    expect(fs.readdirSync(path.join(mainSpace(), "system")).toSorted()).toEqual(["access.json", "settings.json"]);
    expect(lines).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("the boot's core Spaces and a link swapped in after the check", () => {
  beforeEach(() => {
    descriptorWalk.setDescriptorWalk(true);
  });

  it("skips a core Space whose README.md is swapped for a link to 1p.json as it is made", async () => {
    const swapped = swapOnce(
      (op, args) => creates(op, args) && names(args, "main/memory/README.md"),
      () => relink(path.join(mainSpace(), "README.md"), path.join(state, "1p.json")),
    );
    await provisionCoreAgentMemory(log);
    expect(swapped()).toBe(true);
    stateUnchanged();
    mainSkippedOthersProvisioned("README.md");
  });
});
