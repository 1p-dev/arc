function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTextPayload(result: Record<string, unknown>): Record<string, unknown> | null {
  if (!Array.isArray(result.content)) return null;
  const text = result.content.find(
    (item): item is { type: "text"; text: string } =>
      isRecord(item) && item.type === "text" && typeof item.text === "string",
  )?.text;
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveToolInvocationPayload(
  result: unknown,
  args?: Record<string, unknown>,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...(args ?? {}) };
  if (isRecord(result)) {
    for (const [key, value] of Object.entries(result)) {
      if (key !== "content" && key !== "details") payload[key] = value;
    }
    Object.assign(payload, parseTextPayload(result) ?? {});
    if (isRecord(result.details)) Object.assign(payload, result.details);
  }
  return payload;
}
