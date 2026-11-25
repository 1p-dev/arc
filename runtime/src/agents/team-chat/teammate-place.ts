import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { runArcMoveSerially } from "../../sessions/arc-move-store.js";
import { detachedEntry, type ArcPlaceRecordEntry } from "../../sessions/arc-place-log.js";
import { attachArcSession, detachArcSession } from "../../sessions/arc-place-store.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import type { AgentChatRuntimeOptions } from "./target.js";
import { followArcMove, resolveNamed, turnRefusalOf } from "./teammate-move.js";
import {
  eachItem,
  finishBatch,
  followArcDetach,
  MAX_PLACE_BATCH,
  runningCheck,
  type PlaceItemResult,
  type TeammatePlaceResult,
  passesInsideOn,
} from "./teammate-place-batch.js";
import { undoArcPlace } from "./teammate-place-undo.js";

/**
 * `teammate action=place`: detach sessions from their lead, each with its whole
 * branch, so each becomes a top-level chat (`top: true`), or attach top-level
 * chats under a lead in the caller's branch (`under`). In batches, with a dry
 * run that lists what would move, an optional chat folder the placed sessions
 * are filed into in the same step (the chat_folders store), and `undo` with the
 * id each batch answers. The rules are `sessions/arc-place.ts`; this is the
 * tool's side: the names, the batch, the record, and what follows each write
 * outside the session store.
 */

