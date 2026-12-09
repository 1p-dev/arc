import type { PlayerOneConfig } from "../../config/config.js";
import { FALLBACK_AGENT_ID } from "../../gateway/http-utils.js";
import { isSubagentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { createPublicChatVerdicts, publicChatRefusal } from "../../sessions/public-chat.js";
import { readRunTurnOrigin } from "../turn-origin.js";
import { turnOriginHasOwnerFlag } from "./policy/outside-turn-gate.js";
import {
  listSpawnedSessionKeys,
  resolveInternalSessionKey,
  resolveMainAliasTargetKey,
  resolveMainSessionAlias,
} from "./sessions-resolution.js";

export type SessionToolsVisibility = "self" | "tree" | "agent" | "all";

export type AgentToAgentPolicy = {
  enabled: boolean;
  matchesAllow: (agentId: string) => boolean;
  isAllowed: (requesterAgentId: string, targetAgentId: string) => boolean;
};

export type SessionAccessAction = "history" | "send" | "list" | "status";

/** `publicChat`: the target is a public sandboxed agent's chat this reader may
 *  see, so what it reads of it goes to the agent fenced (`sessions-public-chat.ts`). */
export type SessionAccessResult =
  | { allowed: true; publicChat?: true }
  | { allowed: false; error: string; status: "forbidden"; reason?: "public_chat" };

export function resolveSessionToolsVisibility(cfg: PlayerOneConfig): SessionToolsVisibility {
  const raw = (cfg.tools as { sessions?: { visibility?: unknown } } | undefined)?.sessions?.visibility;
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (value === "self" || value === "tree" || value === "agent" || value === "all") {
    return value;
  }
  return "all";
}

/**
 * Defence-in-depth check for `sessions_*` tools: whether a held `runId` belongs
 * to an outside turn (no owner flag on the run's turn origin). Returns `false`
 * when no `runId` is supplied (external doors and non-run paths are gated by
 * `outside-turn-gate.ts`).
 */
export function isOutsideSessionToolTurn(runId: string | undefined): boolean {
  const id = runId?.trim();
  if (!id) {
    return false;
  }
  return !turnOriginHasOwnerFlag(readRunTurnOrigin(id));
}

export function resolveEffectiveSessionToolsVisibility(params: {
  cfg: PlayerOneConfig;
  sandboxed: boolean;
  outsideTurn?: boolean;
}): SessionToolsVisibility {
  const visibility = resolveSessionToolsVisibility(params.cfg);
  if (params.outsideTurn === true) {
    return visibility === "self" ? "self" : "tree";
  }
  if (!params.sandboxed) {
    return visibility;
  }
  const sandboxClamp = params.cfg.agents?.defaults?.sandbox?.sessionToolsVisibility ?? "spawned";
  if (sandboxClamp === "spawned" && visibility !== "tree") {
    return "tree";
  }
  return visibility;
}

export function resolveSandboxSessionToolsVisibility(cfg: PlayerOneConfig): "spawned" | "all" {
  return cfg.agents?.defaults?.sandbox?.sessionToolsVisibility ?? "spawned";
}

export function resolveSandboxedSessionToolContext(params: {
  cfg: PlayerOneConfig;
  agentSessionKey?: string;
  sandboxed?: boolean;
}): {
  mainKey: string;
  alias: string;
  mainSessionKey: string;
  visibility: "spawned" | "all";
  requesterInternalKey: string | undefined;
  effectiveRequesterKey: string;
  restrictToSpawned: boolean;
} {
  const { mainKey, alias } = resolveMainSessionAlias(params.cfg);
  const visibility = resolveSandboxSessionToolsVisibility(params.cfg);
  // Canonical "main" target for THIS requester's agent. Both the requester's
  // own alias mapping and target resolution must use it, or the guard's exact
  // key comparisons deny a session access to its own main (bare "main" vs
  // "agent:<id>:main") and derive a phantom "main" agent id for cross checks.
  const mainSessionKey = resolveMainAliasTargetKey({
    cfg: params.cfg,
    requesterInternalKey: params.agentSessionKey,
  });
  const requesterInternalKey =
    typeof params.agentSessionKey === "string" && params.agentSessionKey.trim()
      ? resolveInternalSessionKey({
          key: params.agentSessionKey,
          alias,
          mainKey,
          mainTargetKey: mainSessionKey,
        })
      : undefined;
  const effectiveRequesterKey = requesterInternalKey ?? mainSessionKey;
  const restrictToSpawned =
    params.sandboxed === true &&
    visibility === "spawned" &&
    !!requesterInternalKey &&
    !isSubagentSessionKey(requesterInternalKey);
  return {
    mainKey,
    alias,
    mainSessionKey,
    visibility,
    requesterInternalKey,
    effectiveRequesterKey,
    restrictToSpawned,
  };
}

/**
 * The tool-less proxy/fallback agent (the runtime's FALLBACK_AGENT_ID). It
 * strips its system prompt and denies all tools, so it can never initiate
 * cross-agent messaging; this id check also rejects anyone from TARGETING a
 * passthrough session. One source of truth instead of scattered "passthrough"
 * literals.
 */
export const PASSTHROUGH_AGENT_ID = FALLBACK_AGENT_ID;

export function isPassthroughAgentId(agentId: string | null | undefined): boolean {
  return agentId === PASSTHROUGH_AGENT_ID;
}

export function createAgentToAgentPolicy(
  cfg: PlayerOneConfig,
  opts?: { requesterSandboxed?: boolean; outsideTurn?: boolean },
): AgentToAgentPolicy {
  const routingA2A = cfg.tools?.agentToAgent;
  // Cross-agent messaging is ON by default in code -- every non-sandboxed,
  // non-passthrough agent can message every other. An operator can still hard
  // disable it (tools.agentToAgent.enabled=false) or scope it (allow=[...]).
  const enabled = routingA2A?.enabled !== false;
  const requesterSandboxed = opts?.requesterSandboxed === true;
  const outsideTurn = opts?.outsideTurn === true;
  const allowPatterns = Array.isArray(routingA2A?.allow) ? routingA2A.allow : [];
  const matchesAllow = (agentId: string) => {
    if (allowPatterns.length === 0) {
      return true;
    }
    return allowPatterns.some((pattern) => {
      const raw = (pattern ?? "").trim();
      if (!raw) {
        return false;
      }
      if (raw === "*") {
        return true;
      }
      if (!raw.includes("*")) {
        return raw === agentId;
      }
      const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`^${escaped.replaceAll("\\*", ".*")}$`, "i");
      return re.test(agentId);
    });
  };
  const isAllowed = (requesterAgentId: string, targetAgentId: string) => {
    if (requesterAgentId === targetAgentId) {
      return true;
    }
    if (!enabled) {
      return false;
    }
    // Hard carve-outs, independent of the allow-list AND the visibility clamp:
    // a sandboxed / ssh-guarded requester can never message OUT (no pivot or
    // exfiltration), and the tool-less passthrough proxy is excluded on either
    // side. These hold even if an operator widens sandbox sessionToolsVisibility
    // to "all" (which would otherwise un-clamp a sandboxed caller's visibility).
    if (requesterSandboxed || outsideTurn) {
      return false;
    }
    if (isPassthroughAgentId(requesterAgentId) || isPassthroughAgentId(targetAgentId)) {
      return false;
    }
    return matchesAllow(requesterAgentId) && matchesAllow(targetAgentId);
  };
  return { enabled, matchesAllow, isAllowed };
}

