/**
 * What a content grant IS, and every number the two sides of a transfer share.
 *
 * ONE OWNER FOR THE SHARED FACTS. The sender (chunk A) and the downloader and
 * storage admission (chunk B) both need the chunk size, the byte ceiling, the
 * wire version, the header names and the refusal tokens. Two copies of any of
 * them is a transfer that half-works: a receiver admitting a different ceiling
 * than the sender enforces rejects files the sender happily served, and the
 * direction it drifts decides which side looks broken.
 *
 * A CONTENT GRANT IS NOT THE CONNECTION GRANT. The connection grant
 * (`a2a_grants`) is one human approval: this peer may use this publication. A
 * content grant is one local actor's decision to hand that peer ONE version of
 * ONE file, and it carries no authority of its own -- `docs/files.md` is explicit
 * that neither a URL nor a content hash is authorization. Every request proves
 * the signed profile and the connection grant FIRST, and the content grant only
 * then says which bytes.
 *
 * NOTHING HERE READS A DATABASE, A FILE OR THE NETWORK, so both chunks can
 * import it without dragging a store into a unit test.
 */

import crypto from "node:crypto";
import {
  A2A_CONTENT_CHUNK_BYTES_HEADER,
  A2A_CONTENT_SHA256_HEADER,
  A2A_CONTENT_VERSION_HEADER,
} from "../../canon/wire-headers.js";

/**
 * The version of everything Player One-specific this transfer puts on the wire: the
 * response headers below and the integrity metadata a file reference carries.
 *
 * Separate from `A2A_PLAYER_ONE_WIRE_VERSION`, which versions the conversation
 * envelope. They move for different reasons -- a new part kind is not a new
 * chunk contract -- and one number covering both would force a peer to refuse
 * conversations because a file header gained a field.
 */
export const A2A_CONTENT_VERSION = 1;

/**
 * The prefix that makes a content-grant id unmistakable on the shared
 * `/__files__` route.
 *
 * `serve_file` tokens and `host_site` mounts are both 16 bytes of hex, so the
 * three namespaces cannot collide by accident -- but "cannot collide by
 * accident" is not a dispatch rule. The prefix IS the dispatch rule: the route
 * hands anything starting with it to the A2A arm and to nothing else, so a
 * bearer-token path can never serve a grant's bytes and a grant id can never
 * fall through to the unauthenticated ephemeral lookup.
 */
export const A2A_CONTENT_GRANT_ID_PREFIX = "a2a_";

/** The route those ids live under. One owner, so the projection can check a uri against it. */
export const A2A_CONTENT_ROUTE_PREFIX = "/__files__";

/**
 * The query key naming the published agent a file request is addressed to.
 *
 * HERE, BECAUSE BOTH SIDES SPELL IT: the route reads it and the sending side
 * writes it into every content uri it offers. It lived in the route, which made
 * the side that BUILDS a uri import the module that SERVES one.
 */
export const A2A_CONTENT_AGENT_QUERY = "agent";

/** Random bytes behind the prefix. 256 bits, so the id is never a guess. */
export const A2A_CONTENT_GRANT_ID_BYTES = 32;

/**
 * How long a share stays fetchable. The plan's proposed default.
 *
 * Twelve hours is long enough for a peer that was offline overnight to come
 * back and finish, and short enough that a link left in a stale task does not
 * outlive the conversation that produced it. Expiry is checked on EVERY
 * request, independently of the reaper, so this is the life of the permission
 * and not merely the life of the row.
 */
export const A2A_CONTENT_GRANT_TTL_MS = 12 * 60 * 60_000;

