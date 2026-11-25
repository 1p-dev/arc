/**
 * `operator_notes`: what every non-sandboxed agent knows about the operator,
 * kept once on the operator's own card rather than in a `USER.md` per agent
 * (operator ruling, 2026-09-23: "it's not per-agent anyway, it's
 * per-operator").
 *
 * READ, REPLACE A SECTION, APPEND, and the operator's name, time zone and
 * language. A section runs to the next heading of its level or higher, so a
 * `##` section keeps its `###` parts; the note's `#` title is only its intro
 * (`replaceNoteSection`), and a replace that would cut the notes by more than
 * half (and by 512 bytes or more) is refused. Every notes write is revision-checked (the revision a read
 * returned, so two agents cannot overwrite each other), size-capped
 * (`OPERATOR_AGENT_NOTES_MAX_BYTES`),
 * and checked by the store before anything is stored (`updateContact`): the
 * same refusals the operator's own page meets. The time zone takes only a
 * canonical IANA name (`infra/iana-time-zone.ts`) and the language only an
 * ISO 639-1 code the voice-note transcriber accepts
 * (`infra/speech-language.ts`); anything else is refused with the expected
 * form and the nearest valid values.
 *
 * THE NAME, THE MOMENT IT IS GIVEN. `set_name` puts it on the card at once
 * (`setOperatorName`), and the app shows it as soon as the card changes, the
 * first-run chat included: until it had this, the first-run chat could only
 * hand the name to `onboarding_complete`, so the operator stayed Player One
 * on screen until the site opened.
 *
 * NEVER A SANDBOXED AGENT'S, AND NEVER IN A CHAT ANOTHER INSTANCE STARTED. The
 * tool policy keeps it off every jailed agent (it is in `TOOLS_ANY_ACTIVE`,
 * not the jail floor); the tool refuses one anyway, and refuses in a hosted
 * chat, where the person typing is not this instance's operator and a read
 * would carry the notes to them.
 */

import { resolveA2aHostedTurn } from "../../a2a/conversation/hosted-turn.js";
import {
  OPERATOR_AGENT_NOTES_MAX_BYTES,
  OperatorCardFieldRefusal,
  readOperatorCardNotes,
  updateContact,
} from "../../flowdown/runtime/contacts.js";
import {
  ensureOperatorCard,
  operatorNameFromText,
  setOperatorGravatar,
  setOperatorName,
} from "../../flowdown/runtime/operator-card.js";
import { checkIanaTimeZone } from "../../infra/iana-time-zone.js";
import { readOperatorLanguageHint } from "../../infra/operator-language.js";
import { readOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import { checkSpeechLanguage, speechLanguageName } from "../../infra/speech-language.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";

export const OPERATOR_NOTES_TOOL_NAME = "operator_notes";

type ToolResult = Record<string, unknown>;

/**
 * The smallest cut `replaceNoteSection` ever refuses. On a note of a few lines
 * "more than half" is an ordinary edit, not a wipe, and refusing it leaves the
 * agent no narrower section to take; the incident it exists for lost 1896 bytes.
 */
const MIN_REFUSED_CUT_BYTES = 512;

const INTRO_COVERS =
  "This heading is the note's title. As a section it is the intro: only the lines under it, before the next heading. replace_section on it leaves every other section alone.";

function refuse(code: string, message: string, details: Record<string, unknown> = {}): ToolResult {
  return { status: "error", error: code, message, ...details };
}

// ---------------------------------------------------------------------------
// Markdown sections, pure.
// ---------------------------------------------------------------------------

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

function headingKey(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

type Heading = { index: number; level: number; text: string };

/** The headings outside fenced code, in order, with their line and level. */
function scanHeadings(lines: string[]): Heading[] {
  const headings: Heading[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return;
    }
    const match = fenced ? null : HEADING.exec(line);
    if (match?.[1] && match[2]) {
      headings.push({ index, level: match[1].length, text: match[2].trim() });
    }
  });
  return headings;
}

/**
 * The note's title: its first heading, when that is a level-1 heading and the
 * only one. It heads the whole note, so no later heading of its level ends its
 * section; its section is the intro instead (see `replaceNoteSection`). A note
 * with several `#` headings has no title, and each of them is an ordinary
 * section that runs to the next `#`.
 */
