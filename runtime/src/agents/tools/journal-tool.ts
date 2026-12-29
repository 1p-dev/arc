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
import { originToRecord, type TurnOrigin } from "../../sessions/message-origin.js";
import { ARC_ROLES } from "../../sessions/session-role.js";
import { HEADLINE_MAX_CHARS } from "../../shared/headline.js";
import { optionalStringEnum, stringEnum } from "../schema/typebox.js";
import { readRunTurnOrigin } from "../turn-origin.js";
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
  "Arc's shared work journal. Put work detail here instead of messages up the tree. " +
  "action=write logs one entry for THIS session: requires kind, scale, urgency, status and note; taskId is required on active, waiting or blocked status entries (keep the same taskId across entries for one task: entries are append-only, and a task's status is its latest entry's). " +
  "Add a plain-word headline (no ids, hashes or paths). " +
  "On a waiting or blocked status, waitsOn ({ kind, ref }) names what it waits on; it is checked when written, stored and shown on reads, and the runtime wakes you when a watched session dies or closes, another session ends that task, or that time arrives. " +
  "When your run ends with a waiting or blocked task that names nothing, or names what has ended, it is put back to you once, and your manager is told if your next run leaves it so. " +
  "Entries are stamped with your role, division chain and project. " +
  "action=read returns entries newest first from your branch (default) and chat's project (use project=all across projects), showing each task's latest entry only and omitting runtime lifecycle rows unless history or runtime is true. " +
  "Use minScale=milestone for a summary, minUrgency=major for what needs attention, and pass nextCursor back as cursor for more.";

/** The tool's arguments, which a coding harness's `journal` on the Player One MCP takes too (`mcp-server/tools/session-arc.ts`). */
export const JournalInput = Type.Object(
  {
    action: stringEnum(["write", "read"] as const, {
      description: "write: log an entry for this session. read: list entries.",
    }),
    status: optionalStringEnum(JOURNAL_STATUSES, {
      description:
        "write (required): work state (stopped means called off before it was done). read: only entries with this status.",
    }),
    kind: optionalStringEnum(JOURNAL_KINDS, {
      description:
        "write (required): status (where work stands) or event (something happened: a task in or out, blocked, handed off, escalated, a decision). read: only entries of this kind.",
    }),
    scale: optionalStringEnum(JOURNAL_SCALES, {
      description: "write (required): step (micro-task), task, milestone (team deliverable) or goal (arc direction).",
    }),
    urgency: optionalStringEnum(JOURNAL_URGENCIES, {
      description: "write (required): routine, notable, major or emergency.",
    }),
    minScale: optionalStringEnum(JOURNAL_SCALES, {
      description: "read: this scale and above (goal: board view; step: all).",
    }),
    minUrgency: optionalStringEnum(JOURNAL_URGENCIES, {
      description: "read: this urgency and above.",
    }),
    arc: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.arcChars,
        description: "read: only entries written in this arc, by its identifier.",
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
        description: `write (required): one or two lines (at most ${JOURNAL_LIMITS.eventNoteChars} characters for an event, ${JOURNAL_LIMITS.noteChars} for a status; longer is cut with a warning).`,
      }),
    ),
    headline: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.noteInputChars,
        description: `What happened to the work, in plain words, at most ${HEADLINE_MAX_CHARS} characters; no ids, PR numbers, hashes, hosts or paths.`,
      }),
    ),
    waitsOn: Type.Optional(
      Type.Object(
        {
          kind: stringEnum(JOURNAL_WAIT_KINDS, {
            description:
              "session, review (the session checking your work), task (another session's taskId), run (the id run_notice gave you), question (your operator question's id), lock (one you hold or wait for), time (ISO 8601 with its zone, at most 7 days ahead) or report (steady-block).",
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
        description: "write: workspace-relative paths you touched.",
      }),
    ),
    scope: optionalStringEnum(JOURNAL_SCOPES, {
      description: "read: branch (default: you and every session below you), tree (your whole tree) or all.",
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
        description: "read: a file name (store.ts) or the tail of a path (journal/store.ts).",
      }),
    ),
    who: Type.Optional(
      Type.String({ maxLength: JOURNAL_LIMITS.whoChars, description: "read: entries by this label or session key." }),
    ),
    division: Type.Optional(
      Type.String({
        maxLength: JOURNAL_LIMITS.teamChars,
        description:
          "read: entries of this division and every division below it, by its id, across your whole tree unless scope says otherwise.",
      }),
    ),
    role: optionalStringEnum(ARC_ROLES, { description: "read: entries by managers or by workers." }),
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
        description: "read: true adds the runtime's own start and end lifecycle rows.",
      }),
    ),
    history: Type.Optional(
      Type.Boolean({
        description: "read: true adds entries a later one of their task superseded, with currentStatus.",
      }),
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

export function createJournalTool(
  ctx: { sessionKey?: string; runId?: string; turnOrigin?: TurnOrigin },
  deps?: () => JournalServiceDeps,
) {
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
        const writingTurn =
          ctx.turnOrigin !== undefined
            ? ctx.turnOrigin
            : ctx.runId !== undefined
              ? readRunTurnOrigin(ctx.runId)
              : undefined;
        return await act(sessionKey, callKey, params, deps?.(), writingTurn);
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
  writingTurn: TurnOrigin | undefined,
) {
  if (params.action === "write") {
    const writingOrigin = writingTurn !== undefined ? originToRecord(writingTurn) : undefined;
    const written = await appendJournalEntry(
      {
        sessionKey,
        raw: params,
        idemKey: callKey,
        ...(writingTurn !== undefined
          ? {
              ...(writingOrigin !== undefined ? { writingOrigin } : {}),
              writingOriginRecorded: true,
            }
          : {}),
      },
      deps,
    );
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
