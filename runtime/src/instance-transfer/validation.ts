import { createHash } from "node:crypto";
import { isLoopbackIpAddress } from "../shared/net/ip.js";
import { LIMITS, ROUTE_PREFIX, SET_ID, SHA256, type Manifest, type TransferOffer } from "./contract.js";

export const digest = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const natural = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Reject, never repair: aliases would let two entries overwrite the same destination. */
export function safeRelativePath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    Buffer.byteLength(value) > LIMITS.pathBytes ||
    value !== value.normalize("NFC")
  ) {
    return false;
  }
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\\:<>"|?*]/u.test(value)) {
    return false;
  }
  return value
    .split("/")
    .every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        !/[. ]$/.test(part) &&
        !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    );
}

export function safeMediaType(value: unknown): value is string {
  return typeof value === "string" && value.length <= 127 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(value);
}

export function publicOrigin(value: string | null, allowLoopbackHttp = false): string | null {
  try {
    const url = new URL(value ?? "");
    return (url.protocol === "https:" ||
      (allowLoopbackHttp && url.protocol === "http:" && isLoopbackIpAddress(url.hostname))) &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export function parseOffer(value: unknown, allowLoopbackHttp = false): TransferOffer | null {
  if (
    !object(value) ||
    value.v !== 1 ||
    typeof value.setId !== "string" ||
    !SET_ID.test(value.setId) ||
    typeof value.manifestSha256 !== "string" ||
    !SHA256.test(value.manifestSha256) ||
    !natural(value.fileCount) ||
    value.fileCount === 0 ||
    value.fileCount > LIMITS.files ||
    !natural(value.totalBytes) ||
    typeof value.manifestUrl !== "string"
  ) {
    return null;
  }
  try {
    const url = new URL(value.manifestUrl);
    if (
      !publicOrigin(url.origin, allowLoopbackHttp) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== `${ROUTE_PREFIX}${value.setId}/manifest`
    ) {
      return null;
    }
    return {
      v: 1,
      setId: value.setId,
      manifestUrl: url.toString(),
      manifestSha256: value.manifestSha256,
      fileCount: value.fileCount,
      totalBytes: value.totalBytes,
    };
  } catch {
    return null;
  }
}

export function parseManifest(bytes: Buffer, offer: TransferOffer): Manifest | null {
  if (bytes.length > LIMITS.jsonBytes || digest(bytes) !== offer.manifestSha256) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      !object(value) ||
      value.v !== 1 ||
      value.setId !== offer.setId ||
      !Array.isArray(value.files) ||
      value.files.length === 0 ||
      value.files.length > LIMITS.files ||
      value.files.length !== offer.fileCount
    ) {
      return null;
    }
    const names = new Set<string>();
    const parents = new Set<string>();
    const files: Manifest["files"] = [];
    let total = 0;
    for (const entry of value.files) {
      if (
        !object(entry) ||
        !safeRelativePath(entry.relativePath) ||
        !natural(entry.length) ||
        entry.length > LIMITS.fileBytes ||
        typeof entry.sha256 !== "string" ||
        !SHA256.test(entry.sha256) ||
        !safeMediaType(entry.mediaType)
      ) {
        return null;
      }
      const name = entry.relativePath.toLowerCase();
      if (names.has(name) || parents.has(name)) {
        return null;
      }
      const parts = name.split("/");
      parts.pop();
      while (parts.length) {
        const parent = parts.join("/");
        if (names.has(parent)) {
          return null;
        }
        parents.add(parent);
        parts.pop();
      }
      files.push({
        relativePath: entry.relativePath,
        length: entry.length,
        sha256: entry.sha256,
        mediaType: entry.mediaType,
      });
      names.add(name);
      total += entry.length;
      if (!Number.isSafeInteger(total)) {
        return null;
      }
    }
    if (total !== offer.totalBytes) {
      return null;
    }
    return { v: 1, setId: offer.setId, files };
  } catch {
    return null;
  }
}

/** Bound before buffering, including chunked JSON with no Content-Length. */
export async function readJsonBytes(body: AsyncIterable<Uint8Array>, limit = LIMITS.jsonBytes): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of body) {
    length += chunk.byteLength;
    if (length > limit) {
      throw new Error("json_limit");
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
