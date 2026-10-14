/**
 * Canon fact: the HTTP header names on Player One's own wire.
 *
 * Easy is renamed from OpenClaw, and a header name is one of the places the
 * name has already LEFT this process: a voice-bot, a hook caller, a browser
 * bridge and a push relay all put these strings on a socket. So the rename is
 * a pairing, never a rewrite -- the Player One spelling is canonical and what our own
 * emitters send, the Player One spelling stays accepted for good, and both mean
 * exactly the same thing. This table is the single owner of WHICH names come in
 * pairs, in the same shape as `./env-names.ts` owns the environment pairs.
 *
 * Why one owner rather than a literal at each reader: before this module the
 * pairing existed at four sites in `gateway/http-utils.ts` and nowhere else,
 * and the readers that were missed are exactly the class of defect a table
 * prevents. `/v1/responses` read `x-player-one-session-key` while
 * `/v1/chat/completions` beside it read both, so the same client got a session
 * pin on one endpoint and a fresh session on the other; and the voice tunnel's
 * copy loop matched `x-openclaw-` alone, which silently dropped every Easy
 * twin a caller sent. `scripts/check-wire-header-names.mjs` is what stops that
 * class growing back: a raw `"x-easy-…"` or `"x-openclaw-…"` literal outside
 * this module fails `pnpm check`.
 *
 * READING a pair: `readWireHeader`. Easy wins when both spellings arrive,
 * because the Player One name is the one this build asked for; the legacy value is
 * only ever the compat twin of the same request.
 *
 * EMITTING: send `pair.easy`. The one exception is the APNs push relay, a
 * separately deployed service whose reader is not in this repository and
 * therefore cannot be paired from here -- see `APNS_RELAY_*` below, which are
 * emitted in the legacy spelling deliberately.
 *
 * The one other emitter that is not ours to flip is the voice-bot, which is
 * shared: ONE voice-bot serves a whole cluster, so a single process talks to
 * old and new gateways at once. It sends BOTH spellings of every header from
 * `services/voice-bot/src/voice_bot/wire.py`, so a 0.3.171-era gateway reads
 * the twin it knows and drops the other (its copy loop is an allow-list, not a
 * validator: `plugin/src/voice-tunnel.ts` lines 268-272 at tag v0.3.171).
 *
 * BORN-EASY names -- the headers that never had an OpenClaw spelling -- are
 * registered in `PLAYER_ONE_ONLY_WIRE_HEADERS` rather than paired. They are here so
 * that "what names are on our wire" has one answer, and so the guard can tell
 * a new born-Player-One header from an unregistered one.
 */

/** One header, in both spellings. */
export type WireHeaderPair = {
  /** The Player One name. Canonical: our emitters send this spelling. */
  readonly easy: string;
  /**
   * The Player One name. Still accepted by every reader, for good: these strings
   * live in third-party client configuration, in a shipped skill's webhook
   * documentation, and in a shared voice-bot that also serves older gateways.
   */
  readonly legacy: string;
};

const PLAYER_ONE_PREFIX = "x-player-one-";
const LEGACY_PREFIX = "x-player-one-";

/** Both prefixes, for the filters that work on the family rather than a name. */
export const WIRE_HEADER_PREFIXES = [PLAYER_ONE_PREFIX, LEGACY_PREFIX] as const;

function wirePair(suffix: string): WireHeaderPair {
  return { easy: `${PLAYER_ONE_PREFIX}${suffix}`, legacy: `${LEGACY_PREFIX}${suffix}` };
}

// -- Routing: which agent, which session, which channel. Read by the
//    OpenAI-compatible surfaces and by `/tools/invoke`.

/** The agent an HTTP caller is addressing. */
export const AGENT_ID_HEADER = wirePair("agent-id");
/** Older spelling of the same thing, accepted alongside `agent-id`. */
export const AGENT_HEADER = wirePair("agent");
/** The exact session key a caller wants the turn to land in. */
export const SESSION_KEY_HEADER = wirePair("session-key");
/** The chat channel identity a caller is speaking as. */
export const MESSAGE_CHANNEL_HEADER = wirePair("message-channel");
/** The channel account the call inherits policy from (`/tools/invoke`). */
export const ACCOUNT_ID_HEADER = wirePair("account-id");
/** The channel target a tool invocation should address (`/tools/invoke`). */
export const MESSAGE_TO_HEADER = wirePair("message-to");
/** The thread a tool invocation belongs to (`/tools/invoke`). */
export const THREAD_ID_HEADER = wirePair("thread-id");
/**
 * How the turn arrived. `voice` is the value that arms continuation spanning
 * on a streaming completion, so a dropped twin costs a caller half an answer.
 */
export const TRANSPORT_HEADER = wirePair("transport");

