import { sessionIndexGet } from "../../chat-catalog/session-index.js";
import { loadConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { rebindHarnessSessionCredential } from "../../mcp-server/harness-session/credential.js";
import { chooseDivisionManager, hasArcSessionEnded } from "../../sessions/arc-division-managers.js";
import { moveArcSession, runArcMoveSerially, type ArcMoveDone } from "../../sessions/arc-move-store.js";
import type { ArcMovePlan } from "../../sessions/arc-move.js";
import { findArcTeamLeadInTree, listArcCoManagersInTree } from "../../sessions/arc-team-store.js";
import { isA2aSessionKeyShape } from "../../sessions/session-key-utils.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isManagerRole, MANAGER_ROLE } from "../../sessions/session-role.js";
import { isSessionAncestor, listEverySessionBelow, MAX_SUBTREE_DEPTH } from "../../sessions/session-subtree.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { factsConfirm } from "../confirm/facts-confirm.js";
import { isEmbeddedPiRunActive } from "../pi-embedded-runner/runs.js";
import { resolveSandboxRuntimeStatus } from "../sandbox/runtime-status.js";
import { recordPassiveSystemEntry } from "../session-input/passive-entry.js";
import { isSubagentSessionRunActive, repointSubagentRunsToManager } from "../subagent-registry.js";
import { INSIDE_TURN_WHO, OUTSIDE_TURN_WHO, readInsideTurnRefusal } from "../tools/inside-turn.js";
import type { AgentChatRuntimeOptions } from "./target.js";

const log = createSubsystemLogger("agents/team-chat");

/**
 * `teammate action=move`: a manager moves a running session below it to
 * another manager in its branch (arc: re-organising). The rule is
 * `sessions/arc-move.ts` and the writes `sessions/arc-move-store.ts`; this is
 * the tool's side: who is asking, which sessions the arguments name, and what
 * follows the write outside the session store. The registry's runs go to the
 * new manager, a coding harness's credential is minted again for it, and the
 * session is told in one `arc-moved` entry, read at its next model call, which
 * the move does not wait for. Nothing else changes: a running turn runs on, and
 * its task, pins, todos, timers, locks and any halt stay. The new manager's
 * message lifts a halt.
 */

export type TeammateMoveResult =
  | {
      status: "moved";
      sessionKey: string;
      from: { manager: string | null; division: string | null };
      to: { manager: string; division: string | null };
      below: number;
      running: boolean;
      /** A reparent only: the division's other managers that moved with its lead. */
      alsoMoved?: string[];
    }
  | {
      /** The session already reports where the move would put it: nothing was written or told. */
      status: "already_there";
      sessionKey: string;
      manager: string;
      division: string | null;
      text: string;
      /** A reparent only: the division's other managers that moved although its lead was already there. */
      alsoMoved?: string[];
    }
  | { status: string; error: string; message?: string };

function argument(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

type Named = { ok: true; key: string } | { ok: false; status: string; error: string };

/**
 * A session the arguments name: a key, as stored, or a label held by the
 * caller or by one session in its branch. A label may itself have a colon (an
 * arc position is `<division>:lead`), so a name with one is a key only when a
 * row has it; otherwise it is looked up as a label like any other. A name with
 * a colon that is neither is kept as given, so the rule can say why it refuses.
 */
export function resolveNamed(callerKey: string, named: string): Named {
  const keyShaped = named.includes(":");
  if (keyShaped) {
    const row = loadSessionEntry(named);
    if (row.entry) {
      return { ok: true, key: row.canonicalKey };
    }
  }
  const matches: string[] = loadSessionEntry(callerKey).entry?.label?.trim() === named ? [callerKey] : [];
  for (const page of listEverySessionBelow({ sessionKey: callerKey, maxDepth: MAX_SUBTREE_DEPTH })) {
    matches.push(...page.filter((node) => node.label === named).map((node) => node.key));
  }
  if (matches.length === 1) {
    return { ok: true, key: matches[0] };
  }
  if (matches.length === 0 && keyShaped) {
    return { ok: true, key: named };
  }
  return matches.length === 0
    ? { ok: false, status: "unknown_session", error: `No session labelled "${named}" is below you.` }
    : {
        ok: false,
        status: "ambiguous_label",
        error: `More than one session below you is labelled "${named}" (${matches.join(", ")}); name it by sessionKey.`,
      };
}

/** A session that may not manage one of the operator's: a sandboxed one, or a chat another instance opened. */
function closedManager(underKey: string, options: AgentChatRuntimeOptions): string | undefined {
  if (isA2aSessionKeyShape(underKey)) {
    return "A chat another instance opened cannot manage a session of yours.";
  }
  const cfg = options.config ?? options.loadConfig?.() ?? loadConfig();
  if (resolveSandboxRuntimeStatus({ cfg, sessionKey: underKey }).sandboxed) {
    return "A sandboxed session cannot manage a session that runs outside its sandbox.";
  }
  return undefined;
}

export function turnRefusalOf(callerKey: string, options: AgentChatRuntimeOptions): string | undefined {
  const refusal = readInsideTurnRefusal({
    sessionKey: callerKey,
    sandboxed: options.sandboxed,
    runId: options.runId,
    senderIsOwner: options.senderIsOwner,
    ownerAuthoritySource: options.ownerAuthoritySource,
  });
  if (refusal === "reach") {
    return "This turn cannot move a session: it runs sandboxed, for another instance, or without its run's facts.";
  }
  if (refusal === "outside") {
    return `${OUTSIDE_TURN_WHO}, so it cannot move a session. ${INSIDE_TURN_WHO}`;
  }
  return undefined;
}

/** What the moved session is told, in one entry. */
function movedNoticeText(plan: ArcMovePlan, managerLabel: string | undefined): string {
  const manager = managerLabel ? `"${managerLabel}" (${plan.to.manager})` : plan.to.manager;
  const division = plan.to.division ? `, in the division ${plan.to.division}` : "";
  const role = plan.role ? `, as ${plan.role}` : "";
  return (
    `You were moved: you now report to ${manager}${division}${role}. ` +
    "Send your results, blurbs and questions there from now on, and take your direction from it. " +
    "Your task, pins and todos are as they were."
  );
}

export async function runTeammateMove(
  input: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  /** The tool call's own key, so a retried call writes its notice once. */
  idempotencyKey: string,
): Promise<TeammateMoveResult> {
  const callerKey = argument(options.agentSessionKey);
  if (!callerKey) {
    return { status: "forbidden", error: "move is called from a session, and this call has none." };
  }
  const turnRefusal = turnRefusalOf(callerKey, options);
  if (turnRefusal) {
    return { status: "forbidden", error: turnRefusal };
  }
  const named = argument(input.sessionKey) ?? argument(input.label);
  if (!named) {
    return { status: "error", error: "move needs the session to move, by sessionKey or label." };
  }
  const session = resolveNamed(callerKey, named);
  const underNamed = argument(input.under);
  const under: Named | undefined = underNamed ? resolveNamed(callerKey, underNamed) : undefined;
  if (!session.ok) {
    return { status: session.status, error: session.error };
  }
  if (under && !under.ok) {
    return { status: under.status, error: under.error };
  }
  const sessionKey = session.key;
  const namedUnder = under?.ok ? { underKey: under.key } : undefined;
  const arcDivision = argument(input.arcDivision);
  const role = argument(input.role);
  return await runArcMoveSerially(async () => {
    const divisionLead = arcDivision ? findArcTeamLeadInTree({ sessionKey: callerKey, team: arcDivision }) : null;
    const placed = namedUnder ?? defaultUnder({ callerKey, sessionKey, arcDivision, divisionLead, role });
    if ("error" in placed) {
      return { status: "division_refused", error: placed.error };
    }
    const { underKey } = placed;
    const underClosed = closedManager(underKey, options);
    const moveRequest = {
      callerKey,
      sessionKey,
      underKey,
      ...(underClosed ? { underClosed } : {}),
      ...(arcDivision ? { arcDivision, divisionLead } : {}),
      ...(role ? { role } : {}),
    };
    let moved = await moveArcSession(moveRequest);
    let recordConfirmed: (() => void) | undefined;
    if (!moved.ok && moved.status === "other_project") {
      const sessionProject = sessionIndexGet(sessionKey)?.projectId ?? null;
      const underProject = sessionIndexGet(underKey)?.projectId ?? null;
      const factsText =
        `move ${sessionKey} (project ${sessionProject ?? "none on record"}) under ${underKey} ` +
        `(project ${underProject ?? "none on record"}; neither session's project changes)`;
      const verdict = factsConfirm({
        kind: "teammate:move-cross-project",
        confirm: toolCallConfirmOf(options.takeOverTool ?? "teammate", input),
        sessionKey: callerKey,
        runId: options.runId ?? "",
        fingerprint: JSON.stringify({ sessionKey, sessionProject, underKey, underProject }),
        facts: factsText,
        summary: factsText,
        intent: "move it across projects",
        why: "you are moving this session under a manager in another project",
        factsChanged: "the session's or manager's project changed since that token was issued",
        data: { sessionKey, sessionProject, underKey, underProject },
      });
      if (!verdict.ok) {
        return { status: verdict.error, error: verdict.error, message: verdict.message };
      }
      moved = await moveArcSession({ ...moveRequest, allowCrossProject: true });
      recordConfirmed = verdict.recordConfirmed;
    }
    if (!moved.ok) {
      return { status: moved.status, error: moved.error };
    }
    if (moved.unchanged) {
      return alreadyThere(moved.done.plan);
    }
    recordConfirmed?.();
    return await followArcMove(moved.done, idempotencyKey);
  });
}

/**
 * Who the session goes under when the move names no manager. A division it is
 * already in keeps it where it is, so the move answers that it is already
 * there; another division the arc has takes it in under its manager, when
 * that manager is the caller or below it (skills run B: the top chat named the
 * writers' own division and was told it was new). Otherwise the caller, as
 * before; a manager in a division it does not lead then moves a session into
 * its own division under itself.
 *
 * A division may have several managers, and a manager moved into it is one
 * more of them: it goes under the caller, the manager above the division, and
 * not under the division's first manager, so each manager of a division
 * reports to the main manager. A session that is a manager already, or that the
 * move names as one (`role: manager`, even for a session already in the
 * division), is placed that way. A worker goes under the division's lead, or,
 * once the lead has ended, under a live manager of the division within the
 * caller's reach. It never lands under a dead lead: with no live manager the
 * move is refused and says how to add one.
 */
function defaultUnder(params: {
  callerKey: string;
  sessionKey: string;
  arcDivision: string | undefined;
  divisionLead: string | null;
  role: string | undefined;
}): { underKey: string } | { error: string } {
  const { callerKey, sessionKey, arcDivision, divisionLead } = params;
  if (!arcDivision) {
    return { underKey: callerKey };
  }
  const row = loadSessionEntry(sessionKey).entry;
  const inDivision = row?.arcTeam === arcDivision;
  const reaches = (key: string) => key === callerKey || isSessionAncestor({ ancestorKey: callerKey, sessionKey: key });
  const reachable = divisionLead !== null && divisionLead !== sessionKey && reaches(divisionLead);
  if (reachable && (isManagerRole(params.role) || (!inDivision && isManagerRole(row?.role)))) {
    return { underKey: callerKey };
  }
  const current = inDivision ? leadKeyOf(row) : null;
  if (current) {
    return { underKey: current };
  }
  if (!reachable) {
    return { underKey: callerKey };
  }
  const chosen = chooseDivisionManager({
    team: arcDivision,
    lead: divisionLead,
    leadName: () => nameOf(divisionLead),
    coManagers: () => listArcCoManagersInTree({ sessionKey: callerKey, team: arcDivision }),
    isEnded: hasArcSessionEnded,
    // Not the moved session, nor one below it (a loop), and within the caller's own branch.
    canTake: (key) =>
      key !== sessionKey && reaches(key) && !isSessionAncestor({ ancestorKey: sessionKey, sessionKey: key }),
  });
  return chosen.ok ? { underKey: chosen.key } : { error: chosen.error };
}

/** A session's label in quotes, or its key. */
function nameOf(key: string): string {
  const own = loadSessionEntry(key).entry?.label?.trim();
  return own ? `"${own}"` : key;
}

/** A move to where the session already is, said as such rather than as a move. */
function alreadyThere(plan: ArcMovePlan): Extract<TeammateMoveResult, { status: "already_there" }> {
  const label = nameOf;
  const division = plan.to.division ? ` in ${plan.to.division}` : "";
  return {
    status: "already_there",
    sessionKey: plan.sessionKey,
    manager: plan.to.manager,
    division: plan.to.division,
    text: `${label(plan.sessionKey)} already reports to ${label(plan.to.manager)}${division}, so nothing was moved.`,
  };
}

/**
 * Tell the moved session, without waiting: the entry joins its running turn at
 * the next model call, or is recorded in its lane for its next turn when the
 * turn takes no steer or none runs (`recordPassiveSystemEntry`, which throws
 * when that write fails). Queued behind the turn and awaited, as it was, the
 * move waited for as long as that turn ran, and every move behind it in the
 * queue with it.
 */
export function tellMovedSession(params: { sessionKey: string; text: string; idempotencyKey: string }): void {
  void recordPassiveSystemEntry({ ...params, type: "arc-moved" }).catch((error: unknown) => {
    log.warn("a moved session was not told of its move", {
      evt: "arc-moved-notice-failed",
      session: params.sessionKey,
      error: formatErrorMessage(error),
    });
  });
}

/**
 * What follows a move's write outside the session store, for a move and for
 * the operator's adopting alike: the registry's runs go to the new manager, a
 * coding harness's credential is minted again for it, and the session is told
 * once. Answers the move's result as soon as the move is written.
 */
export async function followArcMove(
  done: ArcMoveDone,
  idempotencyKey: string,
): Promise<Extract<TeammateMoveResult, { status: "moved" }>> {
  const { plan, below } = done;
  const { sessionKey } = plan;
  const managerKey = plan.to.manager;
  repointSubagentRunsToManager(sessionKey, managerKey);
  rebindHarnessSessionCredential(sessionKey, managerKey);
  if (plan.from.manager !== managerKey || plan.from.division !== plan.to.division) {
    tellMovedSession({
      sessionKey,
      text: movedNoticeText(plan, loadSessionEntry(managerKey).entry?.label?.trim() || undefined),
      idempotencyKey: `arc-moved:${idempotencyKey}`,
    });
  }
  const entry = loadSessionEntry(sessionKey).entry;
  return {
    status: "moved",
    sessionKey,
    from: plan.from,
    to: plan.to,
    below: below.length,
    running: Boolean(
      (entry?.sessionId && isEmbeddedPiRunActive(entry.sessionId, { orWaiting: true })) ||
      isSubagentSessionRunActive(sessionKey),
    ),
  };
}

/**
 * `teammate action=reparent`: a division gets a new parent. A division has no
 * record of its own: its parent is wherever its managers sit, so this finds the
 * session that leads it in the caller's arc and moves that one, and everything
 * below it comes along untouched. A division may have several managers
 * (`sessions/arc-team.ts`), each reporting to the main manager above it, so the
 * managers of the division that report to the same manager as its lead move too,
 * under the same new manager, and the division never splits across two parents.
 * A division whose lead is not a live session is moved by the "reports to" line
 * in its own README in the arc-repo (arc-record, arc-reorg), which this does
 * not touch.
 */
export async function runTeammateReparent(
  input: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  idempotencyKey: string,
): Promise<TeammateMoveResult> {
  const callerKey = argument(options.agentSessionKey);
  if (!callerKey) {
    return { status: "forbidden", error: "reparent is called from a session, and this call has none." };
  }
  const turnRefusal = turnRefusalOf(callerKey, options);
  if (turnRefusal) {
    return { status: "forbidden", error: turnRefusal };
  }
  const division = argument(input.arcDivision);
  if (!division) {
    return { status: "error", error: "reparent needs arcDivision, the division to give a new parent." };
  }
  const lead = findArcTeamLeadInTree({ sessionKey: callerKey, team: division });
  if (!lead) {
    return {
      status: "no_division_lead",
      error: `No session leads ${division} in this arc, so there is no one to move. Change the "reports to" line in its own README instead.`,
    };
  }
  const companions = coManagersWithLead({ callerKey, division, lead });
  const loop = companionLoop({ callerKey, under: argument(input.under), companions, division });
  if (loop) {
    return loop;
  }
  // The lead first, so the others go in from above it.
  const leadResult = await runTeammateMove({ sessionKey: lead, under: input.under }, options, idempotencyKey);
  if (!isMoveDone(leadResult)) {
    return leadResult;
  }
  // Each manager of the division goes under the lead's new manager by key, which
  // is the caller when `under` was left out: its own current manager is not it.
  const newManager = leadResult.status === "moved" ? leadResult.to.manager : leadResult.manager;
  const alsoMoved: string[] = [];
  for (const sessionKey of companions) {
    const result = await runTeammateMove(
      { sessionKey, under: newManager, arcDivision: division, role: MANAGER_ROLE },
      options,
      idempotencyKey,
    );
    if (!isMoveDone(result)) {
      const why = result.error;
      return {
        status: result.status,
        error:
          `${division} moved only in part: ${nameOf(lead)} moved under ${nameOf(newManager)}, but ${nameOf(sessionKey)} did not. ${why} ` +
          `Move it the same way with teammate action=move, sessionKey ${sessionKey}, under ${newManager}, arcDivision ${division} and role manager.`,
      };
    }
    if (result.status === "moved") {
      alsoMoved.push(sessionKey);
    }
  }
  return alsoMoved.length > 0 ? { ...leadResult, alsoMoved } : leadResult;
}

type MoveDone = Extract<TeammateMoveResult, { status: "moved" | "already_there" }>;

function isMoveDone(result: TeammateMoveResult): result is MoveDone {
  return result.status === "moved" || result.status === "already_there";
}

/**
 * The managers of `division` that report to the same manager as its lead: the
 * ones a reparent moves with it. Each is read from the store, not the
 * catalogue's projection, since the move writes its division and role. Those
 * below the lead come along in its branch, and one that reports elsewhere was
 * put there on purpose.
 */
function coManagersWithLead(params: { callerKey: string; division: string; lead: string }): string[] {
  const parent = leadKeyOf(loadSessionEntry(params.lead).entry);
  if (!parent) {
    return [];
  }
  return listArcCoManagersInTree({ sessionKey: params.callerKey, team: params.division }).filter((key) => {
    const entry = loadSessionEntry(key).entry;
    return (
      key !== params.lead &&
      entry?.arcTeam === params.division &&
      isManagerRole(entry.role) &&
      !entry.arcTeamsLed?.includes(params.division) &&
      leadKeyOf(entry) === parent
    );
  });
}

/**
 * A reparent that would put a manager of the division under itself or below
 * itself, found before the first manager moves so the division is not left in
 * part. The lead's own loop is the move's to refuse.
 */
function companionLoop(params: {
  callerKey: string;
  under: string | undefined;
  companions: string[];
  division: string;
}): { status: "cycle"; error: string } | undefined {
  if (!params.under || params.companions.length === 0) {
    return undefined;
  }
  const under = resolveNamed(params.callerKey, params.under);
  if (!under.ok) {
    return undefined;
  }
  const inside = params.companions.find(
    (key) => key === under.key || isSessionAncestor({ ancestorKey: key, sessionKey: under.key }),
  );
  return inside
    ? {
        status: "cycle",
        error: `${nameOf(under.key)} is, or is below, ${nameOf(inside)}, a manager of ${params.division}, so moving ${params.division} there would make a loop. Nothing was moved.`,
      }
    : undefined;
}
