/**
 * Resolve an explicit `memorySpace` parameter on guarded workspace file tools
 * (`workspace_write_file`, `workspace_edit_file`, `workspace_read_file`) into
 * the Space's verified container `workspaceId` and root-relative `basePath` so
 * callers never have to copy a 36-character container UUID.
 *
 * Security invariants:
 * - Mutual exclusion with `workspaceId`, `basePath`, and `temp` is enforced
 *   before any lookup.
 * - Imported (`a2a`) and jailed/sandboxed callers are refused before any Space
 *   lookup (zero existence oracle).
 * - Authorisation (`resolveMemorySystemAccess`) is checked before touching the
 *   container or disk: a read-only Space on write/edit gets
 *   `memory_write_access_required`; an unauthorized Space and a nonexistent
 *   slug produce the identical `memory_space_not_found` refusal.
 * - Close-match typo hints are computed strictly over instance Memory Spaces
 *   the caller is already authorised to access at `requirement`, never
 *   auto-written, and return null on ambiguous ties.
 * - Container resolution runs `resolveMemorySpaceContainerTarget` (registered
 *   container, lexical containment, no symlinks, realpath containment), and
 *   callers still feed the result into `resolveAccessibleRef` and every
 *   existing workspace guard.
 */

import { IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL } from "../../agents/policy/imported-agents.js";
import { agentHasLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { formatMemorySpaceRef, parseMemorySpaceRef } from "../../canon/memory-space-ref.js";
import {
  memorySystemScopePolicy,
  resolveMemorySystemScopePolicies,
} from "../../knowledge/memory-system-access-store.js";
import { resolveMemorySystemAccess, type MemorySystemScopePolicy } from "../../knowledge/memory-system-access.js";
import { getMemorySystem, type MemorySystemRow } from "../../knowledge/memory-systems.js";
import {
  MemoryWorkspaceTargetError,
  resolveMemorySpaceContainerTarget,
} from "../../memory-providers/fold-community/save-target.js";
import { instanceRefServer } from "../../memory-space-registry/ref.js";
import { listInstanceMemorySpaces } from "../../memory-space-registry/registry.js";
import { quoteWithoutControlCharacters } from "../../shared/text/control-characters.js";
import {
  resolveWorkspaceCallerProjectId,
  type WorkspaceAccessRequirement,
  type WorkspaceCallerContext,
} from "../access.js";
import { callerIsJailed } from "./shared.js";

export type MemorySpaceTargetRefusalCode =
  | "invalid_params"
  | typeof IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL
  | "sandbox_forbidden"
  | "memory_space_not_found"
  | "memory_write_access_required"
  | "memory_read_access_required"
  | MemoryWorkspaceTargetError["code"];

export type ResolvedMemorySpaceToolTarget =
  | {
      ok: true;
      workspaceId: string;
      basePath?: string;
      slug: string;
    }
  | {
      ok: false;
      code: MemorySpaceTargetRefusalCode;
      message: string;
    };

export type MemorySpaceHintCandidate = {
  slug: string;
  ref?: string;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARC_SCHEME_PREFIX_RE = /^(arc:\/\/[^/]+\/)/i;
const MAX_INPUT_LENGTH = 256;
const MAX_CANDIDATES = 500;
const LONG_REF_MIN_LENGTH = 20;
const LONG_REF_MAX_DISTANCE = 3;
const SHORT_NAME_MAX_DISTANCE = 2;

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function callerAgentId(context: WorkspaceCallerContext): string | undefined {
  const direct = cleanString(context.agentId);
  if (direct) {
    return direct;
  }
  const fromSession = /^agent:([^:]+):/.exec(context.sessionKey ?? "")?.[1]?.trim();
  return fromSession || undefined;
}

function quoted(input: string): string {
  return quoteWithoutControlCharacters(input.length > 200 ? `${input.slice(0, 200)}…` : input);
}

function maxDistanceFor(targetLength: number): number {
  if (targetLength >= LONG_REF_MIN_LENGTH) {
    return LONG_REF_MAX_DISTANCE;
  }
  return Math.min(SHORT_NAME_MAX_DISTANCE, Math.floor(targetLength / 4));
}

/**
 * Banded Optimal String Alignment (Damerau-Levenshtein) distance with early exit.
 * Returns `maxDist + 1` as soon as the true distance cannot be `<= maxDist`.
 */
export function boundedEditDistance(a: string, b: string, maxDist: number): number {
  const n = a.length;
  const m = b.length;
  const limit = maxDist + 1;
  if (maxDist < 0 || Math.abs(n - m) > maxDist) {
    return limit;
  }
  if (a === b) {
    return 0;
  }
  if (n === 0) {
    return m <= maxDist ? m : limit;
  }
  if (m === 0) {
    return n <= maxDist ? n : limit;
  }

  let prev2 = Array.from({ length: m + 1 }, () => limit);
  let prev1 = Array.from({ length: m + 1 }, () => limit);
  let curr = Array.from({ length: m + 1 }, () => limit);
  for (let j = 0; j <= Math.min(m, maxDist); j += 1) {
    prev1[j] = j;
  }

  for (let i = 1; i <= n; i += 1) {
    const start = Math.max(1, i - maxDist);
    const end = Math.min(m, i + maxDist);
    curr.fill(limit);
    if (i <= maxDist) {
      curr[0] = i;
    }
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);

    for (let j = start; j <= end; j += 1) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let best = Math.min(prev1[j] + 1, curr[j - 1] + 1, prev1[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        best = Math.min(best, prev2[j - 2] + 1);
      }
      curr[j] = best;
      if (best < rowMin) {
        rowMin = best;
      }
    }

    if (rowMin > maxDist) {
      return limit;
    }
    const tmp = prev2;
    prev2 = prev1;
    prev1 = curr;
    curr = tmp;
  }

  return prev1[m] <= maxDist ? prev1[m] : limit;
}

/**
 * Find the single closest authorised instance Memory Space for a mistyped
 * `memorySpace` slug or `arc://` ref, or `null` when none matches within strict
 * edit-distance bounds or when two spaces tie.
 */
export function closestAuthorisedMemorySpace(
  input: string,
  candidates: readonly MemorySpaceHintCandidate[],
): MemorySpaceHintCandidate | null {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_INPUT_LENGTH || candidates.length === 0) {
    return null;
  }
  const inputLower = trimmed.toLowerCase();
  const arcPrefix = ARC_SCHEME_PREFIX_RE.exec(inputLower)?.[1] ?? null;

  let bestDistance = Number.POSITIVE_INFINITY;
  let bestCandidate: MemorySpaceHintCandidate | null = null;
  let tied = false;

  const limit = Math.min(candidates.length, MAX_CANDIDATES);
  for (let i = 0; i < limit; i += 1) {
    const candidate = candidates[i];
    if (!candidate) {
      continue;
    }
    let dist: number | null = null;
    if (arcPrefix !== null) {
      const refLower = candidate.ref?.trim().toLowerCase();
      if (refLower?.startsWith(arcPrefix)) {
        const inputTail = inputLower.slice(arcPrefix.length);
        const refTail = refLower.slice(arcPrefix.length);
        const maxDist = maxDistanceFor(refTail.length);
        if (maxDist > 0) {
          const d = boundedEditDistance(inputTail, refTail, maxDist);
          if (d >= 1 && d <= maxDist) {
            dist = d;
          }
        }
      }
    } else {
      const slugLower = candidate.slug.trim().toLowerCase();
      if (slugLower) {
        const maxDist = maxDistanceFor(slugLower.length);
        if (maxDist > 0) {
          const d = boundedEditDistance(inputLower, slugLower, maxDist);
          if (d >= 1 && d <= maxDist) {
            dist = d;
          }
        }
      }
    }

    if (dist === null) {
      continue;
    }
    if (dist < bestDistance) {
      bestDistance = dist;
      bestCandidate = candidate;
      tied = false;
    } else if (dist === bestDistance && bestCandidate?.slug !== candidate.slug) {
      tied = true;
    }
  }

  return tied ? null : bestCandidate;
}

