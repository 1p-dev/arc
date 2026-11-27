import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { loadPinnedFiles, type PinnedFileFailure, type PinnedFileRead } from "../../sessions/pinned-file-read.js";
import { type PinnedFilesRoot, resolvePinnedFilesRoot } from "../../sessions/pinned-files-root.js";
import {
  formatOversizedPinsWarning,
  isDeliveredPin,
  PIN_FILE_WARNING_BYTES,
  readSessionPins,
  type SessionPin,
} from "../../sessions/session-pins.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";

const log = createSubsystemLogger("agents/pinned-files");

/**
 * The files and texts pinned to a session, as the model reads them: one typed
 * transcript entry, `pinned-files`, given in full when the session starts and
 * again after each compaction, never in the system prompt, because the text
 * changes whenever a pin or a file does and the cached prefix must not
 * (`engram/concepts/decisions/nothing-volatile-in-the-cached-prompt.md`). The
 * entry is appended and kept, so it is cached history from the next call on,
 * and written again only when no copy for the pins held now is in view
 * (`run/attach-pinned-files.ts`).
 *
 * The files are read once per attempt, before the run starts, because the
 * seam that delivers them is synchronous. Every compaction Player One runs
 * ends the attempt and resumes in a new one, so the copy written after it is
 * read fresh; only pi-native compaction (`compaction.mode: "default"`)
 * compacts inside an attempt.
 */

/** One pin as a block of the entry. */
export type PinnedBlock = {
  /** What names it in a copy: a file's path, a text's id. */
  key: string;
  /** The block as this copy gives it: with its text, or named with the reason it has none. */
  full: string;
  /** The block naming it without its text, for a copy after one that gave it. */
  given: string;
  /** Whether `full` carries the text. */
  hasText: boolean;
  /** The text's size, or 0 when the file could not be read. */
  bytes: number;
  /** Why a file could not be read. */
  unreadable?: PinnedFileFailure;
};

export type PreparedPinnedFiles = {
  header: string;
  blocks: PinnedBlock[];
  /** The entry's text: the header and every block as given. */
  text: string;
  unreadable: number;
};

/**
 * What the model is told the entry is. It reaches the model as a user-role
 * message with no "[System message]" label and is never promoted to a system
 * role (`system-message-context.ts`). It frames, it does not guard: pins are
 * not a security matter inside the team (operator ruling, 2026-11-10).
 */
export const PINNED_FILES_HEADER =
  "Files and notes pinned to this chat, each saying who pinned it. Each is shown in full as it reads now, and all are given again after every compaction.";

/**
 * Closes a copy written because the pins changed, or after a compaction left
 * an older copy in view. Copies are append-only, so the earlier ones stay:
 * without this a pin removed since would still read as pinned.
 */
export const PINNED_FILES_REPLACED_NOTE =
  'This copy replaces every earlier copy of the pinned files and notes: one not named here is no longer pinned, and one marked given="earlier" is as an earlier copy showed it.';

const UNREADABLE_NOTE = "A file marked unreadable could not be read this time; tell whoever pinned it if you need it.";

/**
 * Anything in pinned text that could end its block early, open a block of
 * its own, or pass for a platform message is defused.
 */
export function fencePinnedFileText(text: string): string {
  return text
    .replace(/<(\s*\/?\s*pinned-(?:file|note))/gi, "&lt;$1")
    .replace(/\[(\s*system(?:\s+message)?\s*)\]/gi, "($1)")
    .replace(/\s+$/, "");
}

function openTag(pin: SessionPin, sessionKey: string): string {
  // A pin is the session's own, the operator's (the gateway's `pins.*`), or
  // made by a session above it.
  const by = "operator" in pin.by ? "the operator" : pin.by.sessionKey === sessionKey ? "you" : "your manager";
  return pin.kind === "text"
    ? `<pinned-note id=${JSON.stringify(pin.id)} by="${by}"`
    : `<pinned-file path=${JSON.stringify(pin.value)} by="${by}"`;
}

function blockFor(pin: SessionPin, sessionKey: string, read: PinnedFileRead | undefined): PinnedBlock {
  const open = openTag(pin, sessionKey);
  const key = pin.kind === "text" ? pin.id : pin.value;
  const given = `${open} given="earlier" />`;
  if (pin.kind === "text") {
    const full = `${open}>\n${fencePinnedFileText(pin.value)}\n</pinned-note>`;
    return { key, full, given, hasText: true, bytes: Buffer.byteLength(pin.value, "utf8") };
  }
  if (read?.ok) {
    const full = `${open}>\n${fencePinnedFileText(read.text)}\n</pinned-file>`;
    return { key, full, given, hasText: true, bytes: read.bytes };
  }
  const unreadable = read && !read.ok ? read.failure : "refused";
  return { key, full: `${open} unreadable="${unreadable}" />`, given, hasText: false, bytes: 0, unreadable };
}

/**
 * The entry's text. With `given`, the blocks whose keys it holds are named as
 * given earlier; with `replaces`, the copy says it replaces the earlier ones.
 */
