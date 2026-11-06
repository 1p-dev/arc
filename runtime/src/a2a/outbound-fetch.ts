/**
 * THE ONE WAY OUT. Every request this instance makes to another instance --
 * the three pairing POSTs, the conversation JSON-RPC, its SSE stream, and the
 * agent card behind both -- is built here, so there is one answer to "where may
 * this go, how long may it take, and how much may it send back".
 *
 * WHY IT HAD TO EXIST. `signed-fetch.ts` resolved its transport as
 * `params.fetchImpl ?? resolveProxyFetchFromEnv() ?? fetch`: no address guard,
 * no DNS pinning, no size cap, no timeout. `redirect: "manual"` limited it and
 * nothing else did. The destination is a URL somebody pasted -- and through the
 * `a2a_connections` tool's `request` action, a URL a MODEL read in a document,
 * which makes three signed POSTs to any address this box can route to. That is
 * an SSRF primitive, not a social-engineering risk, and it is what the root
 * `TODO.md` held a release for.
 *
 * WHAT THE GUARD IS. `infra/net/fetch-guard.ts`'s `fetchWithSsrFGuard`, the
 * same mechanism the share card, the memory embeddings, the browser navigation
 * guard and the media fetchers use: literal addresses refused before any DNS
 * side effect, the name resolved ONCE and the answer re-checked, and the
 * connection pinned to that answer so a second resolution cannot move it.
 * Nothing about A2A justified a second one.
 *
 * WHAT THIS ADDS ON TOP, and each line is a case that reached production code:
 *
 *   - THE ORIGIN IS PINNED, not just the hostname. `hostnameAllowlist` has no
 *     idea what a port is, so a host pinned by name still admits a different
 *     port and a downgrade from https to http. The request's whole origin is
 *     compared against the approved one before a socket exists.
 *   - THE PRIVATE-NETWORK OPENING IS PASSED IN, never inferred. See
 *     `A2aOutboundDestination.personApprovedOrigin`.
 *   - THE OPENING IS FOR CANONICAL LITERALS ONLY. `isPrivateIpAddress` answers
 *     true for `2130706433`, `0x7f.0.0.1` and `0177.0.0.1` because it fails
 *     CLOSED on anything it cannot parse -- which is right for refusing and
 *     exactly wrong for opening, since glibc's resolver reads all three as
 *     127.0.0.1. So the opening parses canonically and a legacy literal falls
 *     through to the refusal it deserves.
 *   - AND LINK-LOCAL IS NEVER OPENED, whoever typed it. 169.254.169.254 is a
 *     cloud metadata endpoint on most of the machines this runs on, and nobody
 *     pairs with one. `fe80::/10` goes with it.
 *   - CAPS. A time cap, a total byte cap, and for the stream an idle timeout
 *     and a per-frame cap. See `A2A_OUTBOUND_CAPS`.
 *
 * REFUSALS SAY THE SAME THING WHATEVER THE ADDRESS WAS. One error, one
 * sentence: a caller learns that the destination is not allowed and nothing
 * about this instance's network. The one place an address is written down is
 * the guard's own audit line, which is the operator's journal of what their
 * agent tried, and it is deliberately kept.
 *
 * SIGNING IS NOT TOUCHED. This wraps TRANSPORT. It is handed a URL that is
 * already signed and it changes no method, authority, path, query, content-type
 * or digest -- `http/request-url.round-trip.test.ts` puts a request through the
 * real verifier to keep that true.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { fetchWithSsrFGuard, GUARDED_FETCH_MODE, type GuardedFetchMode } from "../infra/net/fetch-guard.js";
import { hasProxyEnvConfigured } from "../infra/net/proxy-env.js";
import {
  isBlockedHostnameOrIp,
  isPrivateIpAddress,
  SsrFBlockedError,
  type LookupFn,
  type SsrFPolicy,
} from "../infra/net/ssrf.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeIpAddress, parseCanonicalIpAddress } from "../shared/net/ip.js";

const log = createSubsystemLogger("a2a");

/**
 * The destination is not one this instance will call, and that is all a caller
 * is told.
 *
 * ONE SENTENCE FOR EVERY CAUSE -- an address off the approved origin, a private
 * or link-local target, a name that resolved to one, a redirect, a scheme that
 * is not http. A caller that could tell those apart would be reading this
 * instance's network back out of the refusals.
 */
