/**
 * A page path an action prompt may open: one of this app's own paths, read as the browser will read it. A leading
 * "//", a backslash (browsers read "/\\x" as "//x"), or a control or space character could carry the router to another
 * site, so the path must have no backslash, control or space, and must resolve to this origin. Returns the path to
 * navigate to (path, query and hash as resolved), or null.
 */
export function safeAppPath(path: unknown): string | null {
  if (typeof path !== "string" || !path.startsWith("/") || path[1] === "/" || path[1] === "\\") return null;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || path[i] === "\\") return null;
  }
  const origin = typeof window !== "undefined" && window.location?.origin ? window.location.origin : "http://app.invalid";
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin) return null;
    const resolved = `${url.pathname}${url.search}${url.hash}`;
    // Resolving dot segments can itself make "//host" ("/x/..//evil" → "//evil"), which the router would read as
    // another site: the path handed on must pass the same start rule as the one given.
    return resolved.startsWith("/") && resolved[1] !== "/" && resolved[1] !== "\\" ? resolved : null;
  } catch {
    return null;
  }
}
