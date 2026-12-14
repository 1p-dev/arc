/**
 * R2 repo-memory nudge for Arc-native worker sessions executing shell commands
 * (`T-1213-r2-nudge-for-arc-native-exec-workers`).
 *
 * Reuses `acp/harness-nudge/` (`repo-signals.ts`, `HarnessNudgeObserver`, `R2_RULE`,
 * `formatR2NudgeText`, `createCachedConnectedReposReader`, `HARNESS_NUDGE_SOURCE`) and
 * delivers the exact approved R2 reminder as a steered `system-notice` through
 * `steerSystemEntryIntoActiveRun`, so it lands in the active turn right before the next
 * model call without cutting any parallel tool calls.
 *
 * Scoped strictly to agent-started worker sessions (subagent/a2a and teammate starts),
 * never operator chats, sandboxed runs, public agents, or sessions without reachable
 * `context_search`. Fast-paths to zero I/O whenever an `exec` command cannot touch a
 * known clone root, keeps connected-repo reads cached (60 s TTL) and async lookups
 * bounded (`EXEC_REPO_NUDGE_TIMEOUT_MS`), and catches every error so a hook failure or
 * timeout never breaks or alters the `exec` tool result.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { resolveA2aOpenTurn } from "../a2a/open/turn.js";
import { HARNESS_NUDGE_SOURCE } from "../acp/harness-nudge/deliver.js";
import { createCachedConnectedReposReader } from "../acp/harness-nudge/engine.js";
import { HarnessNudgeObserver } from "../acp/harness-nudge/observer.js";
import {
  extractTouchedReposFromCommand,
  normalizeSearchedRepo,
  repoMatchesSearched,
  type NormalizedRepo,
  type TouchedRepo,
} from "../acp/harness-nudge/repo-signals.js";
import {
  formatR2NudgeText,
  freshLedger,
  nextUnsearchedRepo,
  R2_RULE,
  type HarnessNudgeLedger,
} from "../acp/harness-nudge/rules.js";
import type { HarnessDefinition } from "../canon/harnesses/index.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { repositoryName } from "../memory-providers/repository-facts.js";
import { listConnectedMemorySpaces } from "../memory-space-registry/registry.js";
import { readSessionSearchedRepos } from "../search/searched-repos-record.runtime.js";
import {
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isSubagentSessionKey,
  normalizeSessionKey,
} from "../sessions/session-key-utils.js";
import { isTeamExcludedSessionKey } from "../sessions/session-lineage.js";
import { normalizeSystemEntryMeta } from "../sessions/system-entry.js";
import { resolveAgentProfileId } from "./agent-profiles/resolve.js";
import type { AgentProfileId } from "./agent-profiles/table.js";
import {
  getNativeExecRepoSession,
  setNativeExecRepoSession,
  type NativeExecRepoSessionHandle,
} from "./exec-repo-nudge-state.js";
import type { ToolExecutedHookEvent } from "./pi-tool-definition-adapter.js";
import { steerSystemEntryIntoActiveRun } from "./steering.js";
import { normalizeToolName } from "./tool-policy.js";
import { isMarkedToolRefusal } from "./tools/tool-refusal.js";

const log = createSubsystemLogger("harness-nudge");

/** Hard cap on how long an async lookup in the post-exec hook may delay returning the tool result. */
export const EXEC_REPO_NUDGE_TIMEOUT_MS = 250;

const NATIVE_COMPACTION_CALL_TITLE = "__arc_native_compaction__";

/**
 * Minimal HarnessDefinition slice for `HarnessNudgeObserver` so it observes Arc-native
 * `context_search` calls and compaction boundaries with zero per-harness branches.
 */
const ARC_NATIVE_OBSERVER_DEFINITION = {
  acp: {
    command: "arc-native",
    process: "per-session",
    memorySearchCall: {
      title: "context_search",
      seen: "arc-native",
    },
    capabilities: {
      compaction: {
        onDemand: true,
        call: { title: NATIVE_COMPACTION_CALL_TITLE },
      },
    },
  },
} satisfies Pick<HarnessDefinition, "acp">;

const defaultReadConnectedRepos = createCachedConnectedReposReader(() =>
  listConnectedMemorySpaces()
    .filter((space) => space.kind === "repository")
    .map((space) => repositoryName(space.repository)),
);

export type { ToolExecutedHookEvent };