function resolveInstanceMemoryRow(input: string, allSpaces: readonly MemorySystemRow[]): MemorySystemRow | null {
  const bySlug = getMemorySystem(input);
  if (bySlug) {
    return bySlug;
  }
  const parsed = parseMemorySpaceRef(input);
  if (!parsed.ok || parsed.form !== "ref" || parsed.ref.scheme !== "arc" || parsed.ref.file) {
    return null;
  }
  const server = instanceRefServer();
  if (!server || parsed.ref.server.host !== server.host || parsed.ref.server.port !== server.port) {
    return null;
  }
  const wantedId = parsed.ref.spaceId;
  const isUuid = UUID_RE.test(wantedId);
  const wantedLower = wantedId.toLowerCase();
  return (
    allSpaces.find((row) => (isUuid ? row.memory_id.toLowerCase() === wantedLower : row.memory_id === wantedId)) ?? null
  );
}

function instanceSpaceRef(row: MemorySystemRow): string | undefined {
  const server = instanceRefServer();
  if (!server) {
    return undefined;
  }
  const formatted = formatMemorySpaceRef({ scheme: "arc", server, spaceId: row.memory_id });
  return formatted.ok ? formatted.value : undefined;
}

function readScopePolicies(context: WorkspaceCallerContext): ReadonlyMap<string, MemorySystemScopePolicy> | undefined {
  try {
    return resolveMemorySystemScopePolicies(resolveWorkspaceCallerProjectId(context) ?? undefined);
  } catch {
    return undefined;
  }
}