export class A2aOutboundBlockedError extends Error {
  constructor() {
    super("a2a_destination_not_allowed");
    this.name = "A2aOutboundBlockedError";
  }
}

export type A2aOutboundCapFailure =
  /** More bytes than this instance will read, in the body or in one frame. */
  | "too_large"
  /** The body stopped arriving and the peer did not close it. */
  | "stalled";

/** The peer answered and the answer broke a cap. Not a destination refusal. */
export class A2aOutboundCapError extends Error {
  readonly failure: A2aOutboundCapFailure;
  constructor(failure: A2aOutboundCapFailure) {
    super(failure === "too_large" ? "a2a_answer_too_large" : "a2a_answer_stalled");
    this.name = "A2aOutboundCapError";
    this.failure = failure;
  }
}

export type A2aOutboundDestination = {
  /** `https://host[:port]`. Every request must be inside it, path and all. */
  origin: string;
  /**
   * WHETHER A PERSON VOUCHED FOR THIS ORIGIN, and it is passed rather than
   * guessed.
   *
   * An origin earns it two ways and no others: a person typed or pasted it into
   * the Connections page (the gateway knows, from the connection's client
   * mode), or a person completed a pairing over it -- two humans reading ten
   * characters to each other -- and it was stored on the publication then.
   *
   * It is FALSE for the `a2a_connections` tool, always. That action takes its
   * URL from the model, so "somebody pasted it" is a sentence about a document
   * an agent read, and the share card lane's C10 note is precise about the
   * cost of inferring it from the URL's shape instead: the shape is the thing
   * an attacker chooses.
   *
   * What it buys is narrow: a LITERAL private or loopback address may be
   * reached. Two instances on one box are how the end-to-end harness runs and
   * how a person tries this out at home, and there is no way to pair them that
   * does not go through 127.0.0.1. A public NAME that merely resolves to a
   * private address is refused either way, which is the case that matters,
   * because that is DNS rebinding and nobody typed it -- unless the caller
   * also asks for the local network's reach, `personApprovedReach` below.
   *
   * TWO THINGS A FUTURE CALLER MUST READ BEFORE IT PASSES `true`.
   *
   * `publication.cardUrl` earns it because it is written in exactly one place
   * (`pairing/outgoing.ts`) from the origin this instance's own person pasted,
   * and the pairing route forces that origin to equal the host's configured
   * public one. So `upsertA2aPublishedAgent` must NEVER be handed a `cardUrl`
   * that came from a peer; the moment it is, that `true` is wrong.
   *
   * And `a2aGrantReturnOrigin` (`store/grants.ts`) holds the address the OTHER
   * instance put in its signed pairing body. Its one reader, the late-reply
   * poke (`transport/late-reply-watch.ts`), passes `false`: the SAS transcript
   * means a peer could not have swapped that address in flight, and "the peer
   * could not swap it" is not "a person typed it" -- `http://10.0.0.7:8080` in
   * a peer's pairing body would otherwise be a literal this instance opens.
   */
  personApprovedOrigin: boolean;
  /**
   * HOW FAR THAT VOUCHING REACHES. Read only when `personApprovedOrigin` is
   * true; omitted, it is `"literal"`, the rule above, and every caller but one
   * leaves it out.
   *
   * `"lan"` is sharing's (private-repo/1p/plans/shared-documents/details/build-log.md, the ruling of
   * 2026-10-26 22:50: a person pasted the link, a person approved the join).
   * It opens the LOCAL NETWORK, the private IPv4 ranges and nothing else, by
   * a literal OR by a name whose every answer is public or on it, and it never
   * opens loopback (`localhost` included), link-local, carrier-grade NAT,
   * unique-local IPv6 or a metadata address. A name with any answer on the
   * local network is called on the local network ONLY: its public answers are
   * dropped from the pin (see `a2aOutboundRoute`). The name case is the one that matters: two instances behind one
   * router is the ordinary home and office case, and there the second one's
   * public name resolves inward (split-horizon DNS on a NAS), which the literal
   * rule refuses whoever vouched. The answers are checked in the guard's own
   * resolver and the connection is pinned to them, so a name cannot move
   * between the check and the socket. What keeps this from being the DNS
   * rebinding the literal rule exists to refuse: the share wire is `https:`
   * outside the two-instance test (`sharing/link.ts`, `shareAllowsPlainHttp`),
   * so a name rebound to a device on the LAN reaches a TLS handshake that
   * device cannot complete for that name, and nothing is sent.
   */
  personApprovedReach?: PersonApprovedReach;
};

