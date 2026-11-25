/**
 * `operator_notes`: read, replace a section, append, and set the name, the
 * time zone and the language, against the real store in memory.
 * Revision-checked, size-capped, strict on the zone, and refused to a jailed
 * agent and in a hosted chat.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../policy/local-resource-principal.js", () => ({
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailed",
}));
vi.mock("../../a2a/conversation/hosted-turn.js", () => ({
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import { onContactsChanged } from "../../flowdown/runtime/contact-events.js";
import {
  agentNotesRevision,
  createContact,
  getContact,
  OPERATOR_AGENT_NOTES_MAX_BYTES,
  OperatorCardFieldRefusal,
  readOperatorCardNotes,
  updateContact,
} from "../../flowdown/runtime/contacts.js";
import {
  ensureOperatorCard,
  getOperatorIdentity,
  OPERATOR_CARD_PLACEHOLDER_NAME,
} from "../../flowdown/runtime/operator-card.js";
import { resetOperatorLanguageForTests, setOperatorLanguageHintForTests } from "../../infra/operator-language.js";
import { resetOperatorTimeZoneForTests, setOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../test-helpers/state-dir-env.js";
import {
  appendToNotes,
  createOperatorNotesTool,
  listNoteSections,
  noteIntroSection,
  replaceNoteSection,
} from "./operator-notes.js";

type Result = Record<string, unknown> & { status: string; error?: string };

const KEY = "agent:main:main";
let stateSnapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir: string;

async function call(params: Record<string, unknown>, ctx: { agentId?: string; sessionKey?: string } = {}) {
  const tool = createOperatorNotesTool({ agentId: "main", sessionKey: KEY });
  return (await tool.execute("call", params, ctx)) as Result;
}

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  stateSnapshot = snapshotStateDirEnv();
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-notes-"));
  setStateDirEnv(stateDir);
  resetOperatorTimeZoneForTests();
  resetOperatorLanguageForTests();
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  resetOperatorTimeZoneForTests();
  resetOperatorLanguageForTests();
  restoreStateDirEnv(stateSnapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the section helpers", () => {
  const NOTES = [
    "# About Ada",
    "",
    "## Address",
    "Call her Ada.",
    "",
    "### Formal",
    "Dr Example in letters.",
    "",
    "## Style",
    "Short answers.",
    "",
    "```",
    "## Not a heading",
    "```",
    "",
  ].join("\n");

  it("lists headings, skipping fenced code", () => {
    expect(listNoteSections(NOTES)).toEqual(["About Ada", "Address", "Formal", "Style"]);
  });

  it("replaces a section's body up to the next heading of its level, keeping the heading and fenced text", () => {
    const replaced = replaceNoteSection(NOTES, "address", "Call her A.");
    expect(replaced).toMatchObject({ ok: true, added: false });
    const notes = replaced.ok ? replaced.notes : "";
    expect(notes).toContain("# About Ada\n\n## Address\n\nCall her A.\n\n## Style");
    expect(notes).toContain("## Not a heading");
  });

  it("keeps a ## section and its ### parts together: replacing the ## takes them, replacing a ### leaves its parent", () => {
    const parent = replaceNoteSection(NOTES, "Address", "Call her A.");
    const parentNotes = parent.ok ? parent.notes : "";
    expect(parentNotes).not.toContain("### Formal");
    expect(parentNotes).not.toContain("Dr Example");
    expect(parentNotes).toContain("## Style\nShort answers.");

    const part = replaceNoteSection(NOTES, "Formal", "Dr E. in letters.");
    const partNotes = part.ok ? part.notes : "";
    expect(partNotes).toContain(
      "## Address\nCall her Ada.\n\n### Formal\n\nDr E. in letters.\n\n## Style\nShort answers.",
    );
  });

  it("gives the note's title only its intro: the lines up to the next heading of any level", () => {
    const withIntro = NOTES.replace("# About Ada\n", "# About Ada\n\nAda Example, engineer.\n");
    const replaced = replaceNoteSection(withIntro, "about ada", "Ada, engineer in Malta.");
    expect(replaced.ok && replaced.notes).toBe(withIntro.replace("Ada Example, engineer.", "Ada, engineer in Malta."));
    // Emptying the intro leaves every section below it as it was.
    const emptied = replaceNoteSection(withIntro, "About Ada", "");
    expect(emptied.ok && emptied.notes).toBe(NOTES);
    expect(noteIntroSection(withIntro)).toBe("About Ada");
  });

  it("answers a section named like the title as not unique, and keeps the title through text before it and fenced #s", () => {
    expect(replaceNoteSection("# Notes\n\nx\n\n## Notes\n\ny\n", "Notes", "z")).toMatchObject({
      ok: false,
      code: "not_unique",
    });
    const preamble = replaceNoteSection("Preamble.\n\n# T\n\nintro\n\n## A\n\nx\n", "T", "new");
    expect(preamble.ok && preamble.notes).toBe("Preamble.\n\n# T\n\nnew\n\n## A\n\nx\n");
    // A `# ` line inside a code fence is not a second level-1 heading.
    expect(noteIntroSection("# T\n\n```\n# not a heading\n```\n\n## A\n")).toBe("T");
  });

  it("has no title when the note has several # headings: each is a section that runs to the next #", () => {
    const several = "# Work\n\nEngineer.\n\n## Team\n\nTwo people.\n\n# Home\n\nMalta.\n";
    expect(noteIntroSection(several)).toBeUndefined();
    const replaced = replaceNoteSection(several, "Work", "Staff engineer.");
    expect(replaced.ok && replaced.notes).toBe("# Work\n\nStaff engineer.\n\n# Home\n\nMalta.\n");
    // A first heading below level 1 is no title either.
    expect(noteIntroSection("## A\n\nx\n\n# B\n")).toBeUndefined();
  });

  it("replaces a title's bulleted intro without touching the sections below it (the note that was wiped)", () => {
    const replaced = replaceNoteSection("# Title\n\n* a\n\n## A\n\nx\n\n## B\n\ny\n", "Title", "* a2");
    expect(replaced).toEqual({ ok: true, added: false, notes: "# Title\n\n* a2\n\n## A\n\nx\n\n## B\n\ny\n" });
  });

  it("refuses a replace that would cut the notes by more than half, naming the sizes and a way out", () => {
    const big = `## Big\n\n${"Long detail.\n".repeat(100)}\n## Small\n\nOne line.\n`;
    const refused = replaceNoteSection(big, "Big", "x");
    expect(refused).toMatchObject({ ok: false, code: "removes_too_much" });
    expect(refused.ok ? "" : refused.message).toMatch(/from \d+ to \d+ bytes, more than half/);
    expect(refused.ok ? "" : refused.message).toMatch(/narrower section/);
    // Keeping just over half of the note is allowed; keeping just under half is refused.
    expect(replaceNoteSection(big, "Big", "Long detail.\n".repeat(50))).toMatchObject({ ok: true });
    expect(replaceNoteSection(big, "Big", "Long detail.\n".repeat(45))).toMatchObject({
      ok: false,
      code: "removes_too_much",
    });
    // A small note's cut is an ordinary edit, however large a share of it: there is no narrower section to name.
    expect(replaceNoteSection("## Pet\n\nCat and dog.\n", "Pet", "")).toMatchObject({ ok: true });
    // A section that grows, or a new one, can never trip it.
    expect(replaceNoteSection(big, "Small", "y".repeat(2000))).toMatchObject({ ok: true });
    expect(replaceNoteSection("", "New", "z")).toMatchObject({ ok: true, added: true });
  });

  it("adds a section that is not there, and refuses a heading that is there twice", () => {
    const added = replaceNoteSection(NOTES, "Time", "Keeps Malta time.");
    expect(added.ok && added.notes.endsWith("## Time\n\nKeeps Malta time.\n")).toBe(true);
    expect(added).toMatchObject({ added: true });
    expect(replaceNoteSection(`${NOTES}\n## Style\nAgain.\n`, "Style", "x")).toMatchObject({
      ok: false,
      code: "not_unique",
    });
  });

  it("appends after a blank line, and starts empty notes cleanly", () => {
    expect(appendToNotes("# A\n\ntext\n\n", "- more\n")).toBe("# A\n\ntext\n\n- more\n");
    expect(appendToNotes("", "- first")).toBe("- first\n");
  });
});

describe("operator_notes", () => {
  it("reads empty notes with a revision a first write can pass back", async () => {
    const read = await call({ action: "read" });
    expect(read).toMatchObject({
      status: "ok",
      notes: "",
      revision: agentNotesRevision(null),
      sections: [],
      timezone: null,
      language: null,
      maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES,
    });
  });

  it("writes only against the current revision, and says what to do on a conflict", async () => {
    const missing = await call({ action: "append", content: "- Prefers short answers." });
    expect(missing).toMatchObject({ status: "error", error: "missing_field" });
    const first = await call({ action: "read" });
    const appended = await call({ action: "append", content: "- Prefers short answers.", revision: first.revision });
    expect(appended).toMatchObject({ status: "ok" });
    expect(appended.revision).not.toBe(first.revision);
    const stale = await call({ action: "append", content: "- Stale.", revision: first.revision });
    expect(stale).toMatchObject({ status: "error", error: "revision_conflict" });
    const card = ensureOperatorCard();
    expect(readOperatorCardNotes(card.id)?.agentNotes).toBe("- Prefers short answers.\n");
    const replaced = await call({
      action: "replace_section",
      section: "Style",
      content: "Short answers, British English.",
      revision: appended.revision,
    });
    expect(replaced).toMatchObject({ status: "ok", added: true });
    expect((await call({ action: "read" })).sections).toEqual(["Style"]);
  });

  it("refuses a write past the cap and stores nothing", async () => {
    const { revision } = await call({ action: "read" });
    const refused = await call({
      action: "append",
      content: "x".repeat(OPERATOR_AGENT_NOTES_MAX_BYTES + 1),
      revision,
    });
    expect(refused).toMatchObject({
      status: "error",
      error: "notes_too_long",
      maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES,
    });
    expect((await call({ action: "read" })).notes).toBe("");
  });

  it("reads the note's title as the intro, and replacing it leaves the sections below it", async () => {
    // The card's notes as an agent once met them: a title, an intro, sections.
    const notes = "# USER.md - About Your Human\n\n* Name: Ada\n\n## Address\n\nCall her Ada.\n\n## Style\n\nShort.\n";
    const first = await call({ action: "read" });
    expect(first).not.toHaveProperty("intro");
    const appended = await call({ action: "append", content: notes, revision: first.revision });
    const read = await call({ action: "read" });
    expect(read.sections).toEqual(["USER.md - About Your Human", "Address", "Style"]);
    expect(read.intro).toEqual({
      section: "USER.md - About Your Human",
      covers: expect.stringMatching(/the intro: only the lines under it, before the next heading/),
    });

    const replaced = await call({
      action: "replace_section",
      section: "USER.md - About Your Human",
      content: "* Name: Ada Example",
      revision: appended.revision,
    });
    expect(replaced).toMatchObject({ status: "ok", added: false });
    expect((await call({ action: "read" })).notes).toBe(
      "# USER.md - About Your Human\n\n* Name: Ada Example\n\n## Address\n\nCall her Ada.\n\n## Style\n\nShort.\n",
    );
  });

  it("refuses a replace_section that would cut the notes by more than half, and stores nothing", async () => {
    const first = await call({ action: "read" });
    const notes = `## Big\n\n${"Long detail about the operator.\n".repeat(30)}\n## Small\n\nOne line.\n`;
    const appended = await call({ action: "append", content: notes, revision: first.revision });
    const refused = await call({
      action: "replace_section",
      section: "Big",
      content: "x",
      revision: appended.revision,
    });
    expect(refused).toMatchObject({ status: "error", error: "removes_too_much" });
    expect(refused.message).toEqual(expect.stringContaining("narrower section"));
    const after = await call({ action: "read" });
    expect(after.notes).toBe(notes);
    expect(after.revision).toBe(appended.revision);
  });

  it("sets only a canonical IANA zone, refusing the rest with suggestions and storing nothing", async () => {
    setOperatorTimeZoneHint("Europe/Malta");
    for (const timezone of ["CET", "GMT+2", "Malta", "+02:00", "europe/malta", "", undefined]) {
      const refused = await call({ action: "set_timezone", timezone });
      expect(refused).toMatchObject({ status: "error", error: "invalid_timezone" });
      expect(refused.expected).toEqual(expect.stringContaining("Region/City"));
      expect(Array.isArray(refused.suggestions)).toBe(true);
    }
    const bare = await call({ action: "set_timezone", timezone: "Malta" });
    expect((bare.suggestions as string[])[0]).toBe("Europe/Malta");
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("timezone");
    expect(await call({ action: "set_timezone", timezone: "Europe/Malta" })).toEqual({
      status: "ok",
      timezone: "Europe/Malta",
    });
    expect(getContact(ensureOperatorCard().id)?.timezone).toBe("Europe/Malta");
    expect((await call({ action: "read" })).timezone).toBe("Europe/Malta");
  });

  it("sets only an ISO 639-1 code the transcriber accepts, refusing the rest with suggestions and storing nothing", async () => {
    for (const language of ["English", "Maltese", "EN", "en-GB", "eng", "xx", "", undefined]) {
      const refused = await call({ action: "set_language", language });
      expect(refused).toMatchObject({ status: "error", error: "invalid_language" });
      expect(refused.expected).toEqual(expect.stringContaining("ISO 639-1"));
      expect(Array.isArray(refused.suggestions)).toBe(true);
    }
    const named = await call({ action: "set_language", language: "Maltese" });
    expect((named.suggestions as string[])[0]).toBe("mt");
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("language");
    expect(await call({ action: "set_language", language: "mt" })).toEqual({
      status: "ok",
      language: "mt",
      name: "Maltese",
    });
    expect(getContact(ensureOperatorCard().id)?.language).toBe("mt");
    expect((await call({ action: "read" })).language).toBe("mt");
    // A later switch for good replaces it.
    expect(await call({ action: "set_language", language: "en" })).toMatchObject({ status: "ok", language: "en" });
    expect(getContact(ensureOperatorCard().id)?.language).toBe("en");
  });

  it("keeps the operator's Gravatar off until asked, and turns it on and off on the card (A-1125-41)", async () => {
    // Off by default: nothing on a fresh card, and the read says so.
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("gravatar");
    expect((await call({ action: "read" })).gravatar).toBe(false);
    // A missing or non-boolean switch is refused and nothing is written.
    for (const on of [undefined, "true", 1, null]) {
      expect(await call({ action: "set_gravatar", on })).toMatchObject({ status: "error", error: "missing_field" });
    }
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("gravatar");
    expect(await call({ action: "set_gravatar", on: true })).toEqual({ status: "ok", gravatar: true });
    expect(getContact(ensureOperatorCard().id)?.gravatar).toBe(true);
    expect((await call({ action: "read" })).gravatar).toBe(true);
    expect(await call({ action: "set_gravatar", on: false })).toEqual({ status: "ok", gravatar: false });
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("gravatar");
    // The switch is the operator card's alone.
    const other = createContact({ listId: "list_main", displayName: "Betsy", kind: "customer" });
    expect(() => updateContact(other.id, { gravatar: true })).toThrow(OperatorCardFieldRefusal);
    expect(getContact(other.id)).not.toHaveProperty("gravatar");
  });

  it("puts the operator's name on the card the moment they give it, and tells the open pages", async () => {
    // The UI reads the card again when `contacts.changed` names it
    // (`ui/src/contexts/OperatorIdentityContext.tsx`), so this write is what
    // shows the name in the first-run chat before onboarding finishes.
    const changed: string[] = [];
    const stop = onContactsChanged(({ ids }) => changed.push(...ids));
    try {
      const cardId = ensureOperatorCard().id;
      expect(getOperatorIdentity()).toMatchObject({ displayName: OPERATOR_CARD_PLACEHOLDER_NAME });
      changed.length = 0;

      expect(await call({ action: "set_name", name: "  Ada \n  Lovelace " })).toEqual({
        status: "ok",
        name: "Ada Lovelace",
      });
      expect(getOperatorIdentity()).toMatchObject({ displayName: "Ada Lovelace", name: "Ada Lovelace" });
      expect(changed).toContain(cardId);

      // Changed again, later in the same chat: the newest name replaces it.
      changed.length = 0;
      expect(await call({ action: "set_name", name: "Ada" })).toEqual({ status: "ok", name: "Ada" });
      expect(getContact(cardId)?.displayName).toBe("Ada");
      expect(changed).toContain(cardId);
    } finally {
      stop();
    }
  });

  it("refuses set_name without a name and leaves the card as it was", async () => {
    for (const name of [undefined, "", "   \n ", 42]) {
      expect(await call({ action: "set_name", name })).toMatchObject({ status: "error", error: "missing_field" });
    }
    expect(getContact(ensureOperatorCard().id)?.displayName).toBe(OPERATOR_CARD_PLACEHOLDER_NAME);
  });

  it("shows the browser's hint on a read while the card has no zone", async () => {
    setOperatorTimeZoneHint("Asia/Tokyo");
    expect(await call({ action: "read" })).toMatchObject({ timezone: null, timezoneHint: "Asia/Tokyo" });
  });

  it("shows the browser's language as a hint on a read, never as the card's", async () => {
    expect(await call({ action: "read" })).not.toHaveProperty("languageHint");
    setOperatorLanguageHintForTests("it-IT");
    expect(await call({ action: "read" })).toMatchObject({ language: null, languageHint: "it" });
    // Reading the hint never writes it to the card.
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("language");
  });

  it("is refused to a jailed agent and in a chat another instance started, whatever the action", async () => {
    for (const action of ["read", "append", "set_name", "set_timezone", "set_language", "set_gravatar"]) {
      const params = {
        action,
        content: "x",
        revision: "r",
        name: "Mallory",
        timezone: "Europe/Malta",
        language: "mt",
        on: true,
      };
      const jailed = await call(params, { agentId: "jailed" });
      expect(jailed).toMatchObject({ status: "error", error: "access_denied" });
      const hosted = await call(params, { agentId: "main", sessionKey: "agent:main:a2a:abc123" });
      expect(hosted).toMatchObject({ status: "error", error: "access_denied" });
    }
    expect(getContact(ensureOperatorCard().id)?.displayName).toBe(OPERATOR_CARD_PLACEHOLDER_NAME);
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("timezone");
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("language");
    expect(getContact(ensureOperatorCard().id)).not.toHaveProperty("gravatar");
    expect(readOperatorCardNotes(ensureOperatorCard().id)?.agentNotes).toBeNull();
  });

  it("refuses an unknown action", async () => {
    expect(await call({ action: "delete" })).toMatchObject({ status: "error", error: "invalid_action" });
  });
});
