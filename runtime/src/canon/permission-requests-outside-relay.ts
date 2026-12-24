/**
 * The `outside-relay-targets` permission request (T-1210): an agent asks the
 * operator to set or clear one agent's `outsideRelayTargets` (the canonical
 * `agent:<id>:subagent:<id>` sessions that outside turns — webhooks, cron jobs,
 * email, and contacts — on that agent may message across the outside team-chat
 * fence).
 *
 * Raised only by `site_admin update_agent` when `updates` carries
 * `outsideRelayTargets`. An agent can never write `outsideRelayTargets` on its
 * own; the operator answers on a non-blocking confirm card in chat (and bell
 * fallback), naming the agent, the exact target sessions, and what outside
 * turns could then reach.
 */

import {
  normalizeOutsideRelayTargetsList,
  normalizeOutsideRelayTargetsValue,
  normalizeTrustedRelayHooksValue,
} from "./outside-relay-targets.js";

export type OutsideRelayTargetsRequestChange = {
  kind: "outside-relay-targets";
  /**
   * The exact normalized canonical `agent:<id>:subagent:<id>` list to write to
   * `agents.list[<target>].outsideRelayTargets`, or `null` to clear the
   * per-agent override (falling back to `agents.defaults.outsideRelayTargets`).
   */
  targets: string[] | null;
  /**
   * The agent's canonical `outsideRelayTargets` as read when the card was
   * raised, so a concurrent change invalidates the card rather than overwriting
   * silently.
   */
  expectedPrevious: string[] | null;
  /**
   * When `targets === null`, the live canonical `agents.defaults.outsideRelayTargets`
   * that clearing the override falls back to, so the card names what outside
   * turns could then reach.
   */
  inheritedDefaults?: string[];
};

function list(items: readonly string[]): string {
  if (items.length <= 1) {
    return items[0] ?? "";
  }
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Validate and normalize an `outside-relay-targets` change as raised or restored from disk. */
export function normalizeOutsideRelayTargetsRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: OutsideRelayTargetsRequestChange } | { ok: false; reason: string } {
  const normalizedTargets = normalizeOutsideRelayTargetsValue(raw.targets);
  if (!normalizedTargets.ok) {
    return normalizedTargets;
  }
  const normalizedPrev = normalizeOutsideRelayTargetsValue(raw.expectedPrevious);
  if (!normalizedPrev.ok) {
    return { ok: false, reason: `expectedPrevious: ${normalizedPrev.reason}` };
  }
  let inheritedDefaults: string[] | undefined;
  if (normalizedTargets.targets === null && raw.inheritedDefaults !== undefined) {
    const normalizedDefaults = normalizeOutsideRelayTargetsList(raw.inheritedDefaults);
    if (!normalizedDefaults.ok) {
      return { ok: false, reason: `inheritedDefaults: ${normalizedDefaults.reason}` };
    }
    if (normalizedDefaults.targets.length > 0) {
      inheritedDefaults = normalizedDefaults.targets;
    }
  }
  return {
    ok: true,
    change: {
      kind: "outside-relay-targets",
      targets: normalizedTargets.targets,
      expectedPrevious: normalizedPrev.targets,
      ...(inheritedDefaults ? { inheritedDefaults } : {}),
    },
  };
}

/**
 * Who reaches a chat on the list, as the end of the card's sentence: every outside start the team-chat fence reads
 * the list for (`team-chat/target.ts`). An app on the API is held to its own session tree and never reads the list,
 * and the operator's own phone call is inside once its PIN is confirmed.
 */
function whenOutsideStarts(subjectIs: string): string {
  return (
    `when ${subjectIs} started by a webhook, an email, a contact, another person's phone call, another Arc instance, ` +
    "or a scheduled job that one of them set or whose maker isn't recorded"
  );
}

/**
 * What approving lets the target agent do, as the end of
 * "Mai asks to let Local Lead <this>" (or "Local Lead asks to <this>").
 * Names the exact target sessions and what outside turns could then reach.
 */
export function describeOutsideRelayTargetsChangeAsked(change: OutsideRelayTargetsRequestChange): string {
  if (change.targets === null) {
    if (change.inheritedDefaults && change.inheritedDefaults.length > 0) {
      return (
        `clear its own list of chats that outside messages can reach and use the site default (${list(change.inheritedDefaults)}), ` +
        `so it can message those chats ${whenOutsideStarts("it is")}`
      );
    }
    return `clear its list of chats that outside messages can reach, so it can no longer message them ${whenOutsideStarts("it is")}`;
  }
  if (change.targets.length === 0) {
    return `empty its list of chats that outside messages can reach, so it can't message any chat on it or on the site default list ${whenOutsideStarts("it is")}`;
  }
  return `message ${list(change.targets)} ${whenOutsideStarts("it is")}`;
}

