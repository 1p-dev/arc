/**
 * ISO 8601 to what a native date, time or datetime-local input accepts: the
 * slice at the input's precision, with no zone conversion.
 */
export type DateTimeKind = "date" | "time" | "datetime-local";

export function toInputValue(value: unknown, kind: DateTimeKind): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text) return "";
  const date = text.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  const time = text.match(/(?:^|T| )(\d{2}:\d{2})/)?.[1];
  if (kind === "date") return date ?? "";
  if (kind === "time") return time ?? "";
  return date && time ? `${date}T${time}` : date ? `${date}T00:00` : "";
}
