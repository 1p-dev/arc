import type { ProviderAccount } from "@/gateway/jobsApi";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";

/**
 * The facts the provider detail modal lists about one account, sorted into the
 * two places it draws them: what bills (the left column's Billing card, beside
 * the usage) and who the account is (the right column's Account, Organisation
 * and other cards). Curated per provider shape, with a trailing "Other"
 * section for any detail field the runtime sent that nothing here places, so
 * nothing it returned is silently dropped.
 */

/**
 * One labelled fact. `mono` draws an identifier in the mono face; `verified` adds the provider's verified tick;
 * `action` puts one small button after the value (the Address fact's Change).
 */
export type Fact = {
  label: string;
  value: string;
  mono?: boolean;
  verified?: boolean;
  action?: { label: string; ariaLabel?: string; onClick: () => void };
};

/** A router's address as its account window shows it: set (scheme, host and path) or missing, with how to change it. */
export type AddressFact = { value?: string; onChange?: () => void };

/**
 * The Address fact of a router whose address the user sets (CLIProxyAPI): the host and any path prefix, with the
 * scheme only when it is not https, or "Not set" when the router was saved without one. Change, or Set when missing,
 * opens the router's own connect card on the same account.
 */
export function addressFact(address: AddressFact): Fact {
  const shown = address.value ? shortAddress(address.value) : undefined;
  return {
    label: "Address",
    value: shown ?? "Not set",
    ...(shown ? { mono: true } : {}),
    ...(address.onChange
      ? {
          action: {
            label: shown ? "Change" : "Set",
            ariaLabel: shown ? "Change the router's address" : "Set the router's address",
            onClick: address.onChange,
          },
        }
      : {}),
  };
}

