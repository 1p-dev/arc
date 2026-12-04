/**
 * Operator-triggered pre-compaction pin check (T-1202-operator-compact-skips-pre-compaction-pins):
 *
 * When the operator requests compaction (`/compact` or the UI Compact button) on
 * a session that carries active `pre-compaction` pins, run one hidden, bounded
 * `pre-compaction-check` turn (capped at `PRE_COMPACTION_CHECK_TIMEOUT_MS`, 60 s
 * starting once the check acquires the session lane) so the session can carry out
 * its pinned pre-compaction saves and confirm them via
 * `oc_subagents(action="compact", confirmedPins=[...])` before compaction runs.
 *
 * Sessions without `pre-compaction` pins take the unchanged fast path with no
 * extra turn and no notice strip. Only sessions that truly cannot run an embedded
 * check turn (`acp`, `engram`, or no runnable prior turn) are skipped, and a
 * plain operator notice strip names the skip reason before compaction proceeds.
 *
 * Note: a gateway restart during the pre-compaction check window drops the
 * pending compaction, which is the same class as a restart mid-compaction today.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import { loadConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveStorePath } from "../../config/sessions/paths.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";
import { type Deadline, deadlineSignal, TimeoutError } from "../../infra/timeout.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readTriggeredPins, type SessionPin } from "../../sessions/session-pins.js";
import type { InputSystemEntry } from "../../sessions/system-entry.js";
import { formatPreCompactionPinsList } from "./pre-compaction-pins-format.js";

const log = createSubsystemLogger("agents/pre-compaction-check");

/** Maximum hidden pre-compaction check turns before compaction proceeds anyway. */
export const MAX_PRE_COMPACTION_CHECK_TURNS = 1;

/** Hard cap (ms) on the hidden pre-compaction check turn once it starts running. */
export const PRE_COMPACTION_CHECK_TIMEOUT_MS = 60_000;

/** Explicit `system-notice` `data.source` allowlisted as a notice strip in chat UI. */
export const PRE_COMPACTION_CHECK_NOTICE_SOURCE = "pre-compaction-check";

export type PreCompactionCheckSkipReason = "acp" | "engram" | "no_last_turn" | "last_turn_stale" | "last_turn_refused";

export type PreCompactionCheckInspection =
  | { state: "none" }
  | { state: "skipped"; pins: SessionPin[]; reason: "acp" | "engram" }
  | { state: "eligible"; pins: SessionPin[]; loadedTools: readonly string[] };

export type PreCompactionCheckOutcome =
  | { status: "confirmed"; confirmedPins: string[] }
  | { status: "escaped"; reason: "unconfirmed" | "timeout" | "aborted" | "failed"; confirmedPins: string[] };

function resolveConfig(cfg?: PlayerOneConfig): PlayerOneConfig | undefined {
  if (cfg) {
    return cfg;
  }
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}

function findSessionEntry(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string | undefined;
  aliasKeys?: readonly string[];
}): { canonicalKey: string; agentId: string; entry: SessionEntry } | undefined {
  const keys = [params.sessionKey, ...(params.aliasKeys ?? [])]
    .map((key) => key?.trim())
    .filter((key): key is string => Boolean(key));
  const seen = new Set<string>();
  const resolvedCfg = resolveConfig(params.cfg);
  const storeTemplate = resolvedCfg?.session?.store;
  for (const rawKey of keys) {
    const canonicalKey = rawKey.toLowerCase();
    if (seen.has(canonicalKey)) {
      continue;
    }
    seen.add(canonicalKey);
    const agentId = resolveAgentIdFromSessionKey(canonicalKey);
    let entry: SessionEntry | undefined;
    try {
      const storePath = resolveStorePath(storeTemplate, { agentId });
      entry = SessionStore.get(storePath, canonicalKey) ?? SessionStore.get(storePath, rawKey);
    } catch {
      entry = undefined;
    }
    if (entry) {
      return { canonicalKey, agentId, entry };
    }
  }
  return undefined;
}

/**
 * Inspect whether an operator-requested compaction has active `pre-compaction`
 * pins and whether this session can run the bounded pre-compaction check turn.
 *
 * Ordinary, hosted, `a2a`, and sandboxed sessions are all eligible whenever
 * they carry `pre-compaction` pins; only `acp` and `engram` sessions are
 * skipped by type. Any unexpected read error fails open to `{ state: "none" }`
 * so operator compaction is never blocked.
 */