export function renderPinnedFilesText(
  prepared: Pick<PreparedPinnedFiles, "header" | "blocks">,
  options: { given?: ReadonlySet<string>; replaces?: boolean } = {},
): string {
  const blocks = prepared.blocks.map((block) => (options.given?.has(block.key) ? block.given : block.full));
  const oversized = prepared.blocks
    .filter((block) => !options.given?.has(block.key) && block.hasText && block.bytes > PIN_FILE_WARNING_BYTES)
    .map((block) => ({ label: block.key, bytes: block.bytes }));
  const oversizedNote = formatOversizedPinsWarning(oversized);
  const notes = [
    ...(prepared.blocks.some((block) => block.unreadable) ? [UNREADABLE_NOTE] : []),
    ...(oversizedNote ? [oversizedNote] : []),
    ...(options.replaces ? [PINNED_FILES_REPLACED_NOTE] : []),
  ];
  return [prepared.header, ...blocks, ...notes].join("\n\n");
}

/**
 * Read a session's pinned files and texts for this attempt, or undefined when
 * it has none, so it reads nothing and sends byte-for-byte what it sent
 * before. Every pin in place is delivered: sizes are judged only when a pin
 * is added (operator, 2026-11-10).
 */
export async function preparePinnedFiles(params: {
  cfg?: PlayerOneConfig;
  sessionKey?: string;
  entry?: Pick<SessionEntry, "pins" | "spawnedWorkspaceDir">;
}): Promise<PreparedPinnedFiles | undefined> {
  const sessionKey = params.sessionKey;
  const pins = readSessionPins(params.entry).filter(isDeliveredPin);
  if (pins.length === 0 || !sessionKey) {
    return undefined;
  }
  const paths = pins.filter((pin) => pin.kind === "file").map((pin) => pin.value);
  const reads = new Map<string, PinnedFileRead>();
  if (paths.length > 0) {
    // A fault here must not fail the turn: the copy says the files could not be read.
    let root: PinnedFilesRoot;
    try {
      root = resolvePinnedFilesRoot({
        cfg: params.cfg,
        sessionKey,
        spawnedWorkspaceDir: params.entry?.spawnedWorkspaceDir,
      });
    } catch {
      log.warn("the workspace for pinned files could not be resolved", {
        evt: "pinned-files-root-failed",
        session: sessionKey,
      });
      root = { ok: false, reason: "no-workspace" };
    }
    if (root.ok) {
      for (const read of await loadPinnedFiles({ root: root.root, also: root.also, pins: paths })) {
        reads.set(read.pin, read);
      }
    }
  }
  const blocks = pins.map((pin) => blockFor(pin, sessionKey, pin.kind === "file" ? reads.get(pin.value) : undefined));
  const prepared = { header: PINNED_FILES_HEADER, blocks };
  return {
    ...prepared,
    text: renderPinnedFilesText(prepared),
    unreadable: blocks.filter((block) => block.unreadable).length,
  };
}

/** A new copy: the typed hidden entry the run appends and persists. */
export function buildPinnedFilesEntry(text: string): AgentMessage {
  return buildSystemEntryMessage({ type: "pinned-files", text });
}

/**
 * Every block's opening tag: `<pinned-file path="...">` or `<pinned-note
 * id="...">`, its other attributes, and ` />` when it carries no text. Every
 * value is a JSON string, so a `>` inside one cannot end the tag, and pinned
 * text can never open a block (`fencePinnedFileText`).
 */
const BLOCK_OPEN = /<pinned-(?:file path|note id)=("(?:[^"\\\n]|\\.)*")((?: [a-z]+="(?:[^"\\\n]|\\.)*")*)( \/)?>/g;

/**
 * What a copy gave of each pin, in order: its text, a pointer to an earlier
 * copy's text, or its name alone (a file that could not be read). A copy keeps no other trace of its pins once it is
 * replayed, so they are read back from the text in every shape.
 */
export type PinnedCopyBlock = { key: string; gave: "text" | "earlier" | "name" };

export function pinnedCopyBlocks(text: string): PinnedCopyBlock[] {
  const blocks: PinnedCopyBlock[] = [];
  for (const match of text.matchAll(BLOCK_OPEN)) {
    try {
      const key: unknown = JSON.parse(match[1] ?? "");
      if (typeof key === "string") {
        const gave =
          match[3] === undefined ? "text" : (match[2] ?? "").includes(' given="earlier"') ? "earlier" : "name";
        blocks.push({ key, gave });
      }
    } catch {
      // Not a block this render wrote: it names nothing.
    }
  }
  return blocks;
}

function copyText(message: unknown): string {
  const content = (message as { content?: unknown } | null)?.content;
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((block) => (block as { type?: unknown; text?: unknown }).text)
          .filter((text): text is string => typeof text === "string")
          .join("\n")
      : "";
}

/** The blocks of a copy in the loop's messages: live, as sent, or replayed. */
export function pinnedCopyMessageBlocks(message: unknown): PinnedCopyBlock[] {
  return pinnedCopyBlocks(copyText(message));
}
