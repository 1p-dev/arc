/**
 * The plan words the provider panel shows for a subscription account: the plan tier ("Max 20x", "Pro", "Plus") and
 * the subscription's title for the details window. Moved out of ProviderStatusIndicator.tsx unchanged.
 */
import type { ProviderAccount } from "@/gateway/jobsApi";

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

/** Short marketed plan tier for the tag -- "Max 20x", "Pro", "Plus", etc.
 *  Prefers the runtime's branded planLabel (dropping the leading provider word,
 *  since the provider is already named beside it), and otherwise derives the
 *  tier from the plan code plus rate tier. Returns undefined when no plan. */
export function planTierLabel(account: ProviderAccount): string | undefined {
  if (account.planLabel) {
    const stripped = account.planLabel.replace(/^(claude|chatgpt)\s+/i, "").trim();
    return stripped || account.planLabel;
  }
  const plan = account.plan?.toLowerCase();
  if (/claude|anthropic/i.test(account.provider)) {
    if (plan === "max" || detailFlag(account, "hasClaudeMax")) {
      const mult = claudeMaxMultiplier(account);
      return mult ? `Max ${mult}` : "Max";
    }
    if (plan === "pro" || detailFlag(account, "hasClaudePro")) return "Pro";
    if (plan === "free") return "Free";
    return undefined;
  }
  // ChatGPT and any other plan-code-based provider.
  if (plan) return CHATGPT_PLAN_TIERS[plan] ?? plan.charAt(0).toUpperCase() + plan.slice(1);
  return undefined;
}
