// The signed HTTP address of a `workspace://` file, for a Markdown image
// or a video or audio clip in chat. The browser cannot fetch the
// `workspace://` scheme itself, so every inline media renderer signs the file's
// /__jobs__/workspace-file address through here.

import { useEffect, useMemo, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { parseWorkspaceHref, WORKSPACE_LINK_PREFIX, type WorkspaceOpenTarget } from "@/lib/workspace-link";

/** Module-scope cache of signed URLs so a remount doesn't flash a fresh
 *  fetch + media reload. Keyed by the gateway-URL string we'd request a
 *  signature for, so different runtimes (or path changes) miss the cache
 *  as intended.
 *
 *  Paired in-flight map: gateway.signedUrl() is NOT idempotent (each call
 *  returns a fresh URL with a new token/timestamp). When multiple media
 *  components mount in parallel and all miss the cache, each one races a
 *  separate fetch, each gets a different signed URL, the cache stores
 *  whichever wrote last, and the others' state drifts out of sync with
 *  the cache -- every subsequent effect run then "corrects" their state
 *  to the cached value, which changes the media `src` attribute and
 *  triggers a browser reload. The in-flight map deduplicates parallel
 *  fetches so every caller for the same key gets the same URL. */
const signedUrlCache = new Map<string, string>();
const signedUrlInflight = new Map<string, Promise<string>>();

function fetchSignedUrlOnce(
  key: string,
  gateway: { signedUrl: (u: string) => Promise<string> },
): Promise<string> {
  const cached = signedUrlCache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = signedUrlInflight.get(key);
  if (inflight) return inflight;
  const p = gateway.signedUrl(key).then(
    (signed) => {
      signedUrlCache.set(key, signed);
      signedUrlInflight.delete(key);
      return signed;
    },
    (error: unknown) => {
      // A failed signing must not stay in flight, or every later mount waits on it.
      signedUrlInflight.delete(key);
      throw error;
    },
  );
  signedUrlInflight.set(key, p);
  return p;
}

export interface SignedWorkspaceFile {
  /** The workspace file `src` names, or null when it is not a `workspace://` link. */
  target: WorkspaceOpenTarget | null;
  /** The signed address, once known. */
  signedUrl?: string;
  /** Signing failed, or the link names no file (a bare workspace). */
  failed: boolean;
}

/** Signs a `workspace://` file link for a media tag; other sources come back with `target: null`. */
export function useSignedWorkspaceFile(src: string | undefined): SignedWorkspaceFile {
  const gateway = useGateway();

  const target = useMemo(() => {
    if (!src || !src.toLowerCase().startsWith(WORKSPACE_LINK_PREFIX)) return null;
    return parseWorkspaceHref(src);
  }, [src]);

  const cacheKey = useMemo(() => {
    if (!target?.workspaceId || !target.path) return null;
    const base = gateway.httpBaseUrl;
    if (!base) return null;
    const u = new URL("/__jobs__/workspace-file", base);
    u.searchParams.set("workspaceId", target.workspaceId);
    u.searchParams.set("path", target.path);
    return u.toString();
  }, [target, gateway.httpBaseUrl]);

  const [result, setResult] = useState<{ key: string; url?: string }>();
  const current = result?.key === cacheKey ? result : undefined;
  const signedUrl = current?.url ?? (cacheKey ? signedUrlCache.get(cacheKey) : undefined);

  useEffect(() => {
    // Once we have a signed URL for this request, never overwrite it. Every
    // re-render that touches the runtime object (token rotation, stream
    // chunks bumping context, etc.) used to drop us back through this effect
    // and re-set the URL, which the browser sees as a real `src` change and
    // unloads + reloads the media -- visible as constant flicker during
    // streaming. The fetch-once helper handles the multi-mount race separately.
    if (signedUrl) return;
    if (!cacheKey || !gateway.token) return;
    let cancelled = false;
    fetchSignedUrlOnce(cacheKey, gateway).then(
      (url) => {
        if (!cancelled) setResult({ key: cacheKey, url });
      },
      () => {
        if (!cancelled) setResult({ key: cacheKey });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cacheKey, gateway, signedUrl]);

  const namesNoFile = target !== null && (!target.workspaceId || !target.path);
  return { target, signedUrl, failed: namesNoFile || (!!current && !signedUrl) };
}