export type PersonApprovedReach = "literal" | "lan";

export type A2aOutboundCaps = {
  /** The whole exchange, headers and body together. */
  totalMs: number;
  /** The longest gap between bytes once the body has started. Streams only. */
  idleMs?: number;
  /** Total body bytes this instance will read. */
  maxBytes: number;
  /** The most bytes one frame may carry before the delimiter. Streams only. */
  maxFrameBytes?: number;
};

/**
 * What each call may spend, and why each number is that number.
 *
 * PAIRING. Three POSTs a person is watching, carrying a public key and a hash.
 * The receiving route reads at most 8 KiB of request body (`http/pairing-route.ts`),
 * and a reply is smaller, so 64 KiB is two orders above anything legitimate.
 * Ten seconds rather than the card's five: a slow card becomes a neutral card
 * and the person carries on, whereas a slow pairing call is the pairing not
 * starting, and the resume path costs the other instance a row it has to hold.
 *
 * UNARY. One JSON-RPC call and the agent card in front of it. Thirty seconds,
 * because `returnImmediately: true` means the peer answers on admission rather
 * than on the turn, and a megabyte because a card is a few kilobytes and a task
 * snapshot fetched with `historyLength: 0` is smaller.
 *
 * STREAM. The host watches its own conversation for ten minutes
 * (`conversation/reply-source.ts`, `A2A_REPLY_WATCH_DEADLINE_MS`) and may start
 * as late as its thirty-second grace, and it sends NOTHING while an agent
 * thinks -- there is no keep-alive on that stream and adding one would change a
 * wire two instances already agree on. So the idle timeout cannot be tight
 * without cutting a legitimate turn: it sits above the host's own deadline, and
 * what it buys is the half-open connection, the peer that went away without
 * closing. The TOTAL deadline is what bounds a stream that never ends, and the
 * byte caps are what bound one that never stops talking: sixteen megabytes of
 * projected text is far past any turn, and one megabyte in a single frame is
 * past any message. `outbound-fetch.test.ts` pins both against the host's
 * constants, so moving one without the other fails.
 */
export const A2A_OUTBOUND_CAPS: {
  pairing: A2aOutboundCaps;
  unary: A2aOutboundCaps;
  stream: A2aOutboundCaps;
  card: A2aOutboundCaps;
  picture: A2aOutboundCaps;
  poke: A2aOutboundCaps;
} = {
  pairing: { totalMs: 10_000, maxBytes: 64 * 1024 },
  unary: { totalMs: 30_000, maxBytes: 1024 * 1024 },
  /**
   * The share card, from `{card}`'s lane and kept with its reasoning.
   *
   * A card is a name, a sentence and a boolean; sixteen kilobytes is two
   * orders of magnitude more than one needs and small enough that a hostile
   * peer cannot spend this instance's memory with it. Five seconds because a
   * person is watching a paste step and a slow peer should produce a neutral
   * card quickly rather than a spinner -- which is why this is shorter than a
   * pairing call, where a timeout is the pairing not starting.
   */
  card: { totalMs: 5_000, maxBytes: 16 * 1024 },
  /**
   * And its picture. Half a megabyte is generous for a face the publishing
   * side has already bounded to 250 pixels, and it is the cap that holds when
   * the other side is NOT Player One. Ten seconds because an image is bigger than a
   * card and nobody is staring at the network while it lands.
   */
  picture: { totalMs: 10_000, maxBytes: 512 * 1024 },
  /**
   * "A reply is ready" (`transport/late-reply-watch.ts`). An empty POST whose
   * answer is a few bytes nobody reads, to a webhook route that answers before
   * any work starts. Ten seconds is the pairing call's number for the same
   * reason: the other instance is a gateway that may be busy, not slow.
   */
  poke: { totalMs: 10_000, maxBytes: 16 * 1024 },
  stream: {
    totalMs: 12 * 60_000,
    idleMs: 11 * 60_000,
    maxBytes: 16 * 1024 * 1024,
    maxFrameBytes: 1024 * 1024,
  },
};

