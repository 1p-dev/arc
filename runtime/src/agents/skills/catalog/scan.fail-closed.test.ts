/**
 * A source root that exists but cannot be read is never cached as absent and
 * clean, and a root whose real path cannot be resolved admits nothing: the
 * containment check fails closed. Both leave the source dirty so the sweep
 * retries it and recovers.
 *
 * `node:fs/promises` is wrapped, not replaced: every call is real unless a
 * fault is injected for one op and path.
 */

import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({
  calls: [] as Array<{ op: string; path: string }>,
  fault: (_op: string, _p: string): Error | null => null,
  reset() {
    this.calls = [];
    this.fault = () => null;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const wrap =
    <A extends unknown[], R>(op: string, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const p = String(args[0]);
      probe.calls.push({ op, path: p });
      const err = probe.fault(op, p);
      if (err) {
        throw err;
      }
      return await fn(...args);
    };
  const wrapped = {
    ...real,
    stat: wrap("stat", real.stat as (...a: unknown[]) => Promise<unknown>),
    readdir: wrap("readdir", real.readdir as (...a: unknown[]) => Promise<unknown>),
    realpath: wrap("realpath", real.realpath as (...a: unknown[]) => Promise<unknown>),
    readFile: wrap("readFile", real.readFile as (...a: unknown[]) => Promise<unknown>),
  };
  return { ...wrapped, default: wrapped };
});

const fsp = await import("node:fs/promises");
const { computeSourceSignature, isSourceUnreadableError, scanSourceRoot } = await import("./scan.js");
const { SkillCatalog } = await import("./service.js");

let base: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  probe.reset();
  base = await fsp.mkdtemp(path.join(os.tmpdir(), "skill-catalog-closed-"));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  probe.reset();
  vi.restoreAllMocks();
  await fsp.rm(base, { recursive: true, force: true });
});

function errno(code: string): Error {
  return Object.assign(new Error(`${code}: injected`), { code });
}

async function writeSkill(rootDir: string, name: string, description = `${name} desc`) {
  const d = path.join(rootDir, name);
  await fsp.mkdir(d, { recursive: true });
  await fsp.writeFile(path.join(d, "SKILL.md"), `---\nname: ${name}\ndescription: "${description}"\n---\nBody.\n`);
}

/** Three sources; the middle one ("custom") is the one faults target. */
async function threeSources() {
  const roots = ["a", "b", "c"].map((n) => path.join(base, n));
  for (const [i, r] of roots.entries()) {
    await writeSkill(r, `skill-${i}`);
  }
  const keys = ["bundled", "custom", "child"] as const;
  const register = (cat: InstanceType<typeof SkillCatalog>) =>
    roots.forEach((rootDir, i) => cat.registerSource({ key: keys[i], ref: { kind: keys[i] }, rootDir }));
  return { roots, register };
}

function warnings(): string[] {
  return warn.mock.calls.map((c: unknown[]) => String(c[0]));
}

