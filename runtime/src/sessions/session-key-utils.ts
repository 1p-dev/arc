export type ParsedAgentSessionKey = {
  agentId: string;
  rest: string;
};

export type SessionKeyChatType = "direct" | "group" | "channel" | "unknown";

/**
 * The one canonical fold for a session key.
 *
 * A session key is case-insensitive across the whole platform: the gateway
 * session store writes the lowercase form and migrates legacy mixed-case
 * entries onto it, `parseAgentSessionKey` compares lowercased, and the
 * transcript path is derived from the session id rather than the key. Every
 * surface that addresses a session by key therefore folds through THIS
 * function, so that `agent:general:subagent:A2A-01` and
 * `agent:general:subagent:a2a-01` are one session at every entry point rather
 * than at most of them.
 *
 * The 0.3.196 shakedown found the gap this closes: `sessions.patch` folded
 * (correctly), while the `session_index.*` methods used the caller's spelling
 * verbatim as a SQLite primary key, so a mixed-case key silently addressed a
 * second, empty catalogue row.
 */
export function normalizeSessionKey(sessionKey: string | undefined | null): string {
  return (sessionKey ?? "").trim().toLowerCase();
}

/**
 * Does this string actually ADDRESS a session?
 *
 * A key is built from non-empty segments joined by colons
 * (`agent:<id>:<kind>:<uuid>`, `discord:<account>:guild-x:channel-y`), and every
 * constructor here sanitises its parts. Nothing produces an empty segment
 * deliberately, so one means the caller lost a part on the way in.
 *
 * The 0.3.197 shakedown found what an unchecked one does (N7):
 * `agent:general:dashboard:` -- the uuid missing -- was accepted by
 * `sessions.patch` with `ok:true` and CREATED an entry, and `session_index.pin`
 * on the same string took the pinned count from 23 to 24. A key with no id
 * addressed a row. Same family as the 0.3.196 mixed-case defect that
 * `normalizeSessionKey` closed: a malformed address must not quietly become a
 * new row.
 *
 * This is a shape check, not an existence check: it says the string names A
 * session, never that the session is there.
 */
export function isWellFormedSessionKey(sessionKey: string | undefined | null): boolean {
  const folded = normalizeSessionKey(sessionKey);
  if (!folded) {
    return false;
  }
  return folded.split(":").every((segment) => segment.trim().length > 0);
}

/**
 * Parse agent-scoped session keys in a canonical, case-insensitive way.
 * Returned values are normalized to lowercase for stable comparisons/routing.
 */
export function parseAgentSessionKey(sessionKey: string | undefined | null): ParsedAgentSessionKey | null {
  const raw = (sessionKey ?? "").trim().toLowerCase();
  if (!raw) {
    return null;
  }
  // Preserve empty segments: `agent::main:x` must not collapse into the
  // registered `main` principal merely because an empty agent field vanished.
  const parts = raw.split(":");
  if (parts.length < 3) {
    return null;
  }
  if (parts[0] !== "agent") {
    return null;
  }
  const agentId = parts[1]?.trim();
  const rest = parts.slice(2).join(":");
  if (!agentId || !rest) {
    return null;
  }
  return { agentId, rest };
}

/**
 * Best-effort chat-type extraction from session keys across canonical and legacy formats.
 */
export function deriveSessionChatType(sessionKey: string | undefined | null): SessionKeyChatType {
  const raw = (sessionKey ?? "").trim().toLowerCase();
  if (!raw) {
    return "unknown";
  }
  const scoped = parseAgentSessionKey(raw)?.rest ?? raw;
  const tokens = new Set(scoped.split(":").filter(Boolean));
  if (tokens.has("group")) {
    return "group";
  }
  if (tokens.has("channel")) {
    return "channel";
  }
  if (tokens.has("direct") || tokens.has("dm")) {
    return "direct";
  }
  // Legacy Discord keys can be shaped like:
  // discord:<accountId>:guild-<guildId>:channel-<channelId>
  if (/^discord:(?:[^:]+:)?guild-[^:]+:channel-[^:]+$/.test(scoped)) {
    return "channel";
  }
  return "unknown";
}

export function isCronRunSessionKey(sessionKey: string | undefined | null): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed) {
    return false;
  }
  return /^cron:[^:]+:run:[^:]+$/.test(parsed.rest);
}

export function isCronSessionKey(sessionKey: string | undefined | null): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed) {
    return false;
  }
  return parsed.rest.toLowerCase().startsWith("cron:");
}

/**
 * Extract the cron job id from a cron run's session key
 * (`agent:<agentId>:cron:<jobId>[:run:<runId>|:subagent:...]`). Returns undefined
 * when the key is not a cron run key. Parses the raw key (not the lowercasing
 * parseAgentSessionKey) so the job id keeps its original case. Used by the cron
 * self-reference actions and by the exec env injection (gap G1).
 */
export function extractCronJobIdFromSessionKey(sessionKey: string | undefined | null): string | undefined {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return undefined;
  }
  const match = /^agent:[^:]+:cron:([^:]+)/i.exec(raw);
  const jobId = match?.[1]?.trim();
  return jobId ? jobId : undefined;
}

/**
 * Is this the key of a chat another instance opened (`agent:<id>:a2a:<digest>`)?
 * THE SHAPE, NOT THE STORE: only the A2A admission mints such keys, so an
 * ordinary chat pays a string split and nothing else. Owned here, in the pure
 * key module, so readers that only need the shape do not load the A2A stores;
 * `a2a/conversation/hosted-turn.ts` answers through it.
 */
