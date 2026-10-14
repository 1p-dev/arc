let cacheBustSequence = 0;

const CACHE_BUST_PARAM = "__player_one_preview";

export function withPreviewCacheBuster(url: string): string {
  const hashIndex = url.indexOf("#");
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : url.slice(hashIndex);
  const nonce = `${Date.now().toString(36)}-${(cacheBustSequence += 1).toString(36)}`;
  const encodedNonce = encodeURIComponent(nonce);
  const existing = new RegExp(`([?&])${CACHE_BUST_PARAM}=[^&#]*`);
  const nextUrl = existing.test(beforeHash)
    ? beforeHash.replace(existing, `$1${CACHE_BUST_PARAM}=${encodedNonce}`)
    : `${beforeHash}${beforeHash.includes("?") ? "&" : "?"}${CACHE_BUST_PARAM}=${encodedNonce}`;
  return `${nextUrl}${hash}`;
}
