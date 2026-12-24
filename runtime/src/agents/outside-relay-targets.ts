/**
 * One authority for reading and writing per-agent `outsideRelayTargets`
 * (T-1210): both the operator's Agents page (`agent.outsideRelayTargets.{get,set}`,
 * ADMIN-scoped) and an operator-approved `outside-relay-targets` permission
 * request card (`permission-requests/host.ts`) go through here.
 *
 * Writes run through `mutateConfigFile` (locked composed read + atomic write +
 * in-process runtime snapshot refresh) and emit `agents.updated`, so the live
 * outside team-chat fence sees the new list immediately with no restart.
 */

import {
  normalizeOutsideRelayTargetsValue,
  normalizeTrustedRelayHooksValue,
  OUTSIDE_RELAY_AGENT_WRITE_REFUSAL,
  readCanonicalOutsideRelayTargets,
  readCanonicalTrustedRelayHooks,
  sameOutsideRelayTargets,
  sameTrustedRelayHooks,
  validateTrustedRelayHooksAgainstConfig,
} from "../canon/outside-relay-targets.js";
import type {
  OutsideRelayTargetsRequestChange,
  TrustedRelayHooksRequestChange,
} from "../canon/permission-requests-outside-relay.js";
import { findAgentEntryIndex, listAgentEntries } from "../commands/agents.config.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../config/mutate.js";
import { isAgentConfigWriter } from "../gateway/server-methods/agent-config-writer.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { emitAgentsUpdated } from "../infra/domain-events/publishers.js";
import { PermissionRequestStaleError } from "../permission-requests/registry.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { ENGRAM_AGENT_ID } from "./policy/system-agents.js";

export type ReadAgentOutsideRelayTargetsResult =
  | {
      ok: true;
      agentId: string;
      /** Per-agent override (`null` when unset, meaning `defaults` apply). */
      targets: string[] | null;
      /** Site-wide `agents.defaults.outsideRelayTargets` (canonical entries only). */
      defaults: string[];
    }
  | {
      ok: false;
      error: "missing_agent_id" | "agent_not_found" | "protected_system_agent";
      message: string;
    };

export type WriteAgentOutsideRelayTargetsResult =
  | {
      ok: true;
      agentId: string;
      targets: string[] | null;
      defaults: string[];
      changed: boolean;
    }
  | {
      ok: false;
      error: "missing_agent_id" | "agent_not_found" | "protected_system_agent" | "invalid_targets" | "stale_request";
      message: string;
    };

function resolveDefaults(cfg: PlayerOneConfig): string[] {
  return readCanonicalOutsideRelayTargets(cfg.agents?.defaults?.outsideRelayTargets) ?? [];
}

/** Read one agent's per-agent `outsideRelayTargets` override and the site defaults. */
export function readAgentOutsideRelayTargets(
  rawAgentId: string,
  cfg: PlayerOneConfig = loadConfig(),
): ReadAgentOutsideRelayTargetsResult {
  const trimmed = rawAgentId.trim();
  if (!trimmed) {
    return { ok: false, error: "missing_agent_id", message: "agentId is required." };
  }
  const agentId = normalizeAgentId(trimmed);
  if (agentId === ENGRAM_AGENT_ID) {
    return {
      ok: false,
      error: "protected_system_agent",
      message:
        "Engram's system configuration is fixed; its list of chats that outside messages can reach cannot be set.",
    };
  }
  const entries = listAgentEntries(cfg);
  const index = findAgentEntryIndex(entries, agentId);
  if (index < 0) {
    return { ok: false, error: "agent_not_found", message: `No agent with id '${agentId}'.` };
  }
  const entry = entries[index];
  return {
    ok: true,
    agentId,
    targets: readCanonicalOutsideRelayTargets(entry.outsideRelayTargets),
    defaults: resolveDefaults(cfg),
  };
}

/**
 * Validate and persist one agent's `outsideRelayTargets` through `mutateConfigFile`.
 * When `expectedPrevious` is provided (from an operator-approved permission card),
 * the write refuses with `stale_request` if the agent's current list changed since
 * the card was raised.
 */
