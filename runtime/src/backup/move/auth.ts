/**
 * How the two instances of a move prove who is asking: a request signature
 * keyed with the move code's secret, which itself never crosses the wire.
 *
 * THE SIGNATURE. HMAC-SHA256 over the method, the path with its query, the
 * time, a fresh nonce, the claim token's digest, the puller header's digest and
 * the body's digest, under a key DERIVED from the code's secret
 * (`moveSigningKey`). The old instance stores that derived key, never the code
 * or its secret, and names the holder `code:<first 32 hex of the secret's
 * SHA-256>` (`moveSourceSidePeerId`, the contract's). The time must be within a
 * minute, as A2A's request profile allows, and a nonce is accepted once per
 * process while its minute lasts.
 *
 * THE CLAIM. A code can be copied, so the key alone cannot tell the first
 * puller from a second holder. The first signed listing request carries a
 * random claim token; the old instance keeps its digest, and from then on
 * every request must carry the same token, inside the signature. A second
 * holder of the code has the key and not the token: refused `already_claimed`.
 *
 * The headers are the canon's (`canon/wire-headers.ts`). A request is sent
 * under our names only: no build from before the rename is supported. It is
 * read under any spelling, ours first; the names are outside the signature.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { MOVE_SIGNATURE_LABEL, MOVE_SIGNING_KEY_LABEL } from "../../canon/legacy-names.js";
import { MOVE_AUTH_HEADER, MOVE_CLAIM_HEADER, MOVE_PULLER_HEADER, readWireHeader } from "../../canon/wire-headers.js";
import { moveSourceSidePeerId } from "../full-contracts.js";

/**
 * `MOVE_SIGNATURE_LABEL`: the version tag every signed string starts with.
 * `MOVE_SIGNING_KEY_LABEL`: the HMAC message the request-signing key is
 * derived under; the old instance stores the derived key.
 *
 * Stored formats: the two instances of a move may run different builds, and
 * a different label would make every code already issued unverifiable, so
 * both keep the spelling they were first written with for good (operator
 * ruling 45, private-repo/1p/plans/rename-player-one/PLAN.md). Declared in
 * `canon/legacy-names.ts`; pinned by `canon/held-stored-formats.test.ts`.
 */
export { MOVE_SIGNATURE_LABEL, MOVE_SIGNING_KEY_LABEL };
/** How far a request's time may be from this instance's clock. */
export const MOVE_SIGNATURE_WINDOW_MS = 60_000;
/** Nonces remembered at most, so a flood cannot grow the map without bound. */
const MAX_REMEMBERED_NONCES = 10_000;

const KEY_ID = /^[0-9a-f]{32}$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/; // secret-scan-ok: the shape of a random claim token
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/;

const sha256Hex = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** The key id of a code's secret: what follows `code:` in the old instance's peer id. */
export function moveKeyId(secret: string): string {
  return moveSourceSidePeerId(secret).slice("code:".length);
}

/** The request-signing key both sides derive from the secret; the only form of it the old instance keeps. */
export function moveSigningKey(secret: string): Buffer {
  return createHmac("sha256", Buffer.from(secret, "utf8")).update(MOVE_SIGNING_KEY_LABEL).digest();
}

/** A fresh 32-byte secret or claim token, base64url. */
export function newMoveToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Digest of a claim token, what the old instance keeps. */
export function moveClaimDigest(claim: string): string {
  return sha256Hex(claim);
}

/**
 * Who is pulling, as the puller itself says: its transfer peer id and a label
 * (its public address's host), for the old instance's status line and audit.
 * Nothing proves either, so both are held to a plain shape: an id of letters,
 * digits, dots, dashes and underscores, and a label in host syntax (anything
 * else is dropped to no label).
 */
export type MovePuller = { peerId: string; label: string | null };

const PULLER_PEER_ID = /^[A-Za-z0-9._-]{1,128}$/;
/** A lower-case host name or IPv4 address, with an optional port. */
const PULLER_LABEL = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/;

export function encodeMovePuller(puller: MovePuller): string {
  return Buffer.from(JSON.stringify({ p: puller.peerId, l: puller.label }), "utf8").toString("base64url");
}

export function decodeMovePuller(value: string): MovePuller | null {
  if (!/^[A-Za-z0-9_-]{1,1024}$/.test(value)) {
    return null;
  }
  try {
    const raw = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof raw.p !== "string" || !PULLER_PEER_ID.test(raw.p)) {
      return null;
    }
    const label = typeof raw.l === "string" && PULLER_LABEL.test(raw.l) ? raw.l : null;
    return { peerId: raw.p, label };
  } catch {
    return null;
  }
}

function signedString(p: {
  method: string;
  path: string;
  time: number;
  nonce: string;
  claim: string | null;
  puller: string | null;
  body: Buffer | null;
}): string {
  return [
    MOVE_SIGNATURE_LABEL,
    p.method.toUpperCase(),
    p.path,
    String(p.time),
    p.nonce,
    p.claim ? sha256Hex(p.claim) : "-",
    p.puller ? sha256Hex(p.puller) : "-",
    sha256Hex(p.body ?? Buffer.alloc(0)),
  ].join("\n");
}