/**
 * Whether `context_search` is reachable in a run's tool universe (loaded directly or
 * loadable via `tools_load`). Shared by `attempt.ts` and unit tests.
 */
export function isContextSearchReachable(
  allowedToolNames: ReadonlySet<string>,
  loadableToolNames: ReadonlySet<string>,
): boolean {
  return (
    allowedToolNames.has("context_search") ||
    (allowedToolNames.has("tools_load") && loadableToolNames.has("context_search"))
  );
}

export type NativeExecRepoNudgeEligibilityParams = {
  sessionKey: string | undefined;
  spawnedBy?: string;
  sandboxed: boolean;
  agentProfile?: AgentProfileId;
  isOpenPublicSession?: boolean;
  contextSearchReachable: boolean;
  engramPromptBuild?: boolean;
};

/**
 * Pure scope gate: only non-sandboxed, non-public, agent-started Arc-native worker
 * sessions (subagent/a2a and teammate starts) with reachable `context_search`.
 */
export function isEligibleForNativeExecRepoNudge(params: NativeExecRepoNudgeEligibilityParams): boolean {
  const sessionKey = params.sessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  if (params.engramPromptBuild || params.sandboxed || !params.contextSearchReachable) {
    return false;
  }
  if (params.agentProfile === "public" || params.isOpenPublicSession) {
    return false;
  }
  if (isAcpSessionKey(sessionKey) || isA2aSessionKeyShape(sessionKey) || isTeamExcludedSessionKey(sessionKey)) {
    return false;
  }
  return isSubagentSessionKey(sessionKey) || Boolean(params.spawnedBy?.trim());
}

type NativeExecRepoSessionState = NativeExecRepoSessionHandle & {
  observer: HarnessNudgeObserver;
  ledger: HarnessNudgeLedger;
  /** Latest compaction entry marker seen on the session branch, or "none". */
  compactionKey?: string;
  /** True when `onCompacted` already bumped generation in memory ahead of the next turn's branch check. */
  compactedInMemory: boolean;
};

function createSessionState(): NativeExecRepoSessionState {
  const state: NativeExecRepoSessionState = {
    observer: new HarnessNudgeObserver(ARC_NATIVE_OBSERVER_DEFINITION),
    ledger: freshLedger(),
    compactionKey: undefined,
    compactedInMemory: false,
    onCompacted: () => {
      state.observer.heard({
        sessionUpdate: "tool_call",
        title: NATIVE_COMPACTION_CALL_TITLE,
      });
      state.compactedInMemory = true;
    },
  };
  return state;
}

type BranchGenerationSlice = {
  hasPriorCompaction: boolean;
  compactionKey: string;
  entries: readonly unknown[];
};

function sliceCurrentGeneration(branchEntries: readonly unknown[]): BranchGenerationSlice {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i] as { type?: unknown; id?: unknown } | undefined;
    if (entry?.type === "compaction") {
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `idx:${i}`;
      return {
        hasPriorCompaction: true,
        compactionKey: `compaction:${id}`,
        entries: branchEntries.slice(i + 1),
      };
    }
  }
  return {
    hasPriorCompaction: false,
    compactionKey: "none",
    entries: branchEntries,
  };
}

function replayBranchGeneration(state: NativeExecRepoSessionState, slice: BranchGenerationSlice): void {
  const nudged: NormalizedRepo[] = [];
  for (const rawEntry of slice.entries) {
    const entry = rawEntry as { type?: unknown; message?: unknown } | undefined;
    if (entry?.type !== "message" || !entry.message || typeof entry.message !== "object") {
      continue;
    }
    const message = entry.message as Record<string, unknown>;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const typed = block as { type?: unknown; name?: unknown; id?: unknown; arguments?: unknown };
        if (typed.type !== "toolCall" || typeof typed.name !== "string") {
          continue;
        }
        if (normalizeToolName(typed.name) === "context_search") {
          state.observer.heard({
            sessionUpdate: "tool_call",
            toolCallId: typeof typed.id === "string" ? typed.id : undefined,
            title: "context_search",
            kind: "other",
            rawInput: typed.arguments,
          });
        }
      }
      continue;
    }
    const meta = normalizeSystemEntryMeta(message.playerOneSystem);
    if (
      meta?.type === "system-notice" &&
      meta.data?.source === HARNESS_NUDGE_SOURCE &&
      meta.data?.rule === "R2" &&
      typeof meta.data?.repo === "string"
    ) {
      const normalized = normalizeSearchedRepo(meta.data.repo);
      if (normalized) {
        nudged.push(normalized);
      }
    }
  }
  if (nudged.length > 0) {
    const generation = state.observer.view.generation;
    const prev = state.ledger.r2Generation === generation ? (state.ledger.r2NudgedRepos ?? []) : [];
    const merged: NormalizedRepo[] = [...prev];
    for (const repo of nudged) {
      if (!repoMatchesSearched(repo, merged)) {
        merged.push(repo);
      }
    }
    state.ledger = {
      ...state.ledger,
      r2Generation: generation,
      r2NudgedRepos: merged,
    };
  }
}

