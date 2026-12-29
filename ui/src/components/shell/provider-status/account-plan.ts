/**
 * The plan words the provider panel shows for a subscription account: the plan tier ("Max 20x", "Pro", "Plus") and
 * the subscription's title for the details window. Moved out of ProviderStatusIndicator.tsx unchanged.
 */
import type { ProviderAccount } from "@/gateway/jobsApi";
import { formatPoolPlanLabel } from "@/lib/accountPoolDisplay";

/** Friendly label for a subscription. The runtime reports the ChatGPT subscription provider as "Codex"; show the
 *  brand names operators recognise. The details window keeps the product name's capital. */
export function providerPanelLabel(displayName: string | undefined): string {
  const raw = typeof displayName === "string" ? displayName : "";
  if (/codex|chatgpt/i.test(raw)) return "ChatGPT Subscription";
  if (/claude|anthropic/i.test(raw)) return "Claude Subscription";
  return raw;
}

/** An account the details window can say something about: one with a name, an email, a plan, or a synced profile. */
export function accountHasDetails(account: ProviderAccount | null): account is ProviderAccount {
  return Boolean(account && (account.customName || account.email || account.planLabel || account.via || account.profileId));
}

/** Safe readers for the provider-specific `account.details` bag. The anthropic
 *  and openai-codex shapes differ (different offer models), so callers pull only
 *  the keys they expect for that provider. See the onboard.status account spec. */
export function detailString(account: ProviderAccount, key: string): string | undefined {
  const v = account.details?.[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
export function detailFlag(account: ProviderAccount, key: string): boolean {
  return account.details?.[key] === true;
}

/** Marketed ChatGPT plan tiers, mirroring the runtime's onboard-auth
 *  CODEX_PLAN_LABELS table so the UI shows the same names. */
export const CHATGPT_PLAN_TIERS: Record<string, string> = {
  free: "Free",
  plus: "Plus",
  pro: "Pro",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};

/** Claude Max usage multiplier (5x / 20x), sniffed from any tier string the
 *  account carries -- mirrors the runtime's detectClaudeMaxTier. */
function claudeMaxMultiplier(account: ProviderAccount): string | undefined {
  const hay = [
    account.rateTier,
    detailString(account, "rateLimitTier"),
    detailString(account, "organizationType"),
    detailString(account, "seatTier"),
  ]
    .filter(Boolean)
    .join(" ");
  if (/20\s*x/i.test(hay)) return "20x";
  if (/5\s*x/i.test(hay)) return "5x";
  return undefined;
}

/** Standalone or trailing credit figure (e.g. "$4.20", "($4.20)") that must never show in a plan badge. */
const CREDIT_FIGURE_RE = /(?:^|\s+)\(?-?\$-?(?:\d[\d.,]*|\.\d+)\)?$/u;

function formatBarePlanCode(code: string): string {
  return code
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => (/^\d+x$/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/** Clean one raw plan value (`planLabel` or `plan`) into a short marketed tier,
 *  dropping credit figures, bare-code punctuation, and the leading provider
 *  word. Returns undefined when nothing remains. */
function cleanPlanTier(account: ProviderAccount, raw: string | undefined): string | undefined {
  const formatted = formatPoolPlanLabel(account, raw);
  if (!formatted) return undefined;
  const withoutCredit = formatted.replace(CREDIT_FIGURE_RE, "").trim();
  if (!withoutCredit) return undefined;
  const named = /^[a-z][a-z0-9_-]{0,47}$/.test(withoutCredit)
    ? (CHATGPT_PLAN_TIERS[withoutCredit] ?? formatBarePlanCode(withoutCredit))
    : withoutCredit;
  const stripped = named.replace(/^(claude|chatgpt)\s+/i, "").trim();
  return stripped || named;
}

/** Short marketed plan tier for the tag -- "Max 20x", "Pro", "Plus", etc.
 *  Cleans account.planLabel first and falls back to account.plan (both
 *  through formatPoolPlanLabel, dropping credit balances, bare codes, and
 *  the leading provider word since the provider is already named beside it),
 *  and otherwise derives Claude's tier from its detail flags and rate tier.
 *  Returns undefined when no plan remains. */
export function planTierLabel(account: ProviderAccount): string | undefined {
  const labeled = cleanPlanTier(account, account.planLabel);
  if (labeled) return labeled;

  const plan = cleanPlanTier(account, account.plan);
  if (/claude|anthropic/i.test(account.provider)) {
    const planLower = plan?.toLowerCase();
    if (planLower === "max" || (!plan && detailFlag(account, "hasClaudeMax"))) {
      const mult = claudeMaxMultiplier(account);
      return mult ? `Max ${mult}` : "Max";
    }
    if (plan) return plan;
    if (detailFlag(account, "hasClaudePro")) return "Pro";
    return undefined;
  }
  return plan;
}
