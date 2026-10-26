/**
 * A value the `a2a_connections` tool hands the person to copy: a share link, a
 * pairing code, a public address, an invite to a chat.
 *
 * The runtime puts one TYPED line per value in the tool's answer
 * (`runtime/src/a2a/contract.ts`, `A2A_TOOL_COPY_MARKER`): the marker, then a
 * JSON object. This reads that line and nothing else. It never looks for a link
 * or a code in the agent's prose, because prose is the model's and a value
 * lifted out of a sentence is how a full stop ends up on the clipboard.
 *
 * The marker and the kinds are copies with no import path to their owner, so
 * `runtime/src/a2a/contract.ui-parity.test.ts` pins them, and round-trips a
 * line the runtime wrote through this reader.
 *
 * No `@/` imports here: that parity test loads this file from the runtime's
 * side of the repository, where the alias does not resolve.
 */
export const A2A_TOOL_NAME = "a2a_connections";

export const A2A_TOOL_COPY_MARKER = "[[oc:a2a-copy]]";

export const A2A_TOOL_COPY_KINDS = ["share_link", "pairing_code", "open_address", "chat_invite"] as const;

export type A2aToolCopyKind = (typeof A2A_TOOL_COPY_KINDS)[number];

export type A2aToolCopyBox = {
  kind: A2aToolCopyKind;
  /** Exactly what goes on the clipboard. */
  value: string;
  /** `pairing_code`: when it stops working. */
  expiresAtMs?: number;
};

/** Longer than any link or address this instance mints, and short enough to draw. */
const MAX_VALUE_CHARS = 2048;

/**
 * A tool result as the chat holds it: the text blocks joined by newlines from
 * history, or the raw result object while a turn is live.
 */
function resultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "",
    )
    .join("\n");
}

function readBox(line: string): A2aToolCopyBox | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(A2A_TOOL_COPY_MARKER.length));
  } catch {
    return null;
  }
  return readBoxObject(parsed);
}

/** The bounds every copy box obeys, wherever its value came from. */
function readBoxObject(parsed: unknown): A2aToolCopyBox | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const row = parsed as Record<string, unknown>;
  const kind = (A2A_TOOL_COPY_KINDS as readonly string[]).includes(row.kind as string)
    ? (row.kind as A2aToolCopyKind)
    : null;
  const value = typeof row.value === "string" ? row.value : "";
  // One line, bounded, and not blank: it is going into a box and onto a
  // clipboard, and a value with a newline in it is not one value.
  if (!kind || !value.trim() || value.length > MAX_VALUE_CHARS || /[\r\n]/.test(value)) return null;
  const expiresAtMs =
    typeof row.expiresAtMs === "number" && Number.isFinite(row.expiresAtMs) ? row.expiresAtMs : undefined;
  return { kind, value, ...(expiresAtMs !== undefined ? { expiresAtMs } : {}) };
}

/**
 * The copy boxes one tool call's result carries. Empty for any other tool, for
 * a result still on its way, for a refusal, and for a damaged line.
 */
export function a2aCopyBoxesFromToolResult(toolName: string, result: unknown): A2aToolCopyBox[] {
  if (toolName !== A2A_TOOL_NAME) return [];
  return resultText(result)
    .split("\n")
    .filter((line) => line.startsWith(A2A_TOOL_COPY_MARKER))
    .map(readBox)
    .filter((box): box is A2aToolCopyBox => box !== null);
}

/**
 * A copy box an entry's data carries, read under the same bounds as a tool
 * result's line: the share kind's approved `create` puts `copy: { kind:
 * "share_link", value }` on its outcome entry (D7). The result-text reader
 * above stays narrow and has no share arm (finding 28): this is the only other
 * way a share link reaches a copy box, and the caller still checks the link.
 */
export function copyBoxFromEntryData(value: unknown): A2aToolCopyBox | null {
  return readBoxObject(value);
}
