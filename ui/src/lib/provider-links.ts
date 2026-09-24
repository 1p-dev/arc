/**
 * A provider's own official pages, as its model catalogue file declares them
 * (runtime `ProviderLinks`, without the models endpoint, which never reaches
 * the UI). The runtime puts them on `providers.available` rows as `links` and
 * on `onboard.status` rows as `catalogueLinks`; this module only reads them,
 * defensively: a link that is not an https URL is dropped, never rendered.
 */
import type { ProviderConnectionKind } from "@/lib/provider-data-terms";

/**
 * The page links the UI knows, in the catalogue's order. A copy of the
 * runtime's `PROVIDER_PAGE_LINKS` (catalogue-format.ts), pinned to it by
 * provider-links-anchor.test.ts. A link a newer runtime adds is ignored until
 * the UI learns it.
 */
export const PROVIDER_PAGE_LINK_KEYS = [
  "models",
  "pricing",
  "deprecations",
  "changelog",
  "docs",
  "status",
  "keys",
  "terms",
  "dataUse",
  "subscriptionTerms",
  "subscriptionDataUse",
] as const;
export type ProviderPageLinkKey = (typeof PROVIDER_PAGE_LINK_KEYS)[number];

export type ProviderPageLinks = Partial<Record<ProviderPageLinkKey, string>>;

/** The URL itself when it is an absolute https URL with no user name or password; otherwise undefined. */
export function safeExternalUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** A provider's page links from a wire payload, keeping only known links that are safe https URLs; undefined when none is. */
export function parseProviderLinks(value: unknown): ProviderPageLinks | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const links: ProviderPageLinks = {};
  for (const key of PROVIDER_PAGE_LINK_KEYS) {
    const url = safeExternalUrl(record[key]);
    if (url) links[key] = url;
  }
  return Object.keys(links).length > 0 ? links : undefined;
}

/**
 * The two links the data-terms box offers for one kind of connection: the
 * provider's terms, and its page on how it uses the data it is sent. A
 * subscription sign-in reads the subscription pair where the provider has one
 * (a provider reached by an API key and a sign-in, such as Anthropic), and the
 * plain pair otherwise (a surface that is itself a subscription, such as
 * ChatGPT). A custom endpoint has no catalogue provider, so it gets none.
 */
export function dataTermsLinks(
  links: ProviderPageLinks | undefined,
  kind: ProviderConnectionKind,
): { terms?: string; dataUse?: string } {
  if (!links || kind === "custom_endpoint") return {};
  const terms = kind === "subscription" ? (links.subscriptionTerms ?? links.terms) : links.terms;
  const dataUse = kind === "subscription" ? (links.subscriptionDataUse ?? links.dataUse) : links.dataUse;
  return { ...(terms ? { terms } : {}), ...(dataUse ? { dataUse } : {}) };
}

/**
 * The provider panel's list of links, in reading order, with their labels.
 * The status page is left out: the panel shows it on its own row.
 */
export const PROVIDER_PANEL_LINKS: ReadonlyArray<{ key: ProviderPageLinkKey; label: string }> = [
  { key: "models", label: "Models" },
  { key: "pricing", label: "Pricing" },
  { key: "deprecations", label: "Model retirements" },
  { key: "changelog", label: "Changelog" },
  { key: "docs", label: "API reference" },
  { key: "keys", label: "API keys" },
  { key: "terms", label: "Terms" },
  { key: "dataUse", label: "How your data is used" },
  { key: "subscriptionTerms", label: "Subscription terms" },
  { key: "subscriptionDataUse", label: "How subscription data is used" },
];
