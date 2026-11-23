/**
 * The live arc's gateway methods, for a page that shows an arc as it runs
 * (Pulse): `arc.tree`, the arc's whole tree with its divisions and each
 * session's latest journal entry, and `arc.waiting`, what waits in it
 * (`waiting.ts`). Paged journal reads are `journal.query`, and changes arrive
 * as `arc.changed` (`events.ts`). `arc.records.list` is an arc's filed tasks
 * and decisions, from its record repo's checkout (`records/handler.ts`), and
 * answers only the operator's own connection, since it reads files on the host.
 *
 * `arc.tree` and `arc.waiting`: READ scope, for any caller that holds it, an agent's tool and an app
 * included: they combine what `session_team.tree` and `journal.query` already
 * answer the same callers, so they widen nothing. They write nothing. The tree is the chat
 * catalogue's projection (`session_team.tree`), which grants no authority.
 * A chat the catalogue does not hold is an answer
 * `{ ok: false, code: "unknown_session" }`, as `journal.*` answers.
 */

import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import { defaultArcLiveDeps, type ArcLiveDeps } from "./deps.js";
import { RECORD_KEEPER_SKILL } from "./divisions.js";
import { readLatestEntries, readWaitingEntries } from "./journal-reads.js";
import { buildArcTree } from "./tree.js";
import { ARC_RECORDS_LIST_METHOD, createArcRecordsHandler } from "./records/handler.js";
import { buildWaitingItems } from "./waiting.js";

export const ARC_LIVE_METHODS = {
  tree: "arc.tree",
  waiting: "arc.waiting",
  records: ARC_RECORDS_LIST_METHOD,
} as const;

/** Rows `arc.tree` answers when the caller names no limit, and the most it ever answers. */
export const ARC_TREE_DEFAULT_LIMIT = 300;
export const ARC_TREE_MAX_LIMIT = 1_000;
/** Items `arc.waiting` answers when the caller names no limit, and the most it ever answers. */
export const ARC_WAITING_DEFAULT_LIMIT = 50;
export const ARC_WAITING_MAX_LIMIT = 200;

const TREE_PARAMS: ReadonlySet<string> = new Set(["sessionKey", "limit"]);
const WAITING_PARAMS: ReadonlySet<string> = new Set(["sessionKey", "limit"]);

type Handler = GatewayRequestHandlers[string];
type Respond = Parameters<Handler>[0]["respond"];

/** A whole number from 1 to `max`, or the default when absent. */
function readLimit(raw: unknown, fallback: number, max: number, method: string) {
  if (raw === undefined) {
    return { ok: true as const, value: fallback };
  }
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= max
    ? { ok: true as const, value: raw }
    : { ok: false as const, message: `${method} limit must be a whole number from 1 to ${max}.` };
}

/** The checks every live arc method makes before it reads: the params and the session. */
function liveRead(
  run: (args: { sessionKey: string; params: Record<string, unknown>; respond: Respond }) => void,
  method: string,
  allowed: ReadonlySet<string>,
): Handler {
  return ({ params: raw, respond }) => {
    const params = readRequestParams(raw, allowed, method);
    if (!params.ok) {
      return invalidRequest(respond, params.message);
    }
    const sessionKey = readSessionKeyParam(params.value.sessionKey, `${method} needs sessionKey: a chat in the arc.`);
    if (!sessionKey.ok) {
      return invalidRequest(respond, sessionKey.message);
    }
    try {
      run({ sessionKey: sessionKey.value, params: params.value, respond });
    } catch (error) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)),
      );
    }
  };
}

const unknownSession = (respond: Respond) =>
  respond(true, { ok: false, code: "unknown_session", message: "No chat with that key is known here." });

export function createArcLiveHandlers(deps: () => ArcLiveDeps = defaultArcLiveDeps): GatewayRequestHandlers {
  return {
    [ARC_LIVE_METHODS.tree]: liveRead(
      ({ sessionKey, params, respond }) => {
        const limit = readLimit(params.limit, ARC_TREE_DEFAULT_LIMIT, ARC_TREE_MAX_LIMIT, ARC_LIVE_METHODS.tree);
        if (!limit.ok) {
          return invalidRequest(respond, limit.message);
        }
        const live = deps();
        const tree = live.readTree(sessionKey, limit.value);
        if (tree.rows.length === 0) {
          return unknownSession(respond);
        }
        const keys = tree.rows.map((row) => row.key);
        const entries = live.loadEntries(keys);
        const answer = buildArcTree({
          tree,
          latest: readLatestEntries(live.journalDb(), keys),
          isRecordKeeper: (key) => entries[key]?.loadedSkills?.includes(RECORD_KEEPER_SKILL) === true,
        });
        respond(true, { ok: true, ...answer });
      },
      ARC_LIVE_METHODS.tree,
      TREE_PARAMS,
    ),

    [ARC_LIVE_METHODS.waiting]: liveRead(
      ({ sessionKey, params, respond }) => {
        const limit = readLimit(
          params.limit,
          ARC_WAITING_DEFAULT_LIMIT,
          ARC_WAITING_MAX_LIMIT,
          ARC_LIVE_METHODS.waiting,
        );
        if (!limit.ok) {
          return invalidRequest(respond, limit.message);
        }
        const live = deps();
        // Every session the tree answers, so a wait deep in the arc is not missed.
        const tree = live.readTree(sessionKey, ARC_TREE_MAX_LIMIT);
        if (tree.rows.length === 0) {
          return unknownSession(respond);
        }
        const waiting = readWaitingEntries(
          live.journalDb(),
          tree.rows.map((row) => row.key),
          limit.value,
        );
        respond(true, {
          ok: true,
          rootKey: tree.rootKey,
          items: buildWaitingItems({ rows: tree.rows, entries: waiting.items }),
          // The tree or the list was cut: some of what waits may not be here.
          truncated: tree.truncated || waiting.truncated,
        });
      },
      ARC_LIVE_METHODS.waiting,
      WAITING_PARAMS,
    ),

    [ARC_LIVE_METHODS.records]: createArcRecordsHandler(deps),
  };
}
