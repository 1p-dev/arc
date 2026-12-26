import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeSourceSignature, findStraySkillFiles, normalizeTagList, scanSourceRoot } from "./scan.js";

let root: string;

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "skill-catalog-scan-"));
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

async function writeSkill(
  dir: string,
  name: string,
  opts: { body?: string; notes?: string; description?: string } = {},
) {
  const d = path.join(dir, name);
  await fsp.mkdir(d, { recursive: true });
  if (opts.body !== null) {
    const fm = `---\nname: ${name}\ndescription: "${opts.description ?? `${name} does things`}"\ntags: [alpha, beta]\n---\n`;
    await fsp.writeFile(path.join(d, "SKILL.md"), opts.body ?? `${fm}Body of ${name}.\n`);
  }
  if (opts.notes) {
    await fsp.writeFile(path.join(d, "NOTES.md"), opts.notes);
  }
  return d;
}

describe("normalizeTagList", () => {
  it("handles bracketed, bare, and empty forms", () => {
    expect(normalizeTagList("[a, b, c]")).toEqual(["a", "b", "c"]);
    expect(normalizeTagList("a,b")).toEqual(["a", "b"]);
    expect(normalizeTagList("  ")).toEqual([]);
    expect(normalizeTagList(undefined)).toEqual([]);
  });
});

describe("scanSourceRoot", () => {
  it("returns empty scan with a stable signature for an absent root", async () => {
    const a = await scanSourceRoot(path.join(root, "nope"), { kind: "custom" });
    const b = await scanSourceRoot(path.join(root, "nope"), { kind: "custom" });
    expect(a.entries).toEqual([]);
    expect(a.signature).toBe(b.signature);
  });

  it("catalogs immediate <name>/SKILL.md children with frontmatter metadata", async () => {
    await writeSkill(root, "alpha");
    await writeSkill(root, "beta", { description: "beta desc" });
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries.map((e) => e.name).toSorted()).toEqual(["alpha", "beta"]);
    const beta = scan.entries.find((e) => e.name === "beta")!;
    expect(beta.description).toBe("beta desc");
    expect(beta.tags).toEqual(["alpha", "beta"]);
    expect(beta.skillFile).toBe(path.join(root, "beta", "SKILL.md"));
    expect(beta.source.kind).toBe("custom");
  });

  it("records a note home for a dir holding ONLY NOTES.md (shared notes for a shipped skill)", async () => {
    const d = path.join(root, "google-workspace");
    await fsp.mkdir(d, { recursive: true });
    await fsp.writeFile(path.join(d, "NOTES.md"), "lessons\n");
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries).toEqual([]);
    expect(scan.noteHomes.get("google-workspace")?.path).toBe(path.join(d, "NOTES.md"));
  });

  it("records note homes alongside bodies and keys them by directory name", async () => {
    await writeSkill(root, "gamma", { notes: "notes\n" });
    const scan = await scanSourceRoot(root, { kind: "workspace", agentId: "blake" });
    expect(scan.noteHomes.get("gamma")?.size).toBeGreaterThan(0);
    expect(scan.entries[0]?.source.agentId).toBe("blake");
  });

  it("prefers the frontmatter name over the directory name", async () => {
    await writeSkill(root, "dir-name", { body: `---\nname: real-name\ndescription: "d"\n---\nbody\n` });
    const scan = await scanSourceRoot(root, { kind: "bundled" });
    expect(scan.entries[0]?.name).toBe("real-name");
  });

  it("skips dot-directories", async () => {
    await writeSkill(root, ".hidden");
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries).toEqual([]);
  });
});

describe("computeSourceSignature", () => {
  it("matches scanSourceRoot's signature and reacts to body AND notes changes", async () => {
    await writeSkill(root, "alpha", { notes: "n1\n" });
    const s1 = await computeSourceSignature(root);
    expect((await scanSourceRoot(root, { kind: "custom" })).signature).toBe(s1);

    await new Promise((r) => setTimeout(r, 10));
    await fsp.writeFile(path.join(root, "alpha", "NOTES.md"), "n2 changed\n");
    const s2 = await computeSourceSignature(root);
    expect(s2).not.toBe(s1);

    await new Promise((r) => setTimeout(r, 10));
    await fsp.writeFile(path.join(root, "alpha", "SKILL.md"), "---\nname: alpha\n---\nnew body\n");
    const s3 = await computeSourceSignature(root);
    expect(s3).not.toBe(s2);
  });

  it("reacts to add and remove", async () => {
    await writeSkill(root, "alpha");
    const s1 = await computeSourceSignature(root);
    await writeSkill(root, "beta");
    const s2 = await computeSourceSignature(root);
    expect(s2).not.toBe(s1);
    await fsp.rm(path.join(root, "beta"), { recursive: true });
    const s3 = await computeSourceSignature(root);
    expect(s3).toBe(s1);
  });
});

describe("admission guards", () => {
  it("skips an oversized SKILL.md but keeps its signature part stable", async () => {
    const d = path.join(root, "huge");
    await fsp.mkdir(d, { recursive: true });
    await fsp.writeFile(path.join(d, "SKILL.md"), `---\nname: huge\n---\n${"x".repeat(300_000)}`);
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries).toEqual([]);
    // Sweep signature (guard-free) must equal the scan signature.
    expect(await computeSourceSignature(root)).toBe(scan.signature);
  });

  it("refuses a symlink-escaping skill dir, signatures still converge", async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "skill-outside-"));
    await fsp.writeFile(path.join(outside, "SKILL.md"), "---\nname: escape\n---\nbody\n");
    await fsp.symlink(outside, path.join(root, "escape"));
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries).toEqual([]);
    expect(await computeSourceSignature(root)).toBe(scan.signature);
    await fsp.rm(outside, { recursive: true, force: true });
  });

  it("caps candidates per root identically in scan and signature", async () => {
    // Beyond-cap entries are invisible to BOTH, so the pair stays consistent.
    for (let i = 0; i < 310; i++) {
      await writeSkill(root, `s${String(i).padStart(3, "0")}`);
    }
    const scan = await scanSourceRoot(root, { kind: "custom" });
    expect(scan.entries.length).toBe(300);
    expect(await computeSourceSignature(root)).toBe(scan.signature);
  });
});

describe("findStraySkillFiles", () => {
  it("reports SKILL.md outside skills/ and ignores the skills/ scope itself", async () => {
    await writeSkill(path.join(root, "skills"), "legit");
    await writeSkill(path.join(root, "backup-skills"), "stray-one");
    await writeSkill(path.join(root, "exports", "pack"), "too-deep-is-still-found");
    const strays = await findStraySkillFiles(root);
    expect(strays.some((p) => p.includes("backup-skills"))).toBe(true);
    expect(strays.some((p) => p.includes("skills/legit"))).toBe(false);
  });

  it("returns empty for a clean workspace", async () => {
    await writeSkill(path.join(root, "skills"), "legit");
    const strays = await findStraySkillFiles(root);
    expect(strays).toEqual([]);
  });
});
