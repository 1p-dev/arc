/**
 * The arc journal's gateway methods: `journal.append` and `journal.query`
 * (private-repo/1p/plans/arc/PLAN.md, "The journal" and "The API").
 *
 * A caller here is an operator connection, not a session, so it names the
 * session it writes for or reads around. The entry's writer, manager and root
 * still come from that session's own row (`identity.ts`), its project among
 * them; nothing in the params can set them, and a param the method does not
 * take is refused by name. A read that names a session keeps to that
 * session's project unless it names another, or `all`; one that names no
 * session reads every project unless it names one. A malformed param is an
 * `INVALID_REQUEST` error frame naming the field; an unknown session is an
 * answer `{ ok: false, code, message }`.
 */

import { listActiveSessionRuns } from "../gateway/active-session-runs.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isOwnerOperatorCaller } from "../gateway/server-methods/agent-config-writer.js";
import {
  type Checked,
  invalidRequest,
  readRequestParams,
  readSessionKeyParam,
} from "../gateway/server-methods/request-params.js";
import type { GatewayClient, GatewayRequestHandlers, GatewayRequestOptions } from "../gateway/server-methods/types.js";
import { type JournalBoardDeps, parseJournalBoardParams, readJournalBoard } from "./board-read.js";
import { encodeJournalCursor } from "./cursor.js";
import { hasJournalControlCharacter } from "./fields.js";
import { appendJournalEntry, queryJournal, type JournalRefusal, type JournalServiceDeps } from "./service.js";

export const JOURNAL_RPC_METHODS = {
  append: "journal.append",
  query: "journal.query",
  board: "journal.board",
} as const;

/** A gateway reader's default and ceiling for one page, in bytes of entries. */
export const JOURNAL_RPC_DEFAULT_BYTES = 64_000;
export const JOURNAL_RPC_MAX_BYTES = 256_000;

const APPEND_PARAMS = new Set([
  "sessionKey",
  "kind",
  "scale",
  "urgency",
  "status",
  "note",
  "taskId",
  "files",
  "idempotencyKey",
  // Checked with the rest by the one validator (`fields.ts`), as the `journal` tool's is.
  "headline",
  "waitsOn",
]);
const QUERY_PARAMS = new Set([
  "sessionKey",
  "scope",
  "since",
  "until",
  "withinMinutes",
  "status",
  "kind",
  "minScale",
  "minUrgency",
  "arc",
  "project",
  "file",
  "taskId",
  "who",
  "division",
  "team",
  "role",
  "text",
  "runtime",
  "history",
  "limit",
  "cursor",
  "maxBytes",
]);

const BOARD_PARAMS = new Set(["project", "days", "openLimit", "doneLimit", "openMaxAgeHours"]);

type Handler = GatewayRequestHandlers[string];
type Respond = Parameters<Handler>[0]["respond"];
type RequestContext = GatewayRequestOptions["context"];

const sessionKeyOf = (raw: unknown) =>
  readSessionKeyParam(raw, "sessionKey is required: the session the entry is from.");

function refusalAnswer(respond: Respond, refusal: JournalRefusal): void {
  if (refusal.code === "invalid_field") {
    invalidRequest(respond, refusal.message);
    return;
  }
  respond(true, { ok: false, code: refusal.code, message: refusal.message });
}

