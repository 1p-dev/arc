import { Type } from "@sinclair/typebox";
import { encodeJournalCursor } from "../../journal/cursor.js";
import { JournalUnavailableError } from "../../journal/database.js";
import {
  JOURNAL_ALL_PROJECTS,
  JOURNAL_KINDS,
  JOURNAL_LIMITS,
  JOURNAL_SCALES,
  JOURNAL_SCOPES,
  JOURNAL_STATUSES,
  JOURNAL_URGENCIES,
  JOURNAL_WAIT_KINDS,
} from "../../journal/fields.js";
import type { JournalEntryView } from "../../journal/read-page.js";
import { appendJournalEntry, queryJournal, type JournalServiceDeps } from "../../journal/service.js";
import { ARC_ROLES } from "../../sessions/session-role.js";
import { HEADLINE_MAX_CHARS } from "../../shared/headline.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { jsonResult, ToolInputError } from "./common.js";
import { readOldParameterNames } from "./old-parameter-names.js";
import { toolErrorResult } from "./registry/tool-result.js";

/**
 * `journal`: arc's shared record (private-repo/1p/plans/arc/PLAN.md, "The
 * journal"). A session writes short entries about what it is doing and has
 * done, and reads its branch's entries, so that detail stays in the journal
 * instead of travelling up the tree in messages.
 *
 * In the on-demand `arc` toolset and loadable by every active agent, never
 * force-loaded: no ordinary agent's tools array or prompt changes until it
 * loads it. The writer is the session the run belongs to; no parameter names
 * a session, a manager or a root, and the argument check refuses one that
 * tries.
 */

export const JOURNAL_TOOL_NAME = "journal";

/** Bytes of entries one read hands the model, at most. */
export const JOURNAL_TOOL_MAX_BYTES = 24_000;

export const JOURNAL_TOOL_DESCRIPTION =
  "Arc's journal: the shared record of what each session in a tree is doing and has done. " +
  "action=write records one entry for THIS session: kind, scale, urgency, status (active, waiting, blocked, stopped, completed or failed; stopped is a task stopped or called off before it was done) and a short note are all required; taskId is required on a status entry that is active, waiting or blocked, and optional otherwise; files (paths you touched, as data) are optional. " +
  "kind is status (where your work stands) or event (something happened: a task in or out, blocked, handed off, escalated, a decision; one short plain line). " +
  "scale says what it is about: step (a micro-task inside a task), task (one agent's task), milestone (a team's or division's deliverable) or goal (the arc's or project's direction). " +
  "urgency is routine, notable, major or emergency. " +
  "Give every write a headline too: plain words, no ids, hashes or paths. " +
  "A waiting or blocked status may name what it waits on in waitsOn ({ kind, ref }: a session key, another session's taskId, the id run_notice gave you, your operator question's id, a lock you hold or wait for, an ISO time with its zone, or a report name); it is checked when written, stored with the entry and shown on reads, and the runtime wakes you when a watched session dies or closes, another session changes or ends that task, or that time arrives (run, question and lock wake through their own paths). When your run ends with a waiting or blocked task that names nothing, or names what has ended, it is put back to you once, and your manager is told if your next run leaves it so. " +
  "Put the detail of your work here rather than in messages up the tree. " +
  "action=read returns entries newest first, from your own branch (you and every session below you) unless scope says tree or all; filter by since, until or withinMinutes, status, kind, minScale (that scale and everything above it: goal is the board view, step shows all), minUrgency (that urgency and above), file (a file name or the tail of a path), taskId, who (a label or session key), division, arc, role and text. " +
  "Read at the resolution you need: minScale milestone for a summary, minUrgency major for what needs attention. " +
  "Every entry is stamped with its writer's role and the division ids it belongs to (its own division, the one it leads, and every division above it); division reads a division and every division below it, across your whole tree unless scope says otherwise. " +
  "Every entry is stamped with its writer's project too, and every read keeps to your chat's project unless project names another (its id or exact name) or says all, which an arc over several projects needs. " +
  "A task's status is its latest entry's: write a new entry with the same taskId to change it (entries are never edited), and give every entry about a piece of work its taskId so the latest says where it stands. A read shows each task's latest entry only, so status waiting is what still waits; history true adds the entries a later one superseded, each with its task's currentStatus. " +
  "A read also leaves out the runtime's own rows (a teammate's start, and the finish, hand-off, stop or stuck run that ends its work); runtime true adds them. " +
  "A result with nextCursor has more: pass it back as cursor.";

