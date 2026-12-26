import { resolveGlobalMap } from "../shared/global-singleton.js";
import type { ProviderLimitResetOutcome, ProviderLimitResets } from "./provider-usage.types.js";

/**
 * What a provider's own plugin declares about the limit resets the provider grants. Core and the router adapter use it
 * by provider id and name no provider: one whose plugin declares no `limitResets` has nothing asked or shown this way.
 *
 * A request is declared as a template and filled here, so neither a direct sign-in nor a router's relay ever sends
 * anything but a declared address, its fixed headers and body fields, and plain ids in the marked places.
 */
export type ProviderLimitResetCall = {
  method: "GET" | "POST";
  /** May hold `{name}`, filled with a plain id. */
  url: string;
  /** Read when the request is made. Never the sign-in: whoever sends the request adds it. */
  headers: () => Readonly<Record<string, string>>;
  /** The header that carries the account's workspace id, sent when that is known. */
  accountHeader?: string;
  /** The JSON body's fields: fixed text, or `{name}` alone for a plain id. */
  body?: Readonly<Record<string, string>>;
};

export type ProviderLimitResetSupport = {
  /** Every request this provider's resets take. Nothing else is sent. */
  calls: readonly ProviderLimitResetCall[];
  /** The read of an account's resets: a request of its own, apart from the usage read. */
  read?: {
    call: ProviderLimitResetCall;
    /**
     * The resets in its answer; undefined when there are none or it can't be read. `refills` may name windows the
     * account doesn't have: core leaves those out.
     */
    parse: (body: unknown, now: number) => ProviderLimitResets | undefined;
  };
  /** How one of the resets is used. Without it Arc shows them with the provider's own page. */
  use?: {
    /** A read made first, whose answer gives the ids the use needs besides `resetId` and `attemptId`. */
    first?: { call: ProviderLimitResetCall; ids: (body: unknown) => Readonly<Record<string, string>> | undefined };
    /** `attemptId` goes with it, and the provider must count one id once. */
    call: ProviderLimitResetCall;
    /** What an answer means. Anything but a clear one is `unknown`. */
    outcome: (answer: { status: number; body: unknown }) => ProviderLimitResetOutcome;
  };
};

export type FilledLimitResetCall = { method: string; url: string; headers: Record<string, string>; body?: string };

const supportByProvider = () =>
  resolveGlobalMap<string, ProviderLimitResetSupport>(Symbol.for("player-one.provider-limit-reset-support"));

const keyOf = (provider: string) => provider.trim().toLowerCase();

/**
 * Take a provider's declaration; a later one replaces it. Only the plugin registry calls this, for a trusted plugin's
 * `limitResets`, so it isn't in the plugin SDK.
 */
export function registerProviderLimitResets(provider: string, support: ProviderLimitResetSupport): void {
  supportByProvider().set(keyOf(provider), support);
}

export function getProviderLimitResets(provider: string | undefined): ProviderLimitResetSupport | undefined {
  return provider ? supportByProvider().get(keyOf(provider)) : undefined;
}

/** Test isolation only. */
export function clearProviderLimitResetsForTests(): void {
  supportByProvider().clear();
}

const ID_RE = /^[A-Za-z0-9_-]{1,256}$/u;
const HEADER_NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/u;
/** Headers that say who asks or where it goes: only the sender sets those. */
const SENDER_HEADERS = new Set(["authorization", "cookie", "host", "proxy-authorization"]);

function plainId(value: string | undefined): string {
  if (value === undefined || !ID_RE.test(value)) {
    throw new Error("Limit reset id not allowed");
  }
  return value;
}

/** A declared request ready to send, on `origin` when given. Throws on anything a declaration may not hold. */
export function fillLimitResetCall(
  provider: string,
  call: ProviderLimitResetCall,
  opts: { origin?: string; ids?: Readonly<Record<string, string>>; accountId?: string } = {},
): FilledLimitResetCall {
  if (!getProviderLimitResets(provider)?.calls.includes(call)) {
    throw new Error("Limit reset request was not declared by its provider");
  }
  const id = (name: string) => plainId(opts.ids && Object.hasOwn(opts.ids, name) ? opts.ids[name] : undefined);
  const url = new URL(call.url.replace(/\{(\w+)\}/gu, (_marker, name: string) => id(name)));
  if (url.protocol !== "https:" || url.username || url.password || (opts.origin && url.origin !== opts.origin)) {
    throw new Error("Limit reset address not allowed");
  }
  const headers: Record<string, string> = { ...call.headers() };
  if (call.accountHeader && opts.accountId) {
    headers[call.accountHeader] = plainId(opts.accountId);
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME_RE.test(name) || SENDER_HEADERS.has(name.toLowerCase()) || /[$\r\n]/u.test(value)) {
      throw new Error("Limit reset header not allowed");
    }
  }
  if (!call.body) {
    return { method: call.method, url: url.href, headers };
  }
  const fields = Object.entries(call.body).map(([name, value]) => {
    const marker = /^\{(\w+)\}$/u.exec(value);
    if (!marker && !ID_RE.test(value)) {
      throw new Error("Limit reset body not allowed");
    }
    return [name, marker ? id(marker[1] ?? "") : value];
  });
  return { method: call.method, url: url.href, headers, body: JSON.stringify(Object.fromEntries(fields)) };
}

/** Answers given before a request is acted on: signed out, refused, or too many requests. */
const NOT_TAKEN_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

/** Reads the outcome of a use from one field of the answer. Anything but a clear answer is `unknown`. */
export function limitResetOutcomeReader(
  field: string,
  outcomes: ReadonlyMap<unknown, ProviderLimitResetOutcome>,
): (answer: { status: number; body: unknown }) => ProviderLimitResetOutcome {
  return ({ status, body }) => {
    if (NOT_TAKEN_STATUSES.has(status)) {
      return "not_usable";
    }
    if (status < 200 || status >= 300 || typeof body !== "object" || body === null) {
      return "unknown";
    }
    return outcomes.get((body as Record<string, unknown>)[field]) ?? "unknown";
  };
}
