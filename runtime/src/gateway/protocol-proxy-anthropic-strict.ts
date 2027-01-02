import type { IncomingMessage, ServerResponse } from "node:http";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { calculateCost } from "@earendil-works/pi-ai";
import { normalizeProviderId } from "../agents/provider-id.js";
import { providerNeedsDispatchSeam } from "../agents/providers/provider-dispatch.js";
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { isPlayerOneAiModel } from "../canon/player-one-plans.js";
import { PROXY_UNSUPPORTED_HEADER } from "../canon/wire-headers.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isRequestBodyLimitError, readRequestBodyWithLimit } from "../infra/http-body.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveProviderMessagesForward } from "../plugins/provider-runtime.js";
import type { ProviderMessagesForward, ProviderMessagesForwardRoute } from "../plugins/types.js";
import { type HarnessEndpointModels, harnessSessionModelOfKey } from "../seat-keys/harness-session-registry.js";
import { anthropicErrorBody } from "./anthropic-wire.js";
import { poolLimitAnswer, type PoolLimit } from "./harness-pool/answer.js";
import { apiKeyModelRefusal, resolveProxyCallerPolicy } from "./harness-pool/api-key-policy.js";
import { type HarnessCaller, resolveHarnessCaller } from "./harness-pool/caller.js";
import type { EffectiveHarnessPoolResult } from "./harness-pool/effective-pool.js";
import { namedEntryStop } from "./harness-pool/entry-account.js";
import { proxyRequestTurnUseContext } from "./harness-pool/key-turn-context.js";
import type { Refusal } from "./harness-pool/limit-signal.js";
import { logHarnessModelMapped } from "./harness-pool/model-id.js";
import { poolStopError, refusalForReader, stopForReader, withReadersRefusal } from "./harness-pool/no-account-why.js";
import { noneServesAnswer, noneTriedStop } from "./harness-pool/none-serves.js";
import { KEPT_FOR_PICK_API_KEY } from "./harness-pool/only-when-picked-text.js";
import { openHarnessPool } from "./harness-pool/pool.js";
import {
  outsideProfileRefusal,
  profiledSessionOfKey,
  sessionProviderOfBareId,
} from "./harness-pool/session-serving.js";
import { unservedEntryStop } from "./harness-pool/unserved-entry.js";
import { unservedModelStop } from "./harness-pool/unserved-model.js";
import { sendJson } from "./http-common.js";
import { attemptAccounts } from "./protocol-proxy-account-attempts.js";
import { createAccountWalk } from "./protocol-proxy-account-walk.js";
import { holdSwappedAnthropicBody } from "./protocol-proxy-anthropic-swap.js";
import { parseProtocolProxyModel } from "./protocol-proxy-endpoints.js";
import { proxyErrorReason } from "./protocol-proxy-failure.js";
import { listProtocolProxyModels, type ProtocolProxyModel } from "./protocol-proxy-inference.js";
import { scanTopLevelJsonObject } from "./protocol-proxy-json-scan.js";
import { priceProtocolProxyModel } from "./protocol-proxy-pricing.js";
import { refuseSwitchedOffProvider } from "./protocol-proxy-provider-off.js";
import { withoutSecret } from "./protocol-proxy-relay-scrub.js";
import {
  createIdleAbortScope,
  DEFAULT_MAX_BODY_BYTES,
  isObject,
  ProtocolRequestError,
  recordProxyCall,
  requiredString,
  type ProxyUsageKey,
} from "./protocol-proxy-shared.js";
import {
  buildVirtualAnthropicHeaders,
  buildVirtualAnthropicUrl,
  virtualTransportNetworkRefusal,
} from "./protocol-proxy-virtual-transport.js";

const log = createSubsystemLogger("gateway/protocol-proxy-anthropic-strict");

/**
 * The STRICT Anthropic endpoint: Anthropic models only, forwarded untouched.
 *
 * A client that depends on the Anthropic Messages API's full feature set --
 * Claude Code above all -- cannot be served by a translation, because the set
 * grows with every release. Thinking, prompt caching, tool schema fields,
 * context management and every beta arrive as body fields paired with an
 * `anthropic-beta` header, and a gateway that keeps an allow-list of the ones
 * it has seen breaks the next capability on the release that introduces it.
 * So this endpoint keeps no list: the body goes upstream as bytes, the
 * `anthropic-*` headers go with it, and the reply comes back unread.
 *
 * Errors are relayed verbatim for the same reason. The client's own retry
 * logic matches on the upstream's error wording to disable a rejected
 * capability, and an error wrapped in a gateway envelope defeats it even with
 * the status preserved.
 *
 * Which Anthropic accounts serve it: all of them. This replaces the July 2026 rule that it carried only API-key credentials. A Claude subscription serves it, an API key serves it,
 * and an instance with several accounts uses them in the operator's own order
 * with the runtime's own rotation, cooldown and benching, because the choice is
 * made by the runtime's own selector rather than by anything here, and any
 * subscription wire shaping comes from the provider's `messagesForward` hook
 * (`extensions/anthropic/messages-forward.ts`). The reply never says which kind
 * served; only Anthropic's own headers come back.
 */

type StrictProxyOptions = {
  cfg?: PlayerOneConfig;
  maxBodyBytes?: number;
  apiKey?: ProxyUsageKey;
};

/** The provider preferred when several serve the same upstream model id. */
const CANONICAL_ANTHROPIC_PROVIDER = "anthropic";

const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

/** How long the upstream may take to answer at all before we give up. */
const FIRST_BYTE_TIMEOUT_MS = 60_000;

/**
 * How long a started reply may go silent.
 *
 * Deliberately longer than a whole-request cap would be: a long thinking pause
 * is normal on these models and the upstream's own SSE pings pass through it,
 * so silence means a dead connection rather than a slow answer.
 */
