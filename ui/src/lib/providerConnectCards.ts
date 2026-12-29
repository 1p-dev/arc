/**
 * The generic connect card's data, read from `providers.available` (C3 + Step 6).
 *
 * Extension manifests declare lightweight `connectCards[]` and `uiMeta` blocks
 * (`03-step-6-data-driven-ui.md` §2A), merged across base + `providerAttachments`
 * on `providers.available`. This module parses those blocks defensively alongside
 * legacy `card` / `account` / `links` / `newAccount` fields so malformed wire
 * rows never crash the setup flow.
 */
import { billingPhraseFromWire, type BillingPhrase } from "@/lib/billingPhrase";
import { parsePlanWords, type PlanWords } from "@/lib/planQuestion";
import { parseProviderLinks, safeExternalUrl, type ProviderPageLinks } from "@/lib/provider-links";
import {
  isRoutingKind,
  parseProviderOfferKinds,
  ROUTING_KINDS,
  type ProviderOfferKind,
  type RoutingKind,
} from "@/lib/provider-kinds";

/** A provider's account notes and switches, as its catalogue file declares them. */
export interface ProviderAccountNotes {
  /** Plain text: what the provider's terms allow, e.g. interactive coding tools only. */
  termsNote?: string;
  /** Plain text: how usage is billed, e.g. usage past the quota at list price. */
  billingNote?: string;
  /** The connect card asks whether this account is on a plan. */
  accountPlan?: boolean;
  /**
   * The answer starts on: every account of the provider is on a plan unless
   * the operator unticks it (the catalogue's `planUnlessDeclined`). Set with
   * `accountPlan`, since the card asks the same question.
   */
  planUnlessDeclined?: boolean;
  /** The provider's own words for that question; without them the card uses its own. */
  planWords?: PlanWords;
}

/** A regional endpoint the card offers when the provider's keys are bound to a region. */
export interface ConnectEndpoint {
  label: string;
  baseUrl: string;
  /** Where a key for this region is made, when the regions have separate consoles. */
  keysUrl?: string;
}

/** A free-text address field for a provider whose router/server address the operator supplies (e.g. CLIProxyAPI). */
export interface ConnectBaseUrlField {
  label?: string;
  placeholder: string;
  hint?: string;
}

export type ConnectCardAuth =
  | "api_key"
  | "oauth"
  | "device_code"
  | "token"
  | "keyless"
  | "assistant_setup";

/** Manifest-driven connect card metadata (`03-step-6-data-driven-ui.md` §2A). */
export interface ProviderConnectCardMeta {
  cardId: string;
  /** Optional provider id when a manifest owns multiple providers (matches runtime `ProviderConnectCardMeta`). */
  provider?: string;
  title: string;
  subtitle?: string;
  auth: ConnectCardAuth;
  quickAdd?: boolean;
  quickAddOrder?: number;
  oauthProviderLabel?: string;
  deviceVerifyUrl?: string;
  docsUrl?: string;
  termsUrl?: string;
  /** Hide from the Add an account chooser while keeping reconnect/edit flows working. */
  hiddenFromAdd?: boolean;
  /** The customer's data terms for this provider are the platform's own, accepted at sign-up, so the third-party data-terms box isn't shown. */
  coveredByPlatformTerms?: boolean;
}

export type ProviderHeaderChipMode = "usage" | "token-count" | "sign-in" | "none";

export type ProviderExtensionStatus = "installed" | "extension_not_installed";

/** Manifest-driven UI display metadata (`03-step-6-data-driven-ui.md` §2A). */
export interface ProviderUiMeta {
  displayName?: string;
  logo?: string;
  familyId?: string;
  headerChipMode?: ProviderHeaderChipMode;
}

/** What the generic connect card shows (runtime `KnownProviderCard`). */
export interface ConnectCardCopy {
  auth: ConnectCardAuth;
  description: string;
  keyPlaceholder: string;
  keyHelp?: { url: string; linkText: string; hint?: string };
  docsUrl?: string;
  /** A file under /provider-logos/. */
  logo?: string;
  endpoints?: ConnectEndpoint[];
  baseUrlField?: ConnectBaseUrlField;
  /** Hide from the Add an account chooser while keeping reconnect/edit flows working. */
  hiddenFromAdd?: boolean;
}

/**
 * What a new account of the provider would serve and how it would bill, as the
 * runtime answers it before the account exists (`newAccount`): the kinds in the
 * canon's order and the billing phrase. The Add an account dialog groups and
 * labels its cards by these and never works them out itself.
 */
