/**
 * The sandbox of an `<iframe>` an agent's reply embeds in the chat. This origin's storage holds the device's signing
 * key (1p-dev/arc#61), so an embed served from it never keeps that origin: whatever answers there, agent-written markup
 * included, runs with an opaque one. A hosted site (`/__files__/<mount>/`) is the exception the runtime already
 * handles, by serving it from an address of its own or sandboxed, and an embed of another site keeps its own origin,
 * which a video player or a map needs.
 */

const KEEPS_ITS_ORIGIN = "allow-scripts allow-same-origin";
const OPAQUE = "allow-scripts";

/** The sandbox for an embed of `src`, where `ownOrigins` are this page's origin and the gateway's. */
export function chatEmbedSandbox(src: unknown, ownOrigins: readonly string[], base: string): string {
  if (typeof src !== "string" || !src.trim()) return OPAQUE;
  let url: URL;
  try {
    url = new URL(src, base);
  } catch {
    return OPAQUE;
  }
  if (!ownOrigins.includes(url.origin)) return KEEPS_ITS_ORIGIN;
  return url.pathname.startsWith("/__files__/") ? KEEPS_ITS_ORIGIN : OPAQUE;
}