// -- Authentication and identity on non-bearer surfaces.

/** The hook caller's shared token, when it is not sent as a bearer. */
export const HOOK_TOKEN_HEADER = wirePair("token");
/** The browser bridge's password auth, on loopback only. */
export const BROWSER_PASSWORD_HEADER = wirePair("password");
/** Who is asking, on `POST /sessions/:key/kill`. */
export const REQUESTER_SESSION_KEY_HEADER = wirePair("requester-session-key");
/** Hook de-duplication key, when the caller does not send `idempotency-key`. */
export const IDEMPOTENCY_KEY_HEADER = wirePair("idempotency-key");

// -- Voice model pins. The shared voice-bot sends these; no reader in this
//    tree consumes them today (the Model Router owns the model for a spoken
//    turn, and `x-player-one-routing-surface` plus the `agent:<id>` model form is
//    what carries that). They are registered because the voice-bot puts them
//    on the socket, so the names are still ours to own -- and a future reader
//    must take the pair rather than only the spelling it happens to see.

/** A per-call voice model pin. */
export const VOICE_MODEL_HEADER = wirePair("voice-model");
/** The provider of that pin. */
export const VOICE_MODEL_PROVIDER_HEADER = wirePair("voice-model-provider");

// -- The APNs push relay. DELIBERATELY emitted in the legacy spelling: the
//    reader is a separate deployed service outside this repository, so it
//    cannot be paired from here and flipping our emitter alone would stop
//    push working. The Player One names are reserved so that the relay and the
//    runtime can be flipped together when someone owns both ends.

/** Which gateway device signed the relay call. */
export const APNS_RELAY_DEVICE_ID_HEADER = wirePair("gateway-device-id");
/** The signature over the relay call. */
export const APNS_RELAY_SIGNATURE_HEADER = wirePair("gateway-signature");
/** When it was signed, for the relay's replay window. */
export const APNS_RELAY_SIGNED_AT_HEADER = wirePair("gateway-signed-at-ms");

/** Every paired header. Nothing else may restate a pair. */
export const WIRE_HEADER_PAIRS: readonly WireHeaderPair[] = [
  AGENT_ID_HEADER,
  AGENT_HEADER,
  SESSION_KEY_HEADER,
  MESSAGE_CHANNEL_HEADER,
  ACCOUNT_ID_HEADER,
  MESSAGE_TO_HEADER,
  THREAD_ID_HEADER,
  TRANSPORT_HEADER,
  HOOK_TOKEN_HEADER,
  BROWSER_PASSWORD_HEADER,
  REQUESTER_SESSION_KEY_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  VOICE_MODEL_HEADER,
  VOICE_MODEL_PROVIDER_HEADER,
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
];

// -- Born-Player-One names. No legacy twin ever existed, so there is nothing to
//    pair; they are registered so the family has one inventory.

/**
 * Which surface a request came from, for the Model Router. Internal callers
 * declare it; the public proxy rejects it.
 */
export const ROUTING_SURFACE_HEADER = `${PLAYER_ONE_PREFIX}routing-surface`;
/** Test-harness correlation: the session under test. */
export const HARNESS_SESSION_HEADER = `${PLAYER_ONE_PREFIX}harness-session`;
/** Test-harness correlation: the run under test. */
export const HARNESS_RUN_HEADER = `${PLAYER_ONE_PREFIX}harness-run`;
/** Test-harness correlation: an explicitly chosen scenario. */
export const HARNESS_SCENARIO_HEADER = `${PLAYER_ONE_PREFIX}harness-scenario`;
/** Test-harness back-pressure: when the cooldown lifts. */
export const HARNESS_COOLDOWN_UNTIL_HEADER = `${PLAYER_ONE_PREFIX}harness-cooldown-until`;
/** Vault import: the capability grant. */
export const VAULT_IMPORT_CAPABILITY_HEADER = `${PLAYER_ONE_PREFIX}vault-import-capability`;
/** Vault import: the runtime identity presenting it. */
export const VAULT_IMPORT_RUNTIME_HEADER = `${PLAYER_ONE_PREFIX}vault-runtime-identity`;
/** Hosted-site interactive posts: the per-mount post token. */
export const HOST_SITE_POST_TOKEN_HEADER = `${PLAYER_ONE_PREFIX}post-token`;
/**
 * What a translating protocol proxy could not carry across: a comma-separated
 * list of feature names dropped from the request. The one header here that is
 * only ever a RESPONSE header, and the reason a caller whose prompt caching
 * quietly stopped working can tell that it did.
 */
export const PROXY_UNSUPPORTED_HEADER = `${PLAYER_ONE_PREFIX}proxy-unsupported`;
/**
 * The email channel's inbound webhook token: the shared secret a poster of a
 * raw message presents to an account in webhook mode. Born Player One. The reader
 * lives in `extensions/email`, which cannot import this table; it spells the
 * name out and `wire-headers.extension-parity.test.ts` pins the copy.
 */
