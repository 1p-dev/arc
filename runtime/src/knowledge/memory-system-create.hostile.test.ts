import type * as Fs from "node:fs";
import * as fs from "node:fs";
import type * as FsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `memory_system_create` makes a new Space's starter files (README.md,
 * SUMMARY.md, RECALL.md, READ.md, WRITE.md, system/access.json) and the notes
 * handed to it in memory/inbox/, repairs the ones a registered Space is
 * missing, and puts the cleanup marker in front of its WRITE.md when READ.md
 * is gone. A Space is agent-writable, so any of those names, and the Space's
 * folder and its memory/ folder, may be a link out of it, or be swapped for
 * one between a check and the write. The tool checked each file with
 * `fs.access` and wrote it by path, and marked WRITE.md by path: a WRITE.md
 * linked to the state dir's 1p.json, in a registered Space with no READ.md,
 * had the tool write the marker and the config back over the live config,
 * which crash-loops the runtime (the review of 2026-11-20). Every write now
 * goes through no link (`memory-space-contract-write.ts`): a link that is
 * there is refused with `memory_space_file_unsafe` and the file, and one
 * swapped in after a name was opened redirects nothing. The swaps are made
 * from inside the file-system call the write is about to make, the old code's
 * by-path calls included, so they fire on every run. The fixed cases run on
 * both walks: the descriptor walk (Linux) and the checked fallback.
 */

const swap = await vi.hoisted(async () => await import("./memory-space-fs-swap.test-helpers.js"));

// The tool and the scaffold import `fs` and `fs/promises`, the writer `node:fs`: every spelling gets the hook.
vi.mock("node:fs", async (importOriginal) => swap.wrapFs(await importOriginal<typeof Fs>()));
vi.mock("fs", async (importOriginal) => swap.wrapFs(await importOriginal<typeof Fs>()));
vi.mock("node:fs/promises", async (importOriginal) => swap.wrapFsPromises(await importOriginal<typeof FsPromises>()));
vi.mock("fs/promises", async (importOriginal) => swap.wrapFsPromises(await importOriginal<typeof FsPromises>()));
// No Fold here: the create's attach answers that there is none.
vi.mock("./fold-manager.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attachFoldToMemorySystem: async () => null,
}));

const { createMemorySystemCreateTool } = await import("./memory-system-create.js");
const { registerMemorySystem } = await import("./memory-systems.js");
const { NEW_ENGRAM_SPACE_WRITE_MARKER } = await import("./memory-system-scaffold.js");
const { __testing: descriptorWalk } = await import("./memory-space-descriptor-walk.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { setSystemAgentIds } = await import("../projects/store.js");

const { creates, names, relink, replaces, swapOnce } = swap;

const CONFIG = '{"gateway":{"mode":"local"}}\n';
const ACCESS = { audience: "internal" as const, owners: [], agents: { "*": { r: true, w: true, s: true } } };
const README = "# Team notes\n\nWhat the team keeps.\n";

let scratch = "";
let ws = "";
let root = "";
/** A stand-in for the state dir, outside every Space: nothing here may change. */
let state = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "memory-system-create-hostile-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setSystemAgentIds([]);
  state = path.join(scratch, "state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "1p.json"), CONFIG);
  ws = path.join(scratch, "ws");
  root = seedRegisteredSpace();
});

