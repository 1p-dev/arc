import { HARNESSES, type HarnessId } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { isSqliteBusyError } from "../../player-one-db/write-slot.js";
import { isAcpSessionKey, normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { getAgentHarnessOrUnavailable } from "../agent-harness/store.js";
import { resolveSessionAgentIds } from "../agent-scope.js";

const BUSY_RETRY_DELAYS_MS = [25, 75, 150] as const;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export type ReadOnlyHarnessInfo = {
  agentId: string;
  codingApp: string;
};

export type ReadOnlyHarnessArcCheck =
  | { allowed: true }
  | {
      allowed: false;
      code: "harness_read_only_unsupported";
      agentId: string;
      harness: HarnessId;
      codingApp: string;
      error: string;
    }
  | {
      allowed: false;
      code: "harness_settings_unreadable";
      agentId: string;
      error: string;
    };

export type ReadOnlyCheckRetryOptions = {
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

function readOnlyCodingAppLabel(ownHarness?: HarnessId): string {
  if (ownHarness && Boolean(HARNESSES[ownHarness].reach.readOnly)) {
    return HARNESSES[ownHarness].displayName;
  }
  const supported = (Object.keys(HARNESSES) as HarnessId[])
    .filter((id) => Boolean(HARNESSES[id].reach.readOnly))
    .map((id) => HARNESSES[id].displayName);
  return supported.join(", ") || HARNESSES.claude.displayName;
}

function readOnlyHarnessArcCheckOnce(agentIdRaw: string | undefined): {
  verdict: ReadOnlyHarnessArcCheck;
  busy?: true;
} {
  const agentId = agentIdRaw?.trim();
  if (!agentId) {
    return { verdict: { allowed: true } };
  }
  try {
    const row = getAgentHarnessOrUnavailable(agentId);
    if (!row) {
      return { verdict: { allowed: true } };
    }
    if ("unavailable" in row) {
      return {
        verdict: {
          allowed: false,
          code: "harness_settings_unreadable",
          agentId,
          error: `Could not read ${agentId}'s harness settings.`,
        },
      };
    }
    if (!row.readOnly) {
      return { verdict: { allowed: true } };
    }
    const codingApp = readOnlyCodingAppLabel(row.harness);
    return {
      verdict: {
        allowed: false,
        code: "harness_read_only_unsupported",
        agentId: row.agentId,
        harness: row.harness,
        codingApp,
        error: `${row.agentId} is set to change nothing (read-only), so it cannot run on Arc. Choose ${codingApp} instead, or change "What it may change" on ${row.agentId}'s page to "Its folder".`,
      },
    };
  } catch (error) {
    return {
      verdict: {
        allowed: false,
        code: "harness_settings_unreadable",
        agentId,
        error: `Could not read ${agentId}'s harness settings.`,
      },
      ...(isSqliteBusyError(error) ? { busy: true as const } : {}),
    };
  }
}

/**
 * Checks whether an agent may run natively on Arc under its stored harness
 * read-only setting. Ordinary agents and writable harness agents (`folder` or
 * `anything`) are allowed; read-only (`nothing`) harness agents, unavailable
 * legacy harness rows, and unreadable harness settings fail closed.
 */
export function readOnlyHarnessArcCheck(agentIdRaw: string | undefined): ReadOnlyHarnessArcCheck {
  return readOnlyHarnessArcCheckOnce(agentIdRaw).verdict;
}

/**
 * Async variant of {@link readOnlyHarnessArcCheck} that performs a short bounded
 * retry on transient SQLite busy/locked errors (beyond SQLite's 5s WAL busy
 * timeout) and then fails closed if still busy.
 */
export async function readOnlyHarnessArcCheckAsync(
  agentIdRaw: string | undefined,
  opts?: ReadOnlyCheckRetryOptions,
): Promise<ReadOnlyHarnessArcCheck> {
  const delays = opts?.retryDelaysMs ?? BUSY_RETRY_DELAYS_MS;
  const sleep = opts?.sleep ?? defaultSleep;
  let attempt = readOnlyHarnessArcCheckOnce(agentIdRaw);
  for (let i = 0; attempt.busy && i < delays.length; i += 1) {
    if (opts?.signal?.aborted) {
      break;
    }
    await sleep(delays[i]);
    if (opts?.signal?.aborted) {
      break;
    }
    attempt = readOnlyHarnessArcCheckOnce(agentIdRaw);
  }
  return attempt.verdict;
}

function cronJobCandidateAgentIds(params: {
  primaryAgentId: string;
  sessionTarget: string;
  sessionKey?: string;
  payloadKind: string;
}): string[] {
  const primaryAgentId = normalizeAgentId(params.primaryAgentId);
  const sessionTarget = params.sessionTarget.trim();
  const explicitTargetKey = sessionTarget.startsWith("session:") ? sessionTarget.slice(8).trim() : "";

  if (params.payloadKind === "sessionInput") {
    const targetSessionKey = params.sessionKey?.trim() || explicitTargetKey;
    if (isAcpSessionKey(targetSessionKey)) {
      return [];
    }
    const targetSessionAgentId = targetSessionKey ? parseAgentSessionKey(targetSessionKey)?.agentId : undefined;
    return [targetSessionAgentId ? normalizeAgentId(targetSessionAgentId) : primaryAgentId];
  }

  if (sessionTarget === "isolated") {
    return [primaryAgentId];
  }

  const targetSessionKey = explicitTargetKey || params.sessionKey?.trim() || "";
  const targetSessionAgentId = targetSessionKey ? parseAgentSessionKey(targetSessionKey)?.agentId : undefined;
  return targetSessionAgentId && normalizeAgentId(targetSessionAgentId) !== primaryAgentId
    ? [primaryAgentId, normalizeAgentId(targetSessionAgentId)]
    : [primaryAgentId];
}

/**
 * Shared check for scheduled tasks (`cron.add`, `cron.update`, `executeJobCore`):
 * - ACP `sessionInput` timers stay allowed (they run on the coding harness).
 * - Non-ACP `sessionInput` timers check the target session's agent (or primary agent).
 * - Isolated `agentTurn` jobs execute only `primaryAgentId`; their `sessionKey` is
 *   originating/posting metadata and is not executed.
 * - `main` and `session:<key>` jobs check both `primaryAgentId` and any distinct
 *   agent named by the target session key.
 */
export function readOnlyCronJobCheck(params: {
  primaryAgentId: string;
  sessionTarget: string;
  sessionKey?: string;
  payloadKind: string;
}): ReadOnlyHarnessArcCheck {
  for (const candidateId of cronJobCandidateAgentIds(params)) {
    const check = readOnlyHarnessArcCheck(candidateId);
    if (!check.allowed) {
      return check;
    }
  }
  return { allowed: true };
}

/** Async variant of {@link readOnlyCronJobCheck} with short bounded retry on transient SQLite busy. */
export async function readOnlyCronJobCheckAsync(
  params: {
    primaryAgentId: string;
    sessionTarget: string;
    sessionKey?: string;
    payloadKind: string;
  },
  opts?: ReadOnlyCheckRetryOptions,
): Promise<ReadOnlyHarnessArcCheck> {
  for (const candidateId of cronJobCandidateAgentIds(params)) {
    const check = await readOnlyHarnessArcCheckAsync(candidateId, opts);
    if (!check.allowed) {
      return check;
    }
  }
  return { allowed: true };
}

/**
 * Shared guard for native Arc execution runners (`runEmbeddedPiAgent`,
 * `runCliAgent`, `compactEmbeddedPiSessionDirect`, `compactEmbeddedPiSession`):
 * resolves the executing agent with `config` (matching `attempt.ts` and
 * `cli-runner.ts`), retries briefly on transient SQLite busy, and refuses any
 * read-only coding-harness agent (or unreadable settings) regardless of which
 * entry path reached the runner.
 */
export async function assertAgentMayRunOnArc(
  params: {
    agentId?: string;
    sessionKey?: string;
    config?: PlayerOneConfig;
  },
  opts?: ReadOnlyCheckRetryOptions,
): Promise<void> {
  const { sessionAgentId } = resolveSessionAgentIds({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    config: params.config,
  });
  const candidates = new Set<string>([sessionAgentId]);
  const explicitId = params.agentId?.trim();
  if (explicitId) {
    candidates.add(normalizeAgentId(explicitId));
  }
  const sessionKeyAgentId = params.sessionKey ? parseAgentSessionKey(params.sessionKey)?.agentId : undefined;
  if (sessionKeyAgentId) {
    candidates.add(normalizeAgentId(sessionKeyAgentId));
  }
  for (const candidateId of candidates) {
    const verdict = await readOnlyHarnessArcCheckAsync(candidateId, opts);
    if (!verdict.allowed) {
      throw new Error(verdict.error);
    }
  }
}
