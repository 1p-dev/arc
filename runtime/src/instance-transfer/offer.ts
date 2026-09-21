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
  if (p.files.some((f) => !safeRelativePath(f.relativePath))) {
    return refuse("unsafe_path");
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
    if (!(await store.insert(row, files))) {
      return refuse("unavailable");
    }
    observe(ports, store, setId, "offered");
    return { ok: true, offer };
  } catch (error) {
    return refuse(error instanceof TransferError ? safeReason(error.reason) : "content_missing");
  }
}
