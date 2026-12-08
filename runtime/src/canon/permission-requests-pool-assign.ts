/**
 * The `pool-assign` permission request: an agent asks to use or assign an
 * account pool outside its project's `allowedPools` (D-1203; plan
 * 03-pools-and-harnesses.md §2), bind an agent's default pool, or set a
 * project's default/allowed pools.
 *
 * Crossing a company/payer boundary is never silent and never flat-refuses a
 * trusted agent: the operator sees one clear confirmation card naming the
 * requested pool, who pays, and what scope approval covers. Approving applies
 * the pool assignment as the operator's choice; denying or letting it expire
 * changes nothing.
 */

export type PoolAssignRequestChange = {
  kind: "pool-assign";
  /** Requested pool ID (normalized slug). */
  poolId: string;
  /** Human display name of the requested pool (e.g. "Client X", "Default Pool"). */
  poolName: string;
  /** Plain-word summary of who pays for this pool. */
  payerSummary: string;
  /** Whether the assignment targets a session/task, an agent default, or a project. */
  targetKind: "session" | "agent" | "project";
  /** Session key (`session`), agent ID (`agent`), or project ID (`project`). */
  targetId: string;
  /** Whether approval covers this task and its delegated children. */
  coversChildren: boolean;
  /** Project ID where the cross-payer ask originated (or target project ID for `targetKind === "project"`). */
  projectId?: string;
  /** Project display name (optional). */
  projectName?: string;
  /** Project scope only: explicit `defaultPoolId` to write (`null` clears to inherit Default Pool). */
  defaultPoolId?: string | null;
  /** Project scope only: explicit `allowedPools` to write (`null` clears to inherit Default Pool). */
  allowedPools?: string[] | null;
  /** Project scope only: pool display names at ask time for card copy and stale checks. */
  allowedPoolNames?: Record<string, string>;
};

const POOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,119}$/u;
const TARGET_ID_PATTERN = /^[^\s]{1,255}$/u;

function line(raw: unknown, max: number): string | undefined {
  const text = typeof raw === "string" ? raw.trim() : "";
  return text && text.length <= max && !/[\r\n]/u.test(text) ? text : undefined;
}

function normalizePoolId(raw: unknown): string | undefined {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return value && POOL_ID_PATTERN.test(value) ? value : undefined;
}

/** Validate and normalize a `pool-assign` request change at the boundary. */
export function normalizePoolAssignRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: PoolAssignRequestChange } | { ok: false; reason: string } {
  const poolId = normalizePoolId(raw.poolId);
  if (!poolId) {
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
  const targetKind =
    raw.targetKind === "session" || raw.targetKind === "agent" || raw.targetKind === "project"
      ? raw.targetKind
      : undefined;
  if (!targetKind) {
    return { ok: false, reason: 'targetKind must be "session", "agent", or "project"' };
  }
  const targetId = typeof raw.targetId === "string" ? raw.targetId.trim() : "";
  if (!targetId || !TARGET_ID_PATTERN.test(targetId)) {
    return { ok: false, reason: "targetId must be a non-empty session key, agent id, or project id" };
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

  let defaultPoolId: string | null | undefined;
  let allowedPools: string[] | null | undefined;
  let allowedPoolNames: Record<string, string> | undefined;

  if (targetKind === "project") {
    if ("defaultPoolId" in raw && raw.defaultPoolId !== undefined) {
      if (raw.defaultPoolId === null) {
        defaultPoolId = null;
      } else {
        const parsed = normalizePoolId(raw.defaultPoolId);
        if (!parsed) {
          return { ok: false, reason: "defaultPoolId must be a valid account pool id or null" };
        }
        if (parsed !== poolId) {
          return { ok: false, reason: "defaultPoolId must match poolId on a project pool-assign request" };
        }
        defaultPoolId = parsed;
      }
    }

    if ("allowedPools" in raw && raw.allowedPools !== undefined) {
      if (raw.allowedPools === null) {
        allowedPools = null;
      } else if (!Array.isArray(raw.allowedPools)) {
        return { ok: false, reason: "allowedPools must be an array of pool ids or null" };
      } else {
        const deduped: string[] = [];
        for (const item of raw.allowedPools) {
          const parsed = normalizePoolId(item);
          if (!parsed) {
            return { ok: false, reason: "allowedPools must contain valid account pool ids" };
          }
          if (!deduped.includes(parsed)) {
            deduped.push(parsed);
          }
        }
        allowedPools = deduped.length > 0 ? deduped : null;
      }
    }

    if (defaultPoolId === undefined && allowedPools === undefined) {
      return { ok: false, reason: "project pool-assign requires defaultPoolId or allowedPools" };
    }

    if (raw.allowedPoolNames !== undefined) {
      if (!raw.allowedPoolNames || typeof raw.allowedPoolNames !== "object" || Array.isArray(raw.allowedPoolNames)) {
        return { ok: false, reason: "allowedPoolNames must be a map of pool id to display name" };
      }
      const names: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw.allowedPoolNames as Record<string, unknown>)) {
        const parsedKey = normalizePoolId(key);
        const parsedName = line(value, 120);
        if (!parsedKey || !parsedName) {
          return { ok: false, reason: "allowedPoolNames entries must map valid pool ids to short single-line names" };
        }
        names[parsedKey] = parsedName;
      }
      if (Object.keys(names).length > 0) {
        allowedPoolNames = names;
      }
    }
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
      ...(defaultPoolId !== undefined ? { defaultPoolId } : {}),
      ...(allowedPools !== undefined ? { allowedPools } : {}),
      ...(allowedPoolNames ? { allowedPoolNames } : {}),
    },
  };
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function projectLabel(change: PoolAssignRequestChange): string {
  return change.projectName ? `project ${change.projectName}` : `project ${change.targetId}`;
}

