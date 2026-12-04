/**
 * The `pool-assign` permission request: an agent asks to use or assign an
 * account pool outside its project's `allowedPools` (D-1203; plan
 * 03-pools-and-harnesses.md §2).
 *
 * Crossing a company/payer boundary is never silent and never flat-refuses a
 * trusted agent: the operator sees one clear confirmation card naming the
 * requested pool, who pays, and whether approval covers this task and its
 * children. Approving applies the pool assignment as the operator's choice;
 * denying or letting it expire changes nothing.
 */

export type PoolAssignRequestChange = {
  kind: "pool-assign";
  /** Requested pool ID (normalized slug). */
  poolId: string;
  /** Human display name of the requested pool (e.g. "Client X", "Default Pool"). */
  poolName: string;
  /** Plain-word summary of who pays for this pool. */
  payerSummary: string;
  /** Whether the assignment targets a session/task or an agent default. */
  targetKind: "session" | "agent";
  /** Session key (`targetKind === "session"`) or agent ID (`targetKind === "agent"`). */
  targetId: string;
  /** Whether approval covers this task and its delegated children. */
  coversChildren: boolean;
  /** Project ID where the cross-payer ask originated (optional). */
  projectId?: string;
  /** Project display name where the cross-payer ask originated (optional). */
  projectName?: string;
};

const POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/u;
const TARGET_ID_PATTERN = /^[^\s]{1,255}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

/** Validate and normalize a `pool-assign` request change at the boundary. */
export function normalizePoolAssignRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: PoolAssignRequestChange } | { ok: false; reason: string } {
  const poolId = typeof raw.poolId === "string" ? raw.poolId.trim().toLowerCase() : "";
  if (!poolId || !POOL_ID_PATTERN.test(poolId)) {
    return { ok: false, reason: "poolId must be a valid account pool id" };
  }
  const poolName = line(raw.poolName, 120);
  if (!poolName) {
    return { ok: false, reason: "poolName must be a short single-line name" };
  }
  const payerSummary = line(raw.payerSummary, 160);
  if (!payerSummary) {
    return { ok: false, reason: "payerSummary must describe who pays for the requested pool in one line" };
  }
  const targetKind = raw.targetKind === "session" || raw.targetKind === "agent" ? raw.targetKind : undefined;
  if (!targetKind) {
    return { ok: false, reason: 'targetKind must be "session" or "agent"' };
  }
  const targetId = typeof raw.targetId === "string" ? raw.targetId.trim() : "";
  if (!targetId || !TARGET_ID_PATTERN.test(targetId)) {
    return { ok: false, reason: "targetId must be a non-empty session key or agent id" };
  }
  if (typeof raw.coversChildren !== "boolean") {
    return { ok: false, reason: "coversChildren must be a boolean saying whether approval covers child tasks" };
  }
  const projectId = raw.projectId !== undefined ? line(raw.projectId, 120) : undefined;
  if (raw.projectId !== undefined && !projectId) {
    return { ok: false, reason: "projectId must be a short single-line id" };
  }
  const projectName = raw.projectName !== undefined ? line(raw.projectName, 120) : undefined;
  if (raw.projectName !== undefined && !projectName) {
    return { ok: false, reason: "projectName must be a short single-line name" };
  }
  return {
    ok: true,
    change: {
      kind: "pool-assign",
      poolId,
      poolName,
      payerSummary,
      targetKind,
      targetId,
      coversChildren: raw.coversChildren,
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
    },
  };
}

function scopeWords(change: PoolAssignRequestChange): string {
  if (change.targetKind === "agent") {
    return `agent ${change.targetId}${change.coversChildren ? " and its tasks" : ""}`;
  }
  return change.coversChildren ? "this task and its children" : "this chat/task only";
}

/** What the change asks for, as the end of "Nova asks to <this>". */
export function describePoolAssignChangeAsked(change: PoolAssignRequestChange): string {
  const projectPhrase = change.projectName
    ? `project ${change.projectName}'s allowed pools`
    : "this project's allowed pools";
  return (
    `use account pool ${change.poolName} (paid by ${change.payerSummary}), which is outside ${projectPhrase}, ` +
    `covering ${scopeWords(change)}`
  );
}

/** What the asking agent is told once the operator answers the card. */
export function describePoolAssignRequestOutcome(
  change: PoolAssignRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const scope = scopeWords(change);
  switch (status) {
    case "approved":
      return `The operator approved using account pool ${change.poolName} (paid by ${change.payerSummary}) for ${scope}. Continue the task.`;
    case "denied":
      return `The operator declined using account pool ${change.poolName} (paid by ${change.payerSummary}) for ${scope}. Nothing changed. Continue within the project's allowed pools.`;
    case "expired":
      return (
        `Nobody answered the request to use account pool ${change.poolName} (paid by ${change.payerSummary}) in time, so nothing changed. ` +
        "Continue within the project's allowed pools, and ask again only if you still need it."
      );
  }
}