/** The headers one signed request carries. `url` is the full URL; only its path and query are signed. */
export function signMoveRequest(p: {
  key: Buffer;
  keyId: string;
  method: string;
  url: string;
  claim: string;
  puller?: MovePuller;
  body?: Buffer | null;
  now?: number;
}): Record<string, string> {
  const target = new URL(p.url);
  const time = p.now ?? Date.now();
  const nonce = randomBytes(18).toString("base64url");
  const puller = p.puller ? encodeMovePuller(p.puller) : null;
  const signature = createHmac("sha256", p.key)
    .update(
      signedString({
        method: p.method,
        path: `${target.pathname}${target.search}`,
        time,
        nonce,
        claim: p.claim,
        puller,
        body: p.body ?? null,
      }),
    )
    .digest("base64url");
  return {
    [MOVE_AUTH_HEADER]: `v=1;k=${p.keyId};t=${time};n=${nonce};s=${signature}`,
    [MOVE_CLAIM_HEADER]: p.claim,
    ...(puller ? { [MOVE_PULLER_HEADER]: puller } : {}),
  };
}

function header(req: Pick<IncomingMessage, "headers">, name: string): string | null {
  // Ours first, then the old spellings. A value that is not a single string
  // counts as absent, as it always did, rather than being read by its first item.
  return (
    readWireHeader((candidate) => {
      const value = req.headers[candidate];
      return typeof value === "string" ? value : undefined;
    }, name) ?? null
  );
}

/** Whether a request carries the move's authentication at all: what routes it to the move's verifier. */
export function carriesMoveAuth(req: Pick<IncomingMessage, "headers">): boolean {
  return header(req, MOVE_AUTH_HEADER) !== null;
}

type ParsedAuth = { keyId: string; time: number; nonce: string; signature: string };

function parseAuth(value: string | null): ParsedAuth | null {
  if (!value || value.length > 512) {
    return null;
  }
  const fields = new Map<string, string>();
  for (const part of value.split(";")) {
    const at = part.indexOf("=");
    if (at <= 0 || fields.has(part.slice(0, at))) {
      return null;
    }
    fields.set(part.slice(0, at), part.slice(at + 1));
  }
  const keyId = fields.get("k") ?? "";
  const time = Number(fields.get("t"));
  const nonce = fields.get("n") ?? "";
  const signature = fields.get("s") ?? "";
  if (
    fields.get("v") !== "1" ||
    !KEY_ID.test(keyId) ||
    !Number.isSafeInteger(time) ||
    !NONCE.test(nonce) ||
    !SIGNATURE.test(signature)
  ) {
    return null;
  }
  return { keyId, time, nonce, signature };
}

/** A request the move's verifier accepted: whose key signed it, and what it carried. */
export type VerifiedMoveRequest = {
  keyId: string;
  /** `code:<keyId>`, the peer id the old instance knows the holder by. */
  peerId: string;
  claim: string;
  puller: MovePuller | null;
};

/** Nonces seen per process, each kept while its request's minute lasts. */
export class MoveNonceCache {
  private readonly seen = new Map<string, number>();
  /** True the first time a nonce is offered while it is live. */
  accept(keyId: string, nonce: string, expiresAt: number, now: number): boolean {
    const key = `${keyId}:${nonce}`;
    const known = this.seen.get(key);
    if (known !== undefined && known > now) {
      return false;
    }
    if (this.seen.size >= MAX_REMEMBERED_NONCES) {
      for (const [entry, expiry] of this.seen) {
        if (expiry <= now) {
          this.seen.delete(entry);
        }
      }
      // Still full of live ones: the oldest go first.
      for (const entry of this.seen.keys()) {
        if (this.seen.size < MAX_REMEMBERED_NONCES) {
          break;
        }
        this.seen.delete(entry);
      }
    }
    this.seen.set(key, expiresAt);
    return true;
  }
}

/**
 * Verify a request signed with a move code's derived key.
 *
 * `keyFor` finds the stored key for a key id (null when no live move has it).
 * Refuses, with no reason, anything malformed, stale, replayed or wrongly
 * signed; what the verified holder may do is the caller's to decide.
 */
export function verifyMoveRequest(
  req: Pick<IncomingMessage, "headers" | "method" | "url">,
  body: Buffer | null,
  deps: { keyFor: (keyId: string) => Buffer | null; nonces: MoveNonceCache; now: number },
): VerifiedMoveRequest | null {
  const auth = parseAuth(header(req, MOVE_AUTH_HEADER));
  const claim = header(req, MOVE_CLAIM_HEADER);
  const pullerValue = header(req, MOVE_PULLER_HEADER);
  if (!auth || !claim || !TOKEN.test(claim) || Math.abs(deps.now - auth.time) > MOVE_SIGNATURE_WINDOW_MS) {
    return null;
  }
  const puller = pullerValue ? decodeMovePuller(pullerValue) : null;
  if (pullerValue && !puller) {
    return null;
  }
  const key = deps.keyFor(auth.keyId);
  if (!key) {
    return null;
  }
  const expected = createHmac("sha256", key)
    .update(
      signedString({
        method: req.method ?? "GET",
        path: req.url ?? "/",
        time: auth.time,
        nonce: auth.nonce,
        claim,
        puller: pullerValue,
        body,
      }),
    )
    .digest();
  const presented = Buffer.from(auth.signature, "base64url");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return null;
  }
  // Only a correctly signed request spends a nonce, so a stranger cannot fill the cache.
  if (!deps.nonces.accept(auth.keyId, auth.nonce, auth.time + MOVE_SIGNATURE_WINDOW_MS, deps.now)) {
    return null;
  }
  return { keyId: auth.keyId, peerId: `code:${auth.keyId}`, claim, puller };
}