describe("containment fails closed", () => {
  it("a root whose real path cannot be resolved admits nothing, and says so by step and code only", async () => {
    const root = path.join(base, "root");
    await writeSkill(root, "alpha");
    probe.fault = (op, p) => (op === "realpath" && p === root ? errno("EACCES") : null);
    const err = await scanSourceRoot(root, { kind: "custom" }).catch((e: unknown) => e);
    expect(isSourceUnreadableError(err)).toBe(true);
    expect((err as Error).message).toBe("realpath failed (EACCES)");
    expect(probe.calls.filter((c) => c.op === "readFile")).toEqual([]);
  });

  it("at boot: that source has no entries, is warned by key not path, and the sweep recovers it", async () => {
    const { roots, register } = await threeSources();
    probe.fault = (op, p) => (op === "realpath" && p === roots[1] ? errno("EACCES") : null);
    const cat = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    register(cat);

    const { reused, rescanned } = await cat.loadSnapshotAndValidate();

    expect(reused).toEqual([]);
    expect(rescanned).toEqual(["bundled", "child"]);
    expect(cat.resolve("skill-0", {})).not.toBeNull();
    expect(cat.resolve("skill-1", {})).toBeNull();
    expect(cat.resolve("skill-2", {})).not.toBeNull();
    const lines = warnings().filter((w) => w.includes("source custom could not be read"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("realpath failed (EACCES)");
    expect(lines[0]).not.toContain(base);
    expect(probe.calls.some((c) => c.op === "readFile" && c.path.startsWith(roots[1]))).toBe(false);

    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(cat.resolve("skill-1", {})).not.toBeNull();
  });
});

describe("an unreadable root stays dirty", () => {
  it("only ENOENT and ENOTDIR read as absent; EACCES and EMFILE throw", async () => {
    expect(await computeSourceSignature(path.join(base, "missing"))).toBe(
      await computeSourceSignature(path.join(base, "also-missing")),
    );
    const root = path.join(base, "root");
    await writeSkill(root, "alpha");
    for (const code of ["EACCES", "EMFILE"]) {
      probe.fault = (op, p) => (op === "readdir" && p === root ? errno(code) : null);
      const sigErr = await computeSourceSignature(root).catch((e: unknown) => e);
      const scanErr = await scanSourceRoot(root, { kind: "custom" }).catch((e: unknown) => e);
      expect(isSourceUnreadableError(sigErr)).toBe(true);
      expect(isSourceUnreadableError(scanErr)).toBe(true);
      expect((sigErr as Error).message).toBe(`readdir failed (${code})`);
    }
  });

  it("at boot: EACCES leaves the source empty and dirty, warns once across sweeps, and recovers when readable", async () => {
    const { roots, register } = await threeSources();
    probe.fault = (op, p) => (op === "readdir" && p === roots[1] ? errno("EACCES") : null);
    const cat = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    register(cat);
    await cat.loadSnapshotAndValidate();
    expect(cat.resolve("skill-1", {})).toBeNull();

    // Still unreadable: the dirty-only sweep retries it (a readdir on that root), no new warning.
    probe.calls = [];
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
    expect(probe.calls.filter((c) => c.op === "readdir" && c.path === roots[1])).toHaveLength(1);
    expect(warnings().filter((w) => w.includes("source custom could not be read"))).toHaveLength(1);

    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(cat.resolve("skill-1", {})).not.toBeNull();
    // Readable again: nothing more changes, and no further warning.
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
    expect(warnings().filter((w) => w.includes("source custom could not be read"))).toHaveLength(1);
  });

  it("in a sweep: a loaded source that turns unreadable keeps its skills and picks up the change once readable", async () => {
    const { roots, register } = await threeSources();
    // An old root mtime puts the root stamp outside its racy window, so the
    // dirty-only sweep below re-reads the root only because it is dirty.
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(roots[1], old, old);
    const cat = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    register(cat);
    await cat.loadSnapshotAndValidate();
    await new Promise((r) => setTimeout(r, 10));
    // Overwriting a body leaves the root's own stamp as it was.
    await writeSkill(roots[1], "skill-1", "changed");

    probe.fault = (op, p) => (op === "readdir" && p === roots[1] ? errno("EMFILE") : null);
    expect(await cat.sweep()).toEqual([]);
    expect(cat.resolve("skill-1", {})?.description).toBe("skill-1 desc");

    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(cat.resolve("skill-1", {})?.description).toBe("changed");
  });

  it("refreshSource on an unreadable root returns false without throwing, and leaves it for the sweep", async () => {
    const { roots, register } = await threeSources();
    const cat = new SkillCatalog();
    register(cat);
    probe.fault = (op, p) => (op === "readdir" && p === roots[1] ? errno("EACCES") : null);
    await expect(cat.refreshSource("custom")).resolves.toBe(false);
    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toContain("custom");
    expect(cat.resolve("skill-1", {})).not.toBeNull();
  });

  it("a root that is really absent stays absent and clean, with no warning", async () => {
    const cat = new SkillCatalog();
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: path.join(base, "never-made") });
    const { rescanned } = await cat.loadSnapshotAndValidate();
    expect(rescanned).toEqual(["custom"]);
    probe.calls = [];
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
    expect(probe.calls.filter((c) => c.op === "readdir")).toEqual([]);
    expect(warnings()).toEqual([]);
  });
});

