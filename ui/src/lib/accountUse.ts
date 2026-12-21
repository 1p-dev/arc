/**
 * Shared wire types, parsers, and copy helpers for an account's "Use in Arc"
 * master switch, its capability switches (agents, unattended work, other
 * people's use), and its vendor data-training facts.
 *
 * Provider-free by design: defaults, warnings, links, and training facts arrive
 * from the runtime catalogue over `onboard.status`. No provider name or id is
 * hardcoded here.
 */

import { outsideLossWords } from "./provider-kinds";

export const ACCOUNT_USE_SWITCHES = ["arc", "agents", "unattended", "others"] as const;
export type AccountUseSwitch = (typeof ACCOUNT_USE_SWITCHES)[number];

export function isAccountUseSwitch(value: unknown): value is AccountUseSwitch {
  return typeof value === "string" && (ACCOUNT_USE_SWITCHES as readonly string[]).includes(value);
}

export type AccountUseSetting = {
  allowed: boolean;
  by: string;
  at: string;
};

export interface AccountUseLinks {
  label: string;
  urls: string[];
}

export interface AccountUseState {
  allowed: boolean;
  default: "on" | "off";
  setting?: AccountUseSetting;
  /** Who set it, by name, when an agent did. */
  setterName?: string;
  note?: string;
  noteLinks?: AccountUseLinks;
  warning?: string;
  warningLinks?: AccountUseLinks;
  /** Month the vendor's pages were last checked (YYYY-MM). */
  checkedAt?: string;
}

export interface AccountUsesView {
  arc?: AccountUseState;
  agents?: AccountUseState;
  unattended?: AccountUseState;
  others?: AccountUseState;
}

export type TrainingStatus = "yes" | "no" | "if_on" | "unknown";

export interface AccountTrainingInfo {
  trains: TrainingStatus;
  setting?: string;
  steps?: string[];
  link?: string;
  linkLabel?: string;
  note?: string;
  checkedAt?: string;
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const safeHttpsUrl = (value: unknown): string | undefined =>
  typeof value === "string" && /^https:\/\//u.test(value.trim()) ? value.trim() : undefined;

function parseSetting(value: unknown): AccountUseSetting | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const by = nonEmpty(raw.by);
  const at = nonEmpty(raw.at);
  if (typeof raw.allowed !== "boolean" || !by || !at || !Number.isFinite(Date.parse(at))) {
    return undefined;
  }
  return { allowed: raw.allowed, by, at };
}

function parseLinks(value: unknown): AccountUseLinks | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { label?: unknown; urls?: unknown };
  const label = nonEmpty(raw.label);
  const urls = Array.isArray(raw.urls)
    ? raw.urls.map(safeHttpsUrl).filter((url): url is string => Boolean(url))
    : [];
  if (!label || urls.length === 0) return undefined;
  return { label, urls };
}

export function parseAccountUseState(value: unknown): AccountUseState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.allowed !== "boolean" || (raw.default !== "on" && raw.default !== "off")) {
    return undefined;
  }
  const setting = parseSetting(raw.setting);
  const setterName = setting ? nonEmpty(raw.setterName) : undefined;
  const note = nonEmpty(raw.note);
  const noteLinks = note ? parseLinks(raw.noteLinks) : undefined;
  const warning = nonEmpty(raw.warning);
  const warningLinks = parseLinks(raw.warningLinks);
  const checkedAt = nonEmpty(raw.checkedAt);
  return {
    allowed: raw.allowed,
    default: raw.default,
    ...(setting ? { setting } : {}),
    ...(setterName ? { setterName } : {}),
    ...(note ? { note } : {}),
    ...(noteLinks ? { noteLinks } : {}),
    ...(warning ? { warning } : {}),
    ...(warningLinks ? { warningLinks } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}

export function parseAccountUses(value: unknown, legacyAgentUse?: unknown): AccountUsesView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const arc = parseAccountUseState(raw.arc);
  const agents = parseAccountUseState(raw.agents) ?? parseAccountUseState(legacyAgentUse);
  const unattended = parseAccountUseState(raw.unattended);
  const others = parseAccountUseState(raw.others);
  if (!arc && !agents && !unattended && !others) return undefined;
  return {
    ...(arc ? { arc } : {}),
    ...(agents ? { agents } : {}),
    ...(unattended ? { unattended } : {}),
    ...(others ? { others } : {}),
  };
}

export function parseAccountTraining(value: unknown): AccountTrainingInfo | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const trains = raw.trains;
  if (trains !== "yes" && trains !== "no" && trains !== "if_on" && trains !== "unknown") {
    return undefined;
  }
  const setting = nonEmpty(raw.setting);
  const steps = Array.isArray(raw.steps)
    ? raw.steps.map(nonEmpty).filter((step): step is string => Boolean(step))
    : undefined;
  const link = safeHttpsUrl(raw.link);
  const linkLabel = link ? nonEmpty(raw.linkLabel) : undefined;
  const note = nonEmpty(raw.note);
  const checkedAt = nonEmpty(raw.checkedAt);
  return {
    trains,
    ...(setting ? { setting } : {}),
    ...(steps && steps.length > 0 ? { steps } : {}),
    ...(link ? { link } : {}),
    ...(linkLabel ? { linkLabel } : {}),
    ...(note ? { note } : {}),
    ...(checkedAt ? { checkedAt } : {}),
  };
}