/**
 * An allowlist entry that no URL's hostname can equal, so the policy is
 * non-empty (an empty allowlist means "match everything") and matches nothing.
 *
 * IT CONTAINS A SPACE, and that is the whole trick: `new URL("http://a b/")`
 * throws, so a space can never appear in a hostname the guard is given, and
 * `normalizeHostname` only trims the ends and lower-cases.
 *
 * Two earlier values were wrong for the same kind of reason and are worth
 * keeping written down. `no.such.host.` relied on a trailing dot, which
 * `normalizeHostname` strips, leaving the perfectly resolvable `no.such.host`;
 * `no_such_host_ever` relied on an underscore being illegal in a hostname, and
 * `new URL` passes underscores straight through.
 */
const UNMATCHABLE_HOSTNAME = "no such host";

/**
 * The ranges a person is allowed to open by typing a literal address.
 *
 * `linkLocal` and `carrierGradeNat` are deliberately NOT here, although
 * `isPrivateIpAddress` refuses both: 169.254.0.0/16 holds the cloud metadata
 * endpoint and fe80::/10 is its IPv6 neighbour, and no pairing has ever wanted
 * either. Refusing them costs a person nothing and closes the address whose
 * whole value to an attacker is that it answers without credentials.
 */
const PERSON_OPENABLE_RANGES = new Set(["loopback", "private", "uniqueLocal"]);

/**
 * Addresses no range test can be trusted to exclude, refused to EVERYONE.
 *
 * THE RULE WAS RIGHT AND THE RANGE SET DID NOT IMPLEMENT IT. "Nobody pairs
 * with a metadata endpoint, and its whole value to an attacker is that it
 * answers without credentials" is true in both families, but
 * `fd00:ec2::254` -- the IPv6 instance metadata endpoint, the exact twin of
 * the 169.254.169.254 refused just above -- classifies as `uniqueLocal`,
 * which is also where a home IPv6 LAN lives (`fd00::/8`). Refusing the whole
 * range would break a person pairing over their own LAN; refusing the one
 * address costs nobody anything. Found by the independent review.
 *
 * The other well-known endpoints need no entry and it is worth writing down
 * why, measured on this box with the repository's own `ipaddr.js`:
 * `169.254.169.254` and `fe80::a9fe:a9fe` are `linkLocal`, `100.100.100.200`
 * (Alibaba) is `carrierGradeNat`, `192.0.0.192` (Oracle) is `reserved`, and
 * `metadata.google.internal` is a blocked hostname -- none of those ranges is
 * openable. Entries here are compared after `normalizeIpAddress`, so every
 * spelling of the same address folds onto one string.
 */
const NEVER_OPENABLE_ADDRESSES = new Set(["fd00:ec2::254"]);

/**
 * Is this literal one a person may open the private network for?
 *
 * CANONICAL PARSE, NOT THE REFUSAL CLASSIFIER. `normalizeIpAddress` answers
 * undefined for `2130706433`, `0x7f.0.0.1` and `0177.0.0.1` -- each of which
 * `getaddrinfo` reads as 127.0.0.1 -- so a legacy literal opens nothing and is
 * refused by the guard a moment later. An IPv4-mapped IPv6 literal normalises
 * to its IPv4 form first, so `::ffff:127.0.0.1` is judged as 127.0.0.1 rather
 * than as an unclassified v6 address.
 */