function formatAllowedPoolNames(change: PoolAssignRequestChange): string {
  if (!Array.isArray(change.allowedPools) || change.allowedPools.length === 0) {
    return "Default Pool";
  }
  return joinList(
    change.allowedPools.map((id) => {
      const name = change.allowedPoolNames?.[id];
      return name ? `${name} (${id})` : id;
    }),
  );
}

function scopeWords(change: PoolAssignRequestChange): string {
  if (change.targetKind === "project") {
    return projectLabel(change);
  }
  if (change.targetKind === "agent") {
    return `agent ${change.targetId}${change.coversChildren ? " and its tasks" : ""}`;
  }
  return change.coversChildren ? "this task and its children" : "this chat/task only";
}

function describeProjectPoolChange(change: PoolAssignRequestChange): string {
  const label = projectLabel(change);
  const parts: string[] = [];
  if (change.defaultPoolId !== undefined) {
    if (change.defaultPoolId === null) {
      parts.push(`clear ${label}'s default account pool (inherit Default Pool)`);
    } else {
      parts.push(`set ${label}'s default account pool to ${change.poolName} (paid by ${change.payerSummary})`);
    }
  }
  if (change.allowedPools !== undefined) {
    const targetPrefix = parts.length > 0 ? "allowed pools" : `${label}'s allowed account pools`;
    if (change.allowedPools === null) {
      parts.push(`clear ${targetPrefix} (inherit Default Pool)`);
    } else if (parts.length > 0) {
      parts.push(`restrict allowed pools to ${formatAllowedPoolNames(change)}`);
    } else {
      parts.push(`set ${targetPrefix} to ${formatAllowedPoolNames(change)} (paid by ${change.payerSummary})`);
    }
  }
  return parts.join(" and ");
}

/** What the change asks for, as the end of "Nova asks to <this>". */
export function describePoolAssignChangeAsked(change: PoolAssignRequestChange): string {
  if (change.targetKind === "project") {
    return describeProjectPoolChange(change);
  }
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
  if (change.targetKind === "project") {
    const action = describeProjectPoolChange(change);
    switch (status) {
      case "approved":
        return `The operator approved the request to ${action}. Continue the task.`;
      case "denied":
        return `The operator declined the request to ${action}. Nothing changed.`;
      case "expired":
        return `Nobody answered the request to ${action} in time, so nothing changed. Ask again only if you still need it.`;
    }
  }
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