describe("the body is read through its resolved real path", () => {
  it("a SKILL.md link that stays inside the root is read at its target, not through the link", async () => {
    const root = path.join(base, "root");
    await writeSkill(root, "target");
    await fsp.mkdir(path.join(root, "alias"), { recursive: true });
    const link = path.join(root, "alias", "SKILL.md");
    await fsp.symlink(path.join(root, "target", "SKILL.md"), link);
    const realTarget = await fsp.realpath(path.join(root, "target", "SKILL.md"));

    const scan = await scanSourceRoot(root, { kind: "custom" });

    expect(scan.entries.map((e) => path.basename(e.dir))).toEqual(["alias", "target"]);
    const reads = probe.calls.filter((c) => c.op === "readFile").map((c) => c.path);
    expect(reads).not.toContain(link);
    expect(reads.filter((p) => p === realTarget)).toHaveLength(2);
  });
});

describe("an unreadable source keeps what it had on every path", () => {
  it("a sweep that changes another source still keeps the unreadable one's skills", async () => {
    const { roots, register } = await threeSources();
    const cat = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    register(cat);
    await cat.loadSnapshotAndValidate();
    // Another source changes in the same sweep, so the index is rebuilt: an
    // unreadable source that dropped its entries would lose its skills here.
    await writeSkill(roots[0], "skill-new");
    probe.fault = (op, p) => (op === "readdir" && p === roots[1] ? errno("EMFILE") : null);

    expect(await cat.sweep()).toEqual(["bundled"]);

    expect(cat.resolve("skill-new", {})).not.toBeNull();
    expect(cat.resolve("skill-1", {})?.description).toBe("skill-1 desc");
    // The snapshot saved by that sweep keeps them too.
    probe.fault = () => null;
    const reloaded = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    register(reloaded);
    await reloaded.loadSnapshotAndValidate();
    expect(reloaded.resolve("skill-1", {})).not.toBeNull();
  });

  it("buildAll keeps a loaded source's skills while its root is unreadable", async () => {
    const { roots, register } = await threeSources();
    const cat = new SkillCatalog();
    register(cat);
    await cat.buildAll();
    probe.fault = (op, p) => (op === "readdir" && p === roots[1] ? errno("EACCES") : null);

    await cat.buildAll();

    expect(cat.resolve("skill-1", {})?.description).toBe("skill-1 desc");
    expect(warnings().filter((w) => w.includes("source custom could not be read"))).toHaveLength(1);
    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
    expect(cat.resolve("skill-1", {})).not.toBeNull();
  });

  it("a source that recovers and then fails again is warned about again", async () => {
    const { roots, register } = await threeSources();
    const cat = new SkillCatalog();
    register(cat);
    await cat.buildAll();
    const failing = (op: string, p: string) => (op === "readdir" && p === roots[1] ? errno("EIO") : null);
    const lines = () => warnings().filter((w) => w.includes("source custom could not be read"));

    probe.fault = failing;
    await cat.sweep();
    expect(lines()).toHaveLength(1);
    probe.fault = () => null;
    await cat.sweep();
    probe.fault = failing;
    await cat.sweep();
    expect(lines()).toHaveLength(2);
  });

  it("a dirty source whose root cannot be stat'ed is still read, not skipped as absent", async () => {
    const root = path.join(base, "late");
    const cat = new SkillCatalog();
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: root });
    await cat.loadSnapshotAndValidate();
    // The root appears, but its stat fails, so it looks absent to the sweep.
    await writeSkill(root, "late-skill");
    probe.fault = (op, p) => (op === "stat" && p === root ? errno("EACCES") : null);

    // Clean, it is skipped as still absent; marked dirty, it must be read.
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
    cat.markDirty("custom");
    expect(await cat.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(cat.resolve("late-skill", {})).not.toBeNull();
  });
});