function actionPrefix(action: SessionAccessAction): string {
  if (action === "history") {
    return "Session history";
  }
  if (action === "send") {
    return "Session send";
  }
  if (action === "status") {
    return "Session status";
  }
  return "Session list";
}

function a2aDisabledMessage(action: SessionAccessAction): string {
  if (action === "history") {
    return "Agent-to-agent history is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent access.";
  }
  if (action === "send") {
    return "Agent-to-agent messaging is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent sends.";
  }
  if (action === "status") {
    return "Agent-to-agent status is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent access.";
  }
  return "Agent-to-agent listing is disabled. Set tools.agentToAgent.enabled=true to allow cross-agent visibility.";
}

// Name the concrete missing side(s): a bare "denied by policy" sent a real
// operator down the wrong fix (they added the TARGET agent to the allow list
// when the REQUESTER was the blocked side, then restarted the runtime for
// nothing -- 2026-07-10 incident).
export function a2aDeniedMessage(params: {
  action: SessionAccessAction;
  requesterAgentId: string;
  targetAgentId: string;
  matchesAllow: (agentId: string) => boolean;
}): string {
  const noun =
    params.action === "history"
      ? "history"
      : params.action === "send"
        ? "messaging"
        : params.action === "status"
          ? "status"
          : "listing";
  const missing = [
    !params.matchesAllow(params.requesterAgentId) ? `requester agent "${params.requesterAgentId}"` : undefined,
    !params.matchesAllow(params.targetAgentId) ? `target agent "${params.targetAgentId}"` : undefined,
  ]
    .filter(Boolean)
    .join(" and ");
  return (
    `Agent-to-agent ${noun} denied by tools.agentToAgent.allow: ${missing || "policy"} not in the allow list. ` +
    `A non-empty allow list restricts BOTH sides -- it must contain the requester and the target agent ids (or "*").`
  );
}

function crossVisibilityMessage(action: SessionAccessAction): string {
  if (action === "history") {
    return "Session history visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access.";
  }
  if (action === "send") {
    return "Session send visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access.";
  }
  if (action === "status") {
    return "Session status visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access.";
  }
  return "Session list visibility is restricted. Set tools.sessions.visibility=all to allow cross-agent access.";
}

