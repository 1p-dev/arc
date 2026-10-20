/**
 * The `Content-Disposition` of a file the `/__jobs__` routes send: a plain
 * `filename` for old clients, and the RFC 5987 `filename*` UTF-8 name for the
 * rest. The plain name keeps only printable ASCII; a quote or backslash, and
 * any non-ASCII character (Cyrillic, CJK, an emoji), becomes `_`. A non-ASCII
 * name must not reach the quoted value: Node rejects a header value with a
 * character above U+00FF, so a byte-exact name there failed the whole read with
 * a 500 (adversarial review, N12). The real name travels in `filename*`.
 */
export function buildContentDisposition(fileName: string, kind: "inline" | "attachment"): string {
  const asciiName = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encodedName = encodeURIComponent(fileName);
  return `${kind}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}
