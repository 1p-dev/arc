/**
 * Canon fact: what an account may be used for, switch by switch (Use in Arc, T-1206; Frank, 6 Dec 2026, 16:34 to 17:18:
 * "never used for chat, or by internal routing", "off by default, which has a confirm").
 *
 * Four switches per account, each recorded with who set it and when (`AccountUseSetting`), each else taking its
 * provider's default:
 * - `arc`: "Use in Arc". Off, Arc never uses the account: not when picked, not by an agent, for no kind and no caller,
 *   and makes no call about it (Test, usage reads, probes). One reason in the availability verdict decides it
 *   (`availability-verdict.ts`, `not_used_in_arc`). An account Arc never sends a call with (a sign-in held on a computer,
 *   `machine-sign-in.ts`) has no such switch.
 * - `agents`: "Let my agents use it" (A-1127-11, 27 Nov 2026), whose rule is `agents/harness-permissions/agent-use.ts`.
 * - `unattended`: work nobody is watching (scheduled jobs, flows, overnight runs).
 * - `others`: work that came from outside (contacts, callers, peers, public agents).
 *
 * The defaults are the provider's own, never written here: its catalogue file's `account` block (`arcUseDefault`,
 * `agentUseDefault`, `unattended: false`, `othersUseDefault`, with the warning and note shown beside the switch), else
 * for agent use the sign-in hook of the harness whose accounts they are; when nothing says, on. No provider is named
 * here (providers are extensions; `account-use.provider-free.test.ts`).
 *
 * The stored maps are the auth store's `arcUse`, `agentUse`, `unattendedUse` and `othersUse`, beside `operatorDisabled`
 * and never on the credential; `agents/auth-profiles/account-use.ts` is their one reader and writer. This module imports
 * nothing.
 */

/** The switches, in the order the account window shows them. */
export const ACCOUNT_USE_SWITCHES = ["arc", "agents", "unattended", "others"] as const;
export type AccountUseSwitch = (typeof ACCOUNT_USE_SWITCHES)[number];

export function isAccountUseSwitch(value: unknown): value is AccountUseSwitch {
  return typeof value === "string" && (ACCOUNT_USE_SWITCHES as readonly string[]).includes(value);
}

/** The auth-store map each switch is kept in (`agents/auth-profiles/types.ts`). */
export const ACCOUNT_USE_STORE_KEYS = {
  arc: "arcUse",
  agents: "agentUse",
  unattended: "unattendedUse",
  others: "othersUse",
} as const satisfies Record<AccountUseSwitch, string>;
export type AccountUseStoreKey = (typeof ACCOUNT_USE_STORE_KEYS)[AccountUseSwitch];

/** Every store map of the switches, for the bulk writers that must carry each one. */
export const ACCOUNT_USE_STORE_KEY_LIST: readonly AccountUseStoreKey[] = ACCOUNT_USE_SWITCHES.map(
  (kind) => ACCOUNT_USE_STORE_KEYS[kind],
);

/** What each switch is called, on Accounts and in a refusal that names it. */
export const ACCOUNT_USE_LABELS: Record<AccountUseSwitch, string> = {
  arc: "Use in Arc",
  agents: "Let my agents use it",
  unattended: "Unattended work",
  others: "Other people's use",
};

export const ACCOUNT_USE_DEFAULTS = ["on", "off"] as const;
export type AccountUseDefault = (typeof ACCOUNT_USE_DEFAULTS)[number];

export function isAccountUseDefault(value: unknown): value is AccountUseDefault {
  return typeof value === "string" && (ACCOUNT_USE_DEFAULTS as readonly string[]).includes(value);
}

/** Who set a switch from Accounts. A confirmed agent's `by` is its session and its why; the upgrade's is `upgrade`. */
export const ACCOUNT_USE_BY_OPERATOR = "operator";
/** Who set a switch when the upgrade to the switches recorded it (`agents/auth-profiles/account-use-upgrade.ts`). */
export const ACCOUNT_USE_BY_UPGRADE = "upgrade";

/** One account's switch as somebody set it: allowed or not, who set it, and when (ISO 8601). */
export type AccountUseSetting = { allowed: boolean; by: string; at: string };

/** The longest `by` kept: a session key and one line of why. */
const MAX_BY = 600;