function hydrateSessionState(
  sessionKey: string,
  getBranchEntries?: () => readonly unknown[] | undefined,
): NativeExecRepoSessionState {
  const existing = getNativeExecRepoSession(sessionKey) as NativeExecRepoSessionState | undefined;
  let branchEntries: readonly unknown[] | undefined;
  try {
    branchEntries = getBranchEntries?.();
  } catch {
    branchEntries = undefined;
  }

  if (!existing) {
    const state = createSessionState();
    if (branchEntries && branchEntries.length > 0) {
      const slice = sliceCurrentGeneration(branchEntries);
      if (slice.hasPriorCompaction) {
        state.observer.heard({
          sessionUpdate: "tool_call",
          title: NATIVE_COMPACTION_CALL_TITLE,
        });
      }
      replayBranchGeneration(state, slice);
      state.compactionKey = slice.compactionKey;
    } else if (branchEntries) {
      state.compactionKey = "none";
    }
    setNativeExecRepoSession(sessionKey, state);
    return state;
  }

  // New turn resets per-job R2 ceiling while keeping generation-scoped nudged repos.
  existing.ledger = freshLedger(existing.ledger);

  if (branchEntries) {
    const slice = sliceCurrentGeneration(branchEntries);
    if (existing.compactedInMemory) {
      existing.compactionKey = slice.compactionKey;
      existing.compactedInMemory = false;
    } else if (existing.compactionKey !== undefined && existing.compactionKey !== slice.compactionKey) {
      existing.onCompacted();
      existing.compactedInMemory = false;
      existing.compactionKey = slice.compactionKey;
      replayBranchGeneration(existing, slice);
    } else if (existing.compactionKey === undefined) {
      if (slice.hasPriorCompaction && existing.observer.view.generation === 0) {
        existing.observer.heard({
          sessionUpdate: "tool_call",
          title: NATIVE_COMPACTION_CALL_TITLE,
        });
      }
      replayBranchGeneration(existing, slice);
      existing.compactionKey = slice.compactionKey;
    }
  }
  return existing;
}

function isExecSkippedResult(result: AgentToolResult<unknown>): boolean {
  const details = result.details;
  if (isMarkedToolRefusal(details)) {
    return true;
  }
  if (details && typeof details === "object" && !Array.isArray(details)) {
    const status = (details as { status?: unknown }).status;
    if (status === "approval-pending" || status === "approval-unavailable") {
      return true;
    }
  }
  return false;
}

function extractExecArgs(params: unknown): { command: string; workdir?: string } | null {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return null;
  }
  const record = params as Record<string, unknown>;
  const command = typeof record.command === "string" ? record.command : "";
  if (!command.trim()) {
    return null;
  }
  const workdir = typeof record.workdir === "string" && record.workdir.trim() ? record.workdir : undefined;
  return workdir ? { command, workdir } : { command };
}

async function runWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false as const, value })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function rollbackNudgedRepo(state: NativeExecRepoSessionState, generation: number, target: TouchedRepo): void {
  if (state.ledger.r2Generation !== generation || !state.ledger.r2NudgedRepos?.length) {
    return;
  }
  const targetKey = target.full ?? target.bare;
  const remaining = state.ledger.r2NudgedRepos.filter((entry) => (entry.full ?? entry.bare) !== targetKey);
  state.ledger = {
    ...state.ledger,
    r2Sent: Math.max(0, state.ledger.r2Sent - 1),
    r2NudgedRepos: remaining.length > 0 ? remaining : undefined,
  };
}