/** What the asking agent is told once the card is settled; `self` when it asked for itself. */
export function describeOutsideRelayTargetsRequestOutcome(
  parties: { target: string; self: boolean },
  change: OutsideRelayTargetsRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const who = parties.self ? "you" : parties.target;
  const whose = parties.self ? "your" : `${parties.target}'s`;
  const asked = describeOutsideRelayTargetsChangeAsked(change);
  switch (status) {
    case "approved":
      if (change.targets === null) {
        return `The operator approved your request: ${whose} own list of chats that outside messages can reach (outsideRelayTargets) was cleared. Continue the task.`;
      }
      if (change.targets.length === 0) {
        return `The operator approved your request: ${whose} list of chats that outside messages can reach (outsideRelayTargets) is now empty, blocking the site default list too. Continue the task.`;
      }
      return `The operator approved your request: ${whenOutsideStarts(parties.self ? "you are" : `${parties.target} is`)}, ${parties.self ? "you" : "it"} can now message ${list(change.targets)}. Continue the task.`;
    case "denied":
      return `The operator said no to letting ${who} ${asked}. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to let ${who} ${asked} in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}

export type TrustedRelayHooksRequestChange = {
  kind: "trusted-relay-hooks";
  /**
   * The exact normalized namespaced hook IDs (`webhook:whk_...` or
   * `mapping:<id>`) to write to `agents.list[<target>].trustedRelayHooks`, or
   * `null` to clear the setting.
   */
  hooks: string[] | null;
  /**
   * The agent's canonical `trustedRelayHooks` as read when the card was raised,
   * so a concurrent change invalidates the card rather than overwriting silently.
   */
  expectedPrevious: string[] | null;
  /**
   * Optional human-readable description per hook ID (endpoint name/path or
   * mapping match path and agent) shown beside the ID on the confirm card.
   */
  hookLabels?: Record<string, string>;
};

/** Validate and normalize a `trusted-relay-hooks` change as raised or restored from disk. */
export function normalizeTrustedRelayHooksRequestChange(
  raw: Record<string, unknown>,
): { ok: true; change: TrustedRelayHooksRequestChange } | { ok: false; reason: string } {
  const normalizedHooks = normalizeTrustedRelayHooksValue(raw.hooks);
  if (!normalizedHooks.ok) {
    return normalizedHooks;
  }
  const normalizedPrev = normalizeTrustedRelayHooksValue(raw.expectedPrevious);
  if (!normalizedPrev.ok) {
    return { ok: false, reason: `expectedPrevious: ${normalizedPrev.reason}` };
  }
  let hookLabels: Record<string, string> | undefined;
  if (raw.hookLabels !== undefined && normalizedHooks.hooks && normalizedHooks.hooks.length > 0) {
    if (!raw.hookLabels || typeof raw.hookLabels !== "object" || Array.isArray(raw.hookLabels)) {
      return { ok: false, reason: "hookLabels must be an object mapping hook IDs to short labels" };
    }
    const allowedKeys = new Set(normalizedHooks.hooks);
    const cleaned: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw.hookLabels as Record<string, unknown>)) {
      if (!allowedKeys.has(key)) {
        return { ok: false, reason: `hookLabels contains unknown hook ID ${JSON.stringify(key)}` };
      }
      if (typeof value !== "string" || !value.trim() || value.trim().length > 160 || /[\r\n]/u.test(value)) {
        return { ok: false, reason: `hookLabels[${key}] must be a short single-line description` };
      }
      cleaned[key] = value.trim();
    }
    if (Object.keys(cleaned).length > 0) {
      hookLabels = cleaned;
    }
  }
  return {
    ok: true,
    change: {
      kind: "trusted-relay-hooks",
      hooks: normalizedHooks.hooks,
      expectedPrevious: normalizedPrev.hooks,
      ...(hookLabels ? { hookLabels } : {}),
    },
  };
}

function formatHookForCard(hookId: string, hookLabels?: Readonly<Record<string, string>>): string {
  const label = hookLabels?.[hookId]?.trim();
  return label ? `${hookId} (${label})` : hookId;
}

/**
 * What approving lets the target agent do, as the end of
 * "Mai asks to let Local Lead <this>" (or "Local Lead asks to <this>").
 * States plainly that the woken target acts with its own rights.
 */
export function describeTrustedRelayHooksChangeAsked(change: TrustedRelayHooksRequestChange): string {
  if (change.hooks === null) {
    return "clear its trusted relay hooks so webhook relays no longer wake relay targets with their own rights";
  }
  if (change.hooks.length === 0) {
    return "set trusted relay hooks to empty so webhook relays wake relay targets only as outside turns";
  }
  const named = change.hooks.map((id) => formatHookForCard(id, change.hookLabels));
  return (
    `trust webhook relays from ${list(named)} so an approved relay target wakes and acts with its own rights ` +
    "(such as exec, timer, and teammate_send; hooks carrying email cannot be named)"
  );
}

/** What the asking agent is told once a `trusted-relay-hooks` card is settled. */
export function describeTrustedRelayHooksRequestOutcome(
  parties: { target: string; self: boolean },
  change: TrustedRelayHooksRequestChange,
  status: "approved" | "denied" | "expired",
): string {
  const who = parties.self ? "you" : parties.target;
  const asked = describeTrustedRelayHooksChangeAsked(change);
  switch (status) {
    case "approved":
      if (change.hooks === null) {
        return `The operator approved your request: ${who}'s trustedRelayHooks setting was cleared. Continue the task.`;
      }
      if (change.hooks.length === 0) {
        return `The operator approved your request: ${who}'s trustedRelayHooks is now empty; webhook relays will wake relay targets as outside turns. Continue the task.`;
      }
      return (
        `The operator approved your request: webhook relays from ${list(change.hooks)} on ${who} ` +
        "now wake approved operator relay targets with their own rights. Continue the task."
      );
    case "denied":
      return `The operator said no to letting ${who} ${asked}. Nothing changed. Continue the task without it.`;
    case "expired":
      return (
        `Nobody answered the request to let ${who} ${asked} in time, so nothing changed. ` +
        "Continue the task without it, and ask again only if you still need it."
      );
  }
}