function isOpenableLiteral(hostname: string, reach: PersonApprovedReach): boolean {
  if (hostname === "localhost") {
    // The one NAME that is opened, because it is what a person types and it
    // cannot resolve anywhere but the loopback interface on a sane machine.
    // The local network's reach never includes loopback.
    return reach === "literal";
  }
  const canonical = normalizeIpAddress(hostname);
  if (!canonical) {
    return false;
  }
  // The named exclusions come FIRST, because a range test cannot express
  // "this one address inside an otherwise ordinary range".
  if (NEVER_OPENABLE_ADDRESSES.has(canonical)) {
    return false;
  }
  const parsed = parseCanonicalIpAddress(canonical);
  return parsed ? (reach === "lan" ? LAN_RANGES : PERSON_OPENABLE_RANGES).has(parsed.range()) : false;
}

/**
 * The local network `"lan"` opens: the private IPv4 ranges (10/8, 172.16/12,
 * 192.168/16) alone. Not loopback: a share's member is another instance, never
 * this one, so no share call has a reason to reach this machine's own
 * services. Not unique-local IPv6 (fd00::/8): the IPv6 cloud metadata endpoint
 * `fd00:ec2::254` lives there, and a range a hostile name can point into is
 * refused whole rather than minus one address (the design review's finding,
 * the coordinator's correction of 2026-10-26 23:55, LOG.md).
 */
const LAN_RANGES = new Set(["private"]);

/**
 * The name `"lan"` opens by resolution, or null. Only a NAME: a literal is
 * judged as itself by `isOpenableLiteral`, and a name the guard refuses on
 * sight (`localhost`, `*.local`, `*.internal`, the metadata names, a legacy
 * spelling of an address) keeps that refusal.
 */
function lanName(destination: A2aOutboundDestination): string | null {
  if (!destination.personApprovedOrigin || destination.personApprovedReach !== "lan") {
    return null;
  }
  let hostname: string;
  try {
    hostname = new URL(destination.origin).hostname;
  } catch {
    return null;
  }
  const bare = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return normalizeIpAddress(bare) || isBlockedHostnameOrIp(bare) ? null : hostname;
}

/**
 * The outbound policy for one destination.
 *
 * `hostnameAllowlist` and `allowedHostnames` do DIFFERENT jobs and the pair is
 * deliberate: the first is a must-match list, which is what pins the
 * destination; the second SKIPS the private-address checks for that one host,
 * which is what opens a loopback pairing. Setting only the second opens the
 * network; setting only the first pins a host this instance will then refuse to
 * reach. They are only ever set together.
 *
 * Exported because a test that proves an off-origin destination is refused has
 * to build the policy the production path builds, rather than one that happens
 * to agree today.
 */
export function a2aOutboundFetchPolicy(destination: A2aOutboundDestination): SsrFPolicy {
  let hostname: string;
  try {
    hostname = new URL(destination.origin).hostname;
  } catch {
    // An origin we cannot parse pins nothing, which the guard turns into a
    // refusal on the URL itself a moment later.
    return { hostnameAllowlist: [UNMATCHABLE_HOSTNAME] };
  }
  const literal = hostname.replace(/^\[|\]$/g, "");
  const opened =
    destination.personApprovedOrigin &&
    isOpenableLiteral(literal.toLowerCase(), destination.personApprovedReach ?? "literal");
  return {
    hostnameAllowlist: [hostname],
    ...(opened ? { allowedHostnames: [hostname] } : {}),
  };
}

