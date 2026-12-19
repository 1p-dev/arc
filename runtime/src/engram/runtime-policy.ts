import { ENGRAM_AGENT_ID } from "../projects/types.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import type { SystemEntryType } from "../sessions/system-entry.js";

/**
 * Runtime-owned security ceiling for the reserved Engram agent. This is
 * intentionally independent of plugin prompt and tool-policy hooks: a hook
 * failure must never widen the runtime surface.
 */
export const ENGRAM_NATIVE_TOOL_NAMES = [
  "fold_search",
  "workspace_inspect",
  "workspace_list_files",
  "workspace_search",
  "workspace_read_file",
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_move_file",
  "workspace_delete_file",
  "workspace_create_directory",
  "workspace_delete_directory",
  "memory_system_sleep_checkpoint",
  "memory_system_sleep_complete",
] as const;

export const ENGRAM_COMPLETION_TOOL_NAME = "memory_system_sleep_complete";
export const ENGRAM_BASE_PROMPT_UNAVAILABLE_ERROR = "engram_base_prompt_unavailable";
export const ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR = "engram_embedded_runtime_required";
export const ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR = "engram_tool_surface_unavailable";
export const ENGRAM_COMPLETION_ONLY_SYSTEM_PROMPT =
  "Engram cannot start because its canonical base prompt was not supplied. Do not read or modify files. Call memory_system_sleep_complete now with the top-level error field set exactly to engram_base_prompt_unavailable.";

/**
 * Trusted callbacks whose fixed contract expects the ordinary agent to resume
 * work. This restores only the session's normal role-scoped surface; it grants
 * no tools or authority beyond that surface. New turn-starting system-entry
 * types are tool-free unless they are deliberately classified here.
 *
 * `gateway-restart` retains its earlier all-agent recovery exception below.
 */
const ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES = new Set<SystemEntryType>([
  // The session's lead or the operator's chat released it from the restart-loop
  // pause (`gateway/restart-release.ts`): the turn exists to carry on the work
  // the pause held, which a tool-free turn could only narrate.
  "gateway-restart-released",
  "audio-transcript-ready",
  "timer-callback",
  // A lock came to this chat, timed out, was broken or the wait ran out
  // (`locks/notice.ts`): the turn exists to carry on, stop or claim again.
  "lock",
  // A run this chat started reported back (`run-notice/notice.ts`): the turn
  // exists to carry on with the work that waited for it.
  "run-result",
  // A restart ended a harness's background work (`gateway/harness-work-lost.ts`):
  // the turn exists to check on it and start it again.
  "harness-work-lost",
  // Open waits nothing will wake (`gateway/open-wait-check.ts`): the turn exists
  // to name what the session waits on or close the task, or, for a manager, to
  // nudge the session below.
  "open-wait",
  // A worker session crossed its job-count or size threshold
  // (`gateway/worker-overload-check.ts`): its lead keeps ordinary tools to act.
  "worker-overload",
  // A named wait's subject ended or arrived (`gateway/wait-wakes.ts`,
  // `gateway/journal-wait-wake.ts`): the turn exists to carry on with the work
  // that waited for it.
  "wait-ended",
  "browser-handback",
  "browser-control-request",
  "connection-status",
  "connection-setup",
  "job-completion",
  "job-cancelled",
  // A backup or import started by this chat completed, failed, needed
  // attention or was discarded (`backup/job-notice.ts`): the turn exists so
  // the agent can report the outcome and carry on with the next step.
  "backup-job",
  // A Memory Space's copy to another provider ended or was cut off
  // (`memory-providers/copy-report.ts`): the turn reports it and offers to
  // pick it up or to use the new space in more projects, which needs tools.
  "memory-copy",
  "exec-event",
  // An approved command finished and the chat that asked for it resumes. The
  // only exec-approval entry that STARTS a turn is that followup -- the
  // `requested` and `resolved` entries are transcript appends -- and it exists
  // so the agent can carry on the work the approval gate interrupted. Tool-free
  // it could only narrate: on tenant-1a2b3c4e (0.3.193, 21:52:36.807Z) a scheduled
  // cron run parked on an approval, was granted allow-once, and its resumed
  // turn arrived with all twelve of its role tools stripped, so the second half
  // of its task was never attempted and a chat with nobody to type into it had
  // no other way back. The followup's own "Do not run it again" is the guard
  // rail for the command already run; the approval gate is the enforcement for
  // any retry.
  "exec-approval",
  // The operator approved or denied a Vault access request. The turn exists so
  // the agent can retry the operation the missing grant blocked, so a tool-free
  // turn would be an agent that can only acknowledge the grant it just got.
  "vault-approval",
  // Hidden pre-turn ahead of an operator-requested compaction: the turn exists
  // to run pre-compaction pinned saves and confirm via `oc_subagents(action="compact")`.
  "pre-compaction-check",
  // Hidden pre-turn ahead of a waiting message after compaction: the turn
  // exists to run post-compaction pinned checks and call `pins(action="confirm")`.
  "post-compaction-check",
  // The operator answered a permission request. The agent carries on with the
  // access it now has, or without it, and needs its tools for either.
  "permission-request",
  // The operator answered a question this chat asked (operator_ask), possibly
  // long after the ask's own wait ended. The turn exists to finish the work
  // that was waiting for the answer, so it needs the chat's ordinary tools.
  "operator-request",
  "notification-event",
  // The person arrived at or left a place they asked their phone to watch for
  // this agent: the turn exists for the agent to do what that arrival was for.
  "place-event",
  "cli-watchdog",
  "acp-progress",
  "tool-call-recovery",
  "prepared-agent-task",
  "prepared-agent-result",
  // `onboarding-kickoff` is intentionally tool-free (T-1208): the first
  // greeting runs on a cheap model at low effort with a slim prompt and zero
  // tool schemas so no warm-up calls run before the opening line. Turn 2 (the
  // operator's first reply) runs on the normal route with full tools.
  // The operator pressed "Clean up storage": the turn exists to measure and
  // reclaim, so a tool-free turn would be an agent that can only apologise.
  "storage-cleanup-requested",
  // Wake now on a share chat, and the one join wake (private-repo/1p/plans/shared-documents/
  // D5): the person asked the agent to take in what members sent and act, so a
  // tool-free turn could only describe it.
  "share-wake",
  // The operator asked for something on a Fast voice call and the voice model
  // passed it on (`voice/fast-voice-tools.ts`): the turn is the agent doing it.
  "voice-request",
  // A session below this manager ended or died while it was waiting on it
  // (`agents/session-end-notice.ts`): the turn exists for the manager to look,
  // resume or replace, which a tool-free turn could only describe.
  "session-end",
  // A teammate message this session sent was dropped by its target's queue
  // (`agents/session-input/sender-notice.ts`, T-1206): the turn exists for the
  // sender to send it again, which needs its `teammate` tool.
  "team-chat-undelivered",
]);

export function isEngramAgentId(agentId: string | undefined): boolean {
  return agentId === ENGRAM_AGENT_ID;
}

/** The session key of one Engram memory sleep: `agent:engram:sleep:<space-slug>:<queue-id>`. */
export function engramSleepSessionKey(slug: string, queueId: string): string {
  return `agent:${ENGRAM_AGENT_ID}:sleep:${slug}:${queueId}`;
}

/** The space slug of an `agent:engram:sleep:<slug>:<queue-id>` key, or null. */
export function engramSleepSlugFromSessionKey(sessionKey: string | undefined): string | null {
  const parsed = parseAgentSessionKey(sessionKey);
  if (parsed?.agentId !== ENGRAM_AGENT_ID) {
    return null;
  }
  const parts = parsed.rest.split(":");
  if (parts.length !== 3 || parts[0] !== "sleep" || !parts[1] || !parts[2]) {
    return null;
  }
  return parts[1];
}

/**
 * True for one Engram memory sleep's own session, which no person types in.
 * A person's own chat with Engram (`agent:engram:aa:<id>`, `agent:engram:main`) is not one.
 */
export function isEngramSleepSessionKey(sessionKey: string | undefined): boolean {
  return engramSleepSlugFromSessionKey(sessionKey) !== null;
}