afterEach(() => {
  swap.clearSwap();
  descriptorWalk.setDescriptorWalk(undefined);
  setSystemAgentIds([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/**
 * A registered shared Space with its contracts and access, and no settings.json
 * or SUMMARY.md: the create repairs it, so it writes its missing files.
 */
function seedRegisteredSpace(): string {
  const at = path.join(ws, "memories", "team-notes");
  fs.mkdirSync(path.join(at, "system"), { recursive: true });
  fs.writeFileSync(path.join(at, "README.md"), README);
  fs.writeFileSync(path.join(at, "READ.md"), "# Read\n");
  fs.writeFileSync(path.join(at, "WRITE.md"), "# Write\n");
  fs.writeFileSync(path.join(at, "system", "access.json"), JSON.stringify(ACCESS));
  registerMemorySystem({ slug: "team-notes", workspace_path: ws, system_root: at });
  return at;
}

type Result = { status?: string; error?: string; message?: string; wrote?: string[] };

function create(params: Record<string, unknown> = {}): Promise<Result> {
  return createMemorySystemCreateTool().execute("test", {
    slug: "team-notes",
    title: "Team notes",
    audience: "internal",
    readme: README,
    connection_scope: "global",
    link_policy: "use",
    ...params,
  }) as Promise<Result>;
}

/** A Space not registered yet, created in `ws` (its folder made by the test, or by the create). */
const createFresh = (params: Record<string, unknown> = {}) =>
  create({ slug: "new-notes", title: "New notes", workspace_path: ws, ...params });

function stateUnchanged(): void {
  expect(fs.readFileSync(path.join(state, "1p.json"), "utf8")).toBe(CONFIG);
  expect(fs.readdirSync(state)).toEqual(["1p.json"]);
}

function expectRefused(result: Result, file: string): void {
  expect(result.status).toBe("error");
  expect(result.error).toBe("memory_space_file_unsafe");
  expect(result.message).toContain(file);
}

// The descriptor walk needs /proc: elsewhere only the checked walk runs.
const WALKS: Array<[string, boolean]> =
  process.platform === "linux"
    ? [
        ["the descriptor walk", true],
        ["the checked walk", false],
      ]
    : [["the checked walk", false]];

describe.each(WALKS)("memory_system_create never writes through a link at a name in the Space, on %s", (_w, held) => {
  beforeEach(() => {
    descriptorWalk.setDescriptorWalk(held);
  });

  it("refuses to mark a WRITE.md linked to 1p.json, leaving the config as it was", async () => {
    fs.rmSync(path.join(root, "READ.md"));
    relink(path.join(root, "WRITE.md"), path.join(state, "1p.json"));
    const result = await create();
    stateUnchanged();
    expectRefused(result, '"WRITE.md"');
  });

  it("refuses to mark a WRITE.md hard-linked to 1p.json, leaving the config as it was", async () => {
    fs.rmSync(path.join(root, "READ.md"));
    fs.rmSync(path.join(root, "WRITE.md"));
    fs.linkSync(path.join(state, "1p.json"), path.join(root, "WRITE.md"));
    const result = await create();
    stateUnchanged();
    expectRefused(result, '"WRITE.md"');
  });

  it.each(["README.md", "SUMMARY.md", "RECALL.md", "READ.md", "WRITE.md", "system/access.json"])(
    "refuses a link at %s, making nothing where it points",
    async (file) => {
      relink(path.join(root, file), path.join(state, "planted"));
      const result = await create();
      stateUnchanged();
      expectRefused(result, `"${file}"`);
    },
  );

  it("refuses a new Space whose folder is a link, making nothing where it points", async () => {
    fs.mkdirSync(path.join(ws, "memories"), { recursive: true });
    fs.symlinkSync(state, path.join(ws, "memories", "new-notes"));
    const result = await createFresh();
    stateUnchanged();
    expectRefused(result, "This memory space's folder");
  });

  it("refuses a new Space whose memory/ is a link, sending no note handed to it out of the Space", async () => {
    const fresh = path.join(ws, "memories", "new-notes");
    fs.mkdirSync(fresh, { recursive: true });
    fs.symlinkSync(state, path.join(fresh, "memory"));
    const result = await createFresh({ seed_files: [{ name: "kickoff", content: "# Kickoff\n" }] });
    stateUnchanged();
    expectRefused(result, '"memory/"');
  });

  it("still repairs a registered Space's missing files and marks its WRITE.md, all inside the Space", async () => {
    fs.rmSync(path.join(root, "READ.md"));
    const result = await create();
    expect(result.status).toBe("ok");
    stateUnchanged();
    expect(result.wrote).toEqual(
      expect.arrayContaining(["system/settings.json", "WRITE.md (cleanup marker)", "SUMMARY.md", "READ.md"]),
    );
    expect(fs.readFileSync(path.join(root, "WRITE.md"), "utf8")).toBe(`${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n# Write\n`);
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe(README);
    expect(fs.readdirSync(root).filter((name) => name.endsWith(".writing"))).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("memory_system_create and a link swapped in after its check", () => {
  beforeEach(() => {
    descriptorWalk.setDescriptorWalk(true);
  });

  it("refuses a README.md swapped for a link to 1p.json as it is made", async () => {
    fs.rmSync(path.join(root, "README.md"));
    const swapped = swapOnce(
      (op, args) => creates(op, args) && names(args, "team-notes/README.md"),
      () => relink(path.join(root, "README.md"), path.join(state, "1p.json")),
    );
    const result = await create();
    expect(swapped()).toBe(true);
    stateUnchanged();
    expectRefused(result, '"README.md"');
  });

  it("replaces a WRITE.md swapped for a link to 1p.json between the marker's read and its write", async () => {
    fs.rmSync(path.join(root, "READ.md"));
    const swapped = swapOnce(
      (op, args) => replaces(op) && names(args, "team-notes/WRITE.md"),
      () => relink(path.join(root, "WRITE.md"), path.join(state, "1p.json")),
    );
    const result = await create();
    expect(swapped()).toBe(true);
    stateUnchanged();
    expect(result.status).toBe("ok");
    expect(fs.lstatSync(path.join(root, "WRITE.md")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(root, "WRITE.md"), "utf8")).toBe(`${NEW_ENGRAM_SPACE_WRITE_MARKER}\n\n# Write\n`);
  });

  it("makes a note in the inbox it holds when memory/inbox/ is swapped for a link out of the Space", async () => {
    const inbox = path.join(ws, "memories", "new-notes", "memory", "inbox");
    const moved = `${inbox}-moved`;
    const swapped = swapOnce(
      (op, args) => creates(op, args) && names(args, "inbox/kickoff.md"),
      () => {
        fs.renameSync(inbox, moved);
        fs.symlinkSync(state, inbox);
      },
    );
    await createFresh({ seed_files: [{ name: "kickoff", content: "# Kickoff\n" }] });
    expect(swapped()).toBe(true);
    stateUnchanged();
    expect(fs.readFileSync(path.join(moved, "kickoff.md"), "utf8")).toBe("# Kickoff\n");
  });
});
