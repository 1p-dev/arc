import type * as Fs from "node:fs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Renaming one of the instance's own spaces, and editing its access, writes
 * README.md or system/access.json and adds a line to system/changelog.md; a
 * settings change writes system/settings.json; the boot's recall backfill
 * makes RECALL.md and adds a line to READ.md. The Space is agent-writable, so
 * each of those names, and `system/` and the Space's folder itself, may be a
 * link out of it, or be swapped for one between a check and the write (the
 * adversarial review of 2026-11-20: a link at system/changelog.md or
 * system/settings.json to the state dir's 1p.json would have had the gateway
 * write over the live config, which crash-loops the runtime). Each write goes
 * through no link: a link that is there is refused with
 * `memory_space_file_unsafe` and the file, and one swapped in after a name was
 * opened redirects nothing. The boot's backfill skips a refused Space, logs it
 * once and finishes the rest. The swaps are made from inside the file-system
 * call the write is about to make, so they fire on every run. The fixed cases
 * run on both walks: the descriptor walk (Linux) and the checked fallback.
 */

const hook = vi.hoisted(() => {
  const state = { before: undefined as ((op: string, args: unknown[]) => void) | undefined };
  /** Each call the writes make, handed to `state.before` first, then made as it was asked. */
  function wrapFs(actual: typeof Fs): typeof Fs {
    const ops = ["openSync", "renameSync", "mkdirSync", "lstatSync", "existsSync", "writeFileSync", "appendFileSync"];
    const wrapped: Record<string, unknown> = {};
    for (const op of ops) {
      const fn = actual[op as keyof typeof Fs] as (...args: unknown[]) => unknown;
      wrapped[op] = (...args: unknown[]) => {
        state.before?.(op, args);
        return fn(...args);
      };
    }
    return { ...actual, ...wrapped, default: { ...actual, ...wrapped } } as typeof Fs;
  }
  return { state, wrapFs };
});

// `memory-systems.ts` imports `fs` and the writer `node:fs`: both spellings get the hook.
vi.mock("node:fs", async (importOriginal) => hook.wrapFs(await importOriginal<typeof Fs>()));
vi.mock("fs", async (importOriginal) => hook.wrapFs(await importOriginal<typeof Fs>()));

const logged = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const makeLogger = (): Record<string, unknown> => ({
    subsystem: "test",
    isEnabled: () => true,
    trace: () => {},
    debug: (message: string) => logged.lines.push(message),
    info: (message: string) => logged.lines.push(message),
    warn: (message: string) => logged.lines.push(message),
    error: (message: string) => logged.lines.push(message),
    fatal: () => {},
    raw: () => {},
    child: () => makeLogger(),
  });
  return { ...(await importOriginal<Record<string, unknown>>()), createSubsystemLogger: () => makeLogger() };
});

const {
  DEFAULT_SETTINGS,
  MEMORY_RECALL_BACKFILL_SKIPPED_EVENT,
  backfillMemoryRecallContracts,
  registerMemorySystem,
  setMemorySystemTitle,
  updateAccessJson,
  writeSettings,
} = await import("./memory-systems.js");
const { __testing: descriptorWalk } = await import("./memory-space-descriptor-walk.js");
const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../player-one-db/database.js");
const { closeOrchestrationDb, setOrchestrationDbPathForTests } =
  await import("../player-one-db/orchestration-store.js");
const { setSystemAgentIds } = await import("../projects/store.js");

const CONFIG = '{"gateway":{"mode":"local"}}\n';
const ACCESS = { audience: "internal" as const, owners: [], agents: { "*": { r: true, w: true, s: true } } };

let scratch = "";
let root = "";
/** A stand-in for the state dir, outside the Space: nothing here may change. */
let state = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "memory-space-contract-write-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  setOrchestrationDbPathForTests(path.join(scratch, "orchestration.db"));
  setSystemAgentIds([]);
  state = path.join(scratch, "state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "1p.json"), CONFIG);
  fs.writeFileSync(path.join(state, "changelog.md"), "# Not the Space's\n");
  root = seedSpace("team-notes");
  logged.lines.length = 0;
});