/** True when the account's "Use in Arc" master switch is explicitly off. */
export function isAccountNotUsedInArc(uses: AccountUsesView | undefined): boolean {
  return uses?.arc?.allowed === false;
}

const MONTH_YEAR = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** Format "2026-12" or "2026-12-06" as "December 2026". Returns undefined when unparseable. */
export function formatCheckedAt(iso: string | undefined): string | undefined {
  const trimmed = iso?.trim();
  if (!trimmed) return undefined;
  const monthMatch = /^(\d{4})-(\d{2})(?:-\d{2})?$/u.exec(trimmed);
  if (!monthMatch) return undefined;
  const year = Number(monthMatch[1]);
  const month = Number(monthMatch[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return undefined;
  return MONTH_YEAR.format(new Date(Date.UTC(year, month - 1, 1)));
}

/** Short first sentence of a vendor warning for the compact off-by-default line. */
export function shortWarningText(warning: string | undefined): string | undefined {
  const trimmed = warning?.trim();
  if (!trimmed) return undefined;
  const dot = trimmed.indexOf(". ");
  if (dot > 0 && dot <= 140) return trimmed.slice(0, dot + 1);
  return trimmed;
}

/**
 * Find human-readable computer names where the same account email is also signed
 * in as a machine account for the same provider. Runs only for providers whose
 * catalogue defaults Use in Arc to "off" (provider-free; never returns node ids).
 */
export function matchingMachineComputers(params: {
  provider: string;
  email?: string;
  arcUseDefault?: "on" | "off";
  machineRows: ReadonlyArray<{
    provider: string;
    email?: string;
    computerName?: string;
  }>;
}): string[] {
  if (params.arcUseDefault !== "off") return [];
  const email = params.email?.trim().toLowerCase();
  const provider = params.provider.trim().toLowerCase();
  if (!email || !provider) return [];
  const names = new Set<string>();
  for (const row of params.machineRows) {
    if (row.provider.trim().toLowerCase() !== provider) continue;
    if (row.email?.trim().toLowerCase() !== email) continue;
    const computer = row.computerName?.trim();
    if (computer) names.add(computer);
  }
  return [...names];
}

function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/**
 * Extra warning sentence when the same email is also signed in on one or more
 * paired computers. Provider-free: callers pass the provider or app label.
 */
export function machineOverlapLine(appName: string, computers: readonly string[]): string | undefined {
  if (computers.length === 0) return undefined;
  const label = appName.trim() || "its desktop app";
  return `This account is also used by ${label} on ${joinList(computers)}. Using it here too raises the risk.`;
}

/** Display text for the "Trains on your data" row. */
export function trainingSummaryLabel(
  training: AccountTrainingInfo | undefined,
  vendorName: string,
): string {
  if (!training) return "Not known";
  switch (training.trains) {
    case "yes":
      return "Yes";
    case "no":
      return "No";
    case "if_on":
      return `Only if switched on in ${vendorName}`;
    case "unknown":
      return "Not known";
  }
}

export function displayLinkHost(url: string): string {
  return url.replace(/^https:\/\//u, "");
}

/** One-line setter/status summary for capability switches (unattended, others). */
export function capabilityStatusLine(view: AccountUseState, defaultOnText: string): string {
  if (!view.setting) {
    return view.allowed ? defaultOnText : "Off by default.";
  }
  const date = new Date(view.setting.at).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const state = view.setting.allowed ? "On" : "Off";
  // The upgrade to the switches recorded it (canon ACCOUNT_USE_BY_UPGRADE): nobody to name, so never "an agent".
  if (view.setting.by === "upgrade") return `${state} since ${date}, set by the upgrade.`;
  const by =
    view.setting.by === "operator"
      ? "you"
      : view.setterName || (/^agent:([^:\s]+):/u.exec(view.setting.by)?.[1] ?? "an agent");
  return `${state} since ${date}, by ${by}.`;
}

/**
 * What "Other people's use" off takes away, under the switch of an account
 * that can bill: nothing at all in an outsider's chat, side calls included
 * (Frank, 7 Dec 2026 08:43, "enforce it fully"), listing the kinds the account
 * serves (its Used for kinds, from the catalogue), never a fixed list.
 */
export function othersCaption(kinds: readonly string[]): string {
  const lost = outsideLossWords(kinds);
  return `When off, this account does nothing in contacts', callers' and public agents' chats${lost ? `: no ${lost}` : ""}.`;
}
