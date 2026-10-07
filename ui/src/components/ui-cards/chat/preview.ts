/**
 * The line the composer shows for a press until the runtime's composed row
 * arrives: the action, and the values it carried. The runtime writes the
 * durable text itself (BUILD.md S5); this is the browser's preview only.
 */
const PREVIEW_MAX_CHARS = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function leaf(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(leaf).filter((part): part is string => part !== null);
    return parts.length ? parts.join(", ") : null;
  }
  return null;
}

/** `[key, text]` for every leaf, depth first; a vault reference shows as a secret, never its id. */
function leaves(values: Record<string, unknown>, out: Array<[string, string]>): void {
  for (const [key, value] of Object.entries(values)) {
    if (isRecord(value)) {
      if (value.source === "vault") out.push([key, "secret"]);
      else leaves(value, out);
      continue;
    }
    const text = leaf(value);
    if (text !== null) out.push([key, text]);
  }
}

export function actionLabel(action: string): string {
  const words = action.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Answer";
}

export function pressPreviewText(action: string, values?: Record<string, unknown>): string {
  const label = actionLabel(action);
  const pairs: Array<[string, string]> = [];
  if (values) leaves(values, pairs);
  if (pairs.length === 0) return label;
  const summary = pairs.length === 1 ? pairs[0]![1] : pairs.map(([key, text]) => `${key}: ${text}`).join(", ");
  const line = `${label}: ${summary}`;
  return line.length > PREVIEW_MAX_CHARS ? `${line.slice(0, PREVIEW_MAX_CHARS - 1)}…` : line;
}
