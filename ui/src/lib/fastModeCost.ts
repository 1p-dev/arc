import { billingPhraseFromWire } from "@/lib/billingPhrase";
import { accountKindFor } from "@/lib/providerAccountKind";
import type { ProviderMeta } from "@/monitors/hooks";

/**
 * What a chat's Fast switch costs, by who pays. The runtime answers `/fast on` with the same lines
 * (`FAST_MODE_COST_LINES` in runtime/src/config/sessions/chat-fast-mode.ts); src/test/fast-mode-cost.test.ts holds the
 * two together.
 */
export const FAST_MODE_COST_LINES = {
  apiKey: "Fast answers sooner and costs twice the price.",
  /** Names the key's price too: the switch stays on when the chat is moved to a key later. */
  plan: "Fast answers sooner and uses up your plan faster. On an API key it costs twice the price.",
  claudePlan: "Fast has no effect on a Claude plan. It needs an API key.",
  /** Who pays, or the rate, isn't certain. */
  unknown: "Fast answers sooner and can cost more.",
} as const;

/** False where Fast does nothing, so it can't be turned on there: its line names no price for a later move to a key. */
export function fastModeHasEffect(costLine: string | undefined): boolean {
  return costLine !== FAST_MODE_COST_LINES.claudePlan;
}

/** The providers whose Fast rate is known. A router's row can take over its maker's Fast switch, but not its price. */
const KNOWN_RATE_PROVIDERS: ReadonlySet<string> = new Set(["openai", "openai-codex", "anthropic"]);

/**
 * The line for a model of `provider`, from the onboard.status rows. It is certain only when every stored account of the
 * provider is its own, not one behind a router, and all are of one kind: a chat on a plan beside an API key can move to
 * the key. A plan that can bill past its allowance can cost more too. `rows` are the uncollapsed ones, since the
 * collapsed row hides the second account.
 */
export function fastModeCostLine(
  provider: string | null | undefined,
  rows: readonly ProviderMeta[] | null | undefined,
): string {
  const id = provider?.trim().toLowerCase() ?? "";
  if (!KNOWN_RATE_PROVIDERS.has(id)) return FAST_MODE_COST_LINES.unknown;
  // An environment key calls no provider, so only stored accounts count.
  const accounts = (rows ?? []).filter((row) => row.source === "profile" && row.provider.trim().toLowerCase() === id);
  if (accounts.some((row) => row.via)) return FAST_MODE_COST_LINES.unknown;
  const kinds = new Set(accounts.map((row) => accountKindFor(row)));
  const kind = kinds.size === 1 ? [...kinds][0] : undefined;
  if (kind === "api") return FAST_MODE_COST_LINES.apiKey;
  if (kind !== "subscription") return FAST_MODE_COST_LINES.unknown;
  if (id === "anthropic") return FAST_MODE_COST_LINES.claudePlan;
  return accounts.some((row) => billingPhraseFromWire(row.billing) === "plan_can_cost_extra")
    ? FAST_MODE_COST_LINES.unknown
    : FAST_MODE_COST_LINES.plan;
}