export interface NewAccountPreview {
  serves: RoutingKind[];
  phrase?: BillingPhrase;
  /** Connecting this way ends the operator's stored free Player One AI trial at once. */
  endsTrialOnConnect?: true;
  /** Connecting with the card's "on a plan" switch on ends the operator's stored free Player One AI trial. */
  endsTrialIfOnPlan?: true;
  /** Arc could not read its account store to tell whether connecting this way ends a free Player One AI trial. */
  endsTrialUnknown?: true;
  /** Arc could not read its account store to tell whether connecting with "on a plan" on ends a free Player One AI trial. */
  endsTrialUnknownIfOnPlan?: true;
}

/** One `providers.available` row, as far as the connect flow reads it. */
export interface ConnectableProvider {
  id: string;
  label: string;
  /** Non-empty label explicitly supplied by an extension row, when `fromExtension` is true. */
  extensionLabel?: string;
  /** Optional short description supplied by an extension row on `providers.available`. */
  description?: string;
  /** True when this provider row was supplied by a non-bundled extension (e.g. an operator pack). */
  fromExtension?: true;
  /** Auth kinds declared by the active provider extension and any mounted attachments. */
  authKinds?: string[];
  /** True when an agent can link a captured credential ref without browser sign-in. */
  connectableByAgent?: boolean;
  /** True when the provider extension serves models without an API key (e.g. local Ollama). */
  catalogWithoutAuth?: boolean;
  /** Manifest-declared connect cards (`03-step-6-data-driven-ui.md` §2A). */
  connectCards?: ProviderConnectCardMeta[];
  /** Manifest-declared UI display and header-chip metadata (`03-step-6-data-driven-ui.md` §2A). */
  uiMeta?: ProviderUiMeta;
  /** The endpoint a connect uses when the card asks for none. */
  baseUrl?: string;
  card?: ConnectCardCopy;
  account?: ProviderAccountNotes;
  /** The provider's own pages (key, pricing, docs, terms, data use), from its catalogue file. */
  links?: ProviderPageLinks;
  /** The kinds of model it offers, from its catalogue file, in the page's order. */
  kinds?: ProviderOfferKind[];
  /** A new API key's and a new sign-in's kinds and phrase. */
  newAccount?: { key?: NewAccountPreview; signIn?: NewAccountPreview };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A catalogue account block, or undefined when there is nothing in it to show or ask. */
export function parseAccountNotes(value: unknown): ProviderAccountNotes | undefined {
  if (!isRecord(value)) return undefined;
  const termsNote = text(value.termsNote);
  const billingNote = text(value.billingNote);
  const planUnlessDeclined = value.planUnlessDeclined === true && value.plan === "always";
  const accountPlan = value.accountPlan === true || planUnlessDeclined;
  if (!termsNote && !billingNote && !accountPlan) return undefined;
  const planWords = accountPlan ? parsePlanWords(value.planWords) : undefined;
  return {
    ...(termsNote ? { termsNote } : {}),
    ...(billingNote ? { billingNote } : {}),
    ...(accountPlan ? { accountPlan } : {}),
    ...(planUnlessDeclined ? { planUnlessDeclined } : {}),
    ...(planWords ? { planWords } : {}),
  };
}

function parseEndpoints(value: unknown): ConnectEndpoint[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const endpoints = value.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const label = text(entry.label);
    const baseUrl = text(entry.baseUrl);
    const keysUrl = safeExternalUrl(text(entry.keysUrl));
    return label && baseUrl ? [{ label, baseUrl, ...(keysUrl ? { keysUrl } : {}) }] : [];
  });
  // One endpoint is not a choice.
  return endpoints.length > 1 ? endpoints : undefined;
}

/** A logo file name, never a path: the card only ever loads from /provider-logos/. */
function logoFile(value: unknown): string | undefined {
  const file = text(value);
  return file && /^[a-z0-9][a-z0-9._-]*\.(svg|png|webp)$/i.test(file) ? file : undefined;
}

function parseBaseUrlField(value: unknown): ConnectBaseUrlField | undefined {
  if (!isRecord(value)) return undefined;
  const placeholder = text(value.placeholder);
  if (!placeholder) return undefined;
  const label = text(value.label);
  const hint = text(value.hint);
  return {
    ...(label ? { label } : {}),
    placeholder,
    ...(hint ? { hint } : {}),
  };
}