export async function writeAgentOutsideRelayTargets(params: {
  agentId: string;
  targets: unknown;
  expectedPrevious?: string[] | null;
  expectedDefaults?: string[];
  label: string;
}): Promise<WriteAgentOutsideRelayTargetsResult> {
  const trimmed = params.agentId.trim();
  if (!trimmed) {
    return { ok: false, error: "missing_agent_id", message: "agentId is required." };
  }
  const agentId = normalizeAgentId(trimmed);
  if (agentId === ENGRAM_AGENT_ID) {
    return {
      ok: false,
      error: "protected_system_agent",
      message:
        "Engram's system configuration is fixed; its list of chats that outside messages can reach cannot be set.",
    };
  }
  const normalized = normalizeOutsideRelayTargetsValue(params.targets);
  if (!normalized.ok) {
    return { ok: false, error: "invalid_targets", message: normalized.reason };
  }
  const nextTargets = normalized.targets;

  let notFound = false;
  let staleReason: string | null = null;
  let unchanged = false;
  let defaults: string[] = [];

  await mutateConfigFile(
    (fresh) => {
      defaults = resolveDefaults(fresh);
      const list = Array.isArray(fresh.agents?.list)
        ? (fresh.agents.list as Array<{ id?: string; outsideRelayTargets?: string[] }>)
        : null;
      const entry = list?.find((item) => typeof item?.id === "string" && normalizeAgentId(item.id) === agentId);
      if (!entry) {
        notFound = true;
        return SKIP_WRITE;
      }
      const current = readCanonicalOutsideRelayTargets(entry.outsideRelayTargets);
      if (params.expectedPrevious !== undefined && !sameOutsideRelayTargets(current, params.expectedPrevious)) {
        staleReason = `${agentId}'s list of chats that outside messages can reach changed since this was asked. Ask again.`;
        return SKIP_WRITE;
      }
      if (
        nextTargets === null &&
        params.expectedDefaults !== undefined &&
        !sameOutsideRelayTargets(defaults, params.expectedDefaults)
      ) {
        staleReason =
          "the site default list of chats that outside messages can reach changed since this was asked. Ask again.";
        return SKIP_WRITE;
      }
      if (sameOutsideRelayTargets(current, nextTargets)) {
        unchanged = true;
        return SKIP_WRITE;
      }
      if (nextTargets === null) {
        delete entry.outsideRelayTargets;
      } else {
        entry.outsideRelayTargets = [...nextTargets];
      }
      return true;
    },
    { label: params.label },
  );

  if (notFound) {
    return { ok: false, error: "agent_not_found", message: `No agent with id '${agentId}'.` };
  }
  if (staleReason) {
    return { ok: false, error: "stale_request", message: staleReason };
  }
  if (!unchanged) {
    emitAgentsUpdated({ action: "update_agent", agentId });
  }
  return {
    ok: true,
    agentId,
    targets: nextTargets,
    defaults,
    changed: !unchanged,
  };
}

/**
 * Permission-request check (called on raise AND on restart restore): verifies
 * the target agent exists, its live `outsideRelayTargets` matches
 * `expectedPrevious`, and (when clearing to `null`) live site defaults match
 * `inheritedDefaults` so the card always describes the real effect.
 */
export function checkOutsideRelayTargetsRequest(
  agentId: string,
  change: OutsideRelayTargetsRequestChange,
  cfg: PlayerOneConfig = loadConfig(),
): string | null {
  const current = readAgentOutsideRelayTargets(agentId, cfg);
  if (!current.ok) {
    return current.message;
  }
  if (!sameOutsideRelayTargets(current.targets, change.expectedPrevious)) {
    return `${current.agentId}'s list of chats that outside messages can reach changed since this was asked`;
  }
  if (change.targets === null) {
    const expectedDefaults = change.inheritedDefaults ?? [];
    if (!sameOutsideRelayTargets(current.defaults, expectedDefaults)) {
      return "the site default list of chats that outside messages can reach changed since this was asked";
    }
  }
  return null;
}

/**
 * Permission-request apply (called only after the operator approves the card):
 * writes the exact normalized `targets` through the one shared writer, failing
 * closed with `PermissionRequestStaleError` if config moved underneath the card.
 */
export async function applyOutsideRelayTargetsRequest(params: {
  agentId: string;
  change: OutsideRelayTargetsRequestChange;
}): Promise<void> {
  const result = await writeAgentOutsideRelayTargets({
    agentId: params.agentId,
    targets: params.change.targets,
    expectedPrevious: params.change.expectedPrevious,
    ...(params.change.targets === null ? { expectedDefaults: params.change.inheritedDefaults ?? [] } : {}),
    label: "permission-request/outside-relay-targets",
  });
  if (!result.ok) {
    if (result.error === "stale_request") {
      throw new PermissionRequestStaleError(`Nothing was changed: ${result.message}`, "uses");
    }
    throw new Error(`Nothing was changed: ${result.message}`);
  }
}

