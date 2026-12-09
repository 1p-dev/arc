import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkFresh } from "../../backup/fresh-check.js";
import { clearBackupSkillRootOverridesForTests, configureSkillRoots } from "../../backup/pack-skills.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { appendSkillNote, replaceSkillNotes } from "../skills/notes.js";
import { readSkillNoteWriters, recordSkillNoteWrite } from "./skill-note-writers.js";

// The stamp and the fresh check over a real 1p.db and a real shared skills folder (T-1207).

const ASKING = "agent:main:main";
const OTHER = "agent:main:aa:other";
const at = () => new Date("2026-09-30T12:00:00.000Z");

let dir: string;
let skills: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "skill-note-writers-"));
  skills = join(dir, "custom-skills");
  mkdirSync(join(skills, "website-builder"), { recursive: true });
  setPlayerOneDbPathForTests(join(dir, "1p.db"));
  configureSkillRoots([skills]);
});

afterEach(() => {
  clearBackupSkillRootOverridesForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

const folder = () => join(skills, "website-builder");

/** What `save_memory` does for a shared lesson: the stamp is recorded by the hook, inside the file's lock. */
async function saveLesson(session: string | undefined, entry: string): Promise<void> {
  const result = await appendSkillNote(folder(), entry, [], ({ preSha, postSha }) =>
    recordSkillNoteWrite({ skill: "website-builder", sessionKey: session, write: { mode: "append", preSha }, postSha }),
  );
  expect(result.written).toBe(true);
}

/** The fresh check over a new tenant with the one shared skill folder this test made. */
async function check(chat: string | undefined) {
  return await checkFresh(
    {
      listCandidates: async (type) => (type === "skill" ? [{ id: "website-builder", name: "website-builder" }] : []),
      workspaceFacts: () => new Map(),
      projects: () => [{ id: "default", name: "Default" }],
      channels: () => ({}),
      providerAccountIds: async () => [],
      apiKeys: () => [],
      vaultItems: async () => [],
      hostedSites: () => [],
      dynamicTools: async () => [],
      installedHooks: () => [],
      installedPlugins: () => [],
      a2aPairings: () => [],
      webhookEndpoints: () => [],
      phoneLines: () => [],
      teamChat: () => [],
      modelRouting: () => [],
      providerConnections: () => [],
      teams: () => [],
    },
    at,
    chat ? { chatSessionKey: chat } : undefined,
  );
}

const blocked = (result: Awaited<ReturnType<typeof check>>) =>
  !result.fresh && result.findings.some((f) => f.area.kind === "entity" && f.area.entityType === "skill");

describe("stamping a shared skill's notes", () => {
  it("lets the asking chat's own lessons pass, however many it saves", async () => {
    await saveLesson(ASKING, "- 8 Dec 2026 [note] first lesson about building websites quickly");
    await saveLesson(ASKING, "- 8 Dec 2026 [note] second lesson about deploying sites safely");
    expect(blocked(await check(ASKING))).toBe(false);
  });

  it("refuses when another chat wrote a line, and when the page asks", async () => {
    await saveLesson(ASKING, "- 8 Dec 2026 [note] first lesson about building websites quickly");
    await saveLesson(OTHER, "- 8 Dec 2026 [note] another chat's lesson about image sizes");
    expect(blocked(await check(ASKING))).toBe(true);
    expect(blocked(await check(undefined))).toBe(true);
  });

  it("refuses a note with no stamp, and a write that came with no session", async () => {
    writeFileSync(join(folder(), "NOTES.md"), "- 8 Dec 2026 [note] written by a person or an import\n");
    expect(blocked(await check(ASKING))).toBe(true);
    rmSync(join(folder(), "NOTES.md"));
    await saveLesson(undefined, "- 8 Dec 2026 [note] a lesson saved with no session at all");
    expect(blocked(await check(ASKING))).toBe(true);
  });

  it("refuses an append onto a file somebody else wrote, even though the asking chat then stamped it", async () => {
    writeFileSync(join(folder(), "NOTES.md"), "- 8 Dec 2026 [note] the person's own line about colours\n");
    await saveLesson(ASKING, "- 8 Dec 2026 [note] a lesson the asking chat adds on top");
    expect(blocked(await check(ASKING))).toBe(true);
    expect(readSkillNoteWriters("website-builder").some((row) => row.sessionKey === "")).toBe(true);
  });

  it("refuses after the file is edited by anything else", async () => {
    await saveLesson(ASKING, "- 8 Dec 2026 [note] first lesson about building websites quickly");
    writeFileSync(join(folder(), "NOTES.md"), "- 8 Dec 2026 [note] edited by hand afterwards\n");
    expect(blocked(await check(ASKING))).toBe(true);
  });

  it("refuses a folder that holds a real skill, stamped or not", async () => {
    await saveLesson(ASKING, "- 8 Dec 2026 [note] first lesson about building websites quickly");
    writeFileSync(join(folder(), "SKILL.md"), "# a custom skill\n");
    expect(blocked(await check(ASKING))).toBe(true);
  });

  it("a whole replace by the asking chat takes over the file, and a clear forgets it", async () => {
    await saveLesson(OTHER, "- 8 Dec 2026 [note] another chat's lesson about image sizes");
    const result = await replaceSkillNotes(
      folder(),
      "- 8 Dec 2026 [note] the asking chat's distilled notes",
      ({ postSha }) =>
        recordSkillNoteWrite({ skill: "website-builder", sessionKey: ASKING, write: { mode: "replace" }, postSha }),
    );
    expect(result.written).toBe(true);
    expect(blocked(await check(ASKING))).toBe(false);
    await replaceSkillNotes(folder(), "   ", ({ postSha }) =>
      recordSkillNoteWrite({ skill: "website-builder", sessionKey: ASKING, write: { mode: "replace" }, postSha }),
    );
    expect(readSkillNoteWriters("website-builder")).toEqual([]);
  });
  it("keeps two saves the asking chat makes at once clean", async () => {
    await Promise.all([
      saveLesson(ASKING, "- 8 Dec 2026 [note] compress hero images before upload to keep pages fast"),
      saveLesson(ASKING, "- 8 Dec 2026 [note] keep page titles under sixty characters for listings"),
      saveLesson(ASKING, "- 8 Dec 2026 [note] test the mobile menu on a real phone before shipping"),
    ]);
    expect(blocked(await check(ASKING))).toBe(false);
  });

  it("taints an append that lands on a file somebody else changed after the last stamp", async () => {
    await saveLesson(ASKING, "- 8 Dec 2026 [note] compress hero images before upload to keep pages fast");
    // Another writer (the UI's notes editor, say) replaces the text without a stamp.
    writeFileSync(join(folder(), "NOTES.md"), "- 8 Dec 2026 [note] the operator rewrote this by hand\n");
    await saveLesson(ASKING, "- 8 Dec 2026 [note] keep page titles under sixty characters for listings");
    expect(blocked(await check(ASKING))).toBe(true);
  });
});