function titleHeading(headings: Heading[]): Heading | undefined {
  const [first] = headings;
  return first?.level === 1 && headings.filter((heading) => heading.level === 1).length === 1 ? first : undefined;
}

/** The headings in the notes, in order, as written. */
export function listNoteSections(notes: string): string[] {
  return scanHeadings(notes.split("\n")).map((heading) => heading.text);
}

/** The heading text of the note's title, which `replace_section` treats as its intro; none when the note has no title. */
export function noteIntroSection(notes: string): string | undefined {
  return titleHeading(scanHeadings(notes.split("\n")))?.text;
}

export type SectionReplacement =
  | { ok: true; notes: string; added: boolean }
  | { ok: false; code: "not_unique" | "removes_too_much"; message: string };

/**
 * Replace the body of the section headed `section` (any heading level, matched
 * case-insensitively) with `content`. A section runs to the next heading of the
 * same or a higher level, so a `##` section takes its `###` subsections with
 * it. The note's title (see `titleHeading`) is the exception: nothing after it
 * is level 1, so by that rule it would be the whole note, and it owns only its
 * intro, the lines up to the next heading of any level. A section that is not
 * there is added at the end as a `##` heading. The heading line itself is kept.
 *
 * A replacement that would cut the notes by more than half, and by at least
 * `MIN_REFUSED_CUT_BYTES`, is refused as `removes_too_much`: an agent that names
 * a section far wider than it meant (this once took a note from 2272 bytes to
 * 376) is told to pick a narrower one, and nothing is written.
 */
export function replaceNoteSection(notes: string, section: string, content: string): SectionReplacement {
  const lines = notes.split("\n");
  const headings = scanHeadings(lines);
  const wanted = headingKey(section);
  const matches = headings.filter((heading) => headingKey(heading.text) === wanted);
  const body = content.replace(/^\n+|\s+$/g, "");
  if (matches.length > 1) {
    return {
      ok: false,
      code: "not_unique",
      message: `The notes have ${matches.length} sections headed "${section.trim()}". Rename one with a full replace through the operator's card, or append instead.`,
    };
  }
  const [found] = matches;
  if (!found) {
    const base = notes.replace(/\s+$/, "");
    const added = `## ${section.trim()}\n\n${body}`.replace(/\s+$/, "");
    return { ok: true, notes: `${base ? `${base}\n\n` : ""}${added}\n`, added: true };
  }
  const introOnly = titleHeading(headings) === found;
  const next = headings.find((heading) => heading.index > found.index && (introOnly || heading.level <= found.level));
  const end = next ? next.index : lines.length;
  const before = lines.slice(0, found.index + 1);
  const after = lines.slice(end);
  const replaced = [...before, "", ...(body ? [body, ""] : []), ...after].join("\n");
  const result = `${replaced.replace(/\s+$/, "")}\n`;
  const bytesBefore = Buffer.byteLength(notes, "utf8");
  const bytesAfter = Buffer.byteLength(result, "utf8");
  if (bytesBefore - bytesAfter >= MIN_REFUSED_CUT_BYTES && bytesAfter * 2 < bytesBefore) {
    return {
      ok: false,
      code: "removes_too_much",
      message: `Replacing "${section.trim()}" would cut the notes from ${bytesBefore} to ${bytesAfter} bytes, more than half, and nothing was written. That section is wider than you probably meant. Replace a narrower section (a heading deeper in the notes), or ask the operator to rewrite the notes on their card.`,
    };
  }
  return { ok: true, notes: result, added: false };
}

/** Add `content` to the end of the notes. */
export function appendToNotes(notes: string, content: string): string {
  const base = notes.replace(/\s+$/, "");
  const addition = content.replace(/^\n+|\s+$/g, "");
  return `${base ? `${base}\n\n` : ""}${addition}\n`;
}

// ---------------------------------------------------------------------------
// The tool.
// ---------------------------------------------------------------------------

