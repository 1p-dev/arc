/**
 * The line the composer shows for a press until the runtime's row arrives:
 * the readable lines the runtime composes (runtime/src/ui-cards/compose.ts),
 * `title: action` then one `key: value` line per value and then per key of the
 * press's context (which row's button), with no English
 * framing, so the preview and the durable row read the same. The runtime
 * writes the durable text itself (BUILD.md S5); this is the browser's preview.
 */
import { SECRET_ANSWER } from "./readBack";

const PREVIEW_MAX_CHARS = 600;

function escapeReadable(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\r?\n/g, " ")
    .replace(/</g, "&lt;");
}

function readableValue(value: unknown): string {
  if (typeof value === "string") return escapeReadable(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map((item) => readableValue(item)).join(", ");
  // A vault reference names a secret; the preview never shows where it went, only that it was saved, as the receipt says.
  if ((value as { source?: unknown }).source === "vault") return SECRET_ANSWER;
  return escapeReadable(JSON.stringify(value));
}

export function pressPreviewText(title: string, action: string, values?: Record<string, unknown>, context?: Record<string, unknown>): string {
  const lines = [`${escapeReadable(title)}: ${escapeReadable(action)}`];
  for (const [key, value] of Object.entries(values ?? {})) lines.push(`${escapeReadable(key)}: ${readableValue(value)}`);
  // A context key a value already says, the same, is not said twice.
  for (const [key, value] of Object.entries(context ?? {})) {
    if (!values || !(key in values) || JSON.stringify(values[key]) !== JSON.stringify(value)) lines.push(`${escapeReadable(key)}: ${readableValue(value)}`);
  }
  const text = lines.join("\n");
  return text.length > PREVIEW_MAX_CHARS ? `${text.slice(0, PREVIEW_MAX_CHARS - 1)}…` : text;
}