const STREAM_IDLE_TIMEOUT_MS = 300_000;

/** What a caller sends that is its own credential or the framing of its own connection: never handed to a provider's hook. */
const NEVER_FORWARDED_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "cookie",
  "proxy-authorization",
  "host",
  "connection",
  "keep-alive",
  "te",
  "upgrade",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

/** Whatever a provider's hook says: cookies and body/connection framing are never relayed to callers. */
const NEVER_RELAYED_HEADERS = new Set([
  "set-cookie",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
]);

/** Response headers worth relaying: rate-limit state, request identity, and anything the provider hook permits. */
function isRelayedResponseHeader(name: string, forward?: ProviderMessagesForward): boolean {
  const lower = name.toLowerCase();
  if (NEVER_RELAYED_HEADERS.has(lower)) {
    return false;
  }
  return (
    lower === "content-type" ||
    lower === "retry-after" ||
    lower === "request-id" ||
    lower.startsWith("anthropic-") ||
    forward?.relaysReplyHeader?.(lower) === true
  );
}

/**
 * Resolve the provider's `messagesForward` hook for `model` and `route`.
 * A hook that throws or cannot be resolved is treated as absent (one warn line).
 */
function resolveMessagesForward(
  model: Model<Api>,
  route: ProviderMessagesForwardRoute,
  cfg: PlayerOneConfig | undefined,
): ProviderMessagesForward | undefined {
  try {
    const candidate = resolveProviderMessagesForward({
      provider: model.provider,
      model,
      route,
      config: cfg,
    });
    if (candidate && candidate.forwards({ model, route })) {
      return candidate;
    }
    return undefined;
  } catch (error) {
    log.warn(
      `messages forward hook failed for ${model.provider}/${model.id}: ${error instanceof Error ? error.name : "unknown"}`,
    );
    return undefined;
  }
}

function sendStrictError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  sendJson(res, status, anthropicErrorBody(status, message));
}

export type StrictAnthropicTarget = {
  resolved: ProtocolProxyModel;
  /** The id the upstream knows the model by. */
  upstreamId: string;
  /** True when the caller named `provider/model` and the body must be edited. */
  rewritten: boolean;
  /**
   * True when a harness named a model the endpoint does not serve and is served its session's model in its place: the
   * body was built for another model, so it is held to the served row (`protocol-proxy-anthropic-swap.ts`).
   */
  swapped: boolean;
};

/** A harness session's key, its session model, and its bound routing profile, when it is one. */
function harnessOf(
  keyId: string | undefined,
): { harness: { main?: { provider?: string; id: string }; session?: HarnessEndpointModels } } | Record<string, never> {
  const caller = keyId ? resolveHarnessCaller(keyId) : undefined;
  if (!keyId || caller?.harness === undefined) {
    return {};
  }
  const main = caller.named ?? harnessSessionModelOfKey(keyId);
  const session = profiledSessionOfKey(keyId);
  return { harness: { ...(main ? { main } : {}), ...(session ? { session } : {}) } };
}

/**
 * An Anthropic-wire model this endpoint may forward to: never one of a provider whose requests must pass the dispatch
 * seam (GitHub Copilot: its account's host and its integration header), since this endpoint sends the caller's body
 * and headers as they came (re-review of lane O, C). Its rows are left out of the list it reads anyway, served only
 * to a harness session's key; this holds whatever that list holds.
 */
function isForwardableAnthropicWire(entry: ProtocolProxyModel): boolean {
  return (
    entry.model.api === "anthropic-messages" &&
    !providerNeedsDispatchSeam(entry.model.provider) &&
    // The Player One AI row's real id is put on the wire at that seam too, and its name is never forwarded.
    !isPlayerOneAiModel(entry.model.provider, entry.model.id)
  );
}

/**
 * The model a strict request names, among the Anthropic-family models this
 * instance can serve with an API key.
 *
 * A bare upstream id is the normal form and the only one that leaves the body
 * untouched. A qualified `provider/model` is accepted as the way to say which
 * provider, at the cost of one edited field.
 */