function argument(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** The sessions the call names: `sessionKeys`, else one `sessionKey` or `label`. */
function namedSessions(input: Record<string, unknown>): string[] | { error: string } {
  const listed = Array.isArray(input.sessionKeys)
    ? input.sessionKeys.map(argument).filter((key): key is string => Boolean(key))
    : [];
  const single = argument(input.sessionKey) ?? argument(input.label);
  const names = [...new Set(single ? [...listed, single] : listed)];
  if (names.length === 0) {
    return { error: "place needs the sessions to place, by sessionKeys, sessionKey or label." };
  }
  if (names.length > MAX_PLACE_BATCH) {
    return { error: `place takes at most ${MAX_PLACE_BATCH} sessions a call; split the batch.` };
  }
  return names;
}

export async function runTeammatePlace(
  input: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  idempotencyKey: string,
): Promise<TeammatePlaceResult> {
  const callerKey = argument(options.agentSessionKey);
  if (!callerKey) {
    return { status: "forbidden", error: "place is called from a session, and this call has none." };
  }
  const turnRefusal = turnRefusalOf(callerKey, options);
  if (turnRefusal) {
    return { status: "forbidden", error: turnRefusal };
  }
  const dryRun = input.dryRun === true;
  const undo = argument(input.undo);
  if (undo) {
    return await undoArcPlace({ callerKey, placeId: undo, dryRun, isRunning: await runningCheck(), idempotencyKey });
  }
  const top = input.top === true;
  const underNamed = argument(input.under);
  if (top === Boolean(underNamed)) {
    return {
      status: "error",
      error: "place needs one of top: true (detach to the top) or under (attach under a lead), and not both.",
    };
  }
  const names = namedSessions(input);
  if (!Array.isArray(names)) {
    return { status: "error", error: names.error };
  }
  const results: PlaceItemResult[] = [];
  const keys: string[] = [];
  for (const name of names) {
    const named = resolveNamed(callerKey, name);
    if (named.ok) {
      keys.push(named.key);
    } else {
      results.push({ sessionKey: name, status: named.status, error: named.error });
    }
  }
  const entries: ArcPlaceRecordEntry[] = [];
  if (top) {
    await detachBatch({ callerKey, keys: [...new Set(keys)], dryRun, idempotencyKey, results, entries });
  } else {
    const under = resolveNamed(callerKey, underNamed as string);
    if (!under.ok) {
      return { status: under.status, error: under.error };
    }
    await attachBatch({
      callerKey,
      keys: [...new Set(keys)],
      underKey: under.key,
      arcDivision: argument(input.arcDivision),
      role: argument(input.role),
      dryRun,
      idempotencyKey,
      results,
      entries,
    });
  }
  return await finishBatch({
    mode: top ? "detach" : "attach",
    callerKey,
    dryRun,
    results,
    entries,
    chatFolder: argument(input.chatFolder),
  });
}

async function detachBatch(params: {
  callerKey: string;
  keys: string[];
  dryRun: boolean;
  idempotencyKey: string;
  results: PlaceItemResult[];
  entries: ArcPlaceRecordEntry[];
}): Promise<void> {
  const isRunning = await runningCheck();
  // A session below another one in the batch comes with it, under it: detaching it too would split the branch.
  // The highest go first (fewest batch members above them), and one comes with the nearest batch member above
  // it that was detached; one whose batch ancestors were all refused is tried on its own.
  const batchAbove = new Map(
    params.keys.map((sessionKey) => [
      sessionKey,
      params.keys.filter((other) => other !== sessionKey && isSessionAncestor({ ancestorKey: other, sessionKey })),
    ]),
  );
  const ordered = params.keys.toSorted((a, b) => (batchAbove.get(a)?.length ?? 0) - (batchAbove.get(b)?.length ?? 0));
  const placed = new Set<string>();
  for (const sessionKey of ordered) {
    const above = batchAbove.get(sessionKey)?.find((other) => placed.has(other));
    if (above) {
      placed.add(sessionKey);
      params.results.push({
        sessionKey,
        status: "comes_with",
        error: `It stays under its own lead, below ${above}, which the batch detaches.`,
      });
      continue;
    }
    await eachItem(params.results, sessionKey, async () => {
      const detached = await runArcMoveSerially(() =>
        detachArcSession({ callerKey: params.callerKey, sessionKey, isRunning, passesInsideOn, dryRun: params.dryRun }),
      );
      if (!detached.ok) {
        params.results.push({ sessionKey, status: detached.status, error: detached.error });
        return;
      }
      const { plan, below } = detached.done;
      placed.add(sessionKey);
      if (!params.dryRun) {
        // Recorded the moment it is written, so a later failure leaves it undoable.
        params.entries.push(detachedEntry(sessionKey, plan.from));
      }
      params.results.push({
        sessionKey,
        status: params.dryRun ? "would_detach" : "detached",
        below: below.length,
        from: { manager: plan.from.manager, division: plan.from.division },
        to: { manager: null, division: plan.from.division },
      });
      if (!params.dryRun) {
        followArcDetach(sessionKey, `${params.idempotencyKey}:${sessionKey}`);
      }
    });
  }
}

async function attachBatch(params: {
  callerKey: string;
  keys: string[];
  underKey: string;
  arcDivision?: string;
  role?: string;
  dryRun: boolean;
  idempotencyKey: string;
  results: PlaceItemResult[];
  entries: ArcPlaceRecordEntry[];
}): Promise<void> {
  for (const sessionKey of params.keys) {
    await eachItem(params.results, sessionKey, async () => {
      const before = loadSessionEntry(sessionKey).entry;
      const attached = await runArcMoveSerially(() =>
        attachArcSession({
          callerKey: params.callerKey,
          sessionKey,
          underKey: params.underKey,
          ...(params.arcDivision ? { arcDivision: params.arcDivision } : {}),
          ...(params.role ? { role: params.role } : {}),
          dryRun: params.dryRun,
        }),
      );
      if (!attached.ok) {
        params.results.push({ sessionKey, status: attached.status, error: attached.error });
        return;
      }
      const { plan, below } = attached.done;
      if (!params.dryRun) {
        params.entries.push({
          sessionKey,
          from: { manager: null, division: before?.arcTeam ?? null, role: before?.role ?? null },
          to: plan.to,
        });
      }
      params.results.push({
        sessionKey,
        status: params.dryRun ? "would_attach" : "attached",
        below: below.length,
        from: plan.from,
        to: plan.to,
      });
      if (!params.dryRun) {
        await followArcMove(attached.done, `${params.idempotencyKey}:${sessionKey}`);
      }
    });
  }
}
