/**
 * Is this a picture reference this instance serves itself: a bare path on its
 * own origin? A URL is not, and neither is `//host/...` or `/\host/...`, which
 * a browser reads as another host. For references that came from somewhere
 * else (a peer's author block, a contact filed at ingress), where anything but
 * our own path would be a request from the operator's browser to somebody
 * else's host, and a tracking pixel with it.
 *
 * Its own module so the presentation rules can use it without importing the
 * avatar module itself, which many tests replace wholesale.
 */
export function isLocalAvatarRef(ref: string | undefined | null): ref is string {
  return Boolean(ref && ref.startsWith("/") && !ref.startsWith("//") && !ref.startsWith("/\\"));
}