export const EMAIL_WEBHOOK_TOKEN_HEADER = `${PLAYER_ONE_PREFIX}email-token`;
/**
 * The A2A content route's own response headers, and its refusal token.
 *
 * BORN PLAYER_ONE, ALL FOUR: they were minted on the file route between two Player One
 * instances, have no Player One twin and are read by nothing else. They arrive
 * here rather than staying spelled out in `a2a/files/content-contract.ts`
 * because the guard's whole point is that "what names are on our wire" has ONE
 * answer, and three of them were unregistered -- the guard has been naming them
 * since chunk A landed.
 *
 * `A2A_REFUSAL_HEADER` is the newest and the only one on every A2A surface. It
 * carries the SAME token the refusal body carries and nothing more, because a
 * refusal to a HEAD has no body at all (HTTP forbids one), so without it seven
 * different 403s on the content route are one bare status to the caller.
 */
export const A2A_CONTENT_VERSION_HEADER = `${PLAYER_ONE_PREFIX}a2a-content-version`;
export const A2A_CONTENT_SHA256_HEADER = `${PLAYER_ONE_PREFIX}a2a-content-sha256`;
export const A2A_CONTENT_CHUNK_BYTES_HEADER = `${PLAYER_ONE_PREFIX}a2a-chunk-bytes`;
export const A2A_REFUSAL_HEADER = `${PLAYER_ONE_PREFIX}a2a-refusal`;
/**
 * The backup move between two instances (`backup/move/auth.ts`). Born Player One,
 * all three, and only ever sent by one Player One instance to another.
 *
 * `MOVE_AUTH_HEADER` carries the key id, time, nonce and signature of a request
 * signed with the move code's secret; the secret never crosses. `MOVE_CLAIM_HEADER`
 * is the random token the first puller claims the code with, so a second holder
 * of the same code is refused. `MOVE_PULLER_HEADER` names the pulling instance
 * (its peer id and address) for the old instance's status line.
 */
export const MOVE_AUTH_HEADER = `${PLAYER_ONE_PREFIX}move-auth`;
export const MOVE_CLAIM_HEADER = `${PLAYER_ONE_PREFIX}move-claim`;
export const MOVE_PULLER_HEADER = `${PLAYER_ONE_PREFIX}move-puller`;

/** Every born-Player-One header. */
export const PLAYER_ONE_ONLY_WIRE_HEADERS: readonly string[] = [
  ROUTING_SURFACE_HEADER,
  HARNESS_SESSION_HEADER,
  HARNESS_RUN_HEADER,
  HARNESS_SCENARIO_HEADER,
  HARNESS_COOLDOWN_UNTIL_HEADER,
  VAULT_IMPORT_CAPABILITY_HEADER,
  VAULT_IMPORT_RUNTIME_HEADER,
  HOST_SITE_POST_TOKEN_HEADER,
  PROXY_UNSUPPORTED_HEADER,
  EMAIL_WEBHOOK_TOKEN_HEADER,
  A2A_CONTENT_VERSION_HEADER,
  A2A_CONTENT_SHA256_HEADER,
  A2A_CONTENT_CHUNK_BYTES_HEADER,
  A2A_REFUSAL_HEADER,
  MOVE_AUTH_HEADER,
  MOVE_CLAIM_HEADER,
  MOVE_PULLER_HEADER,
];

/**
 * Is this a Player One wire header in either spelling? For the filters that act on
 * the whole family: the voice tunnel's copy loop (which must carry both twins
 * through, or a caller sending the Player One spelling is silently ignored) and the
 * public protocol proxy's refusal (which must reject both, or the Player One
 * spelling becomes a way to inject internal routing from outside).
 */
export function isWireHeaderName(name: string): boolean {
  const normalized = name.toLowerCase();
  return WIRE_HEADER_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** A header lookup: whatever container the caller has, reduced to one call. */
export type WireHeaderReader = (name: string) => string | string[] | undefined;

function firstValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Read a paired header. The Player One spelling wins when both arrive: this build
 * asked for that name, and the legacy value can only be the compat twin of the
 * same request. An empty or whitespace-only value counts as absent, so a
 * caller sending `x-player-one-agent-id: ""` alongside a real legacy value still
 * resolves -- the alternative is a blank header silently voiding the request.
 */
export function readWireHeader(read: WireHeaderReader, pair: WireHeaderPair): string | undefined {
  const easy = firstValue(read(pair.easy));
  if (easy) {
    return easy;
  }
  const legacy = firstValue(read(pair.legacy));
  return legacy || undefined;
}