export async function resolveStrictAnthropicModel(params: {
  requested: string;
  cfg?: PlayerOneConfig;
  /**
   * The caller is a harness session's key, started on `main` (`harnessSessionModelOfKey`) and optionally bound to a
   * routing profile (`profiledSessionOfKey`): a bare id resolves to the session's own provider before the canonical
   * Anthropic default, and an id the endpoint does not serve is served as `main` (`harness-pool/model-id.ts`).
   */
  harness?: { main?: { provider?: string; id: string }; session?: HarnessEndpointModels };
  /** The turn the request is for (`proxyRequestTurnUseContext`): the model it sends with is resolved for it (T-1207). */
  turnContext?: TurnContextInput;
  /** Optional active account pool id for pool-bound API keys and harnesses. */
  poolId?: string;
  /** Optional canonical `provider/model` allowlist for a plain API key. */
  allowedModels?: ReadonlySet<string>;
}): Promise<StrictAnthropicTarget> {
  const qualified = parseProtocolProxyModel(params.requested);
  if (qualified && params.allowedModels) {
    const refused = apiKeyModelRefusal(params.allowedModels, `${qualified.provider}/${qualified.model}`);
    if (refused) {
      throw new ProtocolRequestError(403, refused);
    }
  }
  const main = params.harness?.main;

  // Resolve only the requested model id (and the harness fallback id, if any)
  // on the Anthropic Messages wire rather than enumerating and authenticating
  // every provider in the catalogue on each request.
  const wantedIds = qualified
    ? [qualified.model]
    : main?.id && main.id !== params.requested
      ? [params.requested, main.id]
      : [params.requested];

  const listCaller = {
    harness: false,
    ...(params.harness ? { modelYesAskedByPool: true } : {}),
    ...(params.turnContext ? { turnContext: params.turnContext } : {}),
    ...(params.poolId ? { poolId: params.poolId } : {}),
  };

  // A harness session's own stops say what to do in its chat, so only a plain key is told here.
  const keptForPick = { model: false, any: false };
  const noteKeptForPick = (what: keyof typeof keptForPick) =>
    params.harness
      ? {}
      : {
          onKeptForPick: () => {
            keptForPick[what] = true;
          },
        };
  const models =
    qualified && providerNeedsDispatchSeam(qualified.provider)
      ? []
      : (
          await listProtocolProxyModels(params.cfg, listCaller, {
            api: "anthropic-messages",
            ...(qualified ? { provider: qualified.provider } : {}),
            modelIds: wantedIds,
            excludeProvider: providerNeedsDispatchSeam,
            ...noteKeptForPick("model"),
          })
        ).filter(isForwardableAnthropicWire);

  if (models.length === 0) {
    if (keptForPick.model) {
      throw new ProtocolRequestError(403, KEPT_FOR_PICK_API_KEY);
    }
    // Error path only: distinguish "no connected Anthropic account at all" from
    // "this specific model is unavailable" by probing until the first connected
    // Anthropic-wire provider responds.
    const anyAnthropic = (
      await listProtocolProxyModels(params.cfg, listCaller, {
        api: "anthropic-messages",
        excludeProvider: providerNeedsDispatchSeam,
        stopAtFirst: true,
        ...noteKeptForPick("any"),
      })
    ).filter(isForwardableAnthropicWire);
    // An account used only when picked is connected too: then it is the model that is unavailable.
    if (anyAnthropic.length === 0 && !keptForPick.any) {
      throw new ProtocolRequestError(
        404,
        "This instance has no connected Anthropic account, so it serves no models on this endpoint. Any kind of Anthropic account serves it: a Claude subscription or an Anthropic API key.",
      );
    }
    if (qualified) {
      throw new ProtocolRequestError(404, `Requested model "${params.requested}" is unavailable on this endpoint.`);
    }
    throw new ProtocolRequestError(
      404,
      `Requested model "${params.requested}" is unavailable on this endpoint. It serves Anthropic models only; use the translating endpoint for other families.`,
    );
  }
  if (qualified) {
    const match = models.find(
      (entry) => entry.model.provider === qualified.provider && entry.model.id === qualified.model,
    );
    if (!match) {
      throw new ProtocolRequestError(404, `Requested model "${params.requested}" is unavailable on this endpoint.`);
    }
    return { resolved: match, upstreamId: match.model.id, rewritten: true, swapped: false };
  }
  const allCandidates = models.filter((entry) => entry.model.id === params.requested);
  if (allCandidates.length === 0 && main) {
    // The provider the session's model was read from, so a harness never leaves its own pool.
    const own = models.find(
      (entry) => entry.model.id === main.id && entry.model.provider === (main.provider ?? CANONICAL_ANTHROPIC_PROVIDER),
    );
    if (own) {
      return { resolved: own, upstreamId: own.model.id, rewritten: true, swapped: true };
    }
  }
  if (allCandidates.length === 0) {
    throw new ProtocolRequestError(
      404,
      `Requested model "${params.requested}" is unavailable on this endpoint. It serves Anthropic models only; use the translating endpoint for other families.`,
    );
  }
  let candidates = allCandidates;
  if (params.allowedModels) {
    const allowed = allCandidates.filter((entry) => params.allowedModels!.has(entry.id));
    if (allowed.length === 0) {
      const denied =
        allCandidates.find((entry) => entry.model.provider === CANONICAL_ANTHROPIC_PROVIDER)?.id ?? allCandidates[0].id;
      throw new ProtocolRequestError(
        403,
        apiKeyModelRefusal(params.allowedModels, denied) ?? `This API key is not allowed to use model "${denied}".`,
      );
    }
    candidates = allowed;
  }
  // A harness session's bare id resolves to its own provider first (its main provider, then the served entry in its
  // routing profile via `sessionProviderOfBareId`), before falling back to the canonical `anthropic` default.
  const mainProvider = main?.provider ? normalizeProviderId(main.provider) : undefined;
  const sessionProvider = params.harness?.session
    ? sessionProviderOfBareId(params.harness.session, params.requested)
    : undefined;
  const profileProvider = sessionProvider ? normalizeProviderId(sessionProvider) : undefined;
  const byProvider = (provider: string | undefined) =>
    provider ? candidates.find((entry) => normalizeProviderId(entry.model.provider) === provider) : undefined;
  const preferred =
    byProvider(mainProvider) ??
    byProvider(profileProvider) ??
    candidates.find((entry) => entry.model.provider === CANONICAL_ANTHROPIC_PROVIDER) ??
    (candidates.length === 1 ? candidates[0] : undefined);
  if (!preferred) {
    const providers = candidates
      .map((entry) => entry.model.provider)
      .toSorted()
      .join(", ");
    throw new ProtocolRequestError(
      400,
      `Model "${params.requested}" is served by more than one provider (${providers}). Name one as "provider/model".`,
    );
  }
  return { resolved: preferred, upstreamId: preferred.model.id, rewritten: false, swapped: false };
}

/**
 * The headers the upstream call carries, in the order that decides them.
 *
 * Three layers, and the order is the contract. Our own defaults first, then
 * whatever the model row carries (a custom endpoint's routing header), then
 * the caller's `anthropic-*` headers, which win: they are the request's own
 * capability declaration, and a model row that clobbered `anthropic-beta`
 * would silently disable a feature whose body field is still being sent --
 * the exact 400 the pairing rule exists to avoid. That is also pi's own
 * precedence, where caller values override provider defaults.
 *
 * The `anthropic-*` family passes unfiltered: the set changes with each
 * client release, so an allow-list of the values seen today is a guarantee to
 * break later. The caller's own credential never leaves -- the instance's
 * provider credential replaces it, last, so nothing can displace it.
 *
 * Any provider-specific credential and wire shaping (such as bearer auth and headers) comes from the
 * provider plugin's `messagesForward.requestHeaders` hook. The gateway strips
 * caller credentials and framing before calling the hook, ignores any
 * credential/framing header returned in `headers`, and writes the account's
 * credential header last according to `authHeader`.
 */
