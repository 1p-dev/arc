export type ToolResultOmission = {
  readonly type: "tool-result-omission";
  readonly reason: "oversized";
  readonly bytes?: number;
};

export function isToolResultOmission(value: unknown): value is ToolResultOmission {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.type !== "tool-result-omission" || candidate.reason !== "oversized") {
    return false;
  }
  return (
    candidate.bytes === undefined ||
    (typeof candidate.bytes === "number" &&
      Number.isFinite(candidate.bytes) &&
      candidate.bytes >= 0)
  );
}