/** "https://router.example.com/team/v1" -> "router.example.com/team/v1"; an http address keeps its scheme. */
export function shortAddress(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol === "http:" ? "http://" : ""}${url.host}${path}`;
  } catch {
    return undefined;
  }
}
/** A titled card of facts, with the one quiet line under its heading. */
export type FactGroup = { title: string; description: string; facts: Fact[] };
export type AccountFacts = { billing: Fact[]; groups: FactGroup[] };

function fmtDate(iso?: string): string | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return undefined;
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

export function fmtDateTime(ms?: number): string | undefined {
  if (!ms || Number.isNaN(ms)) return undefined;
  return new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Humanise a snake_case / camelCase code, e.g. "stripe_subscription" ->
 *  "Stripe Subscription", "computeResidency" -> "Compute Residency". A
 *  two-letter code is a region or country ("us" -> "US"). */
function prettify(s?: string): string | undefined {
  if (!s) return undefined;
  if (/^[a-z]{2}$/i.test(s)) return s.toUpperCase();
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * The line under each card's heading: what the card answers, in a few plain
 * words. Every section of the modal carries one, so the two columns' headings
 * and first cards line up (Frank, 2026-11-14: "so it balances out with the
 * panel on the left").
 */
const GROUP_LINES: Readonly<Record<string, string>> = {
  Organisation: "The organisation the account belongs to.",
  Identifiers: "The provider's own ids for this account.",
  Region: "Where the provider runs your requests.",
  Other: "Anything else the provider reported.",
};

const isClaude = (p: string) => /claude|anthropic/i.test(p);
const isChatGPT = (p: string) => /codex|chatgpt|openai|gpt/i.test(p);

const kept = (facts: (Fact | null)[]): Fact[] =>
  facts.filter((f): f is Fact => f != null && f.value != null && f.value !== "");

/** `credits` is the account's credit balance as the provider's reading sends it ("$4.20"), apart from the plan. */
export function buildAccountFacts(account: ProviderAccount, credits?: string): AccountFacts {
  const d = account.details ?? {};
  const service = account.provider;
  const consumed = new Set<string>();
  const str = (k: string): string | undefined => {
    consumed.add(k);
    const v = d[k];
    return typeof v === "string" && v ? v : undefined;
  };
  const bool = (k: string): boolean | undefined => {
    consumed.add(k);
    const v = d[k];
    return typeof v === "boolean" ? v : undefined;
  };
  const drop = (...keys: string[]) => keys.forEach((k) => consumed.add(k));
  // The account id shows once, under Identifiers; the runtime's copy in the details must not come back under "Other".
  // `viaRef` is an internal router sync hash stored by the runtime on virtual accounts; keep it out of human-facing "Other".
  drop("accountId", "viaRef");

  const text = (label: string, value: string | undefined, mono = false): Fact | null =>
    value ? { label, value, mono } : null;
  const yesNo = (label: string, value: boolean | undefined): Fact | null =>
    value == null ? null : { label, value: value ? "Yes" : "No" };

  // The plan's name as the badge in the window's title has it: a stored label can carry a credit balance.
  const planName = formatPoolPlanLabel(account, account.planLabel);
  const signIn =
    account.profileSource === "oauth" ? "OAuth" : account.profileSource === "api_key" ? "API key" : account.profileSource;

  const groups: FactGroup[] = [];
  const accountLine = account.profileSource === "oauth" ? "Who this sign-in belongs to." : "Who this account belongs to.";
  const group = (title: string, facts: (Fact | null)[]) => {
    const rows = kept(facts);
    const description = title === "Account" ? accountLine : (GROUP_LINES[title] ?? "");
    if (rows.length) groups.push({ title, description, facts: rows });
  };
  let billing: Fact[] = [];

  if (isClaude(service)) {
    // Redundant with the plan / usually empty -- keep them out of "Other".
    drop("hasClaudePro", "hasClaudeMax", "seatTier");
    const displayName = str("displayName");
    const rateLimitTier = str("rateLimitTier");
    group("Account", [
      text("Email", account.email),
      text("Name", account.name ?? displayName),
      text("Plan", planName),
      text("Status", prettify(str("subscriptionStatus"))),
      text("Member since", fmtDate(str("createdAt"))),
      text("Sign-in", signIn),
    ]);
    group("Organisation", [
      text("Organisation", account.orgName),
      text("Type", prettify(str("organizationType"))),
      text("Organisation ID", str("organizationUuid"), true),
    ]);
    billing = kept([
      text("Rate tier", account.rateTier ?? rateLimitTier, true),
      yesNo("Extra usage", bool("hasExtraUsageEnabled")),
      text("Billing type", prettify(str("billingType"))),
      text("Application", str("application")),
    ]);
    group("Identifiers", [text("Account ID", account.accountId ?? str("accountId"), true)]);
  } else if (isChatGPT(service)) {
    drop("accountUserId");
    const verified = bool("emailVerified");
    group("Account", [
      account.email ? { label: "Email", value: account.email, ...(verified ? { verified: true } : {}) } : null,
      text("Plan", planName),
      text("Credits", credits),
      text("Plan type", prettify(str("planType"))),
      yesNo("Email verified", verified),
      text("Sign-in", signIn),
    ]);
    group("Identifiers", [
      text("Account ID", account.accountId ?? str("accountId"), true),
      text("User ID", str("userId"), true),
    ]);
    group("Region", [text("Compute residency", prettify(str("computeResidency")))]);
  } else {
    group("Account", [
      text("Email", account.email),
      text("Plan", planName),
      text("Sign-in", signIn),
    ]);
    group("Identifiers", [text("Account ID", account.accountId ?? str("accountId"), true)]);
  }

  // Anything in details not placed above, surfaced verbatim so the modal
  // reflects everything the runtime returned, not just the curated keys.
  const other: Fact[] = [];
  for (const [k, v] of Object.entries(d)) {
    if (consumed.has(k) || v == null || v === "") continue;
    const value = typeof v === "boolean" ? (v ? "Yes" : "No") : typeof v === "object" ? JSON.stringify(v) : String(v);
    other.push({ label: prettify(k) ?? k, value, mono: typeof v !== "boolean" && /id$|uuid|user/i.test(k) });
  }
  if (other.length) groups.push({ title: "Other", description: GROUP_LINES.Other, facts: other });

  return { billing, groups };
}

/**
 * The credential's facts, for an account with no sign-in (an API key, an environment key, a keyless endpoint), with
 * a router's Address after them when it has one to show.
 */
export function buildCredentialFacts(
  credential?: { authType?: string; keyPreview?: string; source?: string },
  address?: AddressFact,
): FactGroup[] {
  if (!credential && !address) return [];
  const facts = kept([
    credential?.authType ? { label: "Auth type", value: credential.authType } : null,
    credential?.keyPreview ? { label: "Key", value: credential.keyPreview, mono: true } : null,
    credential?.source ? { label: "Source", value: credential.source } : null,
    address ? addressFact(address) : null,
  ]);
  const description = credential?.keyPreview
    ? address
      ? "The key, where it came from and the address it goes to."
      : "The key and where it came from."
    : "How Arc connects to it.";
  return facts.length ? [{ title: "Credential", description, facts }] : [];
}

/** Short plan tier for the header chip: an explicit override, else the
 *  runtime's planLabel with the leading provider word stripped
 *  ("Claude Pro" -> "Pro", "ChatGPT Max 20x" -> "Max 20x"). */
export function planBadge(account?: ProviderAccount | null, override?: string): string | undefined {
  if (override) return override;
  if (!account?.planLabel) return undefined;
  return account.planLabel.replace(/^(claude|chatgpt)\s+/i, "").trim() || account.planLabel;
}
