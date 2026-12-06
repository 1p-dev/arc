/**
 * One check where a request leaves the process: a credential bound to one address goes to that address alone.
 *
 * A router's client key (a CLIProxyAPI key, `<provider>:via:<adapter>:<prefix>` accounts and the router connection
 * itself) is meant for the router and nothing else. Several send paths once built a request for the provider's own
 * host and put that key on it (T-1206: a5's key reached api.anthropic.com on 6 Dec 2026). Fixing each path leaves the
 * next one nobody has found, so the key is also refused here, at the network edge, whatever built the request:
 *
 * - every undici request through the global dispatcher (Node's `fetch`, whoever holds a reference to it) and through
 *   the dispatchers Arc builds itself (`guardDispatcher`);
 * - every `http`/`https` module request, `ws` upgrades included (the OpenAI WebSocket transport), through Node's
 *   `http.client.request.created` diagnostics channel, which fires before anything is written.
 *
 * Whoever learns that a value is such a credential binds it (`bindCredential`): the Vault when it hands out a key it
 * made for a router (`router-minted`, its `boundEndpoint`), and the auth store for a router key without that binding
 * (the connection's own base URL). A request that carries a bound value in a header or its URL, to any other origin
 * (scheme, host and port), is refused with `BoundCredentialDestinationError`, which names the credential's label and the
 * host, never the value. Values live in this process's memory only and are never logged.
 *
 * A `Basic` authorization value is decoded before it is read (it also carries URL userinfo, which Node turns into one),
 * an undici request's `query` is read with its URL, and an `http` request's address is its own host, with the Host
 * header's port only when the header names that same host.
 *
 * Not covered:
 * - a request body (no provider client sends a key in one; the router's own key-rotation PATCH goes to the router);
 * - dispatchers built inside extensions from their own undici import (channel transports, which carry their channel's
 *   token), and an inner dispatcher that composes undici's `interceptors.redirect`, whose redirect is followed beneath
 *   this check (Arc composes none; `fetch`'s own redirects come back through it);
 * - a header set with `req.setHeader` after `http.request()` returns, once the created event has fired (no client in
 *   the runtime does that);
 * - the `http2` module (APNs push only) and child processes, which are given their own per-session key, never a
 *   provider key (`seat-keys/harness-session.ts`);
 * - a value shorter than 12 characters, which is never bound (it would match by accident); binding one logs a warn;
 * - an `http` request to the router's own host on another port whose Host header names the router's port: the
 *   request object does not expose its port, so the Host header's port is believed when it names the same host.
 *
 * Paths that decide "router account" do so by the id's shape (`isVirtualAccountProfileId`), not the credential's
 * `via` block. That fails safe: a direct sign-in under a router id is routed or refused, and this check backs up a
 * router credential under a plain id.
 */

import diagnosticsChannel from "node:diagnostics_channel";
import type { ClientRequest } from "node:http";
import { createRequire } from "node:module";
import type { Dispatcher } from "undici";
import { getTaggedLogger } from "../../logging/tagged-log.js";

/** The stable event name of a refusal (logging skill: shipped names never change). */
export const BOUND_CREDENTIAL_REFUSED_EVENT = "bound-credential-refused";
/** Logged once per credential that is too short to bind (and so not held to its address). */
export const BOUND_CREDENTIAL_TOO_SHORT_EVENT = "bound-credential-too-short";

/** Shorter values are never bound: they would match by accident. */
const MIN_BOUND_VALUE_LENGTH = 12;

export type BoundCredentialSource = "vault-binding" | "connection";

type OriginReader = () => readonly (string | undefined)[];

type BoundEntry = {
  /** What the refusal names: a profile or connection id, or a Vault item id. Never the value. */
  label: string;
  source: BoundCredentialSource;
  /**
   * Where the value may go, one reader per binding (a connection's address is read when a request carries the value,
   * since it can change). A value two router connections share may go to either; a Vault binding has one reader.
   */
  readers: Map<string, OriginReader>;
};

const GUARD_STATE_KEY = Symbol.for("player-one.boundCredentialGuard");

type GuardState = {
  entries: Map<string, BoundEntry>;
  installed: boolean;
  guarded: WeakMap<object, Dispatcher>;
  channelListener?: (message: unknown) => void;
  tooShortWarned: Set<string>;
};