/** Only a coordinator-admitted Engram turn may retain tools while using the
 * typed system-entry turn path. The admission has already been validated by
 * the command boundary before this policy runs. */
export function isAdmittedEngramNativeToolTurn(params: {
  agentId: string | undefined;
  lane: string | undefined;
  inputType: SystemEntryType | undefined;
  inputDataKind: unknown;
  admission: object | undefined;
}): boolean {
  return (
    isEngramAgentId(params.agentId) &&
    params.lane?.trim() === "engram" &&
    (params.inputType === "engram-session-context" ||
      (params.inputType === "system-notice" &&
        (params.inputDataKind === "engram-health-check" || params.inputDataKind === "engram-completion-nudge"))) &&
    params.admission !== undefined
  );
}

/**
 * Keep passive internal turns tool-free while allowing explicit work-bearing
 * callbacks to use an ordinary agent's normal tool surface. Engram keeps its
 * separate admission ceiling. When this returns true, the input-system-entry
 * runner also adds a model-only notice that tools are unavailable.
 */
export function resolveSystemEntryToolDisable(params: {
  agentId: string | undefined;
  lane: string | undefined;
  inputType: SystemEntryType | undefined;
  inputDataKind: unknown;
  admission: object | undefined;
}): true | undefined {
  if (!params.inputType || params.inputType === "gateway-restart" || isAdmittedEngramNativeToolTurn(params)) {
    return undefined;
  }
  if (!isEngramAgentId(params.agentId) && ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES.has(params.inputType)) {
    return undefined;
  }
  return true;
}

/**
 * Resolve the general plugin hook runner without exposing Engram runs to
 * observational or mutating hooks. The canonical prompt is runtime-owned and
 * never passes through the plugin hook runner.
 */
export function resolveGenericPluginHookRunner<T>(params: {
  agentId: string | undefined;
  load: () => T;
}): T | undefined {
  return isEngramAgentId(params.agentId) ? undefined : params.load();
}

/** Load configured runtime plugins only for ordinary agents. Engram's provider
 * is registered at runtime boot, so loading plugins inside a memory run would
 * add side effects without supplying any permitted runtime surface. */
export function ensureRuntimePluginsLoadedForAgent(params: { agentId: string | undefined; load: () => void }): boolean {
  if (isEngramAgentId(params.agentId)) {
    return false;
  }
  params.load();
  return true;
}

export function assertEngramEmbeddedRuntime(params: {
  agentId: string | undefined;
  runtime: "embedded" | "cli" | "acp";
}): void {
  if (!isEngramAgentId(params.agentId) || params.runtime === "embedded") {
    return;
  }
  throw new Error(`${ENGRAM_EMBEDDED_RUNTIME_REQUIRED_ERROR}:${params.runtime}`);
}

export function clampEngramTools<T extends { name: string }>(params: {
  agentId: string | undefined;
  tools: readonly T[];
  canonicalPromptAvailable: boolean;
}): T[] {
  if (!isEngramAgentId(params.agentId)) {
    return [...params.tools];
  }
  const allowedNames: readonly string[] = params.canonicalPromptAvailable
    ? ENGRAM_NATIVE_TOOL_NAMES
    : [ENGRAM_COMPLETION_TOOL_NAME];
  const available = new Map<string, T>();
  const duplicates = new Set<string>();
  for (const tool of params.tools) {
    if (!allowedNames.some((name) => name === tool.name)) {
      continue;
    }
    if (available.has(tool.name)) {
      duplicates.add(tool.name);
    } else {
      available.set(tool.name, tool);
    }
  }
  if (duplicates.size > 0) {
    throw new Error(`${ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR}:duplicate:${[...duplicates].join(",")}`);
  }
  const missing = allowedNames.filter((name) => !available.has(name));
  if (missing.length > 0) {
    throw new Error(`${ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR}:${missing.join(",")}`);
  }
  return allowedNames.map((name) => {
    const tool = available.get(name);
    if (!tool) {
      throw new Error(`${ENGRAM_TOOL_SURFACE_UNAVAILABLE_ERROR}:${name}`);
    }
    return tool;
  });
}

export function shouldAppendMidTurnPrompt(agentId: string | undefined): boolean {
  return !isEngramAgentId(agentId);
}