/** The tool's arguments, which a coding harness's `journal` on the Player One MCP takes too (`mcp-server/tools/session-arc.ts`). */
export const JournalInput = Type.Object(
  {
    action: stringEnum(["write", "read"] as const, {
      description: "write: add an entry for this session. read: list entries.",
    }),
    status: optionalStringEnum(JOURNAL_STATUSES, {
      description: "write (required): where this session's work stands. read: only entries with this status.",
    }),
    kind: optionalStringEnum(JOURNAL_KINDS, {
      description: "write (required): status or event. read: only entries of this kind.",
    }),
    scale: optionalStringEnum(JOURNAL_SCALES, {
      description: "write (required): step, task, milestone or goal.",
    }),
    urgency: optionalStringEnum(JOURNAL_URGENCIES, {
      description: "write (required): routine, notable, major or emergency.",
    }),
    minScale: optionalStringEnum(JOURNAL_SCALES, {
      description: "read: this scale and everything above it (goal: the board view; step: all).",
    }),
    minUrgency: optionalStringEnum(JOURNAL_URGENCIES, {
      description: "read: this urgency and everything above it.",
    }),
    arc: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.arcChars,
        description: "read: only entries written in this arc, by the identifier entries carry.",
      }),
    ),
    project: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.projectChars,
        description: `read: entries of this project, by its id or exact name, or ${JOURNAL_ALL_PROJECTS} for every project (default: your chat's project).`,
      }),
    ),
    note: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.noteInputChars,
        description: `write (required): what you are doing or have done, in a line or two: at most ${JOURNAL_LIMITS.eventNoteChars} characters for an event, ${JOURNAL_LIMITS.noteChars} for a status. A longer note is written cut to fit, with a warning.`,
      }),
    ),
    headline: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.noteInputChars,
        description: `write: a few plain words a person reads in a list, e.g. Delete guard fix ready for review; at most ${HEADLINE_MAX_CHARS} characters (longer is cut, with a warning).`,
      }),
    ),
    waitsOn: Type.Optional(
      Type.Object(
        {
          kind: stringEnum(JOURNAL_WAIT_KINDS, {
            description:
              "session, task (another session's taskId), run (the id run_notice gave you), question (your operator question's id), lock, time (ISO 8601 with Z or an offset, at most 7 days ahead) or report (steady-block).",
          }),
          ref: Type.String({ maxLength: JOURNAL_LIMITS.waitRefChars, description: "What the kind names." }),
        },
        {
          additionalProperties: false,
          description: "write: on a waiting or blocked status, what it waits on.",
        },
      ),
    ),
    taskId: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.taskIdChars,
        description: "write: the task this entry is about. read: only entries for this task.",
      }),
    ),
    files: Type.Optional(
      Type.Array(Type.String({ maxLength: JOURNAL_LIMITS.pathChars }), {
        maxItems: JOURNAL_LIMITS.files,
        description: "write: the files this entry is about, as paths relative to the workspace.",
      }),
    ),
    scope: optionalStringEnum(JOURNAL_SCOPES, {
      description: "read: branch (default: you and everything below you), tree (your whole tree) or all.",
    }),
    since: Type.Optional(Type.String({ description: "read: entries at or after this ISO 8601 time." })),
    until: Type.Optional(Type.String({ description: "read: entries at or before this ISO 8601 time." })),
    withinMinutes: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: JOURNAL_LIMITS.withinMinutesMax,
        description: "read: entries from the last this many minutes (instead of since).",
      }),
    ),
    file: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.pathChars,
        description: "read: entries naming this file: a file name (store.ts) or the tail of a path (journal/store.ts).",
      }),
    ),
    who: Type.Optional(
      Type.String({ maxLength: JOURNAL_LIMITS.whoChars, description: "read: entries by this label or session key." }),
    ),
    division: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.teamChars,
        description: "read: entries of this division and every division below it, by its id (scope defaults to tree).",
      }),
    ),
    role: optionalStringEnum(ARC_ROLES, { description: "read: entries by managers, or by workers." }),
    text: Type.Optional(
      Type.String({ maxLength: JOURNAL_LIMITS.textChars, description: "read: entries whose note contains this text." }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: JOURNAL_LIMITS.maxLimit,
        description: `read: at most this many entries (default ${JOURNAL_LIMITS.defaultLimit}).`,
      }),
    ),
    runtime: Type.Optional(
      Type.Boolean({
        description: "read: true adds the runtime's own rows of each teammate's work starting and ending.",
      }),
    ),
    history: Type.Optional(
      Type.Boolean({ description: "read: true adds the entries a later entry of their task superseded." }),
    ),
    cursor: Type.Optional(
      Type.String({ maxLength: 32, description: "read: the nextCursor value of a previous read." }),
    ),
  },
  { additionalProperties: false },
);

const WRITE_ONLY: readonly string[] = ["note", "files", "scale", "urgency", "headline", "waitsOn"];
const READ_ONLY: readonly string[] = [
  "minScale",
  "minUrgency",
  "arc",
  "project",
  "scope",
  "since",
  "until",
  "withinMinutes",
  "file",
  "who",
  "division",
  "role",
  "text",
  "runtime",
  "history",
  "limit",
  "cursor",
];

/**
 * A parameter of the other action, named, or null. One schema serves both
 * actions, so the argument check cannot see that `who` on a write would be
 * dropped: a model that thinks it can say who wrote is told it cannot.
 */