function selfVisibilityMessage(action: SessionAccessAction): string {
  return `${actionPrefix(action)} visibility is restricted to the current session (tools.sessions.visibility=self).`;
}

function treeVisibilityMessage(action: SessionAccessAction): string {
  return `${actionPrefix(action)} visibility is restricted to the current session tree (tools.sessions.visibility=tree).`;
}

function treeUnverifiableMessage(action: SessionAccessAction): string {
  return `${actionPrefix(action)} denied: could not list this session's spawned sessions to verify tree visibility (transient gateway error, not a policy change). Retry.`;
}

export async function createSessionVisibilityGuard(params: {
  action: SessionAccessAction;
  requesterSessionKey: string;
  visibility: SessionToolsVisibility;
  a2aPolicy: AgentToAgentPolicy;
  /** Additional requester spellings for the spawned-children lookup. The
   * sessions store matches spawnedBy exactly, so children recorded under a
   * legacy spelling (a bare "main" from an old store) are invisible to a
   * canonical-key query. Aliases widen only the lookup, never the requester
   * identity used for self comparison. */
  requesterKeyAliases?: readonly string[];
  /** The reader's `publicChats: true`: read public sandboxed agents' chats, fenced. */
  publicChats?: boolean;
}): Promise<{
  check: (targetSessionKey: string) => SessionAccessResult;
}> {
  const requesterAgentId = resolveAgentIdFromSessionKey(params.requesterSessionKey);
  let spawnedKeys: Set<string> | null = null;
  if (params.visibility === "tree") {
    const lookupKeys = [params.requesterSessionKey, ...(params.requesterKeyAliases ?? [])].filter(
      (value, index, all) => value.trim() && all.indexOf(value) === index,
    );
    const results = await Promise.all(
      lookupKeys.map((requesterSessionKey) => listSpawnedSessionKeys({ requesterSessionKey })),
    );
    // Fail closed only when NO spelling could be verified; a transient error on
    // one alias must not hide children found under another.
    if (results.some((result) => result !== null)) {
      spawnedKeys = new Set(results.flatMap((result) => (result ? [...result] : [])));
    }
  }

  // Reading a chat's words (history, its reports) or listing it (its title,
  // its last messages) is where a public chat's strangers would reach this
  // agent; sending to one or asking its status is not (audit item A3).
  const readsChat = params.action === "history" || params.action === "list";
  const publicChatVerdict = createPublicChatVerdicts({ requesterAgentId, optIn: params.publicChats === true });

  const checkVisibility = (targetSessionKey: string): SessionAccessResult => {
    const targetAgentId = resolveAgentIdFromSessionKey(targetSessionKey);
    const isCrossAgent = targetAgentId !== requesterAgentId;
    if (isCrossAgent) {
      if (params.visibility !== "all") {
        return {
          allowed: false,
          status: "forbidden",
          error: crossVisibilityMessage(params.action),
        };
      }
      if (!params.a2aPolicy.enabled) {
        return {
          allowed: false,
          status: "forbidden",
          error: a2aDisabledMessage(params.action),
        };
      }
      if (!params.a2aPolicy.isAllowed(requesterAgentId, targetAgentId)) {
        return {
          allowed: false,
          status: "forbidden",
          error: a2aDeniedMessage({
            action: params.action,
            requesterAgentId,
            targetAgentId,
            matchesAllow: params.a2aPolicy.matchesAllow,
          }),
        };
      }
      return { allowed: true };
    }

    if (params.visibility === "self" && targetSessionKey !== params.requesterSessionKey) {
      return {
        allowed: false,
        status: "forbidden",
        error: selfVisibilityMessage(params.action),
      };
    }

    if (params.visibility === "tree" && targetSessionKey !== params.requesterSessionKey) {
      // Fail closed when the spawned-session listing failed, but say so --
      // a transient runtime error must not masquerade as a policy denial.
      if (spawnedKeys === null) {
        return {
          allowed: false,
          status: "forbidden",
          error: treeUnverifiableMessage(params.action),
        };
      }
      if (!spawnedKeys.has(targetSessionKey)) {
        return {
          allowed: false,
          status: "forbidden",
          error: treeVisibilityMessage(params.action),
        };
      }
    }

    return { allowed: true };
  };

  const check = (targetSessionKey: string): SessionAccessResult => {
    const verdict = checkVisibility(targetSessionKey);
    if (!verdict.allowed || !readsChat) {
      return verdict;
    }
    const { access, why } = publicChatVerdict(targetSessionKey);
    if (access === "hidden") {
      return {
        allowed: false,
        status: "forbidden",
        reason: "public_chat",
        error: publicChatRefusal({ what: "This session", sessionKey: targetSessionKey, why }),
      };
    }
    return access === "fenced" ? { allowed: true, publicChat: true } : verdict;
  };

  return { check };
}