describe("a per-skill read error retries on the next sweep", () => {
  it("a transient readFile error on one skill keeps siblings, does not blank it, and recovers on the next dirty-only sweep", async () => {
    const root = path.join(base, "custom");
    await writeSkill(root, "alpha", "alpha desc");
    await writeSkill(root, "beta", "beta desc");
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(root, old, old);
    const alphaFile = await fsp.realpath(path.join(root, "alpha", "SKILL.md"));

    probe.fault = (op, p) => (op === "readFile" && p === alphaFile ? errno("EMFILE") : null);
    const cat = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: root });
    await cat.loadSnapshotAndValidate();

    expect(cat.resolve("beta", {})?.description).toBe("beta desc");
    expect(cat.resolve("alpha", {})).toBeNull();

    // Once readable again, the next dirty-only sweep loads alpha even though its stat never moved.
    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(cat.resolve("alpha", {})?.description).toBe("alpha desc");
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
  });

  it("a persistent read error retries once and then waits for the reconcile interval without rescanning siblings", async () => {
    const root = path.join(base, "custom");
    await writeSkill(root, "alpha", "alpha desc");
    await writeSkill(root, "beta", "beta desc");
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(root, old, old);
    const alphaFile = await fsp.realpath(path.join(root, "alpha", "SKILL.md"));

    probe.fault = (op, p) => (op === "readFile" && p === alphaFile ? errno("EACCES") : null);
    const cat = new SkillCatalog({ snapshotPath: path.join(base, "catalog.json") });
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: root });
    await cat.loadSnapshotAndValidate();

    const t0 = Date.now();
    // First dirty-only sweep retries once without emitting a spurious change.
    probe.calls = [];
    expect(await cat.sweep({ dirtyOnly: true, nowMs: t0 })).toEqual([]);
    expect(probe.calls.some((c) => c.op === "readFile" && c.path === alphaFile)).toBe(true);

    // Next dirty-only sweep before the reconcile interval skips the root completely.
    probe.calls = [];
    expect(await cat.sweep({ dirtyOnly: true, nowMs: t0 + 5 * 60_000 })).toEqual([]);
    expect(probe.calls.filter((c) => c.op === "readdir" || c.op === "readFile")).toEqual([]);

    // Once readable and the reconcile interval elapses, it recovers.
    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true, nowMs: t0 + 2 * 60 * 60_000 })).toEqual(["custom"]);
    expect(cat.resolve("alpha", {})?.description).toBe("alpha desc");
  });

  it("a circular symlink (ELOOP) is excluded without marking the source incomplete or triggering retries", async () => {
    const root = path.join(base, "custom");
    await writeSkill(root, "alpha", "alpha desc");
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(root, old, old);
    const alphaLink = path.join(root, "alpha", "SKILL.md");

    probe.fault = (op, p) => (op === "realpath" && p === alphaLink ? errno("ELOOP") : null);
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries).toEqual([]);
    expect(scan.incomplete).toBeUndefined();
    expect(scan.signature).toBe(await computeSourceSignature(root));

    const cat = new SkillCatalog();
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: root });
    await cat.buildAll();
    probe.calls = [];
    expect(await cat.sweep({ dirtyOnly: true })).toEqual([]);
    expect(probe.calls.filter((c) => c.op === "readdir" || c.op === "realpath")).toEqual([]);
  });

  it("a file absent between stat and realpath does not cache the vanished stat signature", async () => {
    const root = path.join(base, "custom");
    await writeSkill(root, "alpha", "alpha desc");
    const alphaLink = path.join(root, "alpha", "SKILL.md");

    probe.fault = (op, p) => (op === "realpath" && p === alphaLink ? errno("ENOENT") : null);
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries).toEqual([]);
    expect(scan.incomplete).toBeUndefined();
    probe.fault = () => null;
    expect(scan.signature).not.toBe(await computeSourceSignature(root));

    const cat = new SkillCatalog();
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: root });
    probe.fault = (op, p) => (op === "realpath" && p === alphaLink ? errno("ENOENT") : null);
    await cat.buildAll();
    expect(cat.resolve("alpha", {})).toBeNull();
    probe.fault = () => null;
    expect(await cat.sweep()).toEqual(["custom"]);
    expect(cat.resolve("alpha", {})?.description).toBe("alpha desc");
  });

  it("a transient realpath error on one skill retries on the next dirty-only sweep", async () => {
    const root = path.join(base, "custom");
    await writeSkill(root, "alpha", "alpha desc");
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(root, old, old);
    const alphaLink = path.join(root, "alpha", "SKILL.md");

    probe.fault = (op, p) => (op === "realpath" && p === alphaLink ? errno("EMFILE") : null);
    const cat = new SkillCatalog();
    cat.registerSource({ key: "custom", ref: { kind: "custom" }, rootDir: root });
    await cat.buildAll();
    expect(cat.resolve("alpha", {})).toBeNull();

    probe.fault = () => null;
    expect(await cat.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(cat.resolve("alpha", {})?.description).toBe("alpha desc");
  });
});