/**
 * The policy AND the resolver for one destination, which only travel together.
 *
 * For every destination but a `"lan"` name this is `a2aOutboundFetchPolicy`
 * and the guard's own resolver. For a `"lan"` name the guard's private-address
 * checks are skipped for that one host, and THE RESOLVER BELOW IS THE CHECK:
 * every answer must be public or on the local network, or the call is refused
 * with the guard's own error before a socket exists. The guard pins the
 * connection to exactly the answers returned here. Handing the policy alone to
 * a guard would open the host to any address, which is why
 * `a2aOutboundFetchPolicy` never returns it.
 *
 * AN INWARD NAME IS CALLED INWARD ONLY (the Fable review of the LAN reach,
 * LAN-1). When any answer is on the local network, only those answers are
 * returned and every public one is dropped. Pinning a mixed set such as
 * [10.0.0.5, 203.0.113.7] let Node's happy-eyeballs fall back from a refused
 * private port to the public address, so a peer that controls its name's DNS
 * learned from every share call whether a port on this instance's LAN was
 * open: a one-bit port scan, reproduced by the review with raw TCP listeners.
 * A name answering only public addresses is returned as it was. An
 * IPv4-mapped IPv6 answer (`::ffff:10.0.0.7`) is judged as the IPv4 address
 * it carries, so it counts as on the local network and is kept as resolved.
 *
 * `resolve` is the lookup underneath, for a test that plays DNS; it is wrapped,
 * never trusted.
 */
export function a2aOutboundRoute(
  destination: A2aOutboundDestination,
  resolve: LookupFn = dnsLookup,
): { policy: SsrFPolicy; lookupFn?: LookupFn } {
  const policy = a2aOutboundFetchPolicy(destination);
  const name = lanName(destination);
  if (!name) {
    return { policy };
  }
  const checked = async (hostname: string) => {
    const answers = await resolve(hostname, { all: true });
    const inward: typeof answers = [];
    for (const answer of answers) {
      if (!isPrivateIpAddress(answer.address)) {
        continue;
      }
      if (!isOpenableLiteral(answer.address.toLowerCase(), "lan")) {
        throw new SsrFBlockedError("Blocked: resolves to an address the local network's opening does not cover");
      }
      inward.push(answer);
    }
    if (inward.length === 0) {
      return answers;
    }
    // One line per call that the opening carried, by host and never by address
    // (the guard's audit line is the one place an address is written down).
    log.info(`evt=a2a-outbound-lan-name host=${hostname}`);
    return inward;
  };
  // The guard calls its resolver one way only, `lookup(name, { all: true })`
  // (`resolvePinnedHostnameWithPolicy`), which is the overload `checked` is.
  return { policy: { ...policy, allowedHostnames: [name] }, lookupFn: checked as unknown as LookupFn };
}