/**
 * The manifest's chunk size, and the peak memory ONE in-flight request costs.
 *
 * MEASURED on the dev box over a 256 MiB file (node v22, warm cache), because
 * the number trades three things against each other and only one of them is
 * obvious:
 *
 *   chunk   manifest pass   digests/GiB   manifest/GiB   first-byte latency
 *   256 KiB    1141 ms         4096         128 KiB          1.1 ms
 *     1 MiB    1126 ms         1024          32 KiB          2.5 ms
 *     4 MiB    1253 ms          256           8 KiB         10.3 ms
 *     8 MiB    1177 ms          128           4 KiB         20.7 ms
 *    16 MiB    1107 ms           64           2 KiB         43.6 ms
 *
 * The creation pass costs the same at every size (~228 MiB/s, SHA-256 and I/O
 * bound), so it does not vote. What moves is the stored manifest and the cost
 * of the first chunk, which is read and verified BEFORE any header goes out.
 *
 * 1 MiB, because memory is the scarce thing on a hosted tenant and the row is
 * not: 4 MiB would buy 24 KiB of database per GiB at four times the resident
 * cost per request and four times the pre-header wait. At this size the whole
 * route is bounded by `A2A_CONTENT_MAX_CONCURRENT_PER_GRANT` megabytes per
 * grant, a resumed request re-reads at most 1 MiB, and the largest manifest
 * this build can produce is 32 KiB of digests (43 KiB once base64-encoded).
 */
export const A2A_CONTENT_CHUNK_BYTES = 1024 * 1024;

/**
 * The largest file this instance will offer a peer.
 *
 * Deliberately the same number as `workspaces/files.ts`'s private
 * `MAX_DOWNLOAD_FILE_SIZE`, and deliberately NOT imported from it: that one is
 * the ceiling on what a workspace TOOL will read into the runtime, this one is
 * the ceiling on what this instance will commit to serving and a peer will
 * commit to storing. They are free to diverge -- chunk B's admission is what
 * really bounds a transfer, against the receiver's measured capacity -- and
 * pinning them together would make a receiver's disk decide what a local tool
 * may read.
 *
 * The measured cost at the ceiling: a 1 GB grant is ~4.4 s of streamed hashing
 * at creation, once, and 32 KiB of digests on the row.
 */
export const A2A_CONTENT_MAX_BYTES = 1_000_000_000;

/**
 * In-flight requests one content grant may have at once.
 *
 * `docs/files.md` requires bounded transfer concurrency. Two, because a resume
 * legitimately overlaps the request it is replacing for as long as the old
 * socket takes to die, and nothing legitimate needs a third: the downloader is
 * sequential by contract, with no parallel ranges. It bounds this route's
 * resident cost at `A2A_CONTENT_CHUNK_BYTES` x this x the number of live grants,
 * which is why the chunk size above is the number it is.
 */
export const A2A_CONTENT_MAX_CONCURRENT_PER_GRANT = 2;

/**
 * How long a response may make NO progress before it is destroyed.
 *
 * A slow reader is not a rare case and it is not an attack: it is a phone on a
 * train. A reader that has STOPPED is different, and nothing else ends it --
 * the slot, the descriptor and the verified chunk are released on the stream's
 * close and by nothing on a clock, and Node sets no response-write timeout of
 * its own (`server.timeout` defaults to 0, and `requestTimeout` bounds
 * RECEIVING a request). Descriptors run out before memory does: at a default
 * `ulimit -n` of 1024 that is roughly 500 stalled transfers, and exhausting
 * descriptors is an instance-wide failure rather than a per-peer one.
 *
 * Thirty seconds of no drain at all. A live transfer resets it on every write.
 */
export const A2A_CONTENT_IDLE_TIMEOUT_MS = 30_000;

/**
 * The ceiling on one response however steadily it trickles.
 *
 * The idle deadline above catches a reader that stops; this catches one that
 * reads just fast enough to keep resetting it. An hour for the 1 GB ceiling is
 * about 280 KiB/s sustained, which is below any link worth serving a gigabyte
 * over and far above a stall.
 */
export const A2A_CONTENT_TOTAL_TIMEOUT_MS = 60 * 60_000;

/**
 * The response headers that are ours rather than HTTP's, named from the canon.
 *
 * THEY WERE SPELLED OUT HERE AND THAT WAS THE DEFECT. `canon/wire-headers.ts`
 * is the one answer to "what names are on our wire", and
 * `check-wire-header-names.mjs` has been naming these three as unregistered
 * since chunk A landed. Having no OpenClaw twin is the reason they are born-Easy
 * entries rather than pairs; it was never a reason to live outside the table.
 */