export function upstreamHeadersFor(params: {
  req: IncomingMessage;
  model: Model<Api>;
  apiKey: string;
  route?: ForwardRoute;
  cfg?: PlayerOneConfig;
  forward?: ProviderMessagesForward;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: typeof params.req.headers.accept === "string" ? params.req.headers.accept : "application/json",
    "anthropic-dangerous-direct-browser-access": "true",
  };
  for (const [name, value] of Object.entries(params.model.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  const callerHeaders: Record<string, string | string[] | undefined> = {};
  for (const [name, value] of Object.entries(params.req.headers)) {
    const lower = name.toLowerCase();
    if (!NEVER_FORWARDED_HEADERS.has(lower)) {
      callerHeaders[lower] = value;
    }
    if (!lower.startsWith("anthropic-") || value === undefined) {
      continue;
    }
    headers[lower] = Array.isArray(value) ? value.join(",") : value;
  }
  if (!headers["anthropic-version"]) {
    headers["anthropic-version"] = DEFAULT_ANTHROPIC_VERSION;
  }
  const route = params.route ?? "messages";
  const forward =
    params.forward !== undefined ? params.forward : resolveMessagesForward(params.model, route, params.cfg);
  const own = forward?.requestHeaders?.({
    model: params.model,
    credential: params.apiKey, // secret-scan-ok: handed to provider hook, never logged
    route,
    headers: Object.freeze({ ...headers }),
    callerHeaders,
  });
  for (const [name, value] of Object.entries(own?.headers ?? {})) {
    const lower = name.toLowerCase();
    if (!NEVER_FORWARDED_HEADERS.has(lower)) {
      headers[lower] = value;
    }
  }
  if (own?.authHeader === "authorization-bearer") {
    headers.authorization = `Bearer ${params.apiKey}`;
    delete headers["x-api-key"];
    return headers;
  }
  headers["x-api-key"] = params.apiKey;
  return headers;
}

/**
 * Token counts read off a reply that is being forwarded, not consumed.
 *
 * Accounting must not cost the caller fidelity, so nothing here changes a
 * byte: the scanner is handed the same text that has already gone out. An SSE
 * `data:` payload is one line and one JSON object, so a line that does not
 * mention usage is skipped without being parsed at all.
 */
class UsageScanner {
  #pending = "";
  readonly #usage: Usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };

  #take(raw: unknown): void {
    if (!isObject(raw)) {
      return;
    }
    const read = (key: string): number => (typeof raw[key] === "number" ? raw[key] : 0);
    this.#usage.input = Math.max(this.#usage.input, read("input_tokens"));
    this.#usage.output = Math.max(this.#usage.output, read("output_tokens"));
    this.#usage.cacheRead = Math.max(this.#usage.cacheRead, read("cache_read_input_tokens"));
    this.#usage.cacheWrite = Math.max(this.#usage.cacheWrite, read("cache_creation_input_tokens"));
  }

  /** One JSON document: the whole body of a non-streaming reply. */
  json(text: string): void {
    try {
      const body = JSON.parse(text) as unknown;
      if (isObject(body)) {
        this.#take(body.usage);
      }
    } catch {
      // A body we cannot read still reached the caller intact; only the
      // numbers are lost, and accounting never fails a call.
    }
  }

  /** A chunk of an SSE stream, in arrival order. */
  sse(chunk: string): void {
    this.#pending += chunk;
    let newline = this.#pending.indexOf("\n");
    while (newline >= 0) {
      const line = this.#pending.slice(0, newline);
      this.#pending = this.#pending.slice(newline + 1);
      newline = this.#pending.indexOf("\n");
      if (!line.startsWith("data:") || !line.includes('"usage"')) {
        continue;
      }
      try {
        const event = JSON.parse(line.slice(5).trim()) as unknown;
        if (!isObject(event)) {
          continue;
        }
        this.#take(event.usage);
        if (isObject(event.message)) {
          this.#take(event.message.usage);
        }
      } catch {
        continue;
      }
    }
  }

  /** The totals, priced with the model's own rates. */
  finish(model: Model<Api>): Usage {
    this.#usage.totalTokens = this.#usage.input + this.#usage.output + this.#usage.cacheRead + this.#usage.cacheWrite;
    try {
      this.#usage.cost = calculateCost(model, this.#usage);
    } catch {
      // A catalogue row without rates prices at zero rather than failing.
    }
    return this.#usage;
  }
}

/**
 * Abort control for a forwarded call.
 *
 * Two clocks, not one: the upstream must ANSWER within a minute, but once it
 * has started it may think for as long as it likes so long as it keeps saying
 * something. A single whole-request timeout would cut off exactly the long
 * turns this endpoint exists to carry.
 */
function createForwardScope(req: IncomingMessage, res: ServerResponse) {
  const scope = createIdleAbortScope(req, res, { initialMs: FIRST_BYTE_TIMEOUT_MS });
  return {
    signal: scope.signal,
    /** Called on every relayed chunk: the upstream is alive. */
    touch: () => scope.arm(STREAM_IDLE_TIMEOUT_MS),
    dispose: scope.dispose,
  };
}

type ForwardRoute = ProviderMessagesForwardRoute;

/** The origin a forward went to, for the failure log line (never the path or the query). */
function destinationOf(url: string): { destination?: string } {
  try {
    return { destination: new URL(url).origin };
  } catch {
    return {};
  }
}

/** An upstream refusal is read whole (`Refusal`), so it can be classified. */
type AttemptResult = {
  response?: Response;
  refusal?: Refusal;
  profileId?: string;
  servedModel?: Model<Api>;
  servedForward?: ProviderMessagesForward;
};

/**
 * The answer to a harness whose pool has no account to serve it until one returns (or, on a harness that waits at a
 * limit, whose account is resting): a clean 429 with the reset in `Retry-After`, relayed like any refusal
 * (`harness-pool/answer.ts`).
 */
function limitRefusal(limit: PoolLimit): Refusal {
  const answer = poolLimitAnswer(limit, Date.now());
  return {
    status: answer.status,
    headers: new Headers({ "content-type": "application/json", "retry-after": String(answer.retryAfterSeconds) }),
    body: JSON.stringify(anthropicErrorBody(answer.status, answer.message)),
  };
}

/**
 * The bytes one account's attempt carries.
 *
 * `raw` when nothing needs changing, which is the normal case and the reason
 * this endpoint exists: an unmodified body cannot be broken by a field this
 * gateway has never heard of. The provider's `messagesForward.prepareBody` hook
 * may return a replacement object (for example, prepending a subscription
 * system preamble), and a qualified or swapped model id rewrites `model`
 * (`edited`); when `prepareBody` returns undefined and `!rewritten`, the raw
 * bytes go upstream untouched.
 */
function bodyForAccount(params: {
  raw: string;
  bodyPreview: Readonly<{ system?: unknown }>;
  getEdited: () => Record<string, unknown>;
  rewritten: boolean;
  swapped: boolean;
  wireModelId?: string;
  apiKey: string;
  model: Model<Api>;
  route: ForwardRoute;
  forward?: ProviderMessagesForward;
}): string {
  const needsPrepareBody =
    Boolean(params.forward?.prepareBody) &&
    (params.forward?.mayPrepareBody?.({
      model: params.model,
      credential: params.apiKey, // secret-scan-ok: handed to provider hook, never logged
      route: params.route,
      bodyPreview: params.bodyPreview,
    }) ??
      true);
  if (needsPrepareBody) {
    const edited = params.getEdited();
    const patched = params.forward?.prepareBody?.({
      model: params.model,
      credential: params.apiKey, // secret-scan-ok: handed to provider hook, never logged
      route: params.route,
      body: Object.freeze({ ...edited }),
    });
    if (patched) {
      const finalBody = params.rewritten ? { ...patched, model: params.wireModelId ?? params.model.id } : patched;
      log.debug?.(`anthropic strict: provider hook shaped body for ${params.model.provider}/${params.model.id}`);
      return JSON.stringify(finalBody);
    }
    return params.rewritten || params.swapped ? JSON.stringify(edited) : params.raw;
  }
  return params.rewritten || params.swapped ? JSON.stringify(params.getEdited()) : params.raw;
}

type ServedAnthropicAttempt = {
  response: Response;
  model: Model<Api>;
  unpricedCost?: Model<Api>["cost"];
  forward?: ProviderMessagesForward;
};

/**
 * Try the instance's Anthropic accounts, in the runtime's own order, until one answers or none is left
 * (`protocol-proxy-account-attempts.ts`, the loop every forwarding endpoint shares). Refusals are relayed verbatim, as
 * everything on this endpoint is; the pool's own limit answer goes out in Anthropic's error shape.
 */
async function tryAnthropicAccounts(params: {
  req: IncomingMessage;
  scope: ReturnType<typeof createForwardScope>;
  url: string;
  model: Model<Api>;
  resolvedProfileId?: string;
  unpricedCost?: Model<Api>["cost"];
  raw: string;
  bodyPreview: Readonly<{ system?: unknown }>;
  poolBody: Record<string, unknown>;
  getEdited: () => Record<string, unknown>;
  rewritten: boolean;
  swapped: boolean;
  cfg?: PlayerOneConfig;
  apiKey?: ProxyUsageKey;
  route: ForwardRoute;
  /** The harness session the key names, and what pays for its chat, as the request's first check read them. */
  caller: HarnessCaller | undefined;
  effectivePool?: EffectiveHarnessPoolResult;
  forward?: ProviderMessagesForward;
}): Promise<AttemptResult> {
  const provider = params.model.provider;
  // A harness's key names its pool: the account it keeps, what it does at a limit, the session that waits. Any other
  // key gets the plain walk (`harness-pool/pool.ts`).
  // Its request names its harness's own conversation, where the harness declares one (Claude Code's session id): the
  // pool holds the key plus that conversation to one account (`harness-pool/conversation.ts`).
  const pool = openHarnessPool({
    apiKeyId: params.apiKey?.id,
    provider,
    modelId: params.model.id,
    cfg: params.cfg,
    ...(params.caller ? { caller: params.caller } : {}),
    ...(params.effectivePool ? { effectivePool: params.effectivePool } : {}),
    request: { headers: params.req.headers, body: params.poolBody },
  });
  const walk = createAccountWalk({
    provider,
    // Each account goes to this row's URL: a sign-in only where it may (sign-in-destination.ts).
    model: params.model,
    modelId: params.model.id,
    api: "anthropic-messages",
    cfg: params.cfg,
    ...(pool.store ? { store: pool.store } : {}),
    ...pool.walkOptions,
  });
  const result = await attemptAccounts<ServedAnthropicAttempt>({
    provider,
    modelId: params.model.id,
    cfg: params.cfg,
    pool,
    walk,
    modelCall: params.route === "messages",
    attempt: async (account) => {
      if (account.virtualTransport) {
        const vt = account.virtualTransport;
        const virtualUrl = buildVirtualAnthropicUrl(vt.baseUrl, params.route);
        if (!virtualUrl) {
          return {
            refusal: {
              status: 503,
              headers: new Headers({ "content-type": "application/json" }),
              body: JSON.stringify(anthropicErrorBody(503, "Virtual account Anthropic URL could not be built.")),
            },
          };
        }
        const virtualBody = JSON.stringify({ ...params.getEdited(), model: vt.wireModelId });
        let response: Response;
        try {
          response = await fetch(virtualUrl, {
            method: "POST",
            // `pool.caller` comes from the authenticated key's seat row, never from the request.
            headers: buildVirtualAnthropicHeaders(params.req, vt, { harnessKey: pool.caller?.harness !== undefined }),
            body: virtualBody,
            redirect: "error",
            signal: params.scope.signal,
          });
        } catch (error) {
          if (!params.scope.signal.aborted) {
            return { refusal: virtualTransportNetworkRefusal(error) };
          }
          throw error;
        }
        params.scope.touch();
        if (response.ok) {
          return {
            served: {
              response,
              model: { ...params.model, baseUrl: vt.baseUrl },
              ...(params.unpricedCost ? { unpricedCost: params.unpricedCost } : {}),
              forward: params.forward,
            },
          };
        }
        const errorText = withoutSecret(await response.text(), vt.token);
        return {
          refusal: {
            status: response.status,
            headers: response.headers,
            body: errorText,
            ...destinationOf(virtualUrl),
          },
        };
      }

      const response = await fetch(params.url, {
        method: "POST",
        headers: upstreamHeadersFor({
          req: params.req,
          model: params.model,
          apiKey: account.apiKey, // secret-scan-ok: the account's credential, never logged
          route: params.route,
          cfg: params.cfg,
          forward: params.forward,
        }),
        body: bodyForAccount({
          raw: params.raw,
          bodyPreview: params.bodyPreview,
          getEdited: params.getEdited,
          rewritten: params.rewritten,
          swapped: params.swapped,
          apiKey: account.apiKey, // secret-scan-ok: the account's credential, never logged
          model: params.model,
          route: params.route,
          forward: params.forward,
        }),
        redirect: "error",
        signal: params.scope.signal,
      });
      params.scope.touch();
      if (response.ok) {
        return {
          served: {
            response,
            model: params.model,
            ...(params.unpricedCost ? { unpricedCost: params.unpricedCost } : {}),
            forward: params.forward,
          },
        };
      }
      // An error reply is a small JSON document, never a stream, so reading it whole costs nothing and is the only
      // way to classify it.
      return {
        refusal: {
          status: response.status,
          headers: response.headers,
          body: await response.text(),
          ...destinationOf(params.url),
        },
      };
    },
  });
  if ("served" in result) {
    const servedModel =
      result.profileId &&
      (result.profileId !== params.resolvedProfileId || result.served.model.provider !== params.model.provider)
        ? priceProtocolProxyModel(
            result.served.model,
            result.profileId,
            { agentDir: walk.agentDir, loadStore: () => walk.store },
            result.served.unpricedCost,
          )
        : result.served.model;
    return {
      response: result.served.response,
      ...(result.profileId ? { profileId: result.profileId } : {}),
      servedModel,
      servedForward: result.served.forward,
    };
  }
  if ("limit" in result) {
    return { refusal: limitRefusal(result.limit) };
  }
  if ("none" in result) {
    // A token count is no answer from a model: it keeps its status, and its words but for who may read them.
    const stop =
      params.route === "messages"
        ? noneTriedStop({ pool, model: params.model, wire: "anthropic", ...(params.cfg ? { cfg: params.cfg } : {}) })
        : pool.keptForPick
          ? stopForReader({
              error: new ProtocolRequestError(503, noneServesAnswer(params.model, pool, params.cfg)),
              pool,
              ...(params.cfg ? { cfg: params.cfg } : {}),
            })
          : namedEntryStop(pool, params.model.id);
    if (stop) {
      throw stop;
    }
  }
  return "refusal" in result ? { refusal: result.refusal } : {};
}

const SYSTEM_PREVIEW_KEYS = new Set(["system"]);

function harnessBodyKeysFor(keyId: string | undefined): string[] {
  if (!keyId) {
    return [];
  }
  const harness = resolveHarnessCaller(keyId)?.harness;
  const sources = harnessDefinitionOf(harness)?.endpoint?.sessionId;
  if (!sources) {
    return [];
  }
  const keys: string[] = [];
  for (const source of sources) {
    if (source.from !== "header" && source.field.length > 0) {
      keys.push(source.field[0]);
    }
  }
  return keys;
}

type ForwardDispatchState = {
  target?: StrictAnthropicTarget;
  streaming: boolean;
};

type DispatchedUpstream = {
  target: StrictAnthropicTarget;
  forward?: ProviderMessagesForward;
  upstream?: Response;
  refusal?: Refusal;
  servedProfileId?: string;
  servedModel?: Model<Api>;
  servedForward?: ProviderMessagesForward;
};

/**
 * Read the request body, resolve the target, and dispatch the upstream attempt in its own async
 * frame so `raw`, `parsed`, `named`, and `edited` are released as soon as the upstream `Response`
 * arrives, before the long-lived SSE relay loop begins.
 */
async function dispatchToUpstream(
  req: IncomingMessage,
  res: ServerResponse,
  opts: StrictProxyOptions,
  route: ForwardRoute,
  scope: ReturnType<typeof createForwardScope>,
  state: ForwardDispatchState,
): Promise<DispatchedUpstream> {
  const raw = await readRequestBodyWithLimit(req, {
    maxBytes: opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
  });
  const wantedKeys = new Set(["model", "stream", ...harnessBodyKeysFor(opts.apiKey?.id)]);
  let scan: ReturnType<typeof scanTopLevelJsonObject>;
  try {
    scan = scanTopLevelJsonObject(raw, {
      keys: wantedKeys,
      firstArrayItemKeys: SYSTEM_PREVIEW_KEYS,
    });
  } catch {
    throw new ProtocolRequestError(400, "Request body must be a JSON object.");
  }
  let parsedCache: Record<string, unknown> | undefined;
  const getParsed = (): Record<string, unknown> => {
    if (parsedCache) {
      return parsedCache;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new ProtocolRequestError(400, "Request body must be a JSON object.");
    }
    if (!isObject(parsed)) {
      throw new ProtocolRequestError(400, "Request body must be a JSON object.");
    }
    parsedCache = parsed;
    return parsedCache;
  };
  const topLevel = scan.needsFullParse ? getParsed() : scan.values;
  state.streaming = topLevel.stream === true;
  const requested = requiredString(topLevel.model, "model");
  const policy = resolveProxyCallerPolicy({
    apiKeyId: opts.apiKey?.id,
    cfg: opts.cfg,
    ...(route === "messages" ? { modelRequest: true as const } : {}),
  });
  const { caller, effectivePool } = policy;
  const chat = { caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) };
  if (policy.unreadable && policy.poolStop && caller) {
    throw poolStopError({ stop: policy.poolStop, wire: "anthropic", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
  }
  if (policy.unreadable) {
    throw new ProtocolRequestError(
      503,
      policy.inferenceBlockReason ?? "Bound account pool is temporarily unavailable.",
    );
  }
  const qualifiedRequested = parseProtocolProxyModel(requested);
  if (qualifiedRequested && policy.allowedModels) {
    const refused = apiKeyModelRefusal(
      policy.allowedModels,
      `${qualifiedRequested.provider}/${qualifiedRequested.model}`,
    );
    if (refused) {
      throw new ProtocolRequestError(403, refused);
    }
  }
  if (policy.inferenceBlockReason) {
    throw new ProtocolRequestError(503, policy.inferenceBlockReason);
  }
  if (policy.poolStop && caller) {
    throw poolStopError({ stop: policy.poolStop, wire: "anthropic", caller, ...(opts.cfg ? { cfg: opts.cfg } : {}) });
  }
  if (qualifiedRequested) {
    const { provider, model: modelId } = qualifiedRequested;
    withReadersRefusal(chat, () => refuseSwitchedOffProvider({ provider, modelId }));
  }
  const target = await resolveStrictAnthropicModel({
    requested,
    cfg: opts.cfg,
    ...harnessOf(opts.apiKey?.id),
    turnContext: proxyRequestTurnUseContext(opts.apiKey?.id, policy.caller),
    ...(policy.poolId ? { poolId: policy.poolId } : {}),
    ...(policy.allowedModels ? { allowedModels: policy.allowedModels } : {}),
  }).catch(async (error: unknown) => {
    if (!qualifiedRequested && error instanceof ProtocolRequestError && error.status === 404) {
      // A bare id is read in the session's provider, else Anthropic: switched off, that is why nothing serves it.
      const own = opts.apiKey?.id ? harnessSessionModelOfKey(opts.apiKey.id)?.provider : undefined;
      withReadersRefusal(chat, () =>
        refuseSwitchedOffProvider({ provider: own ?? CANONICAL_ANTHROPIC_PROVIDER, modelId: requested }),
      );
    }
    const asked = {
      error,
      caller,
      asked: requested,
      ...(effectivePool ? { effectivePool } : {}),
      ...(opts.cfg ? { cfg: opts.cfg } : {}),
    };
    const stop =
      unservedEntryStop({ ...asked, triedOwn: !requested.includes("/") }) ??
      (route === "messages" ? await unservedModelStop({ ...asked, wire: "anthropic" }) : undefined);
    throw refusalForReader({ error: stop ?? error, ...chat });
  });
  state.target = target;
  // A session's key is held to its routing profile: the body is forwarded as it came, so a model outside it is
  // refused rather than served as another (`harness-pool/session-serving.ts`).
  const outside = outsideProfileRefusal(opts.apiKey?.id, target.resolved.model.provider);
  if (outside) {
    throw new ProtocolRequestError(403, outside);
  }
  const named = policy.caller?.named;
  if (
    named?.id === requested &&
    normalizeProviderId(named.provider) !== normalizeProviderId(target.resolved.model.provider)
  ) {
    throw new ProtocolRequestError(
      403,
      `This chat's account is for ${named.provider}, which cannot serve ${named.id} now, so nothing was sent.`,
    );
  }
  if (opts.apiKey?.id && target.swapped) {
    logHarnessModelMapped({ keyId: opts.apiKey.id, asked: requested, served: target.upstreamId });
  }
  if (target.rewritten) {
    res.setHeader(PROXY_UNSUPPORTED_HEADER, "model-id-rewritten");
  }

  // Only materialize `parsed` / `named` / `edited` when the request actually needs editing (a
  // qualified/swapped model id, a provider body hook that edits, a virtual transport, or an
  // oversized requested top-level field). Unmodified pass-through forwards `raw` untouched.
  let editedCache: Record<string, unknown> | undefined;
  const getEdited = (): Record<string, unknown> => {
    if (editedCache) {
      return editedCache;
    }
    const parsed = getParsed();
    // The one FIELD this endpoint ever edits, and only when the caller chose
    // the qualified spelling, or a harness named a model the endpoint does not
    // serve. Otherwise the bytes go as they came.
    const named = target.rewritten ? { ...parsed, model: target.upstreamId } : parsed;
    // A harness served its session's model in place of the one it named sent a
    // body built for that other model: it is held to the row it reaches, and
    // only then (`protocol-proxy-anthropic-swap.ts`).
    editedCache = target.swapped ? holdSwappedAnthropicBody(target.resolved.model, named) : named;
    return editedCache;
  };

  const forward = resolveMessagesForward(target.resolved.model, route, opts.cfg);
  const path = route === "messages" ? "/v1/messages" : "/v1/messages/count_tokens";
  const defaultUrl = `${target.resolved.model.baseUrl.replace(/\/+$/, "")}${path}`;
  const url = forward?.upstreamUrl ? forward.upstreamUrl({ model: target.resolved.model, route }) : defaultUrl;
  if (new URL(url).origin !== new URL(target.resolved.model.baseUrl).origin) {
    log.warn(`anthropic strict forward not sent for ${target.resolved.id}: the upstream URL leaves the row's origin`);
    throw new Error("the upstream URL leaves the row's origin");
  }

  const bodyPreview = Object.freeze({ system: topLevel.system });
  const poolBody = topLevel;
  const {
    response: upstream,
    refusal,
    profileId: servedProfileId,
    servedModel,
    servedForward,
  } = await tryAnthropicAccounts({
    req,
    scope,
    url,
    model: target.resolved.model,
    ...(target.resolved.profileId ? { resolvedProfileId: target.resolved.profileId } : {}),
    ...(target.resolved.unpricedCost ? { unpricedCost: target.resolved.unpricedCost } : {}),
    raw,
    bodyPreview,
    poolBody,
    getEdited,
    rewritten: target.rewritten,
    swapped: target.swapped,
    cfg: opts.cfg,
    apiKey: opts.apiKey, // secret-scan-ok: the caller key's id and name, not its secret
    route,
    caller,
    ...(effectivePool ? { effectivePool } : {}),
    forward,
  }).catch((error: unknown) => {
    throw refusalForReader({ error, ...chat });
  });
  return { target, forward, upstream, refusal, servedProfileId, servedModel, servedForward };
}

async function forwardToUpstream(
  req: IncomingMessage,
  res: ServerResponse,
  opts: StrictProxyOptions,
  route: ForwardRoute,
): Promise<void> {
  const scope = createForwardScope(req, res);
  const startedAt = Date.now();
  const state: ForwardDispatchState = { streaming: false };
  const scanner = new UsageScanner();
  try {
    const { target, forward, upstream, refusal, servedProfileId, servedModel, servedForward } =
      await dispatchToUpstream(req, res, opts, route, scope, state);
    if (!upstream && !refusal) {
      throw new ProtocolRequestError(503, "No Anthropic account on this instance could serve this request.");
    }

    const status = upstream?.status ?? refusal?.status ?? 502;
    const headers = upstream?.headers ?? refusal?.headers;
    const replyForward = servedForward ?? forward;
    res.statusCode = status;
    for (const [name, value] of headers?.entries() ?? []) {
      if (isRelayedResponseHeader(name, replyForward)) {
        res.setHeader(name, value);
      }
    }

    // A refusal was read to the end to classify it, so it is relayed from the
    // bytes we hold rather than from a stream that no longer has any.
    if (refusal) {
      res.end(refusal.body);
      if (route === "messages") {
        recordProxyCall({
          apiKey: opts.apiKey,
          resolved: target.resolved,
          usage: scanner.finish(target.resolved.model),
          outcome: "error",
          streaming: state.streaming,
          startedAt,
          failure: {
            status: refusal.status,
            destination: refusal.destination,
            profileId: refusal.profileId,
            body: refusal.body,
          },
        });
      }
      return;
    }
    const isEventStream = (upstream?.headers.get("content-type") ?? "").includes("text/event-stream");
    if (!upstream?.body) {
      res.end();
      return;
    }
    const decoder = new TextDecoder();
    let whole = "";
    for await (const chunk of upstream.body) {
      // Forward first, always: measurement never delays or alters the reply.
      res.write(chunk);
      scope.touch();
      const text = decoder.decode(chunk, { stream: true });
      if (isEventStream) {
        scanner.sse(text);
      } else {
        whole += text;
      }
    }
    if (!isEventStream) {
      scanner.json(whole + decoder.decode());
    }
    res.end();

    // A count_tokens call runs no inference and bills nothing, so it is not a
    // call to record; a failed forward is, so it stays out of this branch.
    if (route === "messages") {
      const effectiveModel = servedModel ?? target.resolved.model;
      recordProxyCall({
        apiKey: opts.apiKey,
        resolved: servedProfileId
          ? { ...target.resolved, profileId: servedProfileId, model: effectiveModel }
          : target.resolved,
        usage: scanner.finish(effectiveModel),
        outcome: "ok",
        streaming: state.streaming,
        startedAt,
      });
    }
  } catch (error) {
    if (route === "messages") {
      recordProxyCall({
        apiKey: opts.apiKey,
        resolved: state.target?.resolved,
        outcome: scope.signal.aborted ? "aborted" : "error",
        streaming: state.streaming,
        startedAt,
        failure: { error },
      });
    }
    if (error instanceof ProtocolRequestError) {
      sendStrictError(res, error.status, error.message);
      return;
    }
    // A body over the cap, or one that stopped arriving, is the caller's fault
    // and says so: without this it reads as an upstream failure, which sends
    // whoever is debugging it to the provider's status page.
    if (isRequestBodyLimitError(error)) {
      sendStrictError(res, error.statusCode, error.message);
      return;
    }
    const { resolved } = state.target ?? {};
    const reason = proxyErrorReason(error, [resolved?.apiKey]); // secret-scan-ok: passed for redaction, never logged
    log.warn(`anthropic forward failed for ${resolved?.id ?? "unresolved"}: ${reason}`);
    if (res.headersSent) {
      res.end();
      return;
    }
    sendStrictError(res, 502, "Upstream inference failed.");
  } finally {
    scope.dispose();
  }
}

export async function handleProtocolProxyAnthropicForwardRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: StrictProxyOptions,
): Promise<void> {
  await forwardToUpstream(req, res, opts, "messages");
}

export async function handleProtocolProxyAnthropicCountTokensRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: StrictProxyOptions,
): Promise<void> {
  await forwardToUpstream(req, res, opts, "count_tokens");
}
