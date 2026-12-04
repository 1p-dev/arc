/**
 * Descriptors for the scoped inference endpoints.
 *
 * Both the HTTP auth wrapper and runtime RPC layer read this so its paths and
 * labels have one source of truth.
 *
 * Two facts separate the endpoints, and they are independent. `wire` is the
 * protocol the CALLER speaks, which decides the routes and the shape of every
 * reply including errors. `translate` is whether the endpoint accepts model
 * families other than its own wire's: on a translating endpoint the request is
 * converted into the internal form and the reply rendered back, so a caller
 * reaches every model this instance can serve; on a strict one the body and
 * the protocol's own headers go to the upstream provider unchanged, which is
 * what a client depending on the protocol's full feature set needs.
 */

export type ProtocolProxyId = "openai" | "anthropic" | "anthropic-any" | "google";

/** The protocol a caller speaks to an endpoint: `google` is the Gemini API's own (`generateContent`). */
export type ProtocolProxyWire = "openai" | "anthropic" | "google";

export type ProtocolProxyEndpoint = {
  id: ProtocolProxyId;
  /** Human-facing label for UI and docs. */
  label: string;
  /** The protocol the caller speaks; decides routes and reply shapes. */
  wire: ProtocolProxyWire;
  /**
   * Whether model families other than this wire's own are accepted, by
   * translating in both directions. False means the wire's own family only
   * (Anthropic's models, or Google's), with the body forwarded upstream
   * untouched.
   */
  translate: boolean;
  /**
   * URL path prefix this protocol is mounted under, and the base URL a client
   * is configured with. OpenAI SDKs expect `/v1` inside `baseURL`; Claude Code
   * appends `/v1/messages` to `ANTHROPIC_BASE_URL`, so an Anthropic-wire base
   * path stops short of it. Same meaning, different value.
   */
  basePath: string;
  /** Full path of the OpenAI chat-completions route. */
  completionsPath?: string;
  /** Full path of the OpenAI Responses route. */
  responsesPath?: string;
  /** Full path of the Anthropic Messages route. */
  messagesPath?: string;
  /** Full path of the Anthropic token-counting route. */
  countTokensPath?: string;
  /**
   * Full path of the model-listing route. On the Gemini wire a model's own calls are under it too:
   * `<modelsPath>/<model>:generateContent` (`protocol-proxy-google-wire.ts`).
   */
  modelsPath: string;
  /** API key scope (api-keys-store.ts) required to call this endpoint. */
  scope: "completions";
  /**
   * Who may call it, when not every key with the scope: `own-harness` is a harness session's key whose harness speaks
   * this surface (its definition's `endpoint.surface`, `canon/harnesses/`), and no other key. Such an endpoint serves
   * Arc's own harnesses, not external apps, so Admin > LLM Endpoints does not list it (`endpoints.list`).
   */
  callers?: "own-harness";
};

/**
 * The part of an address that names a routing profile, between a surface's base path and its routes
 * (`/proxy/anthropic-any/p/codex/v1/messages`). Only a harness session's key bound to that profile may call it
 * (`protocol-proxy-profile-path.ts`); an address without one behaves as it always did.
 */
export const ROUTING_PROFILE_PATH_SEGMENT = "/p/";

export const PROTOCOL_PROXY_ENDPOINTS: readonly ProtocolProxyEndpoint[] = [
  {
    id: "openai",
    label: "OpenAI-compatible",
    wire: "openai",
    translate: true,
    basePath: "/proxy/openai/v1",
    completionsPath: "/proxy/openai/v1/chat/completions",
    responsesPath: "/proxy/openai/v1/responses",
    modelsPath: "/proxy/openai/v1/models",
    scope: "completions",
  },
  {
    id: "anthropic",
    label: "Anthropic-compatible (Claude models)",
    wire: "anthropic",
    translate: false,
    basePath: "/proxy/anthropic",
    messagesPath: "/proxy/anthropic/v1/messages",
    countTokensPath: "/proxy/anthropic/v1/messages/count_tokens",
    modelsPath: "/proxy/anthropic/v1/models",
    scope: "completions",
  },
  {
    id: "anthropic-any",
    label: "Anthropic-compatible (any model)",
    wire: "anthropic",
    translate: true,
    basePath: "/proxy/anthropic-any",
    messagesPath: "/proxy/anthropic-any/v1/messages",
    // Registered so the route is recognised and refused by name rather than
    // as an unknown path: there is no honest token counter for a model family
    // that is not Anthropic's, and an absent counting endpoint is a case the
    // Anthropic gateway protocol already expects.
    countTokensPath: "/proxy/anthropic-any/v1/messages/count_tokens",
    modelsPath: "/proxy/anthropic-any/v1/models",
    scope: "completions",
  },
  {
    // Gemini CLI's wire (Frank, 22 Nov 2026: every harness talks only to Arc's endpoint, so no key enters its
    // process). Its Gemini SDK appends `/v1beta/models/<model>:<method>` to `GOOGLE_GEMINI_BASE_URL`, so the base
    // path stops short of the version as the Anthropic one does. Google models only, forwarded untouched to the
    // Gemini API (`protocol-proxy-google.ts`).
    id: "google",
    label: "Gemini API (Gemini CLI)",
    wire: "google",
    translate: false,
    basePath: "/proxy/google",
    modelsPath: "/proxy/google/v1beta/models",
    scope: "completions",
    callers: "own-harness",
  },
] as const;

export function protocolProxyEndpointById(id: ProtocolProxyId): ProtocolProxyEndpoint {
  const found = PROTOCOL_PROXY_ENDPOINTS.find((endpoint) => endpoint.id === id);
  if (!found) {
    throw new Error(`unknown protocol proxy endpoint: ${id}`);
  }
  return found;
}

/** The api a strict surface forwards to, by wire: it serves only its own wire's family. */
const STRICT_SURFACE_API: Readonly<Record<ProtocolProxyWire, string | undefined>> = {
  anthropic: "anthropic-messages",
  google: "google-generative-ai",
  openai: undefined,
};

/** Whether a surface serves a model: a translating one serves every family, a strict one only its own wire's. */
export function surfaceServesModel(endpoint: ProtocolProxyEndpoint, model: { api?: string }): boolean {
  return endpoint.translate || (model.api !== undefined && model.api === STRICT_SURFACE_API[endpoint.wire]);
}

/**
 * The surface a caller speaking `own`'s wire reaches a model through: `own` when it serves the model, else the
 * translating surface of the same wire (Claude Code on a GPT model: `anthropic-any`), else none (the Gemini wire has
 * no translating surface).
 */
export function surfaceForModel(own: ProtocolProxyId, model: { api?: string }): ProtocolProxyId | undefined {
  const endpoint = protocolProxyEndpointById(own);
  if (surfaceServesModel(endpoint, model)) {
    return own;
  }
  return PROTOCOL_PROXY_ENDPOINTS.find((entry) => entry.wire === endpoint.wire && entry.translate && !entry.callers)
    ?.id;
}

export function parseProtocolProxyModel(value: string | undefined): { provider: string; model: string } | undefined {
  const requested = value?.trim();
  if (!requested) {
    return undefined;
  }
  const slash = requested.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const provider = requested.slice(0, slash).trim();
  const model = requested.slice(slash + 1).trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(provider) || !model || /\s/.test(model)) {
    return undefined;
  }
  return { provider, model };
}
