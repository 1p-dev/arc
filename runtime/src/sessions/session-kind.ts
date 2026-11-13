import {
  isOperatorPassthroughSessionKey,
  PASSTHROUGH_AGENT_ID,
  PASSTHROUGH_OPERATOR_SCOPE,
} from "../agents/policy/system-agents.js";
import { isAcpSessionKey, isCronSessionKey, isFlowdownSessionKey, parseAgentSessionKey } from "./session-key-utils.js";

/**
 * What KIND of thing a chat is, derived from its session key.
 *
 * One derivation, called by the session-start index hook, by the backfill and
 * by the team rules, so there is exactly one answer to "what is this row" and
 * nothing can drift. The words are the ones a person reads: never "cron",
 * never "passthrough", never "subagent".
 *
 *   chat       a person's chat
 *   helper     a chat spawned by another chat (depth > 0 among chat-shaped keys),
 *              except a coding-harness chat the operator can type into
 *   scheduled  a run started by a schedule
 *   flow       a run started by a flow
 *   api        a chat made by an external app or client through the API
 *
 * NOTE ON THE COLUMN NAME. This is projected as `chatKind`, not `kind`.
 * `session_index.kind` already exists and is load-bearing: it carries surface
 * markers like `flow-editor` (see agents/session-directives/flow-editor.ts,
 * which gates behaviour on it) and the sidebar defaults it to `direct`.
 * Overloading it would both break the flow editor and put two different facts
 * in one column, which is the drift this derivation exists to prevent.
 */
export type ChatKind = "chat" | "helper" | "scheduled" | "flow" | "api";

export const CHAT_KINDS: readonly ChatKind[] = ["chat", "helper", "scheduled", "flow", "api"];

/** Operator-facing words. The only place these are spelt. */
export const CHAT_KIND_LABELS: Record<ChatKind, string> = {
  chat: "Chats",
  helper: "Helpers",
  scheduled: "Scheduled runs",
  flow: "Flow runs",
  api: "API chats",
};

/**
 * Kinds that are never part of a team: they have no spawning CHAT.
 *
 * A scheduled run is started by a schedule, a flow run by a flow, and an API
 * chat by an external client. None has a lead, and hanging thousands of nightly
 * runs under one chat would drown the feature (operator ruling, 2026-09-15).
 */
export const TEAM_EXCLUDED_KINDS: readonly ChatKind[] = ["scheduled", "flow", "api"];

export function isTeamExcludedKind(kind: ChatKind): boolean {
  return TEAM_EXCLUDED_KINDS.includes(kind);
}

/**
 * How a coding-harness chat (an ACP session, key `agent:<harness>:acp:<uuid>`)
 * was started, as the session row records it (`SessionAcpMeta.mode`).
 *
 * A `persistent` one is a conversation the operator can type into, so it is a
 * chat in the list whatever started it. A `oneshot` one runs one task for its
 * starter and takes no typing: it stays a helper (operator, 2026-11-13).
 */
export type HarnessChatMode = "persistent" | "oneshot";

/** A row's `acp.mode` as the catalogue stores it: the two modes, else null. */
export function harnessModeOf(value: unknown): HarnessChatMode | null {
  return value === "persistent" || value === "oneshot" ? value : null;
}

/**
 * The kind of a chat, from its key, its depth and, for a harness chat, its mode.
 *
 * `depth` separates `chat` from `helper`: lineage lives on the row, not in the
 * key. Omit it and a chat-shaped key reads as `chat`, which is the right answer
 * for a row whose lineage is not known yet. `harnessMode` is read only for an
 * ACP key; the lineage stays as it is (a harness chat is still in its starter's
 * team), only its kind changes.
 */
export function deriveChatKind(
  sessionKey: string | undefined | null,
  depth?: number,
  harnessMode?: string | null,
): ChatKind {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return "chat";
  }
  if (isCronSessionKey(raw)) {
    return "scheduled";
  }
  if (isFlowdownSessionKey(raw)) {
    return "flow";
  }
  const parsed = parseAgentSessionKey(raw);
  if (parsed?.agentId === PASSTHROUGH_AGENT_ID && !isOperatorPassthroughSessionKey(raw)) {
    // The operator's own passthrough chats are ordinary chats; only the
    // infrastructure and external callers that share the agent are `api`.
    return "api";
  }
  if (harnessMode === "persistent" && isAcpSessionKey(raw)) {
    return "chat";
  }
  return typeof depth === "number" && depth > 0 ? "helper" : "chat";
}

/**
 * The same derivation as SQL, for the backfill's one-statement UPDATE.
 *
 * It must agree with `deriveChatKind` for every key shape a tenant holds, which
 * is not something to take on trust: a test drives a table of real key shapes
 * through both and asserts they match, so a change to either that forgets the
 * other fails rather than silently misclassifying a tenant's chats.
 *
 * `keyExpr`, `depthExpr` and `harnessModeExpr` are SQL expressions, not values,
 * so a caller can point this at whatever the statement calls its columns.
 */
export function chatKindSqlCase(keyExpr = "sessionKey", depthExpr = "depth", harnessModeExpr = "harnessMode"): string {
  const lowered = `lower(trim(${keyExpr}))`;
  // Split `agent:<agentId>:<rest>` the way parseAgentSessionKey does, with
  // string functions rather than a pattern.
  //
  // GLOB cannot express "a segment containing no colons": its `[^:]` matches
  // exactly ONE character and `*` spans colons freely, so every pattern spelling
  // of this is either too narrow or too wide. (An earlier attempt used `[!:]`,
  // which is not SQLite's negation syntax at all -- it matched nothing, and the
  // parity test below is what caught it.)
  const tail = `substr(${lowered}, 7)`;
  const sep = `instr(${tail}, ':')`;
  const isAgentKey = `${lowered} LIKE 'agent:%' AND ${sep} > 0`;
  const agentId = `CASE WHEN ${isAgentKey} THEN substr(${tail}, 1, ${sep} - 1) ELSE '' END`;
  const rest = `CASE WHEN ${isAgentKey} THEN substr(${tail}, ${sep} + 1) ELSE '' END`;

  // Mirrors the predicates above, in the same order, because the first match
  // wins in both. Each accepts a bare `<kind>:` key or an `agent:<id>:<kind>:`
  // one, exactly as its predicate does.
  const isCron = `(${lowered} LIKE 'cron:%' OR (${rest}) LIKE 'cron:%')`;
  const isFlow = `(${lowered} LIKE 'flowdown:%' OR (${rest}) LIKE 'flowdown:%')`;
  const isPassthrough = `(${agentId}) = '${PASSTHROUGH_AGENT_ID}'`;
  // The operator scope, and a non-empty id after it: the same shape
  // isOperatorPassthroughSessionKey requires.
  const isOperatorPassthrough = `(${rest}) LIKE '${PASSTHROUGH_OPERATOR_SCOPE}:_%'`;
  const isAcp = `(${lowered} LIKE 'acp:%' OR (${rest}) LIKE 'acp:%')`;
  return `CASE
    WHEN ${isCron} THEN 'scheduled'
    WHEN ${isFlow} THEN 'flow'
    WHEN ${isPassthrough} AND NOT ${isOperatorPassthrough} THEN 'api'
    WHEN ${isAcp} AND ${harnessModeExpr} = 'persistent' THEN 'chat'
    WHEN COALESCE(${depthExpr}, 0) > 0 THEN 'helper'
    ELSE 'chat'
  END`;
}