/** The approved origin in the one spelling `URL.origin` produces, or null. */
function pinnedOrigin(origin: string): string | null {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Every refusal the guard can raise before a body exists, as one answer.
 *
 * A redirect is a destination refusal like any other: `maxRedirects: 0` plus
 * `redirect: "manual"` is what makes "this goes where the person was sent" true
 * by construction rather than by re-checking each hop.
 */
function asOutboundFailure(error: unknown): unknown {
  if (error instanceof SsrFBlockedError) {
    return new A2aOutboundBlockedError();
  }
  const message = error instanceof Error ? error.message : "";
  if (/^(Invalid URL|Too many redirects|Redirect loop|Redirect missing)/.test(message)) {
    return new A2aOutboundBlockedError();
  }
  return error;
}

/**
 * How the guard composes with a configured proxy, said rather than implied.
 *
 * A Player One instance may sit behind HTTPS_PROXY, and a peer call that ignored it
 * would be the one outbound request on the box that cannot leave -- which is
 * why `signed-fetch.ts` reached for `resolveProxyFetchFromEnv()` in the first
 * place. That function is not used here and must not come back: it hands undici
 * a proxy dispatcher which REPLACES the guard's pinned one, so the address
 * checks would still run and the connection would be made by something else
 * entirely. The guard's own `trusted_env_proxy` mode is the supported
 * composition, and it is honest about what it costs:
 *
 *   - with no proxy configured, the destination is checked AND the connection
 *     is pinned to the addresses that were checked;
 *   - with a proxy configured, the destination is still checked -- the literal,
 *     and this instance's own resolution of the name -- but the socket is the
 *     proxy's, so the pin is not in force and the operator's proxy is trusted
 *     to resolve the name the same way. An operator who configured one has
 *     already decided their egress goes through a box they run.
 *
 * Either way the policy is the same policy, which is the property that matters:
 * a proxy is not a way around the address rules.
 */
function outboundFetchMode(): GuardedFetchMode {
  return hasProxyEnvConfigured() ? GUARDED_FETCH_MODE.TRUSTED_ENV_PROXY : GUARDED_FETCH_MODE.STRICT;
}

/** Statuses the Response constructor refuses to give a body to. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

const FRAME_DELIMITERS = ["\n\n", "\r\n\r\n"];
/** Enough to carry the longest delimiter across a chunk boundary. */
const FRAME_CARRY_BYTES = 3;

/**
 * Bytes since the end of the last frame delimiter.
 *
 * IT DOES NOT PARSE SSE, deliberately: parsing a hostile stream to bound a
 * hostile stream is the wrong order. A frame ends at a blank line, so the
 * longest run without one IS the frame, and the carry is what keeps a delimiter
 * split across two chunks from being missed.
 */
function measureFrame(chunk: Uint8Array, sinceFrame: number, carry: Buffer): { sinceFrame: number; carry: Buffer } {
  const bytes = Buffer.from(chunk);
  const joined = carry.length > 0 ? Buffer.concat([carry, bytes]) : bytes;
  let end = -1;
  for (const delimiter of FRAME_DELIMITERS) {
    const at = joined.lastIndexOf(delimiter);
    if (at >= 0) {
      end = Math.max(end, at + delimiter.length);
    }
  }
  const tail = joined.subarray(Math.max(0, joined.length - FRAME_CARRY_BYTES));
  const carried = Buffer.alloc(tail.length);
  tail.copy(carried);
  return {
    sinceFrame: end >= 0 ? joined.length - end : sinceFrame + bytes.length,
    carry: carried,
  };
}

/**
 * The peer's body, counted as it arrives and abandoned the moment it goes over.
 *
 * A DECLARED LENGTH IS A CLAIM, so nothing here reads `content-length`: the cap
 * has to hold against a peer that lies about it or omits it. The dispatcher is
 * released when the body ends, errors or is cancelled, which is why the release
 * lives in here rather than beside the fetch -- a stream that is still arriving
 * has not finished with its connection.
 */
function cappedBody(
  source: ReadableStream<Uint8Array>,
  caps: A2aOutboundCaps,
  release: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let total = 0;
  let sinceFrame = 0;
  let carry: Buffer = Buffer.alloc(0);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;

  const disarm = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  // ARMED ONLY ONCE BYTES FLOW. A timer armed when the stream is constructed
  // outlives a response nobody reads; the wait for the FIRST byte is the total
  // deadline's job, and it is already armed.
  const arm = () => {
    if (caps.idleMs === undefined) {
      return;
    }
    disarm();
    idleTimer = setTimeout(() => {
      stalled = true;
      void reader.cancel().catch(() => {});
    }, caps.idleMs);
  };
  const finish = async () => {
    disarm();
    await release();
  };
  const abandon = async (controller: ReadableStreamDefaultController<Uint8Array>, failure: A2aOutboundCapFailure) => {
    await reader.cancel().catch(() => {});
    await finish();
    controller.error(new A2aOutboundCapError(failure));
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        await finish();
        controller.error(error);
        return;
      }
      if (stalled) {
        await finish();
        controller.error(new A2aOutboundCapError("stalled"));
        return;
      }
      if (chunk.done) {
        await finish();
        controller.close();
        return;
      }
      const value = chunk.value;
      total += value.byteLength;
      if (total > caps.maxBytes) {
        await abandon(controller, "too_large");
        return;
      }
      if (caps.maxFrameBytes !== undefined) {
        const measured = measureFrame(value, sinceFrame, carry);
        sinceFrame = measured.sinceFrame;
        carry = measured.carry;
        if (sinceFrame > caps.maxFrameBytes) {
          await abandon(controller, "too_large");
          return;
        }
      }
      arm();
      controller.enqueue(value);
    },
    async cancel(reason) {
      disarm();
      await reader.cancel(reason).catch(() => {});
      await release();
    },
  });
}