export type NativeExecRepoNudgeDeps = {
  readSearchedRepos?: () => readonly string[];
  readConnectedRepos?: () => readonly string[] | Promise<readonly string[]>;
  steer?: typeof steerSystemEntryIntoActiveRun;
  resolveProfile?: (agentId: string) => AgentProfileId;
  resolveOpenTurn?: (sessionKey: string) => unknown;
  timeoutMs?: number;
};

export type NativeExecRepoNudgeHookParams = {
  agentId: string;
  sessionKey: string | undefined;
  sessionId: string | undefined;
  spawnedBy?: string;
  sandboxed: boolean;
  /** Optional override (primarily for tests); otherwise resolved via `resolveAgentProfileId`. */
  agentProfile?: AgentProfileId;
  /** Optional override (primarily for tests); otherwise resolved via `resolveA2aOpenTurn`. */
  isOpenPublicSession?: boolean;
  contextSearchReachable: boolean;
  engramPromptBuild?: boolean;
  getBranchEntries?: () => readonly unknown[] | undefined;
  deps?: NativeExecRepoNudgeDeps;
};

export type NativeExecRepoNudgeHook = {
  onToolExecuted: (event: ToolExecutedHookEvent) => Promise<void>;
};

/**
 * Builds the post-tool hook for an Arc-native embedded run, or returns `undefined`
 * (zero overhead on every tool call) when the session is out of scope.
 */
