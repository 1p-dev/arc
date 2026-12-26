import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { accountServiceLabel, accountServiceLogoId } from "@/lib/accountPoolDisplay";
import { HARNESS_POOL_ACCOUNT_FORMS, type HarnessPoolAccountForm } from "@/lib/harness-pool-copy";
import { GOOGLE_ANTIGRAVITY_PROVIDER } from "@/lib/machineSignIn";

/**
 * A `harness-pool` permission request's change, as the card reads it off the wire: the `harness_pools` tool's add of an
 * account that bills, put to the operator (`runtime/src/canon/permission-requests-harness-pool.ts`). The card draws it
 * in `HarnessPoolTerms`.
 */

export interface HarnessPoolChange {
  kind: "harness-pool";
  /** The harness by its routing name, and by the name the pages give it ("Claude Code"). */
  harness: string;
  harnessLabel: string;
  profileId: string;
  provider: string;
  /** The account's name as Accounts shows it. */
  label: string;
  phrase: BillingPhrase;
  /** What the account is; absent on a card raised before the runtime said it. */
  accountForm?: HarnessPoolAccountForm;
  /** Where it goes in the list, from 0; absent: the end. */
  position?: number;
  /** Upstream service type behind a router ("claude", "codex", ...), when router-derived. */
  routerType?: string;
  /** Router display name ("CLIProxyAPI"), when router-derived. */
  routerLabel?: string;
}

const line = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A `harness-pool` change off the wire, or undefined when it is not one this build can draw. */
export function readHarnessPoolChange(raw: Record<string, unknown>): HarnessPoolChange | undefined {
  const harness = line(raw.harness);
  const harnessLabel = line(raw.harnessLabel);
  const profileId = line(raw.profileId);
  const provider = line(raw.provider);
  const label = line(raw.label);
  const phrase = billingPhraseFromWire(raw.phrase);
  if (!harness || !harnessLabel || !profileId || !provider || !label || !phrase) return undefined;
  const position = typeof raw.position === "number" && Number.isInteger(raw.position) && raw.position >= 0 ? raw.position : undefined;
  const accountForm = HARNESS_POOL_ACCOUNT_FORMS.find((form) => form === raw.accountForm);
  const routerType = line(raw.routerType) || undefined;
  const routerLabel = line(raw.routerLabel) || undefined;
  return {
    kind: "harness-pool",
    harness,
    harnessLabel,
    profileId,
    provider,
    label,
    phrase,
    ...(accountForm ? { accountForm } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(routerType ? { routerType } : {}),
    ...(routerLabel ? { routerLabel } : {}),
  };
}

const LEGACY_ROUTER_TYPE_PROVIDER: Record<string, string> = {
  claude: "anthropic",
  anthropic: "anthropic",
  codex: "openai-codex",
  chatgpt: "openai-codex",
  openai: "openai",
  antigravity: "google-antigravity",
  "google-antigravity": "google-antigravity",
  gemini: "google",
  google: "google",
  xai: "xai",
  grok: "xai",
  kimi: "kimi",
};

function resolveUpstreamProvider(provider: string, routerType?: string): string {
  const mapped = routerType ? LEGACY_ROUTER_TYPE_PROVIDER[routerType.trim().toLowerCase()] : undefined;
  if (mapped && (provider === "cliproxy" || provider.startsWith("cliproxy-"))) {
    return mapped;
  }
  return provider;
}

/** Provider logo id for a `harness-pool` card: upstream service logo. */
export function harnessPoolChangeLogoId(change: Pick<HarnessPoolChange, "provider" | "routerType">): string {
  return accountServiceLogoId({ provider: resolveUpstreamProvider(change.provider, change.routerType) });
}

/** Who bills, as shown on the `harness-pool` permission card: `<Service> via CLIProxyAPI` or provider name. */
export function harnessPoolChangeBiller(
  change: Pick<HarnessPoolChange, "provider" | "routerType" | "routerLabel">,
): string {
  const service = accountServiceLabel({ provider: resolveUpstreamProvider(change.provider, change.routerType) });
  if (change.routerLabel) {
    return `${service} via ${change.routerLabel}`;
  }
  return service;
}

/** Whether the harness is the one that runs on this sign-in, held on a computer; for one the page doesn't know, no. */
export function harnessRunsOnSignIn(change: Pick<HarnessPoolChange, "harness" | "provider">): boolean {
  return change.harness === "antigravity" && change.provider === GOOGLE_ANTIGRAVITY_PROVIDER;
}

/** Where the account goes, as the card says it: the end of the list, or a place in it (from 1, as a person counts). */
export function harnessPoolPlace(change: Pick<HarnessPoolChange, "harnessLabel" | "position">): string {
  return change.position === undefined
    ? `It goes at the end of ${change.harnessLabel}'s accounts.`
    : `It goes in at place ${change.position + 1} of ${change.harnessLabel}'s accounts.`;
}