/** A stored setting as one, or undefined for anything malformed, which reads as no setting (the default). */
export function parseAccountUseSetting(value: unknown): AccountUseSetting | undefined {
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

/** Links shown after a note or a warning, under one label. */
export type AccountUseLinks = { label: string; urls: readonly string[] };

/**
 * What a provider's own source says of one switch on its accounts. `warning` is shown at the confirm for turning the
 * switch on while its default is off, with `warningLinks` and `checkedAt` (the month the vendor's own pages were last
 * read, `YYYY-MM`). Absent: the default is on, with nothing to show.
 */
export type AccountUseProviderFacts = {
  default?: AccountUseDefault;
  note?: string;
  noteLinks?: AccountUseLinks;
  warning?: string;
  warningLinks?: AccountUseLinks;
  checkedAt?: string;
};

/** The default when the provider's own source says nothing: on, as before the switches. */
export const ACCOUNT_USE_DEFAULT: AccountUseDefault = "on";

/** One switch on one account as it stands: whether that use is allowed now, and what that comes from. */
export type AccountUseState = {
  allowed: boolean;
  /** The provider's default, which applies while nobody has set the switch. */
  default: AccountUseDefault;
  /** The switch as somebody set it; absent while the default applies. */
  setting?: AccountUseSetting;
  note?: string;
  noteLinks?: AccountUseLinks;
  warning?: string;
  warningLinks?: AccountUseLinks;
  checkedAt?: string;
};

/**
 * Pure. One switch on an account: its own setting when somebody set it, else its provider's default, else on. The
 * kind is carried for the callers' sake; the rule is the same for every switch.
 */
export function resolveAccountUse(
  _kind: AccountUseSwitch,
  params: { setting?: AccountUseSetting; provider?: AccountUseProviderFacts },
): AccountUseState {
  const facts = params.provider;
  const byDefault = facts?.default ?? ACCOUNT_USE_DEFAULT;
  const note = facts?.note;
  const noteLinks = note ? facts?.noteLinks : undefined;
  const warning = facts?.warning;
  const warningLinks = warning ? facts?.warningLinks : undefined;
  const checkedAt = facts?.checkedAt;
  return {
    allowed: params.setting ? params.setting.allowed : byDefault === "on",
    default: byDefault,
    ...(params.setting ? { setting: params.setting } : {}),
    ...(note ? { note } : {}),
    ...(noteLinks ? { noteLinks } : {}),
    ...(warning ? { warning } : {}),
    ...(warningLinks ? { warningLinks } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}

/**
 * Whether turning a switch on asks first: only when its default is off and its provider gave a warning to show. Turning
 * a switch off never asks (Frank's "confirm, don't lock down": the operator's own switch is the one thing that refuses).
 */
export function accountUseOnNeedsConfirm(state: Pick<AccountUseState, "default" | "warning">): boolean {
  return state.default === "off" && Boolean(state.warning);
}

/** The refusals the switches give, as the availability verdict names them (`availability-verdict.ts`). */
export type AccountUseRefusalReason = "not_used_in_arc" | "not_for_unattended" | "not_for_others";

/**
 * Who reads a refusal: `outside` only when the turn it answers is an outsider's (a contact, a caller, a peer, a public
 * agent), or an unknown turn, which is judged outside. Anything else is the operator's own reading.
 */
export type AccountUseRefusalAudience = { outside?: boolean };

/**
 * What an outsider is told (T-1207 Done Gate): the reason only. No account, no key, no provider and no "turn it on",
 * since the reader cannot turn anything on and the account's name is the operator's.
 */
const OUTSIDER_REFUSAL_SENTENCES: Readonly<Record<AccountUseRefusalReason, string>> = {
  not_used_in_arc: "This isn't used in this chat.",
  not_for_unattended: "This isn't used for unattended work.",
  not_for_others: "This isn't used for other people's chats.",
};

/**
 * The one sentence a refusal gives. To the operator it names the account ("This account" when unnamed) and where to
 * turn it on; to an outsider (`audience.outside === true`, and only then) it gives the reason alone.
 */
export function accountUseRefusalSentence(
  reason: AccountUseRefusalReason,
  accountName: string | undefined,
  audience?: AccountUseRefusalAudience,
): string {
  if (audience?.outside === true) {
    return OUTSIDER_REFUSAL_SENTENCES[reason];
  }
  const name = accountName?.trim() || "This account";
  switch (reason) {
    case "not_used_in_arc":
      return `${name} is not used in Arc. Turn it on in its account window.`;
    case "not_for_unattended":
      return `${name} is not used for unattended work. Turn it on in its account window.`;
    case "not_for_others":
      return `${name} is not used for other people's work. Turn it on in its account window.`;
  }
}

/** "Last checked: December 2026" from a `YYYY-MM` month, or undefined for anything else. */
export function accountUseCheckedLine(checkedAt: string | undefined): string | undefined {
  const match = /^(\d{4})-(\d{2})$/.exec(checkedAt ?? "");
  if (!match) {
    return undefined;
  }
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    return undefined;
  }
  const name = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ][month - 1];
  return `Last checked: ${name} ${match[1]}`;
}
