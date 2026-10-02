import { createHash } from "node:crypto";
import type { SsrFPolicy } from "../../runtime-api.js";
import { getMSTeamsRuntime } from "../runtime.js";
import { inferPlaceholder } from "./shared.js";
import type { MSTeamsInboundMedia, MSTeamsMediaNotReceived } from "./types.js";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** A remote file that was not brought in: over the limit, or not downloaded. */
export function classifyMSTeamsMediaFailure(
  err: unknown,
  params: { fileName?: string; maxBytes: number },
): MSTeamsMediaNotReceived {
  const code = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  return code === "max_bytes"
    ? { fileName: params.fileName, reason: "too-large", limitBytes: params.maxBytes }
    : { fileName: params.fileName, reason: "unavailable" };
}

/**
 * Fetch one remote file and save it to the media store under its original
 * name, as Telegram does. Returns null when the same bytes were already saved
 * for this message (`seenDigests`): Teams can hand a pasted picture both as an
 * attachment and as the `<img>` in the message's HTML.
 */
export async function downloadAndStoreMSTeamsRemoteMedia(params: {
  url: string;
  filePathHint: string;
  /** The file's real name (never a URL), kept in the stored file's name. */
  fileName?: string;
  maxBytes: number;
  fetchImpl?: FetchLike;
  ssrfPolicy?: SsrFPolicy;
  contentTypeHint?: string;
  placeholder?: string;
  seenDigests?: Set<string>;
}): Promise<MSTeamsInboundMedia | null> {
  const fetched = await getMSTeamsRuntime().channel.media.fetchRemoteMedia({
    url: params.url,
    fetchImpl: params.fetchImpl,
    filePathHint: params.filePathHint,
    maxBytes: params.maxBytes,
    ssrfPolicy: params.ssrfPolicy,
  });
  if (params.seenDigests) {
    const digest = createHash("sha256").update(fetched.buffer).digest("hex");
    if (params.seenDigests.has(digest)) {
      return null;
    }
    params.seenDigests.add(digest);
  }
  const mime = await getMSTeamsRuntime().media.detectMime({
    buffer: fetched.buffer,
    headerMime: fetched.contentType ?? params.contentTypeHint,
    filePath: params.filePathHint,
  });
  const saved = await getMSTeamsRuntime().channel.media.saveMediaBuffer(
    fetched.buffer,
    mime ?? params.contentTypeHint,
    "inbound",
    params.maxBytes,
    params.fileName,
  );
  return {
    path: saved.path,
    contentType: saved.contentType,
    placeholder:
      params.placeholder ?? inferPlaceholder({ contentType: saved.contentType, fileName: params.filePathHint }),
    ...(params.fileName ? { fileName: params.fileName } : {}),
  };
}