export function isA2aSessionKeyShape(sessionKey: string | undefined | null): boolean {
  const parts = normalizeSessionKey(sessionKey).split(":");
  return parts[0] === "agent" && Boolean(parts[1]) && parts[2] === "a2a" && Boolean(parts[3]);
}

export function isSubagentSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return false;
  }
  if (raw.toLowerCase().startsWith("subagent:")) {
    return true;
  }
  const parsed = parseAgentSessionKey(raw);
  return Boolean((parsed?.rest ?? "").toLowerCase().startsWith("subagent:"));
}

/**
 * Whether a session key is an internal team-chat helper (`agent:<id>:subagent:a2a-<id>`).
 * Distinct from external hosted A2A chats (`isA2aSessionKeyShape`, `agent:<id>:a2a:<digest>`),
 * job coordinators/workers (`:subagent:job-...`), and generic spawned subagents (`:subagent:<uuid>`).
 */
export function isTeamChatSubagentSessionKey(sessionKey: string | undefined | null): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed) {
    return false;
  }
  const rest = parsed.rest.toLowerCase();
  return rest.startsWith("subagent:a2a-") && rest.length > "subagent:a2a-".length;
}

export function getSubagentDepth(sessionKey: string | undefined | null): number {
  const raw = (sessionKey ?? "").trim().toLowerCase();
  if (!raw) {
    return 0;
  }
  return raw.split(":subagent:").length - 1;
}

/** The marker a live voice call's session key carries (`agent:<id>:voice:<callId>`, `voice/sessions.ts`). */
export const VOICE_SESSION_KEY_MARKER = ":voice:";

/** Whether a session key names a live voice call's session. */
export function isVoiceSessionKey(sessionKey: string): boolean {
  return normalizeSessionKey(sessionKey).includes(VOICE_SESSION_KEY_MARKER);
}

const VOICE_CALL_EXTENSION_SESSION_KEY =
  /^(?:voice:.*|agent:[^:]+:voice:(?:\d*(?::(?:thread|topic):[^:]+)*|call:[^:]+(?::(?:thread|topic):[^:]+)*))$/;

/**
 * Whether a session key belongs to the `voice-call` extension (`voice:*`,
 * `agent:<id>:voice:<digits>`, or `agent:<id>:voice:call:<id>`). Browser voice
 * calls use `agent:<id>:voice:<uuid>` and do not match.
 */
export function isVoiceCallExtensionSessionKey(sessionKey: string | undefined | null): boolean {
  const key = (sessionKey ?? "").trim().toLowerCase();
  return key.length > 0 && VOICE_CALL_EXTENSION_SESSION_KEY.test(key);
}

export function isAcpSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return false;
  }
  const normalized = raw.toLowerCase();
  if (normalized.startsWith("acp:")) {
    return true;
  }
  const parsed = parseAgentSessionKey(raw);
  return Boolean((parsed?.rest ?? "").toLowerCase().startsWith("acp:"));
}

/**
 * A Flow Runtime child run.
 *
 * Same shape as the subagent and ACP predicates beside it. Flowdown runs are
 * spawned by a chat, so they are helper chats by lineage even though nothing
 * previously needed to name them: the sidebar hid them by matching the
 * `:flowdown:` fragment of the key rather than by asking.
 */
export function isFlowdownSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return false;
  }
  if (raw.toLowerCase().startsWith("flowdown:")) {
    return true;
  }
  const parsed = parseAgentSessionKey(raw);
  return Boolean((parsed?.rest ?? "").toLowerCase().startsWith("flowdown:"));
}

/**
 * True when a session key sits in the dedicated software platform-caller
 * namespace (`agent:<agentId>:software:<id>`).
 */
export function isSoftwareSessionKey(sessionKey: string | undefined | null): boolean {
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed) {
    return false;
  }
  const rest = parsed.rest.trim().toLowerCase();
  return rest.startsWith("software:") && rest.length > "software:".length;
}

/**
 * Coarse three-way chat kind derived from a session key alone (for backup
 * review and filtering, where archive entries carry no live lineage row).
 *
 *   cron    a scheduled job's chat or run (`...:cron:...`, `cron:...`)
 *   helper  a subagent (`...:subagent:...`, nested or top-level) or other
 *           spawned chat (`acp:...`, `flowdown:...`)
 *   user    every other chat
 */
export type SessionChatKind = "cron" | "helper" | "user";

export function chatKindOf(sessionKey: string | undefined | null): SessionChatKind {
  const raw = normalizeSessionKey(sessionKey);
  if (!raw) {
    return "user";
  }
  if (isCronSessionKey(raw) || raw.startsWith("cron:")) {
    return "cron";
  }
  if (isSubagentSessionKey(raw) || getSubagentDepth(raw) > 0 || isAcpSessionKey(raw) || isFlowdownSessionKey(raw)) {
    return "helper";
  }
  return "user";
}

const THREAD_SESSION_MARKERS = [":thread:", ":topic:"];

export function resolveThreadParentSessionKey(sessionKey: string | undefined | null): string | null {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return null;
  }
  const normalized = raw.toLowerCase();
  let idx = -1;
  for (const marker of THREAD_SESSION_MARKERS) {
    const candidate = normalized.lastIndexOf(marker);
    if (candidate > idx) {
      idx = candidate;
    }
  }
  if (idx <= 0) {
    return null;
  }
  const parent = raw.slice(0, idx).trim();
  return parent ? parent : null;
}