export const A2A_CONTENT_HEADERS = {
  /** The contract version. A receiver that does not know it refuses. */
  version: A2A_CONTENT_VERSION_HEADER,
  /** Lower-case hex SHA-256 of the WHOLE file, never of the part being sent. */
  sha256: A2A_CONTENT_SHA256_HEADER,
  /** The manifest's chunk size. Advisory: it lets a resume land on a boundary. */
  chunkBytes: A2A_CONTENT_CHUNK_BYTES_HEADER,
} as const;

/**
 * Every way the content route says no.
 *
 * The vocabulary is small on purpose and several causes collapse, for the
 * reason `transport/refusals.ts` states about the protocol route: the
 * difference between "no such grant", "that grant is somebody else's" and "that
 * grant belongs to another connection of yours" is an operator fact, and a
 * caller that could tell them apart could enumerate what this instance has
 * shared. What the peer gets is the token; the sentence goes to the log line.
 *
 * The authentication layer's tokens are NOT restated here: the route echoes
 * `authorizeA2aRequest`'s own reason and status, so an unpaired caller meets
 * exactly the same vocabulary on this route as on the protocol route.
 */
export const A2A_CONTENT_REFUSALS = {
  /**
   * No such content grant, or one this caller's connection grant does not own.
   *
   * ONE TOKEN FOR BOTH, and it is the whole reason a wrong-peer test is
   * meaningful: a peer that holds a grant of its own must not be able to probe
   * which ids exist by reading the difference between two refusals.
   */
  unknownContentGrant: "unknown_content_grant",
  /** Past its expiry. Only ever told to the peer the grant was made for. */
  contentGrantExpired: "content_grant_expired",
  /** A person or an agent ended it. Only ever told to the peer it was made for. */
  contentGrantRevoked: "content_grant_revoked",
  /** The source is gone, or is no longer a readable file. */
  contentMissing: "content_missing",
  /**
   * The source is not the bytes the grant pinned.
   *
   * Raised by the cheap identity check (size, mtime, device, inode) and by the
   * chunk verification, which is the one that cannot be fooled. Either way this
   * is a VISIBLE failure and never a silent substitution of a newer file.
   */
  contentChanged: "content_changed",
  /** A `Range` this build will not serve. Answered with a `Content-Range` naming the full length. */
  rangeNotSatisfiable: "range_not_satisfiable",
  /** This grant already has its bounded number of transfers in flight. */
  contentBusy: "content_busy",
  methodNotAllowed: "method_not_allowed",
} as const;

export type A2aContentRefusal = (typeof A2A_CONTENT_REFUSALS)[keyof typeof A2A_CONTENT_REFUSALS];

/**
 * Where the bytes come from.
 *
 * A CLOSED UNION WITH ONE MEMBER, read back from the database through
 * `isA2aContentSourceKind`. A row whose kind this build does not recognise
 * serves nothing, which is the same fail-closed rule `rowToGrant` applies to an
 * unreadable direction or state: a source kind decides which resolver validates
 * a path, and guessing one is how a future kind gets the wrong guard.
 */
export const A2A_CONTENT_SOURCE_KINDS = ["workspace_file"] as const;

export type A2aContentSourceKind = (typeof A2A_CONTENT_SOURCE_KINDS)[number];

export function isA2aContentSourceKind(value: unknown): value is A2aContentSourceKind {
  return typeof value === "string" && (A2A_CONTENT_SOURCE_KINDS as readonly string[]).includes(value);
}

export type A2aContentGrantState = "active" | "revoked";

export function isA2aContentGrantState(value: unknown): value is A2aContentGrantState {
  return value === "active" || value === "revoked";
}

/**
 * One local actor's decision to hand one peer one version of one file.
 *
 * `grantId` is the connection grant this share lives under and is the only
 * authority on the row: revoke that and every content grant under it stops,
 * without anything walking the table.
 */
