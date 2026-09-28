import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestSkillDirectory } from "./skill-digest.js";

/**
 * The build's digest of a skill folder, which the boot compares with what it
 * installed. It must move with anything the copy installs and with nothing
 * else, and read the same on every machine that builds the same files.
 */

let root: string;

function skillFolder(name: string, files: Record<string, string>, order: "forward" | "reverse" = "forward"): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const entries = Object.entries(files);
  for (const [rel, content] of order === "forward" ? entries : entries.toReversed()) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content, "utf8");
  }
  return dir;
}

const FILES = {
  "SKILL.md": "---\nname: demo\n---\n# demo\n",
  "scripts/run.sh": "echo run\n",
  "references/b.md": "b\n",
  "references/a.md": "a\n",
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "skill-digest-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("digestSkillDirectory", () => {
  it("is the same for the same files, whatever order they were written in and whenever", async () => {
    const one = skillFolder("one", FILES);
    const two = skillFolder("two", FILES, "reverse");
    utimesSync(join(two, "scripts", "run.sh"), new Date(0), new Date(0));

    const digest = await digestSkillDirectory(one);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await digestSkillDirectory(two)).toBe(digest);
  });

  it("moves with a change to any installed file, not only SKILL.md", async () => {
    const base = await digestSkillDirectory(skillFolder("base", FILES));
    const script = await digestSkillDirectory(skillFolder("script", { ...FILES, "scripts/run.sh": "echo walk\n" }));
    const added = await digestSkillDirectory(skillFolder("added", { ...FILES, "data/table.csv": "a,b\n" }));
    const { ["references/b.md"]: _b, ...withoutB } = FILES;
    const removed = await digestSkillDirectory(skillFolder("removed", withoutB));
    const moved = await digestSkillDirectory(
      skillFolder("moved", { ...withoutB, "references/c.md": FILES["references/b.md"] }),
    );

    expect(new Set([base, script, added, removed, moved]).size).toBe(5);
  });

  it("counts an empty directory, which the copy creates", async () => {
    const base = skillFolder("base", FILES);
    const before = await digestSkillDirectory(base);
    mkdirSync(join(base, "cache"));
    expect(await digestSkillDirectory(base)).not.toBe(before);
  });

  it("ignores what the copy never installs or cannot carry: dotfiles and file modes", async () => {
    const base = skillFolder("base", FILES);
    const before = await digestSkillDirectory(base);
    writeFileSync(join(base, ".clawhub"), "registry metadata\n", "utf8");
    mkdirSync(join(base, ".git"));
    writeFileSync(join(base, ".git", "HEAD"), "ref\n", "utf8");
    chmodSync(join(base, "scripts", "run.sh"), 0o755);

    expect(await digestSkillDirectory(base)).toBe(before);
  });
});