function parseCard(value: unknown): ConnectCardCopy | undefined {
  if (!isRecord(value) || value.auth !== "api_key") return undefined;
  const description = text(value.description);
  const keyPlaceholder = text(value.keyPlaceholder);
  const baseUrlField = parseBaseUrlField(value.baseUrlField);
  const help = isRecord(value.keyHelp) ? value.keyHelp : undefined;
  // The key page is a link the operator follows: an https URL only.
  const helpUrl = safeExternalUrl(text(help?.url));
  const helpLinkText = text(help?.linkText);
  const keyHelp = helpUrl && helpLinkText
    ? { url: helpUrl, linkText: helpLinkText, ...(text(help?.hint) ? { hint: text(help?.hint) } : {}) }
    : undefined;
  // A provider with no user-supplied address must link to where its key comes from;
  // a self-hosted router (baseUrlField) has no single vendor key console.
  if (!description || !keyPlaceholder || (!keyHelp && !baseUrlField)) return undefined;
  const docsUrl = safeExternalUrl(text(value.docsUrl));
  const logo = logoFile(value.logo);
  const endpoints = parseEndpoints(value.endpoints);
  return {
    auth: "api_key",
    description,
    keyPlaceholder,
    ...(keyHelp ? { keyHelp } : {}),
    ...(docsUrl ? { docsUrl } : {}),
    ...(logo ? { logo } : {}),
    ...(endpoints ? { endpoints } : {}),
    ...(baseUrlField ? { baseUrlField } : {}),
    ...(value.hiddenFromAdd === true ? { hiddenFromAdd: true } : {}),
  };
}

function parsePreview(value: unknown): NewAccountPreview | undefined {
  if (!isRecord(value) || !Array.isArray(value.serves)) return undefined;
  const named = new Set(value.serves.filter(isRoutingKind));
  const phrase = billingPhraseFromWire(value.phrase);
  return {
    serves: ROUTING_KINDS.filter((kind) => named.has(kind)),
    ...(phrase ? { phrase } : {}),
    ...(value.endsTrialOnConnect === true ? { endsTrialOnConnect: true as const } : {}),
    ...(value.endsTrialIfOnPlan === true ? { endsTrialIfOnPlan: true as const } : {}),
    ...(value.endsTrialUnknown === true ? { endsTrialUnknown: true as const } : {}),
    ...(value.endsTrialUnknownIfOnPlan === true ? { endsTrialUnknownIfOnPlan: true as const } : {}),
  };
}

function parseNewAccount(value: unknown): ConnectableProvider["newAccount"] {
  if (!isRecord(value)) return undefined;
  const key = parsePreview(value.key);
  const signIn = parsePreview(value.signIn);
  return key || signIn ? { ...(key ? { key } : {}), ...(signIn ? { signIn } : {}) } : undefined;
}

const CONNECT_CARD_AUTH_SET = new Set<ConnectCardAuth>([
  "api_key",
  "oauth",
  "device_code",
  "token",
  "keyless",
  "assistant_setup",
]);

const HEADER_CHIP_MODE_SET = new Set<ProviderHeaderChipMode>(["usage", "token-count", "sign-in", "none"]);

export function headerChipModeFromWire(value: unknown): ProviderHeaderChipMode | undefined {
  return typeof value === "string" && HEADER_CHIP_MODE_SET.has(value as ProviderHeaderChipMode)
    ? (value as ProviderHeaderChipMode)
    : undefined;
}

export function extensionStatusFromWire(value: unknown): ProviderExtensionStatus | undefined {
  return value === "installed" || value === "extension_not_installed" ? value : undefined;
}

export function parseProviderUiMeta(value: unknown): ProviderUiMeta | undefined {
  if (!isRecord(value)) return undefined;
  const displayName = text(value.displayName);
  const logo = text(value.logo);
  const familyId = text(value.familyId);
  const headerChipMode = headerChipModeFromWire(value.headerChipMode);
  if (!displayName && !logo && !familyId && !headerChipMode) return undefined;
  return {
    ...(displayName ? { displayName } : {}),
    ...(logo ? { logo } : {}),
    ...(familyId ? { familyId } : {}),
    ...(headerChipMode ? { headerChipMode } : {}),
  };
}