function misplacedParameters(params: Record<string, unknown>): string | null {
  const write = params.action === "write";
  const present = (write ? READ_ONLY : WRITE_ONLY).filter((name) => params[name] !== undefined);
  if (present.length === 0) {
    return null;
  }
  return write
    ? `write does not take ${present.join(", ")}: those filter a read, and the writer is always this session.`
    : `read does not take ${present.join(", ")}: those are for a write.`;
}

/**
 * One entry as the model reads it: the time as ISO, and empty fields left out.
 * The root only on a read of every tree, the project only on a read of every
 * project: otherwise each entry would repeat what the read said once.
 */
function entryForModel(entry: JournalEntryView, show: { root: boolean; project: boolean }): Record<string, unknown> {
  return {
    at: new Date(entry.at).toISOString(),
    who: entry.who,
    session: entry.sessionKey,
    ...(entry.role ? { role: entry.role } : {}),
    ...(entry.teams.length > 0 ? { divisions: entry.teams } : {}),
    ...(entry.managerKey ? { manager: entry.managerKey } : {}),
    ...(show.root ? { root: entry.rootKey } : {}),
    ...(show.project && entry.project ? { project: entry.project } : {}),
    kind: entry.kind,
    scale: entry.scale,
    urgency: entry.urgency,
    ...(entry.arc ? { arc: entry.arc } : {}),
    status: entry.status,
    ...(entry.currentStatus ? { currentStatus: entry.currentStatus } : {}),
    ...(entry.runtime ? { runtime: true } : {}),
    ...(entry.taskId ? { taskId: entry.taskId } : {}),
    ...(entry.files.length > 0 ? { files: entry.files } : {}),
    ...(entry.headline ? { headline: entry.headline } : {}),
    ...(entry.waitsOn ? { waitsOn: entry.waitsOn } : {}),
    note: entry.note,
  };
}

export function createJournalTool(ctx: { sessionKey?: string; runId?: string }, deps?: () => JournalServiceDeps) {
  return {
    name: JOURNAL_TOOL_NAME,
    label: "Journal",
    description: JOURNAL_TOOL_DESCRIPTION,
    parameters: JournalInput,
    // `team`, the name of `division` before an arc's parts were divisions, read as it.
    prepareArguments: (args: unknown) => readOldParameterNames(args, { team: "division" }),
    async execute(toolCallId: string, params: Record<string, unknown>) {
      const sessionKey = ctx.sessionKey?.trim();
      if (!sessionKey) {
        return toolErrorResult("no_session", "This run has no session to journal for.");
      }
      if (params.action !== "write" && params.action !== "read") {
        throw new ToolInputError("action must be write or read.");
      }
      const misplaced = misplacedParameters(params);
      if (misplaced) {
        throw new ToolInputError(misplaced);
      }
      try {
        // The run id, when the tool has one, scopes a call id to the run it was made in.
        const callKey = toolCallId ? `tool:${ctx.runId ? `${ctx.runId}:` : ""}${toolCallId}` : null;
        return await act(sessionKey, callKey, params, deps?.());
      } catch (error) {
        if (error instanceof JournalUnavailableError) {
          // Logged once where the open failed (journal/database.ts); the agent
          // is told plainly, and the next call tries the file again.
          return toolErrorResult(
            "journal_unavailable",
            "The journal cannot be opened on this instance, so nothing was written or read. Carry on with your work and tell your manager.",
          );
        }
        throw error;
      }
    },
  };
}

/** One write or read for `sessionKey`, once the call has been checked. */
async function act(
  sessionKey: string,
  callKey: string | null,
  params: Record<string, unknown>,
  deps: JournalServiceDeps | undefined,
) {
  if (params.action === "write") {
    const written = await appendJournalEntry({ sessionKey, raw: params, idemKey: callKey }, deps);
    if (!written.ok) {
      throw new ToolInputError(written.message);
    }
    return jsonResult({
      written: true,
      id: written.id,
      at: new Date(written.at).toISOString(),
      who: written.identity.who,
      // The id it was filed under, so a writer whose id the server scopes (a seat) can read and close its own task.
      ...(written.taskId ? { taskId: written.taskId } : {}),
      ...(written.duplicate ? { duplicate: true } : {}),
      ...(written.warning ? { warning: written.warning } : {}),
    });
  }
  const result = queryJournal({ readerSessionKey: sessionKey, raw: params, maxBytes: JOURNAL_TOOL_MAX_BYTES }, deps);
  if (!result.ok) {
    throw new ToolInputError(result.message);
  }
  const { page } = result;
  const show = { root: result.scope === "all", project: result.project === null };
  return jsonResult({
    scope: result.scope,
    project: result.project ?? JOURNAL_ALL_PROJECTS,
    entries: page.entries.map((entry) => entryForModel(entry, show)),
    // `nextCursor`, as the other paged tools name it; `next`, its first name, still given.
    ...(page.next ? { nextCursor: encodeJournalCursor(page.next), next: encodeJournalCursor(page.next) } : {}),
    ...(page.next && page.windowFull
      ? {
          searched: `Looked through ${page.scanned} entries without filling the page; pass nextCursor as cursor to look further back.`,
        }
      : {}),
    ...(result.branchTruncated ? { branchTruncated: true } : {}),
  });
}