function readState() {
  const card = ensureOperatorCard();
  const stored = readOperatorCardNotes(card.id);
  const notes = stored?.agentNotes ?? "";
  const hint = readOperatorTimeZoneHint();
  const languageHint = readOperatorLanguageHint();
  const intro = noteIntroSection(notes);
  return {
    card,
    notes,
    view: {
      notes,
      revision: stored?.agentNotesRevision ?? "",
      bytes: Buffer.byteLength(notes, "utf8"),
      maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES,
      sections: listNoteSections(notes),
      // The note's title, when it has one, is a section in the list above but
      // `replace_section` takes only the lines under it: say so where an agent
      // reads the list.
      ...(intro ? { intro: { section: intro, covers: INTRO_COVERS } } : {}),
      timezone: card.timezone ?? null,
      // The language their voice notes are transcribed in; null means the
      // transcriber guesses it each time.
      language: card.language ?? null,
      // Whether the app fetches their picture from gravatar.com: off unless
      // they turned it on (A-1125-41).
      gravatar: card.gravatar === true,
      // The browser's zone: a hint, never the card's. Offered so an agent can
      // confirm it with the operator before setting it.
      ...(hint ? { timezoneHint: hint } : {}),
      // The browser's language (its primary subtag, `en-GB` -> `en`): a hint
      // too, never the card's, for the same confirmation.
      ...(languageHint ? { languageHint } : {}),
    },
  };
}

function writeNotes(cardId: string, next: string, revision: string): ToolResult {
  try {
    updateContact(cardId, { agentNotes: next, agentNotesRevision: revision });
  } catch (error) {
    if (error instanceof OperatorCardFieldRefusal) {
      const fieldRefusal = error;
      return refuse(fieldRefusal.code, fieldRefusal.message, fieldRefusal.details);
    }
    throw error;
  }
  const after = readOperatorCardNotes(cardId);
  return {
    status: "ok",
    revision: after?.agentNotesRevision ?? "",
    bytes: Buffer.byteLength(after?.agentNotes ?? "", "utf8"),
    maxBytes: OPERATOR_AGENT_NOTES_MAX_BYTES,
  };
}

