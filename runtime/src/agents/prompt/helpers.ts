/** Pure helpers used by the before_prompt_build hook. Moved out of `plugin/src/prompt-helpers.ts` by plugin-migration chunk 22, body verbatim. */

export function getLatestUserText(messages: unknown[] | undefined): string {
  if (!Array.isArray(messages)) {
    return "";
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | undefined;
    if (!msg || msg.role !== "user") {
      continue;
    }
    const content = msg.content;
    if (typeof content === "string") {
      return content;
    }
    if (!Array.isArray(content)) {
      return "";
    }
    return content
      .map((part) => {
        if (!part || typeof part !== "object") {
          return "";
        }
        const record = part as { type?: unknown; text?: unknown };
        return record.type === "text" && typeof record.text === "string" ? record.text : "";
      })
      .join(" ")
      .trim();
  }
  return "";
}

const SITE_CONTEXT_MARKER = /<!--\s*site-context:\s*\{[\s\S]*?\}\s*-->/i;

/** Whether the current user prompt carries the marker produced by Site Assist. */
export function hasSiteContextMarker(text: unknown): boolean {
  return typeof text === "string" && SITE_CONTEXT_MARKER.test(text);
}
