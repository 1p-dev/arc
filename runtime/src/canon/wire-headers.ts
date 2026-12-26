/**
 * Canon fact: the HTTP header names on Player One's own wire.
 *
 * A header name is one of the places the product name has already LEFT this
 * process: a voice-bot, a hook caller, a browser bridge and a push relay all
 * put these strings on a socket. This table is the single owner of which names
 * are ours, so "what names are on our wire" has one answer.
 *
 * Why one owner rather than a literal at each reader: before this module the
 * names were spelled out at the readers, and the readers that drifted are
 * exactly the class of defect a table prevents. `/v1/responses` read a
 * different session-key header from `/v1/chat/completions` beside it, so the
 * same client got a session pin on one endpoint and a fresh session on the
 * other. `scripts/check-wire-header-names.mjs` is what stops that class growing
 * back: a raw `"x-player-one-…"` literal outside this module fails `pnpm check`.
 *
 * READING a header: `readWireHeader`, which trims and treats an empty value as
 * absent.
 *
 * OLDER CALLERS. A webhook, a hook script or a voice-bot configured before the
 * rename sends one of the old prefixes. Operator ruling 45
 * (private-repo/1p/plans/rename-player-one/PLAN.md) keeps those readable: `readWireHeader`
 * falls back to `legacyWireHeaderNames`, from the prefixes in
 * `legacy-names.ts`, and the family filters (`isWireHeaderName`,
 * `canonicalWireHeaderName`) take them as ours. They are never sent: no build
 * from before the rename is supported.
 */

import {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
  LEGACY_WIRE_HEADER_PREFIXES,
} from "./legacy-names.js";

const PREFIX = "x-player-one-";

/** The family prefix, for the filters that work on the family rather than a name. */
export const WIRE_HEADER_PREFIX = PREFIX;

// -- Routing: which agent, which session, which channel. Read by the
//    OpenAI-compatible surfaces and by `/tools/invoke`.

/** The agent an HTTP caller is addressing. */
export const AGENT_ID_HEADER = `${PREFIX}agent-id`;
/** Older spelling of the same thing, accepted alongside `agent-id`. */
export const AGENT_HEADER = `${PREFIX}agent`;
/** The exact session key a caller wants the turn to land in. */
export const SESSION_KEY_HEADER = `${PREFIX}session-key`;
/** The chat channel identity a caller is speaking as. */
export const MESSAGE_CHANNEL_HEADER = `${PREFIX}message-channel`;
/** The channel account the call inherits policy from (`/tools/invoke`). */
export const ACCOUNT_ID_HEADER = `${PREFIX}account-id`;
/** The channel target a tool invocation should address (`/tools/invoke`). */
export const MESSAGE_TO_HEADER = `${PREFIX}message-to`;
/** The thread a tool invocation belongs to (`/tools/invoke`). */
export const THREAD_ID_HEADER = `${PREFIX}thread-id`;
/**
 * How the turn arrived. `voice` is the value that arms continuation spanning
 * on a streaming completion, so a dropped header costs a caller half an answer.
 */
export const TRANSPORT_HEADER = `${PREFIX}transport`;

// -- Authentication and identity on non-bearer surfaces.

/** The hook caller's shared token, when it is not sent as a bearer. */
export const HOOK_TOKEN_HEADER = `${PREFIX}token`;
/** The browser bridge's password auth, on loopback only. */
export const BROWSER_PASSWORD_HEADER = `${PREFIX}password`;
/** Who is asking, on `POST /sessions/:key/kill`. */
export const REQUESTER_SESSION_KEY_HEADER = `${PREFIX}requester-session-key`;
/** Hook de-duplication key, when the caller does not send `idempotency-key`. */
export const IDEMPOTENCY_KEY_HEADER = `${PREFIX}idempotency-key`;

// -- Voice model pins. The shared voice-bot sends these; no reader in this
//    tree consumes them today (the Model Router owns the model for a spoken
//    turn, and `x-player-one-routing-surface` plus the `agent:<id>` model form is
//    what carries that). They are registered because the voice-bot puts them
//    on the socket, so the names are still ours to own.

/** A per-call voice model pin. */
export const VOICE_MODEL_HEADER = `${PREFIX}voice-model`;
/** The provider of that pin. */
export const VOICE_MODEL_PROVIDER_HEADER = `${PREFIX}voice-model-provider`;
/**
 * A voice-bot's own resume after a reconnect mid-reply (`voice/voice-resume.ts`): `1` runs the request on the typed
 * resume entry, not its messages; the second carries the last words the caller heard, percent-encoded.
 */