export type A2aContentGrant = {
  contentGrantId: string;
  /** The connection grant. The peer and the publication are read from IT, never here. */
  grantId: string;
  /** The conversation the share belongs to, when it was made inside one. */
  contextKey?: string;
  /**
   * The LOCAL agent under whose authority the source was resolved.
   *
   * Never the remote identity. `docs/access.md`: an imported agent is not a
   * local resource principal, so the sending side resolves the file as the
   * local actor who chose to share it, and this column is the record of which
   * one that was.
   */
  localActorAgentId: string;
  sourceKind: A2aContentSourceKind;
  sourceWorkspaceId: string;
  /** Workspace-relative, exactly as the workspace resolver validated it. */
  sourcePath: string;
  /** Display metadata, chosen locally at share time. Untrusted at the far end. */
  fileName: string;
  mediaType: string;
  /** Lower-case hex SHA-256 of the whole file as it was at share time. */
  contentSha256: string;
  sizeBytes: number;
  chunkBytes: number;
  /** Base64 of the concatenated raw 32-byte chunk digests. Never leaves the runtime. */
  chunkHashes: string;
  chunkCount: number;
  /** The file's identity when it was hashed, so a substitution is caught before a read. */
  sourceMtimeMs: number;
  sourceDevice?: number;
  sourceInode?: number;
  /**
   * A runtime-owned temporary copy the reaper may delete, or absent when the
   * source is the user's own file.
   *
   * THE REAPER BRANCHES ON EXACTLY THIS. Nothing else distinguishes a file this
   * instance made from a file a person made, and deleting the second is the one
   * failure `docs/files.md` names twice.
   */
  ownedTempPath?: string;
  state: A2aContentGrantState;
  expiresAtMs: number;
  revokedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
};

/** A fresh id, prefixed so the route can dispatch on it without a store read. */
export function mintA2aContentGrantId(): string {
  return `${A2A_CONTENT_GRANT_ID_PREFIX}${crypto.randomBytes(A2A_CONTENT_GRANT_ID_BYTES).toString("base64url")}`;
}

/** Does this path segment name the A2A arm of `/__files__`? */
export function isA2aContentGrantId(token: string): boolean {
  return token.startsWith(A2A_CONTENT_GRANT_ID_PREFIX) && token.length > A2A_CONTENT_GRANT_ID_PREFIX.length;
}

/**
 * May this grant serve right now, and if not, what is the peer told?
 *
 * THE ONE OWNER of "is it still good". `docs/files.md` requires expiry to be
 * checked on requests independently of maintenance cleanup, and every operation
 * -- including a range request resumed after a revocation -- asks this again
 * rather than trusting a decision made when the transfer started.
 */
export function a2aContentGrantRefusal(
  grant: Pick<A2aContentGrant, "state" | "expiresAtMs">,
  nowMs: number,
): A2aContentRefusal | null {
  if (grant.state === "revoked") {
    return A2A_CONTENT_REFUSALS.contentGrantRevoked;
  }
  if (grant.expiresAtMs <= nowMs) {
    return A2A_CONTENT_REFUSALS.contentGrantExpired;
  }
  return null;
}

/** The HTTP status each refusal answers with. */
export const A2A_CONTENT_REFUSAL_STATUS: Readonly<Record<A2aContentRefusal, number>> = {
  [A2A_CONTENT_REFUSALS.unknownContentGrant]: 403,
  [A2A_CONTENT_REFUSALS.contentGrantExpired]: 403,
  [A2A_CONTENT_REFUSALS.contentGrantRevoked]: 403,
  // Gone rather than Not Found: the grant is real and this instance knows
  // exactly what it pinned, so the honest answer is that the content it named
  // no longer exists -- not that the request addressed nothing.
  [A2A_CONTENT_REFUSALS.contentMissing]: 410,
  [A2A_CONTENT_REFUSALS.contentChanged]: 409,
  [A2A_CONTENT_REFUSALS.rangeNotSatisfiable]: 416,
  [A2A_CONTENT_REFUSALS.contentBusy]: 429,
  [A2A_CONTENT_REFUSALS.methodNotAllowed]: 405,
};
