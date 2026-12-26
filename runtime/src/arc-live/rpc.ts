/**
 * The live arc's gateway methods, for a page that shows an arc as it runs
 * (Pulse, the organisation pop-up): `arc.tree`, the arc's whole tree with its
 * divisions and each session's latest journal entry, `arc.waiting`, what
 * waits in it as work status (`waiting.ts`), and `arc.needs`, the questions in
 * it that wait for the operator (`needs.ts`). Paged journal reads are
 * `journal.query`, and changes arrive as `arc.changed` (`events.ts`).
 * `arc.target` says which arc Live arc opens on for a project, and whether the project is a pretend one
 * (`target.ts`). `arc.records.list` is an arc's filed tasks and decisions, read from its
 * record repo's checkout (`records/handler.ts`). It reads files on the host,
 * so it answers only the operator's own connection or an Arc app of the
 * chat's project (`records/caller.ts`).
 *
 * `arc.tree` and `arc.waiting` are READ scope, for any caller that holds it,
 * an agent's tool and an app included: they combine what `session_team.tree`
 * and `journal.query` already answer the same callers, so they widen nothing.
 * `arc.needs` is WRITE scope, as `operator.listRequests` is: it answers from
 * the operator inbox, which a READ caller does not see, so a new method over
 * the same data takes the same scope. None writes anything. The tree is the
 * chat catalogue's projection (`session_team.tree`), which grants no
 * authority. A chat the catalogue does not hold is an answer
 * `{ ok: false, code: "unknown_session" }`, as `journal.*` answers.
 */

import { isOwnerVisibilityClient } from "../gateway/owner-failure-visibility.js";
import { ErrorCodes, errorShape } from "../gateway/protocol/index.js";
import { isInternalLoopbackToolCaller } from "../gateway/server-methods/agent-config-writer.js";
import { isOperatorDismissCaller } from "../gateway/server-methods/operator-answer-origin.js";
import { invalidRequest, readRequestParams, readSessionKeyParam } from "../gateway/server-methods/request-params.js";
import type { GatewayRequestHandlers } from "../gateway/server-methods/types.js";
import {
  hasModelWalkErrorText,
  redactScheduledTaskFailureTextForNonOwner,
} from "../sessions/owner-failure-redaction.js";
import { defaultArcLiveDeps, NEEDS_SCAN_ROWS, type ArcLiveDeps } from "./deps.js";
import { readLatestEntries, readWaitingEntries } from "./journal-reads.js";
import { buildNeedItems } from "./needs.js";
import { ARC_RECORDS_LIST_METHOD, createArcRecordsHandler } from "./records/handler.js";
import { ARC_TARGET_METHOD, createArcTargetHandler } from "./target.js";
import { buildArcTree } from "./tree.js";
import { buildWaitingItems } from "./waiting.js";

export const ARC_LIVE_METHODS = { tree: "arc.tree", waiting: "arc.waiting", needs: "arc.needs" } as const;

/** Rows `arc.tree` answers when the caller names no limit, and the most it ever answers. */
export const ARC_TREE_DEFAULT_LIMIT = 300;
export const ARC_TREE_MAX_LIMIT = 1_000;
/** Items `arc.waiting` answers when the caller names no limit, and the most it ever answers. */
export const ARC_WAITING_DEFAULT_LIMIT = 50;
export const ARC_WAITING_MAX_LIMIT = 200;
/** Questions `arc.needs` answers when the caller names no limit, and the most it ever answers. */
export const ARC_NEEDS_DEFAULT_LIMIT = 50;
export const ARC_NEEDS_MAX_LIMIT = 200;

const TREE_PARAMS: ReadonlySet<string> = new Set(["sessionKey", "limit"]);
const WAITING_PARAMS: ReadonlySet<string> = new Set(["sessionKey", "limit"]);
const NEEDS_PARAMS: ReadonlySet<string> = new Set(["sessionKey", "limit"]);

