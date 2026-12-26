import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendSkillNote, replaceSkillNotes } from "./notes.js";

/** Adding a lesson keeps the rest of NOTES.md, so a file that is not UTF-8 is refused; replacing it whole is not. */

let dir: string;
let file: string;
const LATIN1 = Buffer.from("- 2026-12-01 [fix] caf\u00e9\n", "latin1");

beforeEach(async () => {
  dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "notes-not-utf8-")), "my-skill");
  file = path.join(dir, "NOTES.md");
  await fs.mkdir(dir);
});

afterEach(async () => {
  await fs.rm(path.dirname(dir), { recursive: true, force: true });
});

describe("a skill's NOTES.md that is not UTF-8", () => {
  it("is not added to, and stays as it was", async () => {
    await fs.writeFile(file, LATIN1);
    await expect(appendSkillNote(dir, "- 2026-12-23 [fix] Something else entirely")).rejects.toMatchObject({
      code: "file_not_utf8",
      message: expect.stringContaining("'my-skill/NOTES.md' was not edited"),
    });
    expect((await fs.readFile(file)).equals(LATIN1)).toBe(true);
  });

  it("can still be replaced whole", async () => {
    await fs.writeFile(file, LATIN1);
    await expect(replaceSkillNotes(dir, "- new")).resolves.toMatchObject({ written: true });
    expect(await fs.readFile(file, "utf8")).toBe("- new\n");
  });

  it("is not written over when it is there and cannot be read", async () => {
    await fs.mkdir(file);
    await expect(appendSkillNote(dir, "- 2026-12-23 [fix] Something")).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("is made when there is none", async () => {
    await expect(appendSkillNote(dir, "- first")).resolves.toMatchObject({ written: true });
    expect(await fs.readFile(file, "utf8")).toBe("- first\n");
  });
});
