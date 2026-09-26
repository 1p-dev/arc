import { randomBytes } from "node:crypto";
import {
  LIMITS,
  ROUTE_PREFIX,
  TransferError,
  refuse,
  safeReason,
  type TransferOffer,
  type TransferPurpose,
  type TransferRefusal,
} from "./contract.js";
import { observe } from "./observation.js";
import type { InstanceTransferPorts } from "./ports.js";
import { pinSource } from "./source.js";
import { initialRow, type TransferStore, type FileRow } from "./store.js";
import { digest, parseManifest, publicOrigin, safeMediaType, safeRelativePath } from "./validation.js";

export async function offerFiles(
  ports: InstanceTransferPorts,
  store: TransferStore,
  p: {
    toPeerId: string;
    purpose: TransferPurpose;
    files: Array<{ sourceRef: string; relativePath: string; mediaType?: string }>;
    ttlMs?: number;
    /**
     * The consumer's own reference for what it is sending (opaque, at most
     * `LIMITS.refBytes`). While a set this peer and purpose were offered under
     * the same `ref` is still offered or fetching, that set's offer comes back
     * unchanged and no new set is made, across a restart too.
     */
    ref?: string;
  },
  allowLoopbackHttp = false,
): Promise<{ ok: true; offer: TransferOffer } | TransferRefusal> {
  const now = ports.now ?? Date.now;
  if (p.toPeerId === ports.localPeerId()) {
    return refuse("self_transfer");
  }
  const origin = publicOrigin(ports.publicBaseUrl(), allowLoopbackHttp);
  if (!origin) {
    return refuse("no_public_address");
  }
  const ttl = p.ttlMs ?? LIMITS.ttlMs;
  if (
    !p.files.length ||
    p.files.length > LIMITS.files ||
    !Number.isSafeInteger(ttl) ||
    ttl <= 0 ||
    ttl > LIMITS.ttlMs
  ) {
    return refuse("invalid_offer");
  }
  if (p.ref !== undefined && (typeof p.ref !== "string" || !p.ref || Buffer.byteLength(p.ref) > LIMITS.refBytes)) {
    return refuse("invalid_offer");
  }
  if (p.files.some((f) => !safeRelativePath(f.relativePath))) {
    return refuse("unsafe_path");
  }
  // THE SAME THING OFFERED AGAIN is the first set, before any source is read.
  const live = p.ref === undefined ? null : store.liveByRef(p.toPeerId, p.purpose, p.ref, now());
  if (live) {
    return { ok: true, offer: live.offer };
  }
  if (p.files.some((f) => f.mediaType !== undefined && !safeMediaType(f.mediaType))) {
    return refuse("invalid_manifest");
  }
  try {
    const files: FileRow[] = [];
    for (const file of p.files) {
      const source = await ports.openSource(file.sourceRef);
      if ("ok" in source) {
        return refuse(safeReason(source.reason));
      }
      const pinned = await pinSource(source);
      files.push({
        index: files.length,
        sourceRef: file.sourceRef,
        relativePath: file.relativePath,
        mediaType: file.mediaType ?? "application/octet-stream",
        pinned,
        length: pinned.length,
        sha256: pinned.sha256,
        state: "pending",
        bytesDone: 0,
      });
    }
    const setId = randomBytes(32).toString("hex");
    const manifest = JSON.stringify({
      v: 1,
      setId,
      files: files.map((f) => ({
        relativePath: f.relativePath,
        length: f.length,
        sha256: f.sha256,
        mediaType: f.mediaType,
      })),
    });
    const offer: TransferOffer = {
      v: 1,
      setId,
      manifestUrl: `${origin}${ROUTE_PREFIX}${setId}/manifest`,
      manifestSha256: digest(manifest),
      fileCount: files.length,
      totalBytes: files.reduce((n, f) => n + f.length, 0),
    };
    if (!parseManifest(Buffer.from(manifest), offer)) {
      return refuse("invalid_manifest");
    }
    const row = initialRow({
      offer,
      peerId: p.toPeerId,
      purpose: p.purpose,
      direction: "outbound",
      now: now(),
    });
    row.manifest = manifest;
    row.expiresAt = now() + ttl;
    if (p.ref !== undefined) {
      row.ref = p.ref;
    }
    // A second offer under the same ref that raced this one made its set first: that set is the answer.
    const stored = await store.insertUnlessLive(row, files, now());
    if (!stored.inserted) {
      return stored.row.setId === setId ? refuse("unavailable") : { ok: true, offer: stored.row.offer };
    }
    observe(ports, store, setId, "offered");
    return { ok: true, offer };
  } catch (error) {
    return refuse(error instanceof TransferError ? safeReason(error.reason) : "content_missing");
  }
}
