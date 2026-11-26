/**
 * The customer's confirmation that a model provider handles their data under
 * the PROVIDER'S terms, not Player One's.
 *
 * Asked at every connect (API key, subscription sign-in, custom endpoint) and
 * remembered in this browser, once per provider AND per kind of connection:
 * a provider's API account and its consumer subscription are usually under
 * different data terms, so confirming one says nothing about the other.
 *
 * localStorage only, by the operator's ruling (2026-09-17): a convenience so a
 * customer who has answered is not asked to tick the same box again, not a
 * record. A new browser asks again. Every access is wrapped: storage can throw
 * (private window, blocked site data) and the connect flow must still work,
 * it just asks each time.
 */

/** Bump the suffix when the wording changes materially: everyone is asked again. */
export const PROVIDER_DATA_TERMS_STORAGE_KEY = "player-one.providerDataTerms.v1";

export type ProviderConnectionKind = "subscription" | "api_key" | "custom_endpoint";

/** The setup screen's auth methods, as the kind of account the customer is connecting. */
export function connectionKindForAuthMethod(
  auth: "api-key" | "paste-token" | "browser-oauth" | "assistant-setup",
): ProviderConnectionKind {
  return auth === "api-key" ? "api_key" : "subscription";
}

export function providerDataTermsId(providerId: string, kind: ProviderConnectionKind): string {
  return `${providerId.trim().toLowerCase()}:${kind}`;
}

/** A custom endpoint's "provider" is whoever hosts it: the URL's host, or nothing yet. */
export function customEndpointProviderId(baseUrl: string): string | null {
  const trimmed = baseUrl.trim();
  if (!trimmed) return null;
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).host;
    return host ? host.toLowerCase() : null;
  } catch {
    return null;
  }
}

function readAll(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof at === "string") out[id] = at;
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, string>): void {
  try {
    window.localStorage.setItem(PROVIDER_DATA_TERMS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Not remembered: the box is simply asked again next time.
  }
}

export function isProviderDataTermsConfirmed(id: string | null): boolean {
  return id !== null && typeof readAll()[id] === "string";
}

/** Remember a tick, or forget it when the customer unticks a box that arrived ticked. */
export function setProviderDataTermsConfirmed(id: string | null, confirmed: boolean, now = new Date()): void {
  if (id === null) return;
  const all = readAll();
  if (confirmed) {
    all[id] = now.toISOString();
  } else {
    delete all[id];
  }
  writeAll(all);
}

export interface ProviderDataTermsCopy {
  /** The sentence the customer ticks. */
  label: string;
  /** What leaves Player One, and why the kind of account matters. */
  detail: string;
  /** The words of the box's two links, to the provider's own terms and data-use pages; none for a custom endpoint. */
  links?: { terms: string; dataUse: string };
}

/**
 * The words. General on purpose ("often", "may"): provider terms change, and
 * Player One does not state another company's terms as fact. The models-providers
 * skill carries the same statement for an agent that connects a provider in chat.
 */
/**
 * What a decision model provider is sent beyond the text an agent asks it to judge:
 * the web pages agents work on, when it picks what to click in the browser,
 * checks that an action worked, or finds the passage that answers a question
 * (private-repo/1p/plans/browser-locate/: `find`, `expect` and `read`). The operator ruled
 * on 2026-11-02 that the data terms cover this, and that connecting the
 * provider must say so; TypeSafe's terms were read the same day and do.
 */
export const JUDGEMENT_DATA_SENTENCE =
  "As a decision model it is also sent the web pages your agents work on in the browser, so it can pick what to click or type into, check that an action worked and find the answer to a question, including pages you are signed in to.";

export function providerDataTermsCopy(
  providerName: string,
  kind: ProviderConnectionKind,
  opts: { judgement?: boolean } = {},
): ProviderDataTermsCopy {
  if (kind === "custom_endpoint") {
    return {
      label:
        "I understand that whoever runs this endpoint handles my data under their terms, not Player One's. " +
        "I have checked how they use my data, including whether they train on it, and I accept that.",
      detail:
        "Everything sent to this endpoint (messages, files, tool results) leaves your Player One and is processed " +
        "by whoever hosts it.",
    };
  }
  const name = providerName.trim() || "this provider";
  const label =
    `I understand that ${name} handles my data under its own terms, not Player One's. ` +
    `I have checked how ${name} uses my data, including whether it trains on it, and I accept that.`;
  const shared =
    `Everything sent to this provider (messages, files, tool results) leaves your Player One and is processed by ${name}. ` +
    (opts.judgement ? `${JUDGEMENT_DATA_SENTENCE} ` : "");
  return {
    label,
    links: { terms: `Read ${name}'s terms`, dataUse: `How ${name} uses your data` },
    detail:
      kind === "subscription"
        ? shared +
          "Subscription plans and API accounts often have different data terms. Consumer plans may use your " +
          "chats for training unless you turn that off in the provider's own settings."
        : shared +
          "API accounts usually have their own commercial terms, often different from a subscription's. " +
          "Check retention and training settings in your provider console.",
  };
}
