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

/**
 * An input-precision value (what `toInputValue` returns) written for a reader in their own locale, as an answered
 * form reads it back: a date, a time or both; a value that cannot be read is given as it is.
 */
export function readableDateTime(value: string, kind: DateTimeKind): string {
  if (!value) return "";
  const when = new Date(kind === "time" ? `1970-01-01T${value}` : value.includes("T") ? value : `${value}T00:00`);
  if (Number.isNaN(when.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, kind === "date" ? { dateStyle: "medium" } : kind === "time" ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" }).format(when);
}