export function createNativeExecRepoNudgeHook(
  params: NativeExecRepoNudgeHookParams,
): NativeExecRepoNudgeHook | undefined {
  const sessionKey = params.sessionKey?.trim();
  const sessionId = params.sessionId?.trim();
  if (!sessionKey || !sessionId) {
    return undefined;
  }
  // Cheap structural/scope check first so operator chats pay zero DB lookups.
  if (
    !isEligibleForNativeExecRepoNudge({
      sessionKey,
      spawnedBy: params.spawnedBy,
      sandboxed: params.sandboxed,
      agentProfile: params.agentProfile,
      isOpenPublicSession: params.isOpenPublicSession,
      contextSearchReachable: params.contextSearchReachable,
      engramPromptBuild: params.engramPromptBuild,
    })
  ) {
    return undefined;
  }

  let agentProfile = params.agentProfile;
  if (agentProfile === undefined) {
    try {
      agentProfile = (params.deps?.resolveProfile ?? resolveAgentProfileId)(params.agentId);
    } catch {
      // Fail closed: if profile resolution fails, skip nudging rather than risking a public agent.
      return undefined;
    }
  }
  let isOpenPublicSession = params.isOpenPublicSession;
  if (isOpenPublicSession === undefined) {
    try {
      isOpenPublicSession = Boolean((params.deps?.resolveOpenTurn ?? resolveA2aOpenTurn)(sessionKey));
    } catch {
      return undefined;
    }
  }
  if (
    !isEligibleForNativeExecRepoNudge({
      sessionKey,
      spawnedBy: params.spawnedBy,
      sandboxed: params.sandboxed,
      agentProfile,
      isOpenPublicSession,
      contextSearchReachable: params.contextSearchReachable,
      engramPromptBuild: params.engramPromptBuild,
    })
  ) {
    return undefined;
  }

  const canonicalKey = normalizeSessionKey(sessionKey);
  const state = hydrateSessionState(canonicalKey, params.getBranchEntries);
  const readSearchedRepos = params.deps?.readSearchedRepos ?? (() => readSessionSearchedRepos(canonicalKey));
  const readConnectedRepos = params.deps?.readConnectedRepos ?? defaultReadConnectedRepos;
  const steer = params.deps?.steer ?? steerSystemEntryIntoActiveRun;
  const timeoutMs = params.deps?.timeoutMs ?? EXEC_REPO_NUDGE_TIMEOUT_MS;

  const evaluateExec = async (event: ToolExecutedHookEvent): Promise<void> => {
    if (isExecSkippedResult(event.result)) {
      return;
    }
    const args = extractExecArgs(event.params);
    if (!args) {
      return;
    }
    // Pure, zero-I/O fast path: return before any observer mutation or store/registry read
    // when the command cannot touch a known clone root or code-read repo signal.
    const touched = extractTouchedReposFromCommand(
      args.command,
      args.workdir ? { initialCwd: args.workdir } : undefined,
    );
    if (touched.length === 0) {
      return;
    }
    state.observer.heard({
      sessionUpdate: "tool_call",
      toolCallId: event.toolCallId,
      title: args.command,
      kind: "execute",
      rawInput: args.workdir ? { command: args.command, workdir: args.workdir } : { command: args.command },
    });

    let currentView = state.observer.view;
    if (!R2_RULE.due(currentView, state.ledger, ARC_NATIVE_OBSERVER_DEFINITION)) {
      return;
    }

    let readStoreForSearch = false;
    if (currentView.generation === 0 || currentView.searchedInGeneration) {
      readStoreForSearch = true;
      try {
        const stored = readSearchedRepos();
        if (stored.length > 0) {
          state.observer.absorbSearchedRepos(stored);
          currentView = state.observer.view;
        }
      } catch (error) {
        log.warn(
          `evt=harness-nudge-searched-repos-read-failed session=${canonicalKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    }

    if (!R2_RULE.due(currentView, state.ledger, ARC_NATIVE_OBSERVER_DEFINITION)) {
      return;
    }

    if (state.observer.hasRawBareUnsearchedRepos()) {
      try {
        const raced = await runWithTimeout(
          Promise.resolve().then(() => readConnectedRepos()),
          timeoutMs,
        );
        if (raced.timedOut) {
          log.warn(`evt=harness-nudge-connected-repos-timeout session=${canonicalKey} timeoutMs=${timeoutMs}`);
        } else if (raced.value.length > 0) {
          state.observer.absorbKnownRepos(raced.value);
          currentView = state.observer.view;
        }
      } catch (error) {
        log.warn(
          `evt=harness-nudge-connected-repos-read-failed session=${canonicalKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }

      // Identity-only fallback for a bare post-compaction path when connected repos did not resolve it.
      if (
        R2_RULE.due(currentView, state.ledger, ARC_NATIVE_OBSERVER_DEFINITION) &&
        !readStoreForSearch &&
        state.observer.hasUnresolvedBareUnsearchedRepos()
      ) {
        try {
          const stored = readSearchedRepos();
          if (stored.length > 0) {
            state.observer.absorbKnownRepos(stored);
            currentView = state.observer.view;
          }
        } catch (error) {
          log.warn(
            `evt=harness-nudge-searched-repos-read-failed session=${canonicalKey} error=${error instanceof Error ? error.name : "unknown"}`,
          );
        }
      }
    }

    if (!R2_RULE.due(currentView, state.ledger, ARC_NATIVE_OBSERVER_DEFINITION)) {
      return;
    }

    const target = nextUnsearchedRepo(currentView, state.ledger);
    if (!target) {
      return;
    }
    const generation = currentView.generation;
    const text = formatR2NudgeText(target.display);
    const idempotencyKey = `r2-exec-nudge:${canonicalKey}:${generation}:${target.full ?? target.bare}`;
    let pushed = false;
    try {
      pushed = steer(
        sessionId,
        {
          type: "system-notice",
          text,
          severity: "info",
          idempotencyKey,
          data: {
            source: HARNESS_NUDGE_SOURCE,
            rule: "R2",
            repo: target.display,
          },
        },
        {
          sessionKey: canonicalKey,
          onLost: () => {
            rollbackNudgedRepo(state, generation, target);
          },
        },
      );
    } catch (error) {
      log.warn(
        `evt=harness-nudge-failed rule=R2 session=${canonicalKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
      return;
    }
    log.info(
      `evt=harness-nudge rule=R2 session=${canonicalKey} harness=arc-native delivered=${pushed ? "injected" : "no-turn"} repo=${target.display}`,
    );
    if (pushed) {
      state.ledger = R2_RULE.sent(currentView, state.ledger);
    }
  };

  return {
    onToolExecuted: async (event: ToolExecutedHookEvent): Promise<void> => {
      try {
        if (event.toolName === "context_search") {
          if (event.isError || isMarkedToolRefusal(event.result.details)) {
            return;
          }
          state.observer.heard({
            sessionUpdate: "tool_call",
            toolCallId: event.toolCallId,
            title: "context_search",
            kind: "other",
            rawInput: event.params,
          });
          return;
        }
        if (event.toolName !== "exec") {
          return;
        }
        await evaluateExec(event);
      } catch (error) {
        log.warn(
          `evt=harness-nudge-failed rule=R2 session=${canonicalKey} error=${error instanceof Error ? error.name : "unknown"}`,
        );
      }
    },
  };
}