type Handler = GatewayRequestHandlers[string];
type Respond = Parameters<Handler>[0]["respond"];
type Client = Parameters<Handler>[0]["client"];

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
  run: (args: { sessionKey: string; params: Record<string, unknown>; respond: Respond; client: Client }) => void,
  method: string,
  allowed: ReadonlySet<string>,
): Handler {
  return ({ params: raw, respond, client }) => {
    const params = readRequestParams(raw, allowed, method);
    if (!params.ok) {
      return invalidRequest(respond, params.message);
    }
    const sessionKey = readSessionKeyParam(params.value.sessionKey, `${method} needs sessionKey: a chat in the arc.`);
    if (!sessionKey.ok) {
      return invalidRequest(respond, sessionKey.message);
    }
    try {
      run({ sessionKey: sessionKey.value, params: params.value, respond, client });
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
      ({ sessionKey, params, respond, client }) => {
        const limit = readLimit(params.limit, ARC_TREE_DEFAULT_LIMIT, ARC_TREE_MAX_LIMIT, ARC_LIVE_METHODS.tree);
        if (!limit.ok) {
          return invalidRequest(respond, limit.message);
        }
        const live = deps();
        const tree = live.readTree(sessionKey, limit.value);
        if (tree.rows.length === 0) {
          return unknownSession(respond);
        }
        const visibleTree = isOwnerVisibilityClient(client)
          ? tree
          : {
              ...tree,
              rows: tree.rows.map((row) =>
                typeof row.firstText === "string" && hasModelWalkErrorText(row.firstText)
                  ? { ...row, firstText: redactScheduledTaskFailureTextForNonOwner(row.firstText) }
                  : row,
              ),
            };
        const keys = visibleTree.rows.map((row) => row.key);
        const divisionNames = live.readDivisionNames?.(visibleTree.rootKey);
        const answer = buildArcTree({
          tree: visibleTree,
          latest: readLatestEntries(live.journalDb(), keys),
          divisionNames,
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
        const divisionNames = live.readDivisionNames?.(tree.rootKey);
        respond(true, {
          ok: true,
          rootKey: tree.rootKey,
          items: buildWaitingItems({ rows: tree.rows, entries: waiting.items, divisionNames }),
          // The tree or the list was cut: some of what waits may not be here.
          truncated: tree.truncated || waiting.truncated,
        });
      },
      ARC_LIVE_METHODS.waiting,
      WAITING_PARAMS,
    ),

    [ARC_RECORDS_LIST_METHOD]: createArcRecordsHandler(deps),
    [ARC_TARGET_METHOD]: createArcTargetHandler(deps),
    [ARC_LIVE_METHODS.needs]: liveRead(
      ({ sessionKey, params, respond, client }) => {
        if (client && !isOperatorDismissCaller(client) && !isInternalLoopbackToolCaller(client)) {
          return respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may read operator needs.", {
              details: { reason: "operator_only" },
            }),
          );
        }
        const limit = readLimit(params.limit, ARC_NEEDS_DEFAULT_LIMIT, ARC_NEEDS_MAX_LIMIT, ARC_LIVE_METHODS.needs);
        if (!limit.ok) {
          return invalidRequest(respond, limit.message);
        }
        const live = deps();
        // Every session the tree answers, so a question asked deep in the arc is not missed.
        const tree = live.readTree(sessionKey, ARC_TREE_MAX_LIMIT);
        if (tree.rows.length === 0) {
          return unknownSession(respond);
        }
        // The pretend arc's Now lists the requests of its own chats, and no other arc's does.
        const pending = live.pendingRequests(NEEDS_SCAN_ROWS + 1, live.isPretendChat(sessionKey));
        const divisionNames = live.readDivisionNames?.(tree.rootKey);
        const needs = buildNeedItems({
          rows: tree.rows,
          requests: pending.slice(0, NEEDS_SCAN_ROWS),
          limit: limit.value,
          requestsCut: pending.length > NEEDS_SCAN_ROWS,
          divisionNames,
        });
        respond(true, {
          ok: true,
          rootKey: tree.rootKey,
          items: needs.items,
          // The tree or the list was cut: some of what waits may not be here.
          truncated: tree.truncated || needs.truncated,
        });
      },
      ARC_LIVE_METHODS.needs,
      NEEDS_PARAMS,
    ),
  };
}