function accessForRow(
  row: MemorySystemRow,
  agentId: string | undefined,
  policies: ReadonlyMap<string, MemorySystemScopePolicy> | undefined,
  sandboxed: boolean | undefined,
) {
  return resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy: memorySystemScopePolicy(policies, row.memory_id),
    sandboxed,
  });
}

function notFoundMessage(
  input: string,
  requirement: WorkspaceAccessRequirement,
  authorised: readonly MemorySpaceHintCandidate[],
): string {
  const mode = requirement === "manage" ? "writable" : "readable";
  const match = closestAuthorisedMemorySpace(input, authorised);
  const hint = match ? ` Did you mean '${match.slug}'?` : "";
  return `No ${mode} Memory Space ${quoted(input)} you can reach.${hint} Call save_memory({}) to see the Memory Spaces you can write to.`;
}

export async function resolveMemorySpaceToolTarget(params: {
  memorySpace: unknown;
  workspaceId?: unknown;
  basePath?: unknown;
  temp?: unknown;
  context: WorkspaceCallerContext;
  requirement: WorkspaceAccessRequirement;
}): Promise<ResolvedMemorySpaceToolTarget> {
  const rawMemorySpace = cleanString(params.memorySpace);
  if (!rawMemorySpace) {
    return {
      ok: false,
      code: "invalid_params",
      message: "memorySpace must be a non-empty Memory Space slug (for example 'div-example-memory').",
    };
  }

  if (cleanString(params.workspaceId) || cleanString(params.basePath) || params.temp === true) {
    return {
      ok: false,
      code: "invalid_params",
      message: "memorySpace cannot be combined with workspaceId, basePath, or temp. Pass only memorySpace and path.",
    };
  }

  const agentId = callerAgentId(params.context);
  if (agentId && !agentHasLocalResourcePrincipal(agentId)) {
    return {
      ok: false,
      code: IMPORTED_AGENT_LOCAL_RESOURCE_DENIAL,
      message: `Agent '${agentId}' is an imported agent and cannot access local Memory Spaces on this instance.`,
    };
  }
  if (params.context.sandboxed === true || callerIsJailed(params.context)) {
    return {
      ok: false,
      code: "sandbox_forbidden",
      message:
        "Sandboxed agents cannot access Memory Space files directly; use suggestion_record or sandbox_memory_search.",
    };
  }

  // The instance's Spaces through the one registry, as save_memory lists them.
  const allSpaces = listInstanceMemorySpaces().map((space) => space.system);
  const policies = readScopePolicies(params.context);
  const row = resolveInstanceMemoryRow(rawMemorySpace, allSpaces);

  if (row) {
    const access = accessForRow(row, agentId, policies, params.context.sandboxed);
    const allowed = params.requirement === "manage" ? access.write : access.read || access.write;
    if (allowed) {
      try {
        const container = await resolveMemorySpaceContainerTarget(row);
        return {
          ok: true,
          workspaceId: container.workspaceId,
          ...(container.basePath ? { basePath: container.basePath } : {}),
          slug: row.slug,
        };
      } catch (error) {
        if (error instanceof MemoryWorkspaceTargetError) {
          return { ok: false, code: error.code, message: error.message };
        }
        return {
          ok: false,
          code: "memory_workspace_path_unsafe",
          message: `Memory Space "${row.slug}" has no safe guarded target. Ask the operator to inspect its registration.`,
        };
      }
    }
    if (params.requirement === "manage" && access.read) {
      return {
        ok: false,
        code: "memory_write_access_required",
        message: `Memory Space "${row.slug}" is read-only for this session and cannot be written or edited.`,
      };
    }
  }

  // Uniform refusal for both nonexistent and completely unauthorised Spaces
  // (zero existence oracle). Close-match hints only consider Spaces this caller
  // already holds `requirement` access to.
  const authorised: MemorySpaceHintCandidate[] = [];
  for (const candidate of allSpaces) {
    const access = accessForRow(candidate, agentId, policies, params.context.sandboxed);
    const allowed = params.requirement === "manage" ? access.write : access.read || access.write;
    if (!allowed) {
      continue;
    }
    authorised.push({
      slug: candidate.slug,
      ref: instanceSpaceRef(candidate),
    });
  }

  return {
    ok: false,
    code: "memory_space_not_found",
    message: notFoundMessage(rawMemorySpace, params.requirement, authorised),
  };
}
