import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installedSkillsManifestChanged,
  isInstalledSkillKey,
  readInstalledSkillsManifest,
  writeInstalledSkillsManifest,
} from "./installed-skills-manifest.js";

/**
 * The record of what the boot's skill sync installed. Every way it can be
 * wrong must cost a copy, never a skip, and a key must never name a folder
 * outside the install dirs, because the sync deletes the folders of skills the
 * bundle dropped.
 */

const DIGEST = "a".repeat(64);
const MD5 = "b".repeat(32);

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "skills-installed-"));
  file = join(dir, "skills-installed.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the installed-skills manifest", () => {
  it("round-trips, with its keys in a stable order", async () => {
    const records = new Map([
      ["skills/zeta", { digest: DIGEST, md5: MD5 }],
      ["skill-data/alpha", { digest: DIGEST, md5: MD5 }],
    ]);
    await writeInstalledSkillsManifest(records, file);

    const read = await readInstalledSkillsManifest(file);
    expect(read).toEqual({ state: "present", skills: records, dropped: 0 });
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).skills)).toEqual(["skill-data/alpha", "skills/zeta"]);
    expect(installedSkillsManifestChanged(read, records)).toBe(false);
    expect(installedSkillsManifestChanged(read, new Map([["skills/zeta", { digest: DIGEST, md5: MD5 }]]))).toBe(true);
  });

  it("reads a missing file as absent, and anything but this version as unreadable", async () => {
    await expect(readInstalledSkillsManifest(file)).resolves.toMatchObject({ state: "absent", dropped: 0 });
    for (const body of ["{not json", '{"version":2,"skills":{}}', '{"version":1,"skills":[]}', "null"]) {
      writeFileSync(file, body, "utf8");
      const read = await readInstalledSkillsManifest(file);
      expect(read.state).toBe("unreadable");
      expect(read.skills.size).toBe(0);
      // Nothing usable, so the next write is always due.
      expect(installedSkillsManifestChanged(read, new Map())).toBe(true);
    }
  });

  it("drops a malformed record on its own, and never keeps a key outside the install dirs", async () => {
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        skills: {
          "skills/good": { digest: DIGEST, md5: MD5 },
          "skills/short-digest": { digest: "abc", md5: MD5 },
          "skills/no-md5": { digest: DIGEST },
          "../../etc": { digest: DIGEST, md5: MD5 },
          "skills/../../home": { digest: DIGEST, md5: MD5 },
          "custom-skills/mine": { digest: DIGEST, md5: MD5 },
        },
      }),
      "utf8",
    );
    const read = await readInstalledSkillsManifest(file);
    expect([...read.skills.keys()]).toEqual(["skills/good"]);
    expect(read.dropped).toBe(5);
  });

  it("accepts exactly the install dirs the sync writes", () => {
    for (const key of ["skills/a", "skill-data/b-c", "skills-main/x.y", "skills-sandbox/z_1"]) {
      expect(isInstalledSkillKey(key)).toBe(true);
    }
    for (const key of [
      "skills",
      "skills/",
      "skills-other/a",
      "skills/a/b",
      "skills/..",
      "/skills/a",
      "skills/.hidden",
    ]) {
      expect(isInstalledSkillKey(key)).toBe(false);
    }
  });
});
