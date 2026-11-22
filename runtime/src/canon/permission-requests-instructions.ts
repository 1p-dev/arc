/**
 * The `instructions-edit` permission request: an agent's change to one of the
 * instruction files every agent in a scope loads, put to the operator on a
 * card in the chat that asked (Frank, 22 Nov 2026: an agent's edit of
 * ALL-AGENTS.md, HARNESS-AGENTS.md or PROJECT-AGENTS.md needs the operator's
 * Allow; the operator's own page edits stay free). Raised only by the
 * `instructions` tool (action=edit). The file tools refuse the three files
 * (`instructions/locations.ts`), and `instructions.set` writes only for the
 * operator's own client, so this card is how an agent changes them.
 *
 * The change carries the whole new file, so what the card shows is what is
 * written (and so it holds no character the operator would not see:
 * `instructions/visible-text.ts`), and the revision it replaces: at Allow the file is read again and
 * written only if it is still that revision (`instructions/edit-request.ts`);
 * otherwise nothing is written and the card says to ask again. Approve writes
 * it once and keeps nothing for a next time; No and expiry write nothing.
 */

import { ALL_AGENTS_FILENAME, HARNESS_AGENTS_FILENAME, PROJECT_AGENTS_FILENAME } from "../instructions/locations.js";
import { INSTRUCTION_PROMPT_MAX_CHARS } from "../instructions/prompt-limit.js";
import {
  describeHiddenCharacter,
  firstHiddenCharacter,
  normalizeInstructionText,
} from "../instructions/visible-text.js";

export const INSTRUCTIONS_EDIT_SCOPES = ["site", "harness", "project"] as const;
export type InstructionsEditScope = (typeof INSTRUCTIONS_EDIT_SCOPES)[number];

export type InstructionsEditRequestChange = {
  kind: "instructions-edit";
  scope: InstructionsEditScope;
  /** project: the project whose PROJECT-AGENTS.md it is, and its name as the runtime read it. */
  projectId?: string;
  projectName?: string;
  /** The whole new file, LF endings. Empty empties the file, which leaves it out of every prompt. */
  content: string;
  /** The revision it replaces (`instructions.get`'s `revision`), or null when the file did not exist. */
  expectedRevision: string | null;
};

const REVISION = /^[0-9a-f]{32}$/u;
const ID = /^[^\s]{1,200}$/u;

/** The file a scope names. */
export function instructionsEditFileName(scope: InstructionsEditScope): string {
  return scope === "site"
    ? ALL_AGENTS_FILENAME
    : scope === "harness"
      ? HARNESS_AGENTS_FILENAME
      : PROJECT_AGENTS_FILENAME;
}

/** Who reads the file on every turn, as the end of "..., which <this>". */
function readers(change: Pick<InstructionsEditRequestChange, "scope" | "projectName">): string {
  switch (change.scope) {
    case "site":
      return "every agent on this site reads on every turn";
    case "harness":
      return "every harness agent is handed at the start of each session";
    case "project":
      return `every agent and chat in the project ${change.projectName ?? "this project"} reads on every turn`;
  }
}

/** An `instructions-edit` change as the tool raises it, or the reason it is refused. */
export function normalizeInstructionsEditRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: InstructionsEditRequestChange } | { ok: false; reason: string } {
  const scope = INSTRUCTIONS_EDIT_SCOPES.find((name) => name === raw.scope);
  if (!scope) {
    return { ok: false, reason: `scope is one of ${INSTRUCTIONS_EDIT_SCOPES.join(", ")}` };
  }
  if (typeof raw.content !== "string") {
    return { ok: false, reason: "content is the whole new file, as text" };
  }
  const content = normalizeInstructionText(raw.content);
  // What the card shows is what is written: no character the operator would not see (review of item 6, M1).
  const hidden = firstHiddenCharacter(content);
  if (hidden) {
    return { ok: false, reason: `content was not asked for: ${describeHiddenCharacter(hidden)}` };
  }
  if (content.length > INSTRUCTION_PROMPT_MAX_CHARS) {
    return {
      ok: false,
      reason: `content is at most ${INSTRUCTION_PROMPT_MAX_CHARS.toLocaleString("en-GB")} characters, the limit for always-on instructions`,
    };
  }
  const expectedRevision = raw.expectedRevision;
  if (!(expectedRevision === null || (typeof expectedRevision === "string" && REVISION.test(expectedRevision)))) {
    return { ok: false, reason: "expectedRevision is the file's revision as read, or null when it does not exist" };
  }
  const base = { kind: "instructions-edit" as const, scope, content, expectedRevision };
  if (scope !== "project") {
    return { ok: true, change: base };
  }
  const projectId = typeof raw.projectId === "string" ? raw.projectId.trim() : "";
  const projectName = typeof raw.projectName === "string" ? raw.projectName.trim() : "";
  if (!ID.test(projectId) || !projectName || projectName.length > 200 || /[\r\n]/u.test(projectName)) {
    return { ok: false, reason: "projectId is a project's id and projectName its name, one short line" };
  }
  return { ok: true, change: { ...base, projectId, projectName } };
}

/** What the change does, as the end of "Nova asks to <this>". */
export function describeInstructionsEditChangeAsked(change: InstructionsEditRequestChange): string {
  const file = instructionsEditFileName(change.scope);
  if (change.content.trim() === "") {
    return `empty ${file}, which ${readers(change)}, so it is left out of them`;
  }
  const verb = change.expectedRevision === null ? "write" : "replace";
  return `${verb} ${file}, which ${readers(change)}, with the text on this card`;
}

/** What the asking agent is told once the card is settled. */
export function describeInstructionsEditRequestOutcome(
  change: InstructionsEditRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const file = instructionsEditFileName(change.scope);
  switch (status) {
    case "approved":
      return change.content.trim() === ""
        ? `The operator approved your request: ${file} is empty, so it is left out from the next turn. Continue the task.`
        : `The operator approved your request: ${file} now holds exactly the text you asked for, read from the next turn. Continue the task.`;
    case "denied":
      return `The operator said no to changing ${file}. Nothing was written. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to change ${file} in time, so nothing was written. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

/**
 * What a file tool answers when it is pointed at one of the files: the reason
 * and the one way that works. Shared by the path policy, the Workspace tools
 * and the tool-deny hook, so every route says the same.
 */
export function describeInstructionFileChangeRefusal(fileName: string): string {
  return (
    `${fileName} is an instruction file every agent in its scope loads, and an agent changes it only with the operator's yes. ` +
    "Ask with the instructions tool: instructions(action=read) for the file and its revision, then " +
    "instructions(action=edit) with the whole new file; the operator sees it on a card and approves or says no"
  );
}

/** What a move or delete of a folder that holds one of the files answers. */
export function describeInstructionFolderChangeRefusal(): string {
  return (
    `it holds a shared instruction file (${ALL_AGENTS_FILENAME}, ${HARNESS_AGENTS_FILENAME} or a project's ${PROJECT_AGENTS_FILENAME}), ` +
    "which an agent changes only with the operator's yes, through the instructions tool"
  );
}
