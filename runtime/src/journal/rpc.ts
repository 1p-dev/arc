/**
 * The arc journal's gateway methods: `journal.append` and `journal.query`
 * (private-repo/1p/plans/arc/PLAN.md, "The journal" and "The API").
 *
 * A caller here is an operator connection, not a session, so it names the
 * session it writes for or reads around. The entry's writer, manager and root
 * still come from that session's own row (`identity.ts`); nothing in the
 * params can set them, and a param the method does not take is refused by
 * name. A malformed param is an `INVALID_REQUEST` error frame naming the
 * field; an unknown session is an answer `{ ok: false, code, message }`.
 */

import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { isWellFormedSessionKey, normalizeSessionKey } from "../sessions/session-key-utils.js";
import { encodeJournalCursor } from "./cursor.js";
import { hasJournalControlCharacter } from "./fields.js";
import { appendJournalEntry, queryJournal, type JournalRefusal, type JournalServiceDeps } from "./service.js";

export const JOURNAL_RPC_METHODS = { append: "journal.append", query: "journal.query" } as const;

/** A gateway reader's default and ceiling for one page, in bytes of entries. */
export const JOURNAL_RPC_DEFAULT_BYTES = 64_000;
export const JOURNAL_RPC_MAX_BYTES = 256_000;

const APPEND_PARAMS = new Set(["sessionKey", "status", "note", "taskId", "files", "idempotencyKey"]);
const QUERY_PARAMS = new Set([
  "sessionKey",
  "scope",
  "since",
  "until",
  "withinMinutes",
  "status",
  "file",
  "taskId",
  "who",
  "text",
  "limit",
  "cursor",
  "maxBytes",
]);

type Handler = GatewayRequestHandlers[string];
type Respond = Parameters<Handler>[0]["respond"];
type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

function invalid(respond: Respond, message: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
}

function paramsOf(raw: unknown, allowed: ReadonlySet<string>, method: string): Checked<Record<string, unknown>> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: `${method} params must be an object.` };
  }
  // Counted, never named: a name the caller made up is the caller's text, and
  // the gateway logs an error frame's message when verbose (review of lane C,
  // finding 12). The names it does take are ours to list.
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key)).length;
  return unknown > 0
    ? {
        ok: false,
        message: `${method} does not take ${unknown === 1 ? "one of the parameters" : `${unknown} of the parameters`} it was sent; it takes ${[...allowed].join(", ")}.`,
      }
    : { ok: true, value: raw as Record<string, unknown> };
}

function sessionKeyOf(raw: unknown): Checked<string> {
  if (raw === undefined) {
    return { ok: false, message: "sessionKey is required: the session the entry is from." };
  }
  const folded = typeof raw === "string" && raw.length <= 512 ? normalizeSessionKey(raw) : "";
  return isWellFormedSessionKey(folded)
    ? { ok: true, value: folded }
    : { ok: false, message: "sessionKey must name a session." };
}

function refusalAnswer(respond: Respond, refusal: JournalRefusal): void {
  if (refusal.code === "invalid_field") {
    invalid(respond, refusal.message);
    return;
  }
  respond(true, { ok: false, code: refusal.code, message: refusal.message });
}

function guarded(run: (raw: unknown, respond: Respond) => Promise<void> | void): Handler {
  return async ({ params, respond }) => {
    try {
      await run(params, respond);
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

export function createJournalHandlers(deps?: () => JournalServiceDeps): GatewayRequestHandlers {
  return {
    [JOURNAL_RPC_METHODS.append]: guarded(async (raw, respond) => {
      const params = paramsOf(raw, APPEND_PARAMS, JOURNAL_RPC_METHODS.append);
      if (!params.ok) {
        return invalid(respond, params.message);
      }
      const sessionKey = sessionKeyOf(params.value.sessionKey);
      if (!sessionKey.ok) {
        return invalid(respond, sessionKey.message);
      }
      const idem = params.value.idempotencyKey;
      if (
        idem !== undefined &&
        (typeof idem !== "string" || !idem || idem.length > 128 || hasJournalControlCharacter(idem))
      ) {
        return invalid(respond, "idempotencyKey must be a short string.");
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
      });
    }),

    [JOURNAL_RPC_METHODS.query]: guarded((raw, respond) => {
      const params = paramsOf(raw, QUERY_PARAMS, JOURNAL_RPC_METHODS.query);
      if (!params.ok) {
        return invalid(respond, params.message);
      }
      // Optional here: a reader that names no session reads everything.
      const sessionKey: Checked<string | null> =
        params.value.sessionKey === undefined ? { ok: true, value: null } : sessionKeyOf(params.value.sessionKey);
      if (!sessionKey.ok) {
        return invalid(respond, sessionKey.message);
      }
      const maxBytes = params.value.maxBytes ?? JOURNAL_RPC_DEFAULT_BYTES;
      if (
        typeof maxBytes !== "number" ||
        !Number.isInteger(maxBytes) ||
        maxBytes < 1_000 ||
        maxBytes > JOURNAL_RPC_MAX_BYTES
      ) {
        return invalid(respond, `maxBytes must be a whole number from 1000 to ${JOURNAL_RPC_MAX_BYTES}.`);
      }
      const result = queryJournal({ readerSessionKey: sessionKey.value, raw: params.value, maxBytes }, deps?.());
      if (!result.ok) {
        return refusalAnswer(respond, result);
      }
      respond(true, {
        ok: true,
        scope: result.scope,
        entries: result.page.entries,
        next: result.page.next ? encodeJournalCursor(result.page.next) : null,
        scanned: result.page.scanned,
        ...(result.branchTruncated ? { branchTruncated: true } : {}),
      });
    }),
  };
}