function guardState(): GuardState {
  const holder = globalThis as unknown as Record<symbol, GuardState | undefined>;
  let state = holder[GUARD_STATE_KEY];
  if (!state) {
    state = { entries: new Map(), installed: false, guarded: new WeakMap(), tooShortWarned: new Set() };
    holder[GUARD_STATE_KEY] = state;
  }
  return state;
}

/** The origin a URL's request goes to, with `ws`/`wss` read as the `http`/`https` they upgrade from. */
export function requestOrigin(url: string | URL): string | undefined {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url) : url;
  } catch {
    return undefined;
  }
  const protocol = parsed.protocol === "wss:" ? "https:" : parsed.protocol === "ws:" ? "http:" : parsed.protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    return undefined;
  }
  try {
    return new URL(`${protocol}//${parsed.host}`).origin.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Bind `value` to the origins `origins()` returns. `scope` names the binding (a router connection's id): binding the
 * same value again under the same scope replaces that reader, and under another scope adds one, so a key two
 * connections share goes to either. A Vault binding is the stricter word: it replaces every connection's reader and is
 * never widened by one, so a key the gateway made for one address goes there even if a row is pointed elsewhere.
 */
export function bindCredential(params: {
  value: string | undefined;
  label: string;
  source: BoundCredentialSource;
  origins: OriginReader;
  scope?: string;
}): void {
  const value = params.value?.trim();
  if (!value) {
    return;
  }
  const state = guardState();
  if (value.length < MIN_BOUND_VALUE_LENGTH) {
    if (!state.tooShortWarned.has(params.label)) {
      state.tooShortWarned.add(params.label);
      getTaggedLogger("bound-credential-guard").warn(
        { evt: BOUND_CREDENTIAL_TOO_SHORT_EVENT, credential: params.label, minLength: MIN_BOUND_VALUE_LENGTH },
        "a router credential is too short to hold to its router's address; give the router a longer client key",
      );
    }
    return;
  }
  const { entries } = state;
  const existing = entries.get(value);
  const scope = params.scope ?? params.label;
  if (existing?.source === "vault-binding" && params.source !== "vault-binding") {
    // The Vault's address stands; the account the key was resolved for names it better than the item id does.
    existing.label = params.label;
    return;
  }
  if (existing && existing.source === params.source) {
    // A union of bindings of one kind: two connections (or two Vault items) holding the same value.
    existing.readers.set(scope, params.origins);
    existing.label = params.label;
    return;
  }
  // A first binding, or a Vault binding over connections' ones, which it replaces.
  entries.set(value, { label: params.label, source: params.source, readers: new Map([[scope, params.origins]]) });
}

function isLoopbackHostname(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return bare === "localhost" || bare === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(bare);
}

/**
 * Whether a request to `actual` goes where `allowed` names. Origins compare exactly, except that a key bound to a
 * loopback address may go to the same scheme and port under any loopback name (`127.0.0.1`, `localhost`, `[::1]`):
 * it is the same machine, and a router connection or plugin config may spell it differently from the address the key
 * was made for. A non-loopback binding is never widened.
 */
function sameDestination(allowed: string, actual: string): boolean {
  if (allowed === actual) {
    return true;
  }
  const a = new URL(allowed);
  const b = new URL(actual);
  return (
    a.protocol === b.protocol && a.port === b.port && isLoopbackHostname(a.hostname) && isLoopbackHostname(b.hostname)
  );
}

function allowedOrigins(entry: BoundEntry): string[] {
  const out: string[] = [];
  for (const read of entry.readers.values()) {
    for (const candidate of read()) {
      const origin = candidate ? requestOrigin(candidate) : undefined;
      if (origin && !out.includes(origin)) {
        out.push(origin);
      }
    }
  }
  return out;
}

/** Whether any value is bound (the hooks skip all work while none is). */
export function hasBoundCredentials(): boolean {
  return guardState().entries.size > 0;
}

export class BoundCredentialDestinationError extends Error {
  readonly code = "bound_credential_destination";
  readonly label: string;
  readonly host: string;
  constructor(label: string, host: string) {
    super(
      `Refused to send the credential of ${label} to ${host}: it may only go to its own router address. Nothing was sent.`,
    );
    this.name = "BoundCredentialDestinationError";
    this.label = label;
    this.host = host;
  }
}

/** Every string a request's headers carry, whatever shape they came in (object, array of pairs, flat array, Headers). */
function headerValues(headers: unknown, out: string[] = []): string[] {
  if (!headers) {
    return out;
  }
  if (typeof headers === "string") {
    out.push(headers);
    return out;
  }
  if (Array.isArray(headers)) {
    // Strings, [name, value] pairs, Buffers, or (from the dispatcher hook) a headers object beside a query's values.
    for (const entry of headers) {
      headerValues(entry, out);
    }
    return out;
  }
  if (Buffer.isBuffer(headers)) {
    out.push(headers.toString("latin1"));
    return out;
  }
  if (typeof (headers as { forEach?: unknown }).forEach === "function" && !(headers instanceof Map)) {
    (headers as { forEach: (fn: (value: unknown) => void) => void }).forEach((value) => {
      headerValues(value, out);
    });
    return out;
  }
  if (headers instanceof Map) {
    for (const value of headers.values()) {
      headerValues(value, out);
    }
    return out;
  }
  if (typeof (headers as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function") {
    // An iterable of entries or of flat strings (undici hands `fetch`'s headers over in either shape).
    for (const entry of headers as Iterable<unknown>) {
      headerValues(entry, out);
    }
    return out;
  }
  if (typeof headers === "object") {
    for (const value of Object.values(headers as Record<string, unknown>)) {
      if (typeof value === "number") {
        continue;
      }
      headerValues(value, out);
    }
  }
  return out;
}

function decodedOrSelf(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

const BASIC_AUTH = /^\s*basic\s+([A-Za-z0-9+/=_-]+)\s*$/iu;

/**
 * The refusal a request would meet, or undefined when it may go: a bound value in a header or the URL, going to an
 * origin it is not bound to. A request whose origin cannot be read is refused when it carries a bound value.
 */
export function findBoundCredentialViolation(
  url: string | URL,
  headers?: unknown,
): { label: string; host: string } | undefined {
  const { entries } = guardState();
  if (entries.size === 0) {
    return undefined;
  }
  const href = typeof url === "string" ? url : url.href;
  const carried = [...headerValues(headers), href, decodedOrSelf(href)];
  for (const text of carried.slice()) {
    const basic = BASIC_AUTH.exec(text);
    if (basic?.[1]) {
      // `Basic base64(user:password)`: the key can be either half.
      carried.push(Buffer.from(basic[1], "base64").toString("utf8"));
    }
  }
  for (const [value, entry] of entries) {
    if (!carried.some((text) => text.includes(value))) {
      continue;
    }
    const origin = requestOrigin(url);
    if (origin && allowedOrigins(entry).some((allowed) => sameDestination(allowed, origin))) {
      continue;
    }
    return { label: entry.label, host: origin ?? "an unreadable address" };
  }
  return undefined;
}

function refuse(violation: { label: string; host: string }, via: string): BoundCredentialDestinationError {
  getTaggedLogger("bound-credential-guard").warn(
    { evt: BOUND_CREDENTIAL_REFUSED_EVENT, credential: violation.label, host: violation.host, via },
    "a credential bound to its router's address was refused on its way elsewhere",
  );
  return new BoundCredentialDestinationError(violation.label, violation.host);
}

/** Throws `BoundCredentialDestinationError` when the request may not go. */
export function assertBoundCredentialDestination(url: string | URL, headers?: unknown, via = "check"): void {
  const violation = findBoundCredentialViolation(url, headers);
  if (violation) {
    throw refuse(violation, via);
  }
}

function dispatchUrl(opts: Dispatcher.DispatchOptions): string {
  const origin = typeof opts.origin === "string" ? opts.origin : (opts.origin?.toString() ?? "");
  return `${origin.replace(/\/+$/u, "")}${opts.path ?? ""}`;
}

/** `dispatcher` with the check in front of every request it dispatches. The same dispatcher is wrapped once. */
export function guardDispatcher(dispatcher: Dispatcher): Dispatcher {
  const state = guardState();
  if (state.guarded.has(dispatcher) || typeof (dispatcher as { compose?: unknown }).compose !== "function") {
    // Already guarded, or a stand-in that is no undici dispatcher (test doubles injected through undici-runtime.ts).
    return dispatcher;
  }
  const guarded = dispatcher.compose((dispatch) => (opts, handler) => {
    if (hasBoundCredentials()) {
      // `query` is added to the path after the interceptors run, so it is read here with the headers.
      const query = opts.query
        ? Object.values(opts.query as Record<string, unknown>).map((entry) => String(entry))
        : [];
      assertBoundCredentialDestination(dispatchUrl(opts), [opts.headers, query], "undici");
    }
    return dispatch(opts, handler);
  });
  state.guarded.set(guarded, dispatcher);
  return guarded;
}

/** The dispatcher `guardDispatcher` wrapped, or `dispatcher` itself (`undici-global-dispatcher.ts` reads its kind). */
export function innerDispatcherOf(dispatcher: unknown): unknown {
  if (dispatcher && typeof dispatcher === "object") {
    return guardState().guarded.get(dispatcher) ?? dispatcher;
  }
  return dispatcher;
}

/**
 * Where an `http` request goes: its own host, which the socket connects to. A Host header is only a header, so its
 * port is taken only when the header names that same host; otherwise the port is left off and a bound value fails
 * closed (a router on a non-default port does not match).
 */
function clientRequestUrl(request: ClientRequest): string {
  const bare = request.host.replace(/^\[|\]$/gu, "");
  const hostname = bare.includes(":") ? `[${bare}]` : bare;
  const hostHeader = request.getHeader("host");
  let port = "";
  if (typeof hostHeader === "string") {
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/u.exec(hostHeader.trim());
    const headerHost = match?.[1]?.replace(/^\[|\]$/gu, "").toLowerCase();
    if (match?.[2] && headerHost === bare.toLowerCase()) {
      port = `:${match[2]}`;
    }
  }
  return `${request.protocol}//${hostname}${port}${request.path}`;
}

function onClientRequestCreated(message: unknown): void {
  if (!hasBoundCredentials()) {
    return;
  }
  const request = (message as { request?: ClientRequest } | undefined)?.request;
  if (!request || typeof request.getHeaders !== "function") {
    return;
  }
  const violation = findBoundCredentialViolation(clientRequestUrl(request), request.getHeaders());
  if (violation) {
    // Destroyed before a socket is assigned or a byte written; the caller's error listener receives the refusal.
    request.destroy(refuse(violation, "http"));
  }
}

/** The diagnostics channel Node publishes every new `http`/`https` client request on, before it is sent. */
export const HTTP_CLIENT_REQUEST_CREATED_CHANNEL = "http.client.request.created";

/**
 * Put the check in front of the global undici dispatcher and on the `http` client channel. Idempotent; a later
 * `setGlobalDispatcher` from Arc's own code wraps its dispatcher too (`undici-global-dispatcher.ts`).
 */
function globalDispatcherAccess(): Pick<typeof import("undici"), "getGlobalDispatcher" | "setGlobalDispatcher"> {
  // Loaded on use, as `undici-runtime.ts` does: importing this module (ssrf.ts does) must not load undici.
  return createRequire(import.meta.url)("undici") as typeof import("undici");
}

export function installBoundCredentialGuard(): void {
  const state = guardState();
  const { getGlobalDispatcher, setGlobalDispatcher } = globalDispatcherAccess();
  try {
    const current = getGlobalDispatcher();
    if (!state.guarded.has(current)) {
      setGlobalDispatcher(guardDispatcher(current));
    }
  } catch {
    // No global dispatcher to wrap yet: the next one Arc sets is wrapped.
  }
  if (!state.channelListener) {
    state.channelListener = onClientRequestCreated;
    diagnosticsChannel.subscribe(HTTP_CLIENT_REQUEST_CREATED_CHANNEL, state.channelListener);
  }
  state.installed = true;
}

export function resetBoundCredentialsForTests(): void {
  guardState().entries.clear();
}

export function uninstallBoundCredentialGuardForTests(): void {
  const state = guardState();
  if (state.channelListener) {
    diagnosticsChannel.unsubscribe(HTTP_CLIENT_REQUEST_CREATED_CHANNEL, state.channelListener);
    state.channelListener = undefined;
  }
  const { getGlobalDispatcher, setGlobalDispatcher } = globalDispatcherAccess();
  try {
    const current = getGlobalDispatcher();
    const inner = state.guarded.get(current);
    if (inner) {
      setGlobalDispatcher(inner);
    }
  } catch {
    // nothing installed
  }
  state.installed = false;
}
