/**
 * The catalog's filesystem pass runs concurrently (a sequential warm
 * boot took 32-50 s on mai). These pin what must not change with it: the
 * signature string, entry order, symlink containment before any read, one
 * in-flight bound across the whole pass, and failures staying per source.
 *
 * `node:fs/promises` is wrapped, not replaced: every call is real, with a
 * delay so calls overlap, an in-flight count, and an optional per-path fault.
 */

import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({
  inFlight: 0,
  maxInFlight: 0,
  calls: [] as Array<{ op: string; path: string }>,
  delayMs: (_op: string, _p: string): number => 0,
  fault: (_op: string, _p: string): Error | null => null,
  reset() {
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.calls = [];
    this.delayMs = () => 0;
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
      probe.inFlight += 1;
      probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
      try {
        const ms = probe.delayMs(op, p);
        if (ms > 0) {
          await new Promise((r) => setTimeout(r, ms));
        }
        const err = probe.fault(op, p);
        if (err) {
          throw err;
        }
        return await fn(...args);
      } finally {
        probe.inFlight -= 1;
      }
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
const { computeSourceSignature, scanSourceRoot, SCAN_MAX_FS_IN_FLIGHT } = await import("./scan.js");
const { SkillCatalog, sourceKey } = await import("./service.js");

let base: string;

beforeEach(async () => {
  probe.reset();
  base = await fsp.mkdtemp(path.join(os.tmpdir(), "skill-catalog-conc-"));
});

afterEach(async () => {
  probe.reset();
  vi.restoreAllMocks();
  await fsp.rm(base, { recursive: true, force: true });
});

async function writeSkill(rootDir: string, name: string, opts: { body?: boolean; notes?: string } = {}) {
  const d = path.join(rootDir, name);
  await fsp.mkdir(d, { recursive: true });
  if (opts.body !== false) {
    await fsp.writeFile(path.join(d, "SKILL.md"), `---\nname: ${name}\ndescription: "${name} desc"\n---\nBody.\n`);
  }
  if (opts.notes) {
    await fsp.writeFile(path.join(d, "NOTES.md"), opts.notes);
  }
}

/** The signature exactly as the sequential walk on main built it, from real stats. */
async function sequentialSignature(rootDir: string): Promise<string> {
  const names = (await fsp.readdir(rootDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .toSorted()
    .slice(0, 300);
  const parts: string[] = [];
  for (const name of names) {
    const one = async (file: string) => {
      try {
        const st = await fsp.stat(path.join(rootDir, name, file));
        return st.isFile() ? `${st.mtimeMs}:${st.size}` : "-";
      } catch {
        return "-";
      }
    };
    parts.push(`${name}:${await one("SKILL.md")}:${await one("NOTES.md")}`);
  }
  return createHash("md5").update(parts.join("|")).digest("hex");
}

/** Later names finish first, so any order taken from completion would show. */
function reverseCompletionDelays(): void {
  probe.delayMs = (op, p) => {
    if (op !== "stat" && op !== "readFile" && op !== "realpath") {
      return 0;
    }
    const m = /s(\d{3})/.exec(p);
    return m ? 40 - Number(m[1]) : 0;
  };
}

describe("signature and order under concurrency", () => {
  it("gives the same signature string as the sequential walk, so existing snapshots still reuse", async () => {
    const root = path.join(base, "root");
    await writeSkill(root, "s000");
    await writeSkill(root, "s001", { notes: "n\n" });
    await writeSkill(root, "s002", { body: false, notes: "notes only\n" });
    await fsp.mkdir(path.join(root, "s003"), { recursive: true }); // neither file
    await writeSkill(root, ".hidden");
    for (let i = 4; i < 30; i++) {
      await writeSkill(root, `s${String(i).padStart(3, "0")}`);
    }
    const expected = await sequentialSignature(root);
    reverseCompletionDelays();
    expect(await computeSourceSignature(root)).toBe(expected);
    expect((await scanSourceRoot(root, { kind: "custom" })).signature).toBe(expected);
  });

  it("keeps entries and note homes in sorted name order whatever order the reads finish in", async () => {
    const root = path.join(base, "root");
    const names = Array.from({ length: 30 }, (_, i) => `s${String(i).padStart(3, "0")}`);
    for (const name of names) {
      await writeSkill(root, name, { notes: `${name} notes\n` });
    }
    reverseCompletionDelays();
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries.map((e) => e.name)).toEqual(names);
    expect([...scan.noteHomes.keys()]).toEqual(names);
  });
});

describe("containment under concurrency", () => {
  it("refuses a symlinked SKILL.md that escapes its root and never reads it, among busy siblings", async () => {
    const root = path.join(base, "root");
    const outside = path.join(base, "outside");
    await fsp.mkdir(outside, { recursive: true });
    const secret = path.join(outside, "secret.md");
    await fsp.writeFile(secret, "---\nname: s015\ndescription: stolen\n---\nnot yours\n");
    for (let i = 0; i < 30; i++) {
      if (i === 15) {
        continue;
      }
      await writeSkill(root, `s${String(i).padStart(3, "0")}`);
    }
    await fsp.mkdir(path.join(root, "s015"), { recursive: true });
    await fsp.symlink(secret, path.join(root, "s015", "SKILL.md"));
    // A link that stays inside the root is still admitted, as on main.
    await fsp.mkdir(path.join(root, "s016-alias"), { recursive: true });
    await fsp.symlink(path.join(root, "s016", "SKILL.md"), path.join(root, "s016-alias", "SKILL.md"));
    reverseCompletionDelays();

    const scan = await scanSourceRoot(root, { kind: "custom" });

    expect(scan.entries.some((e) => e.description === "stolen")).toBe(false);
    expect(scan.entries.map((e) => path.basename(e.dir))).not.toContain("s015");
    expect(scan.entries.map((e) => path.basename(e.dir))).toContain("s016-alias");
    const escapedReads = probe.calls.filter(
      (c) => c.op === "readFile" && (c.path === secret || c.path === path.join(root, "s015", "SKILL.md")),
    );
    expect(escapedReads).toEqual([]);
    // Signature still converges with the guard-free signature, as on main.
    expect(await computeSourceSignature(root)).toBe(scan.signature);
  });

  // A symlinked skill directory is never a candidate at all: readdir's
  // Dirent.isDirectory() is false for a link, so the realpath check never sees
  // it (the same on main). This pins that it stays out.
  it("refuses an escaping symlinked skill directory too", async () => {
    const root = path.join(base, "root");
    const outside = path.join(base, "outside-dir");
    await writeSkill(outside, "away");
    await writeSkill(root, "s000");
    await fsp.symlink(path.join(outside, "away"), path.join(root, "s001"));
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries.map((e) => e.name)).toEqual(["s000"]);
    expect(probe.calls.filter((c) => c.op === "readFile" && c.path.includes("s001"))).toEqual([]);
  });
});

describe("one in-flight bound for the whole pass", () => {
  async function manySources(count: number, perSource: number) {
    const sources = [];
    for (let s = 0; s < count; s++) {
      const ref = { kind: "workspace" as const, agentId: `agent-${s}` };
      const rootDir = path.join(base, `ws-${s}`, "skills");
      for (let i = 0; i < perSource; i++) {
        await writeSkill(rootDir, `k${s}-${i}`, { notes: "n\n" });
      }
      sources.push({ key: sourceKey(ref), ref, rootDir });
    }
    return sources;
  }

  it("never has more than the cap of fs calls in flight across sources and children, cold or warm", async () => {
    const sources = await manySources(40, 12);
    const snapshotPath = path.join(base, "state", "catalog.json");
    probe.delayMs = () => 2;

    const cold = new SkillCatalog({ snapshotPath });
    for (const s of sources) {
      cold.registerSource(s);
    }
    const coldResult = await cold.loadSnapshotAndValidate();
    expect(coldResult.rescanned).toHaveLength(40);
    expect(probe.maxInFlight).toBeLessThanOrEqual(SCAN_MAX_FS_IN_FLIGHT);
    expect(probe.maxInFlight).toBeGreaterThan(8); // it really overlaps

    probe.maxInFlight = 0;
    const warm = new SkillCatalog({ snapshotPath });
    for (const s of sources) {
      warm.registerSource(s);
    }
    const warmResult = await warm.loadSnapshotAndValidate();
    expect(warmResult.reused).toEqual(sources.map((s) => s.key));
    expect(warmResult.rescanned).toEqual([]);
    expect(probe.maxInFlight).toBeLessThanOrEqual(SCAN_MAX_FS_IN_FLIGHT);
    expect(probe.maxInFlight).toBeGreaterThan(8);
    expect(warm.allEntries()).toHaveLength(40 * 12);
  });

  it("keeps reused and rescanned in registration order", async () => {
    const sources = await manySources(20, 3);
    const snapshotPath = path.join(base, "catalog.json");
    const first = new SkillCatalog({ snapshotPath });
    for (const s of sources) {
      first.registerSource(s);
    }
    await first.loadSnapshotAndValidate();
    // Touch every third source so the two lists interleave.
    await new Promise((r) => setTimeout(r, 10));
    for (let s = 0; s < 20; s += 3) {
      await writeSkill(sources[s].rootDir, "added");
    }
    probe.delayMs = (_op, p) => (/ws-(\d+)/.test(p) ? 20 - Number(/ws-(\d+)/.exec(p)![1]) : 0);
    const second = new SkillCatalog({ snapshotPath });
    for (const s of sources) {
      second.registerSource(s);
    }
    const { reused, rescanned } = await second.loadSnapshotAndValidate();
    const touched = sources.filter((_, i) => i % 3 === 0).map((s) => s.key);
    expect(rescanned).toEqual(touched);
    expect(reused).toEqual(sources.map((s) => s.key).filter((k) => !touched.includes(k)));
  });
});

describe("failures stay per source", () => {
  it("a readdir failure on one source leaves every other source loaded", async () => {
    const roots = ["a", "b", "c"].map((n) => path.join(base, n));
    for (const [i, r] of roots.entries()) {
      await writeSkill(r, `skill-${i}`);
    }
    probe.fault = (op, p) =>
      op === "readdir" && p === roots[1] ? Object.assign(new Error("EIO: injected"), { code: "EIO" }) : null;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cat = new SkillCatalog();
    const keys = ["bundled", "custom", "child"] as const;
    roots.forEach((rootDir, i) => cat.registerSource({ key: keys[i], ref: { kind: keys[i] }, rootDir }));
    const { reused, rescanned } = await cat.loadSnapshotAndValidate();
    // The unreadable source is neither reused nor rescanned: it is left for the sweep.
    expect(reused).toEqual([]);
    expect(rescanned).toEqual(["bundled", "child"]);
    expect(cat.resolve("skill-0", {})).not.toBeNull();
    expect(cat.resolve("skill-1", {})).toBeNull();
    expect(cat.resolve("skill-2", {})).not.toBeNull();
  });

  it("a damaged snapshot record for one source rescans that source and reuses the rest", async () => {
    const roots = ["a", "b", "c"].map((n) => path.join(base, n));
    for (const [i, r] of roots.entries()) {
      await writeSkill(r, `skill-${i}`);
    }
    const snapshotPath = path.join(base, "catalog.json");
    const keys = ["bundled", "custom", "child"] as const;
    const register = (cat: InstanceType<typeof SkillCatalog>) =>
      roots.forEach((rootDir, i) => cat.registerSource({ key: keys[i], ref: { kind: keys[i] }, rootDir }));
    const first = new SkillCatalog({ snapshotPath });
    register(first);
    await first.loadSnapshotAndValidate();
    const snap = JSON.parse(await fsp.readFile(snapshotPath, "utf8"));
    snap.sources.custom.noteHomes = null; // Object.entries(null) throws
    await fsp.writeFile(snapshotPath, JSON.stringify(snap));

    const second = new SkillCatalog({ snapshotPath });
    register(second);
    const { reused, rescanned } = await second.loadSnapshotAndValidate();
    expect(reused).toEqual(["bundled", "child"]);
    expect(rescanned).toEqual(["custom"]);
    for (let i = 0; i < 3; i++) {
      expect(second.resolve(`skill-${i}`, {})).not.toBeNull();
    }
  });

  it("a source that cannot be scanned at all is left out and dirty; the others still load", async () => {
    const roots = ["a", "b", "c"].map((n) => path.join(base, n));
    for (const [i, r] of roots.entries()) {
      await writeSkill(r, `skill-${i}`);
    }
    const snapshotPath = path.join(base, "catalog.json");
    const keys = ["bundled", "custom", "child"] as const;
    const register = (cat: InstanceType<typeof SkillCatalog>) =>
      roots.forEach((rootDir, i) => cat.registerSource({ key: keys[i], ref: { kind: keys[i] }, rootDir }));
    const first = new SkillCatalog({ snapshotPath });
    register(first);
    await first.loadSnapshotAndValidate();
    const snap = JSON.parse(await fsp.readFile(snapshotPath, "utf8"));
    snap.sources.custom.noteHomes = null;
    await fsp.writeFile(snapshotPath, JSON.stringify(snap));
    // Every fs failure inside a scan is caught there (as on main), so the
    // fallback scan's own failure is forced one level up.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const second = new SkillCatalog({ snapshotPath });
    register(second);
    const scanSpy = vi
      .spyOn(second as unknown as { rescanForBoot: () => Promise<void> }, "rescanForBoot")
      .mockRejectedValueOnce(new Error("scan exploded"));
    const { reused, rescanned } = await second.loadSnapshotAndValidate();
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(reused).toEqual(["bundled", "child"]);
    expect(rescanned).toEqual([]);
    expect(second.resolve("skill-0", {})).not.toBeNull();
    expect(second.resolve("skill-1", {})).toBeNull();
    expect(second.resolve("skill-2", {})).not.toBeNull();
    expect(warn.mock.calls.some((c) => String(c[0]).includes("source custom not loaded at boot"))).toBe(true);
    // The sweep picks it up.
    expect(await second.sweep({ dirtyOnly: true })).toEqual(["custom"]);
    expect(second.resolve("skill-1", {})).not.toBeNull();
  });
});