function guarded(
  run: (raw: unknown, respond: Respond, client: GatewayClient | null, context: RequestContext) => Promise<void> | void,
): Handler {
  return async ({ params, respond, client, context }) => {
    try {
      await run(params, respond, client, context);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

export function createJournalHandlers(
  deps?: () => JournalServiceDeps,
  boardDeps?: () => JournalBoardDeps,
): GatewayRequestHandlers {
  return {
    [JOURNAL_RPC_METHODS.append]: guarded(async (raw, respond, client) => {
      if (client && !isOwnerOperatorCaller(client)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may write to the journal.", {
            details: { code: "owner_only" },
          }),
        );
        return;
      }
      const params = readRequestParams(raw, APPEND_PARAMS, JOURNAL_RPC_METHODS.append);
      if (!params.ok) {
        return invalidRequest(respond, params.message);
      }
      const sessionKey = sessionKeyOf(params.value.sessionKey);
      if (!sessionKey.ok) {
        return invalidRequest(respond, sessionKey.message);
      }
      const idem = params.value.idempotencyKey;
      if (
        idem !== undefined &&
        (typeof idem !== "string" || !idem || idem.length > 128 || hasJournalControlCharacter(idem))
      ) {
        return invalidRequest(respond, "idempotencyKey must be a short string.");
      }
      const result = await appendJournalEntry(
        { sessionKey: sessionKey.value, raw: params.value, idemKey: idem ?? null },
        deps?.(),
      );
      if (!result.ok) {
        return refusalAnswer(respond, result);
      }
      const { identity } = result;
      respond(true, {
        ok: true,
        id: result.id,
        at: result.at,
        duplicate: result.duplicate,
        who: identity.who,
        sessionKey: identity.sessionKey,
        managerKey: identity.managerKey,
        rootKey: identity.rootKey,
        role: identity.role,
        divisions: identity.teams,
        arc: identity.arc,
        project: identity.project,
        ...(result.warning ? { warning: result.warning } : {}),
      });
    }),

    [JOURNAL_RPC_METHODS.query]: guarded((raw, respond) => {
      const params = readRequestParams(raw, QUERY_PARAMS, JOURNAL_RPC_METHODS.query);
      if (!params.ok) {
        return invalidRequest(respond, params.message);
      }
      // Optional here: a reader that names no session reads everything.
      const sessionKey: Checked<string | null> =
        params.value.sessionKey === undefined ? { ok: true, value: null } : sessionKeyOf(params.value.sessionKey);
      if (!sessionKey.ok) {
        return invalidRequest(respond, sessionKey.message);
      }
      // Division ids are kept apart within one arc, not across the
      // installation: a division read with no session to place it would mix
      // every arc's divisions of that id, so it must say that is what it means.
      // `team` is the old name of `division`, still read.
      const divisionField = params.value.division != null ? "division" : "team";
      if (params.value[divisionField] != null && sessionKey.value === null && params.value.scope !== "all") {
        return invalidRequest(
          respond,
          `${divisionField} needs the session whose arc to read, as sessionKey; or say scope all to read that division id in every arc on the installation.`,
        );
      }
      const maxBytes = params.value.maxBytes ?? JOURNAL_RPC_DEFAULT_BYTES;
      if (
        typeof maxBytes !== "number" ||
        !Number.isInteger(maxBytes) ||
        maxBytes < 1_000 ||
        maxBytes > JOURNAL_RPC_MAX_BYTES
      ) {
        return invalidRequest(respond, `maxBytes must be a whole number from 1000 to ${JOURNAL_RPC_MAX_BYTES}.`);
      }
      const result = queryJournal({ readerSessionKey: sessionKey.value, raw: params.value, maxBytes }, deps?.());
      if (!result.ok) {
        return refusalAnswer(respond, result);
      }
      respond(true, {
        ok: true,
        scope: result.scope,
        // Null when the read named every project, or named no session to take one from.
        project: result.project,
        // An entry's division ids, stored as `teams`, are `divisions` on the wire.
        entries: result.page.entries.map(({ teams, ...entry }) => ({ ...entry, divisions: teams })),
        // `nextCursor`, as the other paged methods name it; `next`, its first name, still given.
        nextCursor: result.page.next ? encodeJournalCursor(result.page.next) : null,
        next: result.page.next ? encodeJournalCursor(result.page.next) : null,
        scanned: result.page.scanned,
        ...(result.branchTruncated ? { branchTruncated: true } : {}),
      });
    }),

    [JOURNAL_RPC_METHODS.board]: guarded(async (raw, respond, _client, context) => {
      const params = readRequestParams(raw, BOARD_PARAMS, JOURNAL_RPC_METHODS.board);
      if (!params.ok) {
        return invalidRequest(respond, params.message);
      }
      const extra = boardDeps?.() ?? {};
      const parsed = parseJournalBoardParams(params.value, extra.resolveProject);
      if (!parsed.ok) {
        return invalidRequest(respond, parsed.message);
      }
      const board = await readJournalBoard(parsed.value, {
        ...extra,
        activeSessionKeys:
          extra.activeSessionKeys ??
          (() =>
            context?.chatAbortControllers
              ? listActiveSessionRuns(context.chatAbortControllers).map((run) => run.sessionKey)
              : []),
      });
      respond(true, { ok: true, ...board });
    }),
  };
}