export function createOperatorNotesTool(registrationCtx?: { agentId?: string; sessionKey?: string }) {
  return {
    name: OPERATOR_NOTES_TOOL_NAME,
    label: "Operator notes",
    description:
      "Read and keep the notes about the operator that every agent here is given (Markdown on the operator's own card), and set the operator's name, time zone, language and Gravatar switch. set_name puts the name they asked to be called on their card at once, and the app shows it straight away: call it whenever they give their name or change it, the first-run chat included. action=read returns the notes, their revision and sections, the card's time zone and language, and the browser's timezoneHint and languageHint (hints to confirm with the operator, never the card's). replace_section and append need the revision from your last read and are refused if the notes changed since. replace_section replaces a section's body up to the next heading of the same or a higher level, so a ## section takes its ### parts with it; the note's # title is the exception, whose section is only the intro under it (read lists it as intro). A replace that would cut the notes by more than half is refused: replace a narrower section instead. set_timezone takes a canonical IANA name such as Europe/Malta only. set_language takes the ISO 639-1 code of the language you and the operator actually speak together, such as en or mt, and their voice notes are then transcribed in it; change it only when they have switched language for good, never because of one message in another language. set_gravatar (on: true or false) lets the app fetch the operator's picture from gravatar.com when their name is their email; it is off unless they ask, because each fetch tells Gravatar a hash of their email.",
    parameters: {
      type: "object",
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: ["read", "replace_section", "append", "set_name", "set_timezone", "set_language", "set_gravatar"],
        },
        section: {
          type: "string",
          description:
            "replace_section: the heading text of the section to replace, without the #s. Its deeper-level sections go with it, except under the note's # title, where it is only the intro. Added as a new ## section when there is none.",
        },
        content: {
          type: "string",
          description:
            "replace_section: the section's new body, without its heading. append: the Markdown to add at the end.",
        },
        revision: {
          type: "string",
          description: "replace_section and append: the revision from your last read.",
        },
        name: {
          type: "string",
          description: "set_name: what the operator asked to be called, as their card should show it.",
        },
        timezone: {
          type: "string",
          description: "set_timezone: a canonical IANA time zone name, such as Europe/Malta or America/New_York.",
        },
        language: {
          type: "string",
          description: "set_language: a two-letter ISO 639-1 code in lower case, such as en or mt.",
        },
        on: {
          type: "boolean",
          description: "set_gravatar: true to show the operator's Gravatar, false to stop.",
        },
      },
    } as const,
    async execute(_id: string, params: Record<string, unknown>, ctx?: { agentId?: unknown; sessionKey?: unknown }) {
      const agentId = (typeof ctx?.agentId === "string" && ctx.agentId) || registrationCtx?.agentId || "";
      const sessionKey = (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationCtx?.sessionKey || "";
      if (!agentId || isAgentJailed(agentId)) {
        return refuse("access_denied", "The operator's notes are not available to a sandboxed agent.");
      }
      if (sessionKey && resolveA2aHostedTurn(sessionKey)) {
        return refuse(
          "access_denied",
          "The operator's notes are not available in a chat somebody on another instance started. Use them only in the operator's own chats.",
        );
      }
      const action = params.action;
      if (action === "read") {
        return { status: "ok", ...readState().view };
      }
      if (action === "set_name") {
        const name = typeof params.name === "string" ? operatorNameFromText(params.name) : undefined;
        if (!name) {
          return refuse("missing_field", "name is required: what the operator asked to be called.");
        }
        return { status: "ok", name: setOperatorName(name).displayName };
      }
      if (action === "set_gravatar") {
        if (typeof params.on !== "boolean") {
          return refuse("missing_field", "on is required: true to show the operator's Gravatar, false to stop.");
        }
        return { status: "ok", gravatar: setOperatorGravatar(params.on) };
      }
      if (action === "set_timezone") {
        const hint = readOperatorTimeZoneHint();
        const zoneCheck = checkIanaTimeZone(params.timezone, hint ? { hint } : {});
        if (!zoneCheck.ok) {
          return refuse(zoneCheck.code, zoneCheck.message, {
            expected: zoneCheck.expected,
            suggestions: zoneCheck.suggestions,
          });
        }
        const card = ensureOperatorCard();
        try {
          updateContact(card.id, { timezone: zoneCheck.timeZone });
        } catch (error) {
          if (error instanceof OperatorCardFieldRefusal) {
            const fieldRefusal = error;
            return refuse(fieldRefusal.code, fieldRefusal.message, fieldRefusal.details);
          }
          throw error;
        }
        return { status: "ok", timezone: zoneCheck.timeZone };
      }
      if (action === "set_language") {
        const languageCheck = checkSpeechLanguage(params.language);
        if (!languageCheck.ok) {
          return refuse(languageCheck.code, languageCheck.message, {
            expected: languageCheck.expected,
            suggestions: languageCheck.suggestions,
          });
        }
        const card = ensureOperatorCard();
        try {
          updateContact(card.id, { language: languageCheck.language });
        } catch (error) {
          if (error instanceof OperatorCardFieldRefusal) {
            const fieldRefusal = error;
            return refuse(fieldRefusal.code, fieldRefusal.message, fieldRefusal.details);
          }
          throw error;
        }
        return { status: "ok", language: languageCheck.language, name: speechLanguageName(languageCheck.language) };
      }
      if (action !== "replace_section" && action !== "append") {
        return refuse(
          "invalid_action",
          "action must be read, replace_section, append, set_name, set_timezone or set_language.",
        );
      }
      const revision = typeof params.revision === "string" ? params.revision : "";
      if (!revision) {
        return refuse(
          "missing_field",
          "revision is required: read the notes first and pass the revision it returned, so a newer edit is never overwritten.",
        );
      }
      const content = typeof params.content === "string" ? params.content : "";
      const { card, notes } = readState();
      if (action === "append") {
        if (!content.trim()) {
          return refuse("missing_field", "content is required: the Markdown to add at the end of the notes.");
        }
        return writeNotes(card.id, appendToNotes(notes, content), revision);
      }
      const section = typeof params.section === "string" ? params.section.trim() : "";
      if (!section) {
        return refuse("missing_field", "section is required: the heading text of the section to replace.");
      }
      const replaced = replaceNoteSection(notes, section, content);
      if (!replaced.ok) {
        return refuse(replaced.code, replaced.message);
      }
      const written = writeNotes(card.id, replaced.notes, revision);
      return written.status === "ok" ? { ...written, added: replaced.added } : written;
    },
  };
}
