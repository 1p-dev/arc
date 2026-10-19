/**
 * The `Content-Disposition` of a file the `/__jobs__` routes send: the plain
 * name (quotes, backslashes and line breaks replaced) for old clients, and the
 * RFC 5987 UTF-8 name for the rest.
 */
export function buildContentDisposition(fileName: string, kind: "inline" | "attachment"): string {
  const asciiName = fileName.replace(/["\\\r\n]/g, "_");
  const encodedName = encodeURIComponent(fileName);
  return `${kind}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}