export const VOICE_RESUME_HEADER = `${PREFIX}voice-resume`;
export const VOICE_RESUME_HEARD_HEADER = `${PREFIX}voice-resume-heard`;
/**
 * `1`: the request's images are the caller's live camera on a call (the voice-bot's `camera.py`). They go to the
 * model with that turn only and are never written to the chat (`sessions/transient-images.ts`).
 */
export const VOICE_CAMERA_HEADER = `${PREFIX}voice-camera`;
/**
 * Per-request mark added by this runtime's own voice tunnel (`voice/tunnel.ts`, `voice/tunnel-request-marks.ts`)
 * while a proxied `/v1/chat/completions` call is open.
 */
export const VOICE_TUNNEL_REQUEST_HEADER = `${PREFIX}voice-tunnel-request`;

// -- The APNs push relay. Stored format: the relay is a separately deployed
//    service outside this repository that reads these exact names, so they
//    keep the spelling it was built against for good, with the signature
//    label in `infra/push-apns.relay.ts` (operator ruling 45,
//    private-repo/1p/plans/rename-player-one/PLAN.md). They are another party's names, so
//    they sit outside our family and outside `WIRE_HEADER_NAMES`: nothing
//    here reads them, and the family filters must not act on them, although
//    they start with an old prefix the filters accept (`OTHER_PARTIES`). Declared
//    in `legacy-names.ts` (which gateway device signed the relay call, the
//    signature over it, and when it was signed, for the relay's replay
//    window); pinned by `canon/held-stored-formats.test.ts`.
export {
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
} from "./legacy-names.js";

// -- Model routing, test harness, vault, hosted sites, the protocol proxy.

/**
 * Which surface a request came from, for the Model Router. Internal callers
 * declare it; the public proxy rejects it.
 */
export const ROUTING_SURFACE_HEADER = `${PREFIX}routing-surface`;
/** Test-harness correlation: the session under test. */
export const HARNESS_SESSION_HEADER = `${PREFIX}harness-session`;
/** Test-harness correlation: the run under test. */
export const HARNESS_RUN_HEADER = `${PREFIX}harness-run`;
/** Test-harness correlation: an explicitly chosen scenario. */
export const HARNESS_SCENARIO_HEADER = `${PREFIX}harness-scenario`;
/** Test-harness back-pressure: when the cooldown lifts. */
export const HARNESS_COOLDOWN_UNTIL_HEADER = `${PREFIX}harness-cooldown-until`;
/** Vault import: the capability grant. */
export const VAULT_IMPORT_CAPABILITY_HEADER = `${PREFIX}vault-import-capability`;
/** Vault import: the runtime identity presenting it. */
export const VAULT_IMPORT_RUNTIME_HEADER = `${PREFIX}vault-runtime-identity`;
/** Hosted-site interactive posts: the per-mount post token. */
export const HOST_SITE_POST_TOKEN_HEADER = `${PREFIX}post-token`;
/**
 * What a translating protocol proxy could not carry across: a comma-separated
 * list of feature names dropped from the request. The one header here that is
 * only ever a RESPONSE header, and the reason a caller whose prompt caching
 * quietly stopped working can tell that it did.
 */
export const PROXY_UNSUPPORTED_HEADER = `${PREFIX}proxy-unsupported`;
/**
 * The email channel's inbound webhook token: the shared secret a poster of a
 * raw message presents to an account in webhook mode. The reader lives in
 * `extensions/email`, which cannot import this table; it spells the name out
 * and `wire-headers.extension-parity.test.ts` pins the copy.
 */
export const EMAIL_WEBHOOK_TOKEN_HEADER = `${PREFIX}email-token`;
/**
 * The A2A content route's own response headers, and its refusal token, minted
 * on the file route between two Player One instances.
 *
 * `A2A_REFUSAL_HEADER` is the newest and the only one on every A2A surface. It
 * carries the SAME token the refusal body carries and nothing more, because a
 * refusal to a HEAD has no body at all (HTTP forbids one), so without it seven
 * different 403s on the content route are one bare status to the caller.
 */
export const A2A_CONTENT_VERSION_HEADER = `${PREFIX}a2a-content-version`;
export const A2A_CONTENT_SHA256_HEADER = `${PREFIX}a2a-content-sha256`;
export const A2A_CONTENT_CHUNK_BYTES_HEADER = `${PREFIX}a2a-chunk-bytes`;
export const A2A_REFUSAL_HEADER = `${PREFIX}a2a-refusal`;
/**
 * The backup move between two instances (`backup/move/auth.ts`), only ever
 * sent by one Player One instance to another.
 *
 * `MOVE_AUTH_HEADER` carries the key id, time, nonce and signature of a request
 * signed with the move code's secret; the secret never crosses. `MOVE_CLAIM_HEADER`
 * is the random token the first puller claims the code with, so a second holder
 * of the same code is refused. `MOVE_PULLER_HEADER` names the pulling instance
 * (its peer id and address) for the old instance's status line.
 */
