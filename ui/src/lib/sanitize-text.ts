/** Centralised text sanitisation for assistant output.
 *  Used by session previews, chat messages, and anywhere else
 *  raw assistant text is displayed to the user. */

const ARTIFACT_BLOCK_RE = /:::artifact\{[^}]*\}[\s\S]*?:::/g;
const ARTIFACT_OPEN_RE = /:::artifact\{[^}]*\}[\s\S]*/;

/** Strip NO_REPLY, artifact blocks, and prompt-leak preambles from text.
 *  Returns empty string if nothing meaningful remains. */
export function sanitizeAssistantText(raw: string): string {
  let text = raw;

  // NO_REPLY
  if (text.trim() === "NO_REPLY") return "";
  text = text.replace(/\bNO_REPLY\b/g, "");

  // Complete artifact blocks
  text = text.replace(ARTIFACT_BLOCK_RE, "");

  // Incomplete (streaming) artifact block at the end
  text = text.replace(ARTIFACT_OPEN_RE, "");

  // Prompt-leak preambles the model sometimes echoes
  const leakMarkers = [
    "artifact protocol:",
    "current active artifact:",
    "identifier:",
  ];
  for (const marker of leakMarkers) {
    if (text.trimStart().toLowerCase().startsWith(marker)) {
      const blockEnd = text.trimStart().indexOf("\n\n");
      text = blockEnd === -1 ? "" : text.trimStart().slice(blockEnd + 2);
    }
  }

  return text.trim();
}
