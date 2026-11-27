/**
 * Canon fact: whether an account may be used by agents, or only by a person driving it (A-1127-11; Frank, 27 Nov 2026:
 * a switch that tells customers when a provider's terms want them driving it interactively, and lets them allow or
 * disallow agents; off for everyone, new accounts included, where the provider says so; widened the same morning to
 * every sign-in account).
 *
 * - The switch ("Let my agents use it") is set per account, by the operator on Accounts or by an agent through the
 *   confirm step, and recorded with who set it and when (`AgentUseSetting`). An account with no setting takes its
 *   provider's default.
 * - The default is the provider's own, never written here: its model catalogue file's (`account.agentUseDefault`, with
 *   `account.agentUseNote` shown beside the switch), or, for a provider with no file, the sign-in hook of the harness
 *   whose accounts they are (`HarnessSignIn.agentUseSwitch`). When neither says, it is on, as it was before the switch
 *   (Frank, 27 Nov 2026: providers are extensions that can be swapped, so no provider is named here).
 * - It binds coding-harness agents only (`agents/harness-permissions/agent-use.ts`): a person's own chat with the agent
 *   may always use the account.
 *
 * The UI cannot import this; its copies are pinned by `agent-use.ui-parity.test.ts`. This module imports nothing.
 */

/** What the switch is called, on Accounts and in the refusal that names it. */
export const AGENT_USE_SWITCH_LABEL = "Let my agents use it";

export const AGENT_USE_DEFAULTS = ["on", "off"] as const;
export type AgentUseDefault = (typeof AGENT_USE_DEFAULTS)[number];

export function isAgentUseDefault(value: unknown): value is AgentUseDefault {
  return typeof value === "string" && (AGENT_USE_DEFAULTS as readonly string[]).includes(value);
}

/** Who set the switch, when the operator set it from Accounts. A confirmed agent's is its session and its why. */
export const AGENT_USE_BY_OPERATOR = "operator";

/** One account's switch as somebody set it: whether agents may use it, who set it, and when (ISO 8601). */
export type AgentUseSetting = { allowed: boolean; by: string; at: string };

/** The longest `by` kept: a session key and one line of why. */
const MAX_BY = 600;

/** A stored setting as one, or undefined for anything malformed, which reads as no setting (the default). */
export function parseAgentUseSetting(value: unknown): AgentUseSetting | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { allowed, by, at } = value as Record<string, unknown>;
  if (typeof allowed !== "boolean" || typeof by !== "string" || !by.trim() || typeof at !== "string") {
    return undefined;
  }
  if (!Number.isFinite(Date.parse(at))) {
    return undefined;
  }
  return { allowed, by: by.trim().slice(0, MAX_BY), at };
}

/** Links shown after a note, under one label. */
export type AgentUseNoteLinks = { label: string; urls: readonly string[] };

/**
 * What a provider's own source says of its accounts' switch: its catalogue file (`account.agentUseDefault`,
 * `account.agentUseNote`), or, for a provider with no file, the sign-in hook of the harness whose accounts they are
 * (`HarnessSignIn.agentUseSwitch`). Absent: the default is on.
 */
export type AgentUseProviderFacts = { default?: AgentUseDefault; note?: string; noteLinks?: AgentUseNoteLinks };

/** The default when neither the catalogue nor a sign-in hook says: agents may use the account, as before the switch. */
export const AGENT_USE_DEFAULT: AgentUseDefault = "on";

/** An account's switch as it stands: whether agents may use it now, and what that comes from. */
export type AgentUseState = {
  allowed: boolean;
  /** The provider's default, which applies while nobody has set the switch. */
  default: AgentUseDefault;
  /** The switch as somebody set it; absent while the default applies. */
  setting?: AgentUseSetting;
  /**
   * Who set it, as the Accounts row names them: the agent's name (else its id) when an agent set it, never its session
   * key or its why (Frank, 27 Nov 2026: no ids in what he sees). Absent when the operator set it (the row says "you")
   * and while the default applies. Added where the row is built (`gateway/server-methods/onboard-agent-use.ts`).
   */
  setterName?: string;
  note?: string;
  noteLinks?: AgentUseNoteLinks;
};

/**
 * Pure. An account's switch: its own setting when somebody set it, else its provider's default, as its catalogue file or
 * its harness's sign-in hook gives it, else on.
 */
export function resolveAgentUse(params: {
  setting?: AgentUseSetting;
  provider?: AgentUseProviderFacts;
}): AgentUseState {
  const byDefault = params.provider?.default ?? AGENT_USE_DEFAULT;
  const note = params.provider?.note;
  const noteLinks = note ? params.provider?.noteLinks : undefined;
  return {
    allowed: params.setting ? params.setting.allowed : byDefault === "on",
    default: byDefault,
    ...(params.setting ? { setting: params.setting } : {}),
    ...(note ? { note } : {}),
    ...(noteLinks ? { noteLinks } : {}),
  };
}