function parseConnectCardMetaList(value: unknown): ProviderConnectCardMeta[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cards: ProviderConnectCardMeta[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const cardId = text(item.cardId);
    const title = text(item.title);
    const auth = typeof item.auth === "string" && CONNECT_CARD_AUTH_SET.has(item.auth as ConnectCardAuth)
      ? (item.auth as ConnectCardAuth)
      : undefined;
    if (!cardId || !title || !auth) continue;
    const provider = text(item.provider);
    const subtitle = text(item.subtitle);
    const oauthProviderLabel = text(item.oauthProviderLabel);
    const deviceVerifyUrl = safeExternalUrl(item.deviceVerifyUrl);
    const docsUrl = safeExternalUrl(item.docsUrl);
    const termsUrl = safeExternalUrl(item.termsUrl);
    const quickAddOrder = typeof item.quickAddOrder === "number" && Number.isFinite(item.quickAddOrder)
      ? item.quickAddOrder
      : undefined;
    cards.push({
      cardId,
      ...(provider ? { provider } : {}),
      title,
      auth,
      ...(subtitle ? { subtitle } : {}),
      ...(item.quickAdd === true ? { quickAdd: true } : {}),
      ...(quickAddOrder !== undefined ? { quickAddOrder } : {}),
      ...(oauthProviderLabel ? { oauthProviderLabel } : {}),
      ...(deviceVerifyUrl ? { deviceVerifyUrl } : {}),
      ...(docsUrl ? { docsUrl } : {}),
      ...(termsUrl ? { termsUrl } : {}),
      ...(item.hiddenFromAdd === true ? { hiddenFromAdd: true } : {}),
      ...(item.coveredByPlatformTerms === true ? { coveredByPlatformTerms: true } : {}),
    });
  }
  return cards.length > 0 ? cards : undefined;
}

function parseAuthKinds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kinds = value
    .map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""))
    .filter(Boolean);
  return kinds.length > 0 ? [...new Set(kinds)] : undefined;
}

/** The `providers.available` payload's rows, keeping only what the connect flow reads. */
export function parseConnectableProviders(payload: unknown): ConnectableProvider[] {
  const rows = isRecord(payload) && Array.isArray(payload.providers) ? payload.providers : [];
  return rows.flatMap((row) => {
    if (!isRecord(row)) return [];
    const id = text(row.id)?.toLowerCase();
    if (!id) return [];
    const card = parseCard(row.card);
    const account = parseAccountNotes(row.account);
    const links = parseProviderLinks(row.links);
    const kinds = parseProviderOfferKinds(row.kinds);
    const newAccount = parseNewAccount(row.newAccount);
    const baseUrl = text(row.baseUrl);
    const explicitLabel = text(row.label);
    const description = text(row.description);
    const fromExtension = row.fromExtension === true;
    const authKinds = parseAuthKinds(row.authKinds);
    const connectCards = parseConnectCardMetaList(row.connectCards);
    const uiMeta = parseProviderUiMeta(row.uiMeta);
    const catalogWithoutAuth =
      row.catalogWithoutAuth === true ||
      Boolean(connectCards?.some((entry) => entry.auth === "keyless"));
    return [
      {
        id,
        label: explicitLabel ?? id,
        ...(fromExtension && explicitLabel ? { extensionLabel: explicitLabel } : {}),
        ...(description ? { description } : {}),
        ...(fromExtension ? { fromExtension: true as const } : {}),
        ...(authKinds ? { authKinds } : {}),
        ...(typeof row.connectableByAgent === "boolean" ? { connectableByAgent: row.connectableByAgent } : {}),
        ...(catalogWithoutAuth ? { catalogWithoutAuth: true } : {}),
        ...(connectCards ? { connectCards } : {}),
        ...(uiMeta ? { uiMeta } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(card ? { card } : {}),
        ...(account ? { account } : {}),
        ...(links ? { links } : {}),
        ...(kinds.length > 0 ? { kinds } : {}),
        ...(newAccount ? { newAccount } : {}),
      },
    ];
  });
}

/** Where a card's logo file is served from. */
export function providerLogoSrc(file: string): string {
  return `/provider-logos/${file}`;
}

/**
 * The endpoint a card starts on: the provider's own one when it is among the
 * choices (the registry test holds every card to that), else the first.
 */
export function defaultEndpoint(endpoints: readonly ConnectEndpoint[], baseUrl: string | undefined): string {
  return endpoints.find((endpoint) => endpoint.baseUrl === baseUrl)?.baseUrl ?? endpoints[0]?.baseUrl ?? "";
}
