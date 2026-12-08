import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCustomSkillsDir } from "../../canon/paths.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSaveMemoryTool } from "./save-memory.js";
import { readSkillNoteWriters, UNKNOWN_NOTE_WRITER } from "./skill-note-writers.js";

// save_memory stamps the writing session of each shared-scope skill note (T-1207).

let home = "";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "save-memory-stamp-"));
  vi.stubEnv("HOME", home);
  setPlayerOneDbPathForTests(join(home, "1p.db"));
  const skill = join(resolvePlayerOneCustomSkillsDir(), "website-builder");
  mkdirSync(skill, { recursive: true });
  writeFileSync(
    join(skill, "SKILL.md"),
    "---\nname: website-builder\ndescription: builds sites\n---\n# Website builder\n",
  );
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function save(sessionKey: string | undefined, params: Record<string, unknown>) {
  return createSaveMemoryTool(join(home, "workspace"), { agentId: "main", sessionKey }).execute("save", {
    skill: "website-builder",
    ...params,
  });
}

describe("save_memory skill notes stamp their writer", () => {
  it("stamps the session on an append and on a whole replace, and clears the stamp when the notes are cleared", async () => {
    const first = (await save("agent:main:main", {
      lesson: "Always compress hero images before upload to keep pages fast.",
    })) as { saved?: boolean };
    expect(first.saved).toBe(true);
    expect(readSkillNoteWriters("website-builder").map((row) => row.sessionKey)).toEqual(["agent:main:main"]);

    const second = (await save("agent:main:aa:other", {
      lesson: "Keep every page title under sixty characters for search listings.",
    })) as { saved?: boolean };
    expect(second.saved).toBe(true);
    expect(
      readSkillNoteWriters("website-builder")
        .map((row) => row.sessionKey)
        .toSorted(),
    ).toEqual(["agent:main:aa:other", "agent:main:main"]);

    const replaced = (await save("agent:main:main", { notes: "- one distilled lesson" })) as { saved?: boolean };
    expect(replaced.saved).toBe(true);
    expect(readSkillNoteWriters("website-builder").map((row) => row.sessionKey)).toEqual(["agent:main:main"]);

    await save("agent:main:main", { notes: "" });
    expect(readSkillNoteWriters("website-builder")).toEqual([]);
  });

  it("stamps an unknown writer when the call has no session, and nothing for the agent scope", async () => {
    await save(undefined, { lesson: "Check the mobile menu on a real phone before shipping." });
    expect(readSkillNoteWriters("website-builder").map((row) => row.sessionKey)).toEqual([UNKNOWN_NOTE_WRITER]);

    await save("agent:main:main", { notes: "" });
    const agentScoped = (await save("agent:main:main", {
      lesson: "A private lesson about colour contrast in footers.",
      scope: "agent",
    })) as { saved?: boolean };
    expect(agentScoped.saved).toBe(true);
    expect(readSkillNoteWriters("website-builder")).toEqual([]);
  });
});
