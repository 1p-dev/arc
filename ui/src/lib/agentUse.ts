/**
 * An account's "Let my agents use it" switch (A-1127-11): whether the person's coding-harness agents may use the
 * account, or only the person driving it. `onboard.status` gives it on each row a coding harness can use
 * (`agentUse`), with the provider's own default and note; the switch writes `providers.setAgentUse`.
 *
 * The label and who-set-it word are the runtime canon's (`runtime/src/canon/agent-use.ts`), copied because the UI
 * cannot import the canon and pinned by its `agent-use.ui-parity.test.ts`. No provider is named here: a provider's
 * default and note come over the wire from its own source.
 */

/** What the switch is called. */
export const AGENT_USE_SWITCH_LABEL = "Let my agents use it";

/** Who set the switch, when the operator set it from Accounts. */
export const AGENT_USE_BY_OPERATOR = "operator";

export type AgentUseSetting = { allowed: boolean; by: string; at: string };

/** An account's switch as the row shows it. */
export interface AgentUseView {
  allowed: boolean;
  default: "on" | "off";
  setting?: AgentUseSetting;
  note?: string;
  noteLinks?: { label: string; urls: string[] };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value : undefined);

function parseSetting(value: unknown): AgentUseSetting | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const by = text(raw.by);
  const at = text(raw.at);
  if (typeof raw.allowed !== "boolean" || !by || !at || !Number.isFinite(Date.parse(at))) return undefined;
  return { allowed: raw.allowed, by, at };
}

/** A well-formed `agentUse` from the wire, or nothing: a row without one has no switch. */
export function parseAgentUse(value: unknown): AgentUseView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (typeof raw.allowed !== "boolean" || (raw.default !== "on" && raw.default !== "off")) return undefined;
  const setting = parseSetting(raw.setting);
  const note = text(raw.note);
  const links = raw.noteLinks as { label?: unknown; urls?: unknown } | undefined;
  const label = text(links?.label);
  const urls = Array.isArray(links?.urls)
    ? links.urls.filter((url): url is string => typeof url === "string" && /^https:\/\//u.test(url))
    : [];
  return {
    allowed: raw.allowed,
    default: raw.default,
    ...(setting ? { setting } : {}),
    ...(note ? { note } : {}),
    ...(note && label && urls.length > 0 ? { noteLinks: { label, urls } } : {}),
  };
}

/** Who set it, as the row says it: "you" for the operator, else the session that confirmed it. */
export function agentUseSetter(by: string): string {
  if (by === AGENT_USE_BY_OPERATOR) return "you";
  const cut = by.indexOf(": ");
  return cut > 0 ? by.slice(0, cut) : by;
}

/** The line under the switch: "On since 27 Nov 2026, by you.", or "Off by default" while nobody has set it. */
export function agentUseStatusLine(view: AgentUseView, locale?: string): string {
  if (!view.setting) return view.default === "on" ? "On by default" : "Off by default";
  const date = new Date(view.setting.at).toLocaleDateString(locale ?? "en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  return `${view.setting.allowed ? "On" : "Off"} since ${date}, by ${agentUseSetter(view.setting.by)}.`;
}

/** A link as the note shows it: its host and path. */
export function agentUseLinkText(url: string): string {
  return url.replace(/^https:\/\//u, "");
}
