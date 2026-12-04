import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { runArcMoveSerially } from "../../sessions/arc-move-store.js";
import { detachedEntry, type ArcPlaceRecordEntry } from "../../sessions/arc-place-log.js";
import { attachArcSession, detachArcSession } from "../../sessions/arc-place-store.js";
import { isSessionAncestor } from "../../sessions/session-subtree.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";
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
  let recordConfirmed: (() => void) | undefined;
  if (top) {
    await detachBatch({ callerKey, keys: [...new Set(keys)], dryRun, idempotencyKey, results, entries });
  } else {
    const under = resolveNamed(callerKey, underNamed as string);
    if (!under.ok) {
      return { status: under.status, error: under.error };
    }
    const uniqueKeys = [...new Set(keys)];
    const arcDivision = argument(input.arcDivision);
    const role = argument(input.role);
    let allowCrossProject = dryRun;
    if (!dryRun) {
      const check = await confirmRiskyAttach({
        input,
        options,
        callerKey,
        keys: uniqueKeys,
        underKey: under.key,
        arcDivision,
        role,
      });
      if (!check.ok) {
        return { status: check.error, error: check.error, message: check.message };
      }
      allowCrossProject = check.allowCrossProject;
      recordConfirmed = check.recordConfirmed;
    }
    await attachBatch({
      callerKey,
      keys: uniqueKeys,
      underKey: under.key,
      arcDivision,
      role,
      allowCrossProject,
      dryRun,
      idempotencyKey,
      results,
      entries,
    });
  }
  const answer = await finishBatch({
    mode: top ? "detach" : "attach",
    callerKey,
    dryRun,
    results,
    entries,
    chatFolder: argument(input.chatFolder),
  });
  if (recordConfirmed && entries.length > 0) {
    recordConfirmed();
  }
  return answer;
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

type RiskyAttachTarget = {
  sessionKey: string;
  approvedArc: boolean;
  crossProject: boolean;
  sessionProject: string | null;
};

/**
 * Ask once before a live attach that moves another approved arc's top chat or
 * crosses a project boundary (Frank's confirm-not-refuse rule). Only targets
 * that would actually attach are inspected, so flatly refused items (outside,
 * sandboxed, cycles, Trash, has_manager) keep their direct refusal without
 * asking for a useless confirm token.
 */
async function confirmRiskyAttach(params: {
  input: Record<string, unknown>;
  options: AgentChatRuntimeOptions;
  callerKey: string;
  keys: string[];
  underKey: string;
  arcDivision?: string;
  role?: string;
}): Promise<
  | { ok: true; allowCrossProject: boolean; recordConfirmed?: () => void }
  | { ok: false; error: "confirm_required" | "confirm_reason_required"; message: string }
> {
  const underProject = sessionIndexGet(params.underKey)?.projectId ?? null;
  const risky: RiskyAttachTarget[] = [];
  await runArcMoveSerially(async () => {
    for (const sessionKey of params.keys) {
      const preview = await attachArcSession({
        callerKey: params.callerKey,
        sessionKey,
        underKey: params.underKey,
        ...(params.arcDivision ? { arcDivision: params.arcDivision } : {}),
        ...(params.role ? { role: params.role } : {}),
        passesInsideOn,
        allowCrossProject: true,
        dryRun: true,
      });
      if (!preview.ok) {
        continue;
      }
      const entry = loadSessionEntry(sessionKey).entry;
      const approvedArc = typeof entry?.arcApprovedAt === "number";
      const sessionProject = sessionIndexGet(sessionKey)?.projectId ?? null;
      const crossProject = !sessionProject || !underProject || sessionProject !== underProject;
      if (approvedArc || crossProject) {
        risky.push({ sessionKey, approvedArc, crossProject, sessionProject });
      }
    }
  });
  if (risky.length === 0) {
    return { ok: true, allowCrossProject: false };
  }
  const approvedKeys = risky.filter((item) => item.approvedArc).map((item) => item.sessionKey);
  const crossItems = risky.filter((item) => item.crossProject);
  const parts: string[] = [];
  if (approvedKeys.length > 0) {
    parts.push(`put approved arc top chat ${approvedKeys.join(", ")} under ${params.underKey}`);
  }
  if (crossItems.length > 0) {
    const described = crossItems
      .map((item) => `${item.sessionKey} (project ${item.sessionProject ?? "none on record"})`)
      .join(", ");
    parts.push(
      `attach ${described} under ${params.underKey} (project ${underProject ?? "none on record"}; neither chat's project changes)`,
    );
  }
  const factsText = parts.join(" and ");
  const verdict = factsConfirm({
    kind: "teammate:place-attach",
    confirm: toolCallConfirmOf(params.options.takeOverTool ?? "teammate", params.input),
    sessionKey: params.callerKey,
    runId: params.options.runId ?? "",
    fingerprint: JSON.stringify({ underKey: params.underKey, underProject, risky }),
    facts: factsText,
    summary: factsText,
    intent: risky.length === 1 ? "attach it" : "attach them",
    why: "you are attaching this chat there",
    factsChanged: "the chat's place, project or arc approval changed since that token was issued",
    data: { underKey: params.underKey, underProject, risky },
  });
  if (!verdict.ok) {
    return verdict;
  }
  return {
    ok: true,
    allowCrossProject: crossItems.length > 0,
    recordConfirmed: verdict.recordConfirmed,
  };
}

async function attachBatch(params: {
  callerKey: string;
  keys: string[];
  underKey: string;
  arcDivision?: string;
  role?: string;
  allowCrossProject: boolean;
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
          passesInsideOn,
          ...(params.allowCrossProject ? { allowCrossProject: true } : {}),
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