export const MOVE_AUTH_HEADER = `${PREFIX}move-auth`;
export const MOVE_CLAIM_HEADER = `${PREFIX}move-claim`;
export const MOVE_PULLER_HEADER = `${PREFIX}move-puller`;

/** Every header on our wire. Nothing else may restate one. */
export const WIRE_HEADER_NAMES: readonly string[] = [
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
  VOICE_RESUME_HEADER,
  VOICE_RESUME_HEARD_HEADER,
  VOICE_CAMERA_HEADER,
  VOICE_TUNNEL_REQUEST_HEADER,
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

/** Names under an old prefix that are another party's, not ours: the APNs relay's. */
const OTHER_PARTIES: ReadonlySet<string> = new Set([
  APNS_RELAY_DEVICE_ID_HEADER,
  APNS_RELAY_SIGNATURE_HEADER,
  APNS_RELAY_SIGNED_AT_HEADER,
]);

/**
 * One of our header names in our spelling, from any spelling of it: our own
 * name lower-cased, or the old spelling a caller from before the rename sends
 * (`x-easy-session-key` is `x-player-one-session-key`). Undefined for a name
 * outside the family.
 */
export function canonicalWireHeaderName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.startsWith(PREFIX)) {
    return lower;
  }
  const legacy = LEGACY_WIRE_HEADER_PREFIXES.find((prefix) => lower.startsWith(prefix));
  return legacy && !OTHER_PARTIES.has(lower) ? `${PREFIX}${lower.slice(legacy.length)}` : undefined;
}

/**
 * Is this a Player One wire header, in any spelling? For the filters that act
 * on the whole family: the voice tunnel's copy loop and the public protocol
 * proxy's refusal (which must reject the family, old prefixes included, or a
 * caller could inject internal routing from outside: every reader falls back
 * to the old names).
 */
export function isWireHeaderName(name: string): boolean {
  return canonicalWireHeaderName(name) !== undefined;
}

/**
 * The older spellings of one of our header names, for a reader that looks a
 * header up by name (`readWireHeader`): `legacyWireHeaderNames(AGENT_ID_HEADER)`
 * is the agent-id header under each of `LEGACY_WIRE_HEADER_PREFIXES`. Empty
 * for a name outside the family.
 */
export function legacyWireHeaderNames(name: string): string[] {
  const lower = name.toLowerCase();
  if (!lower.startsWith(PREFIX)) {
    return [];
  }
  const suffix = lower.slice(PREFIX.length);
  return LEGACY_WIRE_HEADER_PREFIXES.map((legacy) => `${legacy}${suffix}`);
}

/**
 * The family's headers out of `headers`, each under our spelling, for a hop
 * that passes them on (the voice tunnel): what the next reader asks for first
 * is then what it finds, whichever spelling the caller sent. When a caller
 * sends one name in several spellings, ours wins, as in `readWireHeader`.
 * Values are trimmed and an empty one is dropped; every other header is left
 * out.
 */
export function pickWireHeaders(headers: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const byLowerName = new Map<string, string>();
  const names = new Set<string>();
  for (const [name, value] of Object.entries(headers)) {
    const ours = canonicalWireHeaderName(name);
    if (ours && typeof value === "string") {
      byLowerName.set(name.toLowerCase(), value);
      names.add(ours);
    }
  }
  const out: Record<string, string> = {};
  for (const name of names) {
    const value = readWireHeader((candidate) => byLowerName.get(candidate), name);
    if (value !== undefined) {
      out[name] = value;
    }
  }
  return out;
}

/** A header lookup: whatever container the caller has, reduced to one call. */
export type WireHeaderReader = (name: string) => string | string[] | undefined;

function firstValue(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Read a header, trimmed; an empty or whitespace-only value counts as absent.
 * A caller configured before the rename sends the old spelling of one of our
 * names, which is read when ours is absent.
 */
export function readWireHeader(read: WireHeaderReader, name: string): string | undefined {
  for (const candidate of [name, ...legacyWireHeaderNames(name)]) {
    const value = firstValue(read(candidate));
    if (value) {
      return value;
    }
  }
  return undefined;
}