/** A registered Space with its contracts, access and changelog, and no RECALL.md yet. */
function seedSpace(slug: string): string {
  const at = path.join(scratch, "ws", "memories", slug);
  fs.mkdirSync(path.join(at, "system"), { recursive: true });
  fs.writeFileSync(path.join(at, "README.md"), "# Team notes\n\nWhat the team keeps.\n");
  fs.writeFileSync(path.join(at, "READ.md"), "# Read\n");
  fs.writeFileSync(path.join(at, "WRITE.md"), "# Write\n");
  fs.writeFileSync(path.join(at, "system", "access.json"), JSON.stringify(ACCESS));
  fs.writeFileSync(path.join(at, "system", "changelog.md"), "# Changelog\n\n");
  registerMemorySystem({ slug, workspace_path: path.join(scratch, "ws"), system_root: at });
  return at;
}

afterEach(() => {
  hook.state.before = undefined;
  descriptorWalk.setDescriptorWalk(undefined);
  setSystemAgentIds([]);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** Where a `/proc/self/fd/<fd>/<name>` path really leads now; any other path as it is. */
function realOf(at: unknown): string {
  const text = String(at);
  const match = /^\/proc\/self\/fd\/(\d+)(\/.*)?$/.exec(text);
  if (!match) {
    return text;
  }
  try {
    return `${fs.readlinkSync(`/proc/self/fd/${match[1]}`)}${match[2] ?? ""}`;
  } catch {
    return text;
  }
}

/** Runs `swap` once, just before the first file-system call that `when` picks. */
function swapOnce(when: (op: string, args: unknown[]) => boolean, swap: () => void): () => boolean {
  let swapped = false;
  hook.state.before = (op, args) => {
    if (!swapped && when(op, args)) {
      swapped = true;
      hook.state.before = undefined;
      swap();
    }
  };
  return () => swapped;
}

function relink(at: string, target: string): void {
  fs.rmSync(at, { recursive: true, force: true });
  fs.symlinkSync(target, at);
}

function refusalOf(run: () => unknown): { code?: string; details?: { file?: string } } {
  try {
    run();
  } catch (error) {
    return error as { code?: string; details?: { file?: string } };
  }
  throw new Error("expected a refusal");
}

function stateUnchanged(): void {
  expect(fs.readFileSync(path.join(state, "1p.json"), "utf8")).toBe(CONFIG);
  expect(fs.readFileSync(path.join(state, "changelog.md"), "utf8")).toBe("# Not the Space's\n");
  expect(fs.readdirSync(state).toSorted()).toEqual(["1p.json", "changelog.md"]);
}

const rename = () => setMemorySystemTitle("team-notes", "Launch lessons", "ui");
const editAccess = () => updateAccessJson("team-notes", { ...ACCESS, audience: "public" }, "ui");
const saveSettings = () => writeSettings(root, DEFAULT_SETTINGS);
const readme = () => fs.readFileSync(path.join(root, "README.md"), "utf8");
const settingsFile = () => path.join(root, "system", "settings.json");

// The descriptor walk needs /proc: elsewhere only the checked walk runs.
const WALKS: Array<[string, boolean]> =
  process.platform === "linux"
    ? [
        ["the descriptor walk", true],
        ["the checked walk", false],
      ]
    : [["the checked walk", false]];

describe.each(WALKS)("a link at a name the write would go through, on %s", (_walk, held) => {
  beforeEach(() => {
    descriptorWalk.setDescriptorWalk(held);
  });

  it("refuses a rename when system/changelog.md links to the config, writing nothing", () => {
    relink(path.join(root, "system", "changelog.md"), path.join(state, "1p.json"));
    expect(refusalOf(rename)).toMatchObject({
      code: "memory_space_file_unsafe",
      details: { file: "system/changelog.md" },
    });
    stateUnchanged();
    expect(readme()).toMatch(/^# Team notes\n/);
  });

  it("refuses a rename when system/changelog.md is a hard link to a file outside the Space", () => {
    fs.rmSync(path.join(root, "system", "changelog.md"));
    fs.linkSync(path.join(state, "1p.json"), path.join(root, "system", "changelog.md"));
    expect(refusalOf(rename)).toMatchObject({ code: "memory_space_file_unsafe" });
    stateUnchanged();
  });

  it("refuses a rename when system/ links out of the Space, making nothing there", () => {
    relink(path.join(root, "system"), state);
    expect(refusalOf(rename)).toMatchObject({ code: "memory_space_file_unsafe", details: { file: "system/" } });
    stateUnchanged();
    expect(readme()).toMatch(/^# Team notes\n/);
  });

  it("refuses a rename when README.md links out of the Space", () => {
    relink(path.join(root, "README.md"), path.join(state, "1p.json"));
    expect(refusalOf(rename)).toMatchObject({ code: "memory_space_file_unsafe", details: { file: "README.md" } });
    stateUnchanged();
  });

  it("refuses an access edit when system/access.json links to the config", () => {
    relink(path.join(root, "system", "access.json"), path.join(state, "1p.json"));
    expect(refusalOf(editAccess)).toMatchObject({
      code: "memory_space_file_unsafe",
      details: { file: "system/access.json" },
    });
    stateUnchanged();
  });

  it("refuses an access edit when system/changelog.md links to the config, leaving access.json as it was", () => {
    relink(path.join(root, "system", "changelog.md"), path.join(state, "1p.json"));
    expect(refusalOf(editAccess)).toMatchObject({ code: "memory_space_file_unsafe" });
    stateUnchanged();
    expect(JSON.parse(fs.readFileSync(path.join(root, "system", "access.json"), "utf8"))).toEqual(ACCESS);
  });

  it("still renames a Space with no changelog yet, making it inside the Space", () => {
    fs.rmSync(path.join(root, "system", "changelog.md"));
    rename();
    expect(readme()).toMatch(/^# Launch lessons\n/);
    expect(fs.readFileSync(path.join(root, "system", "changelog.md"), "utf8")).toMatch(
      /^# Changelog\n\n- .* \[ui\] title set to "Launch lessons"\n$/,
    );
    expect(fs.readdirSync(root).filter((name) => name.endsWith(".writing"))).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("a link swapped in after the write's check", () => {
  beforeEach(() => {
    descriptorWalk.setDescriptorWalk(true);
  });

  const names = (args: unknown[], file: string) => args.some((arg) => realOf(arg).endsWith(`/${file}`));

  it("replaces a README.md swapped for a link as it is written, never writing through it", () => {
    const swapped = swapOnce(
      (op, args) => (op === "writeFileSync" || op === "renameSync") && names(args, "team-notes/README.md"),
      () => relink(path.join(root, "README.md"), path.join(state, "1p.json")),
    );
    rename();
    expect(swapped()).toBe(true);
    stateUnchanged();
    expect(fs.lstatSync(path.join(root, "README.md")).isFile()).toBe(true);
    expect(readme()).toMatch(/^# Launch lessons\n/);
  });

  it("refuses a changelog swapped for a link to the config as it is opened", () => {
    const swapped = swapOnce(
      (op, args) => ["existsSync", "openSync", "appendFileSync"].includes(op) && names(args, "system/changelog.md"),
      () => relink(path.join(root, "system", "changelog.md"), path.join(state, "1p.json")),
    );
    expect(refusalOf(rename)).toMatchObject({ code: "memory_space_file_unsafe" });
    expect(swapped()).toBe(true);
    stateUnchanged();
  });

  it("writes into the system/ it opened when system/ is swapped for a link out of the Space after", () => {
    const moved = path.join(root, "system-moved");
    const swapped = swapOnce(
      (op, args) => ["existsSync", "openSync", "appendFileSync"].includes(op) && names(args, "changelog.md"),
      () => {
        fs.renameSync(path.join(root, "system"), moved);
        fs.symlinkSync(state, path.join(root, "system"));
      },
    );
    // The register after the write reads the Space by path, finds no access.json behind the swapped
    // system/, and refuses; the write itself went into the system/ it held.
    expect(rename).toThrow(/contract files missing/);
    expect(swapped()).toBe(true);
    stateUnchanged();
    expect(fs.readFileSync(path.join(moved, "changelog.md"), "utf8")).toContain('title set to "Launch lessons"');
  });

  it("replaces an access.json swapped for a link to the config as it is written", () => {
    const swapped = swapOnce(
      (op, args) => (op === "writeFileSync" || op === "renameSync") && names(args, "system/access.json"),
      () => relink(path.join(root, "system", "access.json"), path.join(state, "1p.json")),
    );
    editAccess();
    expect(swapped()).toBe(true);
    stateUnchanged();
    expect(JSON.parse(fs.readFileSync(path.join(root, "system", "access.json"), "utf8"))).toMatchObject({
      audience: "public",
    });
  });
});

describe.each(WALKS)(
  "a link at a name the settings write or the recall backfill would go through, on %s",
  (_walk, held) => {
    beforeEach(() => {
      descriptorWalk.setDescriptorWalk(held);
    });

    it("refuses a settings write when system/settings.json links to the config, writing nothing", () => {
      relink(settingsFile(), path.join(state, "1p.json"));
      expect(refusalOf(saveSettings)).toMatchObject({
        code: "memory_space_file_unsafe",
        details: { file: "system/settings.json" },
      });
      stateUnchanged();
    });

    it("refuses a settings write when system/ links out of the Space, making nothing there", () => {
      relink(path.join(root, "system"), state);
      expect(refusalOf(saveSettings)).toMatchObject({ code: "memory_space_file_unsafe", details: { file: "system/" } });
      stateUnchanged();
    });

    it("still writes settings in a Space with no system/ yet, making it inside the Space", () => {
      fs.rmSync(path.join(root, "system"), { recursive: true });
      saveSettings();
      expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8"))).toMatchObject({ sleep: DEFAULT_SETTINGS.sleep });
      expect(fs.readdirSync(path.join(root, "system"))).toEqual(["settings.json"]);
    });

    it("skips a Space whose READ.md links to the config, writing nothing through it", () => {
      relink(path.join(root, "READ.md"), path.join(state, "1p.json"));
      expect(backfillMemoryRecallContracts().errors).toEqual([
        { slug: "team-notes", error: "memory_space_file_unsafe:READ.md" },
      ]);
      stateUnchanged();
    });

    it("skips a Space whose READ.md is a hard link to the config, leaving the config as it was", () => {
      fs.rmSync(path.join(root, "READ.md"));
      fs.linkSync(path.join(state, "1p.json"), path.join(root, "READ.md"));
      expect(backfillMemoryRecallContracts().errors).toEqual([
        { slug: "team-notes", error: "memory_space_file_unsafe:READ.md" },
      ]);
      stateUnchanged();
    });

    it("skips a Space whose RECALL.md links out of it, making nothing at the link's target", () => {
      relink(path.join(root, "RECALL.md"), path.join(state, "RECALL.md"));
      expect(backfillMemoryRecallContracts().errors).toEqual([
        { slug: "team-notes", error: "memory_space_file_unsafe:RECALL.md" },
      ]);
      stateUnchanged();
    });
  },
);

describe.skipIf(process.platform !== "linux")(
  "a link swapped in after the settings write's or the backfill's check",
  () => {
    beforeEach(() => {
      descriptorWalk.setDescriptorWalk(true);
    });

    const names = (args: unknown[], file: string) => args.some((arg) => realOf(arg).endsWith(`/${file}`));

    it("replaces a settings.json swapped for a link to the config as it is written", () => {
      const swapped = swapOnce(
        (op, args) => (op === "writeFileSync" || op === "renameSync") && names(args, "system/settings.json"),
        () => relink(settingsFile(), path.join(state, "1p.json")),
      );
      saveSettings();
      expect(swapped()).toBe(true);
      stateUnchanged();
      expect(fs.lstatSync(settingsFile()).isFile()).toBe(true);
      expect(JSON.parse(fs.readFileSync(settingsFile(), "utf8"))).toMatchObject({ sleep: DEFAULT_SETTINGS.sleep });
    });

    it("replaces a READ.md swapped for a link to the config as the backfill writes it", () => {
      const swapped = swapOnce(
        (op, args) => (op === "writeFileSync" || op === "renameSync") && names(args, "team-notes/READ.md"),
        () => relink(path.join(root, "READ.md"), path.join(state, "1p.json")),
      );
      expect(backfillMemoryRecallContracts().updated).toEqual([
        { slug: "team-notes", files: ["RECALL.md", "READ.md"] },
      ]);
      expect(swapped()).toBe(true);
      stateUnchanged();
      expect(fs.lstatSync(path.join(root, "READ.md")).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(root, "READ.md"), "utf8")).toMatch(/^# Read\n\n[\s\S]*RECALL\.md/);
    });

    it("makes RECALL.md in the folder it holds when the Space's folder is swapped for a link out of it", () => {
      const moved = path.join(scratch, "ws", "memories", "team-notes-moved");
      const creates = (op: string, args: unknown[]) =>
        op === "writeFileSync" || (op === "openSync" && (Number(args[1]) & fs.constants.O_CREAT) !== 0);
      const swapped = swapOnce(
        (op, args) => creates(op, args) && names(args, "team-notes/RECALL.md"),
        () => {
          fs.renameSync(root, moved);
          fs.symlinkSync(state, root);
        },
      );
      const report = backfillMemoryRecallContracts();
      expect(swapped()).toBe(true);
      stateUnchanged();
      expect(fs.readFileSync(path.join(moved, "RECALL.md"), "utf8")).toMatch(/^# Recall\n/);
      // The READ.md write after it opens the Space's folder again, finds the link, and skips the Space.
      expect(report.errors).toEqual([{ slug: "team-notes", error: "memory_space_file_unsafe:." }]);
    });
  },
);

describe("the boot's recall backfill skips a refused Space and finishes the others", () => {
  it("logs the refused Space once and backfills the next one", () => {
    const zeta = seedSpace("zeta-notes");
    // Sorted first, so the Space after it is the one that proves the backfill carried on.
    fs.rmSync(path.join(root, "READ.md"));
    fs.linkSync(path.join(state, "1p.json"), path.join(root, "READ.md"));

    const report = backfillMemoryRecallContracts();

    stateUnchanged();
    expect(report.errors).toEqual([{ slug: "team-notes", error: "memory_space_file_unsafe:READ.md" }]);
    expect(report.updated).toEqual([{ slug: "zeta-notes", files: ["RECALL.md", "READ.md"] }]);
    expect(fs.readFileSync(path.join(zeta, "READ.md"), "utf8")).toContain("RECALL.md");
    expect(fs.existsSync(path.join(zeta, "RECALL.md"))).toBe(true);
    const skips = logged.lines.filter((line) => line.includes(`evt=${MEMORY_RECALL_BACKFILL_SKIPPED_EVENT} `));
    expect(skips).toEqual([
      "evt=memory-recall-backfill-skipped slug=team-notes reason=memory_space_file_unsafe file=READ.md",
    ]);
  });
});
