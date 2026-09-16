import type { SessionTitleSource } from "../config/sessions/types.js";
import { isSyntheticRuntimeText } from "./external-user-input.js";

/**
 * The name and one-line description a spawning agent gives the helper chat it
 * creates.
 *
 * Operator ruling 2026-09-15: a helper chat is a row on the avatar strip, in
 * the tree and in the sidebar before it has said anything, and until now the
 * only thing those surfaces had to show was the spawn label ("team-chat-main-
 * 9535a455") or the whole task text. The agent that spawns the chat is the one
 * that knows what it is for, so it says so: a short title and, optionally, a
 * sentence.
 *
 * One module, because three spawn paths write these fields (the subagent
 * spawn, the ACP spawn and `teammate action=start`) and a title trimmed three
 * slightly different ways is a difference nobody would ever notice.
 */

/** The longest title, in characters. A name, not a sentence. */
export const SPAWN_TITLE_MAX_CHARS = 48;
/** The longest description, in characters. One sentence. */
export const SPAWN_DESCRIPTION_MAX_CHARS = 200;

/**
 * The provenance stamped on a spawn title.
 *
 * `'auto'` is the existing value whose contract is exactly what this needs: a
 * machine set the title, and no other machine writer may replace it
 * (`dbSetTitle`'s eligibility rule lets a non-user write land only on a title
 * that is blank or stamped `'derived'`/`'system'`). So the LLM auto-titler
 * cannot overwrite what the spawner named, while an operator rename still
 * wins, which is the rule for every other title in the product.
 *
 * A fifth value `'agent'` would say who more precisely, and it is deliberately
 * NOT added here: `titleSource` is constrained by a CHECK on two live tables
 * (`sessions` in sessions.db, `session_index` in easy.db), and SQLite can only
 * widen a CHECK by rebuilding the table -- a migration of the session store and
 * the catalogue's largest table, on every tenant, for a label. See the
 * provenance table in engram/events/2026/07/02-title-source-positive-provenance.md.
 */
export const SPAWN_TITLE_SOURCE: SessionTitleSource = "auto";

/** Collapse runs of whitespace and take the first line of a block of text. */
function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim() ?? "";
}

/**
 * The first line of a task a person could read as its name: blank lines and
 * the runtime's own markers are passed over. A job worker's task opens with
 * `[[oc:worker-task-init]] {"taskId":...}`, and that line became the chat's
 * title in the sidebar (operator, 2026-09-16). The catalogue's auto-titler
 * already refuses such lines; the spawn fallback now does the same.
 */
function firstReadableLine(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, " ").trim();
    if (!line || isSyntheticRuntimeText(line)) {
      continue;
    }
    return line;
  }
  return "";
}

/**
 * Cut `text` to `max` characters at a word boundary.
 *
 * No ellipsis: the result is a name, and a trailing "…" in a sidebar row reads
 * as part of the name rather than as a mark of what was cut. A boundary is
 * only worth using when it keeps most of the room (the same 60% rule the
 * gateway's own `truncateTitle` uses); one long word is cut where it runs out.
 */
export function trimAtWordBoundary(text: string, max: number): string {
  const value = text.trim();
  if (value.length <= max) {
    return value;
  }
  const clipped = value.slice(0, max);
  const boundary = clipped.lastIndexOf(" ");
  return (boundary > Math.floor(max * 0.6) ? clipped.slice(0, boundary) : clipped).trimEnd();
}

/**
 * The title a spawned chat is created with.
 *
 * The spawner's own title when it gave one, and otherwise the first line of the
 * task it was given, so a helper chat is never untitled. Both are trimmed the
 * same way; an empty task and an empty title mean no title at all, and the
 * chat keeps whatever the surfaces already fall back to.
 */
export function spawnChatTitle(params: { title?: string | null; task?: string | null }): string | undefined {
  const named = trimAtWordBoundary(firstLine(params.title ?? ""), SPAWN_TITLE_MAX_CHARS);
  if (named) {
    return named;
  }
  return trimAtWordBoundary(firstReadableLine(params.task ?? ""), SPAWN_TITLE_MAX_CHARS) || undefined;
}

/** The description a spawned chat is created with: one trimmed sentence. */
export function spawnChatDescription(description?: string | null): string | undefined {
  return trimAtWordBoundary(firstLine(description ?? ""), SPAWN_DESCRIPTION_MAX_CHARS) || undefined;
}

/** What the spawn paths call the gateway through. */
type SpawnTitleGatewayCall = (opts: {
  method: string;
  params: Record<string, unknown>;
  timeoutMs?: number;
}) => Promise<unknown>;

/**
 * Write a spawned chat's title through the one title authority.
 *
 * Best effort on purpose: the chat exists and its run is about to start, so a
 * title that could not be written is a chat with a worse name, not a spawn to
 * unwind. Call it after the session row exists -- `sessions.title.set` answers
 * "session not found" otherwise.
 */
export async function writeSpawnChatTitle(params: {
  sessionKey: string;
  title: string | undefined;
  callGateway: SpawnTitleGatewayCall;
  onError?: (message: string) => void;
}): Promise<void> {
  if (!params.title) {
    return;
  }
  try {
    await params.callGateway({
      method: "sessions.title.set",
      params: { sessionKey: params.sessionKey, title: params.title, source: SPAWN_TITLE_SOURCE },
      timeoutMs: 10_000,
    });
  } catch (err) {
    params.onError?.(err instanceof Error ? err.message : String(err));
  }
}
