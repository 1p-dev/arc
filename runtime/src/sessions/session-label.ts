export const SESSION_LABEL_MAX_LENGTH = 512;

/** `<label><suffix>`, cut from the label's end when it would pass the label limit. */
export function labelWithSuffix(label: string, suffix: string): string {
  return `${label.slice(0, SESSION_LABEL_MAX_LENGTH - suffix.length)}${suffix}`;
}

/** `~<short id>`: a moved label's suffix. The id is the session's generation, else its key's last part. */
export function movedLabelSuffix(sessionKey: string, sessionId?: string): string {
  const id = (sessionId?.trim() || sessionKey.split(":").at(-1) || sessionKey)
    .replace(/[^0-9A-Za-z-]/g, "")
    .slice(0, 8);
  return `~${id || "ended"}`;
}

/**
 * `<label>~<short id>`: the label a session keeps when it gives its own up to
 * another, an ended holder replaced in its position or a chat moved to the
 * Trash.
 */
export function movedLabel(label: string, sessionKey: string, sessionId?: string): string {
  return labelWithSuffix(label, movedLabelSuffix(sessionKey, sessionId));
}

export type ParsedSessionLabel = { ok: true; label: string } | { ok: false; error: string };

export function parseSessionLabel(raw: unknown): ParsedSessionLabel {
  if (typeof raw !== "string") {
    return { ok: false, error: "invalid label: must be a string" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "invalid label: empty" };
  }
  if (trimmed.length > SESSION_LABEL_MAX_LENGTH) {
    return {
      ok: false,
      error: `invalid label: too long (max ${SESSION_LABEL_MAX_LENGTH})`,
    };
  }
  return { ok: true, label: trimmed };
}

/** The longest session label a tag quotes to a model. */
export const TAG_LABEL_MAX_CHARS = 80;

/**
 * A session label, role or division as a tag may quote it to a model. Each is
 * free text, so it is stripped of control characters, and of format characters
 * such as bidirectional overrides and zero-width joiners, which could make one
 * name read as another, then cut.
 */
export function cleanTagLabel(label: string | undefined): string {
  return (label ?? "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TAG_LABEL_MAX_CHARS)
    .trim();
}