export type ReadAgentTrustedRelayHooksResult =
  | {
      ok: true;
      agentId: string;
      /** Per-agent trusted relay hook IDs (`null` when unset). */
      hooks: string[] | null;
    }
  | {
      ok: false;
      error: "missing_agent_id" | "agent_not_found" | "protected_system_agent";
      message: string;
    };

export type WriteAgentTrustedRelayHooksResult =
  | {
      ok: true;
      agentId: string;
      hooks: string[] | null;
      changed: boolean;
    }
  | {
      ok: false;
      error: "missing_agent_id" | "agent_not_found" | "protected_system_agent" | "invalid_hooks" | "stale_request";
      message: string;
    };

/** Read one agent's per-agent `trustedRelayHooks` setting. */
export function readAgentTrustedRelayHooks(
  rawAgentId: string,
  cfg: PlayerOneConfig = loadConfig(),
): ReadAgentTrustedRelayHooksResult {
  const trimmed = rawAgentId.trim();
  if (!trimmed) {
    return { ok: false, error: "missing_agent_id", message: "agentId is required." };
  }
  const agentId = normalizeAgentId(trimmed);
  if (agentId === ENGRAM_AGENT_ID) {
    return {
      ok: false,
      error: "protected_system_agent",
      message: "Engram's system configuration is fixed; trusted relay hooks cannot be set on it.",
    };
  }
  const entries = listAgentEntries(cfg);
  const index = findAgentEntryIndex(entries, agentId);
  if (index < 0) {
    return { ok: false, error: "agent_not_found", message: `No agent with id '${agentId}'.` };
  }
  const entry = entries[index];
  return {
    ok: true,
    agentId,
    hooks: readCanonicalTrustedRelayHooks(entry.trustedRelayHooks),
  };
}

/**
 * Validate and persist one agent's `trustedRelayHooks` through `mutateConfigFile`.
 * When `expectedPrevious` is provided (from an operator-approved permission card),
 * the write refuses with `stale_request` if the agent's current list changed since
 * the card was raised.
 */
export async function writeAgentTrustedRelayHooks(params: {
  agentId: string;
  hooks: unknown;
  expectedPrevious?: string[] | null;
  label: string;
}): Promise<WriteAgentTrustedRelayHooksResult> {
  const trimmed = params.agentId.trim();
  if (!trimmed) {
    return { ok: false, error: "missing_agent_id", message: "agentId is required." };
  }
  const agentId = normalizeAgentId(trimmed);
  if (agentId === ENGRAM_AGENT_ID) {
    return {
      ok: false,
      error: "protected_system_agent",
      message: "Engram's system configuration is fixed; trusted relay hooks cannot be set on it.",
    };
  }
  const normalized = normalizeTrustedRelayHooksValue(params.hooks);
  if (!normalized.ok) {
    return { ok: false, error: "invalid_hooks", message: normalized.reason };
  }
  const nextHooks = normalized.hooks;

  let notFound = false;
  let invalidHooksReason: string | null = null;
  let staleReason: string | null = null;
  let unchanged = false;

  await mutateConfigFile(
    (fresh) => {
      const list = Array.isArray(fresh.agents?.list)
        ? (fresh.agents.list as Array<{ id?: string; trustedRelayHooks?: string[] }>)
        : null;
      const entry = list?.find((item) => typeof item?.id === "string" && normalizeAgentId(item.id) === agentId);
      if (!entry) {
        notFound = true;
        return SKIP_WRITE;
      }
      const policy = validateTrustedRelayHooksAgainstConfig(nextHooks, fresh);
      if (!policy.ok) {
        invalidHooksReason = policy.reason;
        return SKIP_WRITE;
      }
      const current = readCanonicalTrustedRelayHooks(entry.trustedRelayHooks);
      if (params.expectedPrevious !== undefined && !sameTrustedRelayHooks(current, params.expectedPrevious)) {
        staleReason = `${agentId}'s trusted relay hooks changed since this was asked. Ask again.`;
        return SKIP_WRITE;
      }
      if (sameTrustedRelayHooks(current, nextHooks)) {
        unchanged = true;
        return SKIP_WRITE;
      }
      if (nextHooks === null) {
        delete entry.trustedRelayHooks;
      } else {
        entry.trustedRelayHooks = [...nextHooks];
      }
      return true;
    },
    { label: params.label },
  );

  if (notFound) {
    return { ok: false, error: "agent_not_found", message: `No agent with id '${agentId}'.` };
  }
  if (invalidHooksReason) {
    return { ok: false, error: "invalid_hooks", message: invalidHooksReason };
  }
  if (staleReason) {
    return { ok: false, error: "stale_request", message: staleReason };
  }
  if (!unchanged) {
    emitAgentsUpdated({ action: "update_agent", agentId });
  }
  return {
    ok: true,
    agentId,
    hooks: nextHooks,
    changed: !unchanged,
  };
}

