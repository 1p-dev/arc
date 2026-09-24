/**
 * A user-role row a local source wrote that is not a person, and so never the
 * operator's own bubble: an app on the OpenAI-compatible endpoints (#772), or a
 * flow (#770).
 *
 * The runtime names it on the row's stored provenance
 * (`runtime/src/sessions/remote-author.ts` owns the names; a test in
 * `ui/src/test/local-source-rows.test.tsx` pins this copy), so the chat decides from
 * the provenance and never from the text.
 */

export const OPENAI_HTTP_SOURCE_CHANNEL = "openai-http";
export const OPENRESPONSES_HTTP_SOURCE_CHANNEL = "openresponses-http";
export const FLOW_SOURCE_CHANNEL = "flow";
/**
 * The longest name an app on the API may give itself. The runtime cleans the
 * name before it stores it (printable only, whitespace collapsed); this copy
 * only bounds what a stored row could still carry.
 */
export const HTTP_API_APP_NAME_MAX_CHARS = 40;

export type UiLocalSource = { kind: "api"; name?: string } | { kind: "flow"; name?: string };

/** The app's own name on a stored /v1 row: self-declared, display only, never trusted. */
function readAppName(app: unknown): string {
  const raw = app && typeof app === "object" ? (app as { name?: unknown }).name : undefined;
  if (typeof raw !== "string") return "";
  return Array.from(raw.replace(/\s+/g, " ").trim()).slice(0, HTTP_API_APP_NAME_MAX_CHARS).join("").trim();
}

/** The local source a stored row's provenance names, or undefined. */
export function readLocalSource(provenance: unknown): UiLocalSource | undefined {
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) return undefined;
  const row = provenance as Record<string, unknown>;
  if (
    row.kind === "external_user" &&
    (row.sourceChannel === OPENAI_HTTP_SOURCE_CHANNEL || row.sourceChannel === OPENRESPONSES_HTTP_SOURCE_CHANNEL)
  ) {
    const name = readAppName(row.app);
    return name ? { kind: "api", name } : { kind: "api" };
  }
  if (row.kind === "internal_system" && row.sourceChannel === FLOW_SOURCE_CHANNEL) {
    const flow = row.flow as Record<string, unknown> | undefined;
    const name = typeof flow?.name === "string" ? flow.name.trim() : "";
    // A flow's row that lost its name is still the flow's, never the operator's.
    return name ? { kind: "flow", name } : { kind: "flow" };
  }
  return undefined;
}

/** What the chat calls the source, above its message. */
export function localSourceLabel(source: UiLocalSource): string {
  switch (source.kind) {
    case "api":
      // The app's own name, as it says: shown, never trusted.
      return source.name ? `An app via the API (${source.name})` : "An app via the API";
    case "flow":
      return source.name ? `Flow: ${source.name}` : "A flow";
  }
}

/** A stable key for the converter's cache, so a row re-converts when its source arrives. */
export function localSourceKey(source: UiLocalSource | undefined): string {
  return source ? `local:${source.kind}:${source.name ?? ""}:` : "";
}