/**
 * A `fetch` that may only reach one origin, for one kind of call.
 *
 * Hand it to `createA2aSignedFetch` as the transport. It is a `typeof fetch`
 * and not a bespoke shape because the A2A SDK, the pairing transport and the
 * card resolver all take one, and three callers each wrapping their own guard
 * is how the second guard gets written.
 */
export function createA2aGuardedFetch(params: {
  destination: A2aOutboundDestination;
  caps: A2aOutboundCaps;
  /**
   * Only for a test or a transport wiring its own stack. It is handed to the
   * GUARD, never used in its place, so an injected fetch cannot skip a check.
   */
  fetchImpl?: typeof fetch;
  /**
   * Only for a test that plays DNS: the resolver underneath. The guard still
   * checks every answer it gives, and pins the connection to them.
   */
  lookupFn?: LookupFn;
  auditContext?: string;
}): typeof fetch {
  const pinned = pinnedOrigin(params.destination.origin);
  const route = a2aOutboundRoute(params.destination, params.lookupFn);
  const lookupFn = route.lookupFn ?? params.lookupFn;
  const mode = outboundFetchMode();

  const guardedFetch = async function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // THE WHOLE ORIGIN, BEFORE ANY SOCKET EXISTS. `hostnameAllowlist` knows
    // nothing about ports or schemes, so a host pinned by name alone still
    // admits `:2375` on the same box and a downgrade to plain http.
    let requestOrigin: string | null;
    try {
      requestOrigin = new URL(url).origin;
    } catch {
      requestOrigin = null;
    }
    if (!pinned || !requestOrigin || requestOrigin !== pinned) {
      throw new A2aOutboundBlockedError();
    }

    // The caller's own signal is lifted out: the guard composes its deadline
    // with a signal it is GIVEN, and anything left in `init` would be replaced
    // by that composition rather than honoured.
    const { signal, ...rest } = init ?? {};
    let fetched: Awaited<ReturnType<typeof fetchWithSsrFGuard>>;
    try {
      fetched = await fetchWithSsrFGuard({
        url,
        policy: route.policy,
        ...(lookupFn ? { lookupFn } : {}),
        mode,
        timeoutMs: params.caps.totalMs,
        // A peer answers where it was asked. A redirect is an instance saying
        // "look somewhere else", which is the one thing an approved origin is
        // supposed to settle.
        maxRedirects: 0,
        init: rest,
        ...(signal ? { signal } : {}),
        ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        auditContext: params.auditContext ?? "a2a-outbound",
        // THE ORIGIN ALONE, NEVER THE PATH. A share URL carries the share
        // token in its path, and that token is documented as a secret where it
        // is minted ("never logged, never a filename"); the guard's audit line
        // wrote origin plus pathname, so a blocked preview or a blocked
        // refresh put it in the runtime log. The origin is what an operator
        // needs from that line, and it is the whole of what the destination
        // rules act on. Found by the independent review.
        auditTarget: pinned,
      });
    } catch (error) {
      throw asOutboundFailure(error);
    }

    const { response, release } = fetched;
    if (!response.body || NULL_BODY_STATUSES.has(response.status)) {
      await release();
      return response;
    }
    const capped = new Response(cappedBody(response.body, params.caps, release), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    // `Response.url` is empty on a constructed response, and the SDK's card
    // resolver reads it. Shadowing the getter keeps the wrapping invisible.
    Object.defineProperty(capped, "url", { value: response.url, enumerable: true, configurable: true });
    return capped;
  };
  // `typeof fetch` carries `preconnect` in some lib typings. The guard never
  // opens a socket ahead of its own checks, so it has nothing to warm.
  return Object.assign(guardedFetch, { preconnect: () => {} });
}