export function inspectPreCompactionCheckForSession(params: {
  cfg?: PlayerOneConfig;
  sessionKey: string | undefined;
  aliasKeys?: readonly string[];
}): PreCompactionCheckInspection {
  try {
    const found = findSessionEntry(params);
    if (!found) {
      return { state: "none" };
    }
    const pins = readTriggeredPins(found.entry, "pre-compaction");
    if (pins.length === 0) {
      return { state: "none" };
    }
    if (isEngramAgentId(found.agentId)) {
      return { state: "skipped", pins, reason: "engram" };
    }
    if (isAcpSessionKey(found.canonicalKey) || Boolean(found.entry.acp)) {
      return { state: "skipped", pins, reason: "acp" };
    }
    return {
      state: "eligible",
      pins,
      loadedTools: found.entry.loadedTools ?? [],
    };
  } catch (error) {
    log.warn("failed to inspect pre-compaction pins; proceeding without pre-compaction check", {
      evt: "pre-compaction-check-inspect-failed",
      session: params.sessionKey?.trim().toLowerCase(),
      error: error instanceof Error ? error.message : String(error),
    });
    return { state: "none" };
  }
}

/** Plain operator-facing notice strip text shown in chat when `/compact` or Compact runs on pinned sessions. */
export function formatPreCompactionNoticeText(
  params:
    | { event: "started"; pinCount: number; waitingForRunningTurn?: boolean }
    | { event: "skipped"; reason: PreCompactionCheckSkipReason; pinCount: number },
): string {
  if (params.event === "started") {
    return params.waitingForRunningTurn
      ? "Waiting for the current turn to finish, then running pre-compaction pinned saves (up to 1 minute) before compacting."
      : "Running pre-compaction pinned saves first (up to 1 minute), then compacting.";
  }
  switch (params.reason) {
    case "acp":
      return "Compacting now, without the pinned saves first: this is a coding-harness chat.";
    case "engram":
      return "Compacting now, without the pinned saves first: this is a memory (Engram) chat.";
    case "no_last_turn":
      return "Compacting now, without the pinned saves first: this chat has had no turn since it was last reset or restarted.";
    case "last_turn_stale":
      return "Compacting now, without the pinned saves first: this chat's last recorded turn belongs to an earlier transcript.";
    case "last_turn_refused":
      return "Compacting now, without the pinned saves first: this chat's workspace or transcript changed since its last turn.";
  }
}

/** Hidden `pre-compaction-check` prompt shown to the session before operator-initiated compaction. */
export function formatPreCompactionCheckPrompt(params: {
  pins: readonly SessionPin[];
  loadedTools?: readonly string[];
}): string {
  const requiredIds = params.pins.map((pin) => pin.id);
  const subagentsLoaded = (params.loadedTools ?? []).includes("oc_subagents");
  const lines = [
    "[Pre-compaction check] The operator requested compaction of this conversation. Before compaction runs, carry out your pre-compaction pinned saves now:",
    formatPreCompactionPinsList(params.pins),
    "",
    subagentsLoaded
      ? `Once those saves are complete, confirm by calling oc_subagents(action="compact", confirmedPins=${JSON.stringify(requiredIds)}).`
      : `If oc_subagents is not loaded yet, load it first with tools_load({ tools: ["oc_subagents"] }). Once those saves are complete, confirm by calling oc_subagents(action="compact", confirmedPins=${JSON.stringify(requiredIds)}).`,
    "Do not write a reply to the operator in this hidden check turn; compaction runs automatically once you finish (or when the 60-second window ends).",
  ];
  return lines.join("\n");
}

