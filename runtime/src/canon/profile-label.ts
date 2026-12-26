/**
 * The account label a connect stores a key under: `<provider>:<label>`, the label lowercased with every run of other
 * characters made one "-", and "default" when none is given. A connect with the same label replaces that account's
 * key. One rule for the gateway's `providers.connect` and every agent tool that names the id ahead of it.
 */
export function profileLabelSlug(raw: unknown): string {
  return (
    (typeof raw === "string"
      ? raw
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, "-")
      : "") || "default"
  );
}