/**
 * Permission-request check (called on raise AND on restart restore): verifies
 * the target agent exists and its live `trustedRelayHooks` matches
 * `expectedPrevious`.
 */
export function checkTrustedRelayHooksRequest(
  agentId: string,
  change: TrustedRelayHooksRequestChange,
  cfg: PlayerOneConfig = loadConfig(),
): string | null {
  const current = readAgentTrustedRelayHooks(agentId, cfg);
  if (!current.ok) {
    return current.message;
  }
  const normalized = normalizeTrustedRelayHooksValue(change.hooks);
  if (!normalized.ok) {
    return normalized.reason;
  }
  const policy = validateTrustedRelayHooksAgainstConfig(normalized.hooks, cfg);
  if (!policy.ok) {
    return policy.reason;
  }
  if (!sameTrustedRelayHooks(current.hooks, change.expectedPrevious)) {
    return `${current.agentId}'s trusted relay hooks changed since this was asked`;
  }
  return null;
}

/**
 * Permission-request apply (called only after the operator approves the card):
 * writes the exact normalized `hooks` through the one shared writer, failing
 * closed with `PermissionRequestStaleError` if config moved underneath the card.
 */
export async function applyTrustedRelayHooksRequest(params: {
  agentId: string;
  change: TrustedRelayHooksRequestChange;
}): Promise<void> {
  const result = await writeAgentTrustedRelayHooks({
    agentId: params.agentId,
    hooks: params.change.hooks,
    expectedPrevious: params.change.expectedPrevious,
    label: "permission-request/trusted-relay-hooks",
  });
  if (!result.ok) {
    if (result.error === "stale_request") {
      throw new PermissionRequestStaleError(`Nothing was changed: ${result.message}`, "uses");
    }
    throw new Error(`Nothing was changed: ${result.message}`);
  }
}

type RpcHost = {
  registerGatewayMethod: (
    name: string,
    handler: (ctx: {
      params?: unknown;
      client?: GatewayClient | null;
      respond: (ok: boolean, payload?: unknown) => void;
    }) => unknown,
  ) => void;
};

/**
 * Register the operator's Agents-page RPCs for per-agent `outsideRelayTargets`.
 * Both methods are ADMIN-scoped in `gateway/method-scopes.ts`: no software
 * caller, app credential, or agent tool can reach them.
 */
export function registerOutsideRelayTargetsRpcs(api: RpcHost): void {
  api.registerGatewayMethod("agent.outsideRelayTargets.get", ({ params, respond }) => {
    const agentId =
      typeof (params as { agentId?: unknown } | undefined)?.agentId === "string"
        ? (params as { agentId: string }).agentId
        : "";
    const result = readAgentOutsideRelayTargets(agentId);
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    respond(true, {
      agentId: result.agentId,
      targets: result.targets,
      defaults: result.defaults,
    });
  });

  api.registerGatewayMethod("agent.outsideRelayTargets.set", async ({ params, client, respond }) => {
    if (isAgentConfigWriter(client)) {
      respond(false, {
        error: "operator_only",
        message: OUTSIDE_RELAY_AGENT_WRITE_REFUSAL,
      });
      return;
    }
    const p = (params ?? {}) as { agentId?: unknown; targets?: unknown };
    const agentId = typeof p.agentId === "string" ? p.agentId : "";
    const result = await writeAgentOutsideRelayTargets({
      agentId,
      targets: p.targets,
      label: "gateway/agent.outsideRelayTargets.set",
    });
    if (!result.ok) {
      respond(false, { error: result.error, message: result.message });
      return;
    }
    respond(true, {
      agentId: result.agentId,
      targets: result.targets,
      defaults: result.defaults,
      changed: result.changed,
    });
  });
}