function normalizeConfirmedPins(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Run at most one hidden, timeout-bounded `pre-compaction-check` turn before
 * operator-requested compaction. Never throws: timeout, abort, unconfirmed
 * completion, or failure all escape cleanly so operator compaction still runs.
 *
 * When `deferTimeoutUntilStarted` is true, the `timeoutMs` cap starts when
 * `runCheckTurn` calls `onTurnStarted()` (after acquiring the session lane),
 * rather than while queued behind an in-progress turn.
 */
export async function runPreCompactionCheck(params: {
  sessionKey: string;
  episodeId: string;
  pins: readonly SessionPin[];
  loadedTools?: readonly string[];
  timeoutMs?: number;
  deferTimeoutUntilStarted?: boolean;
  abortSignal?: AbortSignal;
  runCheckTurn: (input: {
    inputSystemEntry: InputSystemEntry & { type: "pre-compaction-check" };
    abortSignal: AbortSignal;
    timeoutMs: number;
    onTurnStarted: () => void;
    onConfirmed: (confirmedPins: readonly string[]) => void;
  }) => Promise<void>;
}): Promise<PreCompactionCheckOutcome> {
  if (params.pins.length === 0) {
    return { status: "confirmed", confirmedPins: [] };
  }
  if (params.abortSignal?.aborted) {
    return { status: "escaped", reason: "aborted", confirmedPins: [] };
  }

  const timeoutMs =
    typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? Math.floor(params.timeoutMs)
      : PRE_COMPACTION_CHECK_TIMEOUT_MS;
  const controller = new AbortController();
  let deadline: Deadline | undefined;
  let parentAborted = false;
  let confirmed = false;
  let confirmedPins: string[] = [];
  let settled = false;
  let resolveAborted: ((value: { kind: "aborted"; reason: unknown }) => void) | undefined;

  const abortedPromise = new Promise<{ kind: "aborted"; reason: unknown }>((resolve) => {
    resolveAborted = resolve;
  });

  const signalAbort = (reason: unknown) => {
    if (!controller.signal.aborted) {
      controller.abort(reason);
    }
    resolveAborted?.({ kind: "aborted", reason });
  };

  const armDeadline = () => {
    if (deadline !== undefined || settled || controller.signal.aborted) {
      return;
    }
    const created = deadlineSignal({ timeoutMs, label: "pre-compaction-check" });
    deadline = created;
    created.signal.addEventListener(
      "abort",
      () => {
        signalAbort(created.signal.reason);
      },
      { once: true },
    );
  };

  const onParentAbort = () => {
    parentAborted = true;
    signalAbort(params.abortSignal?.reason);
  };
  if (params.abortSignal) {
    params.abortSignal.addEventListener("abort", onParentAbort, { once: true });
  }

  if (!params.deferTimeoutUntilStarted) {
    armDeadline();
  }

  const inputSystemEntry: InputSystemEntry & { type: "pre-compaction-check" } = {
    type: "pre-compaction-check",
    text: formatPreCompactionCheckPrompt({
      pins: params.pins,
      loadedTools: params.loadedTools,
    }),
    idempotencyKey: `pre-compaction-check:${params.episodeId}`,
  };

  const turnPromise = (async (): Promise<{ kind: "done" } | { kind: "failed"; error: unknown }> => {
    try {
      await params.runCheckTurn({
        inputSystemEntry,
        abortSignal: controller.signal,
        timeoutMs,
        onTurnStarted: armDeadline,
        onConfirmed: (ids) => {
          confirmed = true;
          confirmedPins = normalizeConfirmedPins(ids);
        },
      });
      return { kind: "done" };
    } catch (error) {
      return { kind: "failed", error };
    }
  })();

  // Prevent unhandled rejection if the deadline wins the race while the turn settles later.
  void turnPromise.catch(() => undefined);

  try {
    const raced = await Promise.race([turnPromise, abortedPromise]);
    if (confirmed) {
      return { status: "confirmed", confirmedPins };
    }
    if ((raced.kind === "aborted" && TimeoutError.is(raced.reason)) || TimeoutError.is(deadline?.signal.reason)) {
      log.warn("pre-compaction check timed out; proceeding with compaction", {
        evt: "pre-compaction-check-escaped",
        reason: "timeout",
        session: params.sessionKey,
        episodeId: params.episodeId,
        timeoutMs,
        pins: params.pins.length,
      });
      return { status: "escaped", reason: "timeout", confirmedPins };
    }
    if (parentAborted || raced.kind === "aborted") {
      log.warn("pre-compaction check aborted; proceeding with compaction", {
        evt: "pre-compaction-check-escaped",
        reason: "aborted",
        session: params.sessionKey,
        episodeId: params.episodeId,
        pins: params.pins.length,
      });
      return { status: "escaped", reason: "aborted", confirmedPins };
    }
    if (raced.kind === "failed") {
      log.warn("pre-compaction check failed; proceeding with compaction", {
        evt: "pre-compaction-check-escaped",
        reason: "failed",
        session: params.sessionKey,
        episodeId: params.episodeId,
        pins: params.pins.length,
        error: raced.error instanceof Error ? raced.error.message : String(raced.error),
      });
      return { status: "escaped", reason: "failed", confirmedPins };
    }
    log.warn("pre-compaction check finished without confirming pins; proceeding with compaction", {
      evt: "pre-compaction-check-escaped",
      reason: "unconfirmed",
      session: params.sessionKey,
      episodeId: params.episodeId,
      pins: params.pins.length,
    });
    return { status: "escaped", reason: "unconfirmed", confirmedPins };
  } finally {
    settled = true;
    deadline?.clear();
    if (params.abortSignal) {
      params.abortSignal.removeEventListener("abort", onParentAbort);
    }
  }
}
