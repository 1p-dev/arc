import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { loadPinnedFiles, type PinnedFileRead } from "../../sessions/pinned-file-read.js";
import { type PinnedFilesRoot, resolvePinnedFilesRoot } from "../../sessions/pinned-files-root.js";
import { leadKeyOf } from "../../sessions/session-lineage.js";
import { isDeliveredPin, readSessionPins, type SessionPin } from "../../sessions/session-pins.js";
import { buildSystemEntryMessage } from "../../sessions/system-entry.js";

const log = createSubsystemLogger("agents/pinned-files");

/**
 * The files and texts pinned to a session, as the model reads them
 * (`sessions/session-pins.ts`): given in full when the session starts and
 * again after each compaction.
 *
 * They reach the model as one typed transcript entry, `pinned-files`, never
 * in the system prompt: the text changes whenever a pin or a file does, and
 * the cached prefix must not (`engram/concepts/decisions/
 * nothing-volatile-in-the-cached-prompt.md`). The entry is appended and kept,
 * like the trailing context, so it is cached history from the call after the
 * one that introduces it, and it is written again only when no copy for the
 * pins held now is left in what the model can see (`run/attach-pinned-files.ts`).
 *
 * The files are read once per attempt, before the run starts, because the seam
 * that delivers them is synchronous. Every compaction Player One runs (the
 * safe-seam pause, overflow recovery, `/compact`) ends the attempt and resumes
 * in a new one, so the copy written after a compaction is read fresh. Only
 * pi-native compaction (`compaction.mode: "default"`) compacts inside an
 * attempt; there the copy is as read at the attempt's start.
 */

/** One pin as a block of the entry. */
export type PinnedBlock = {
  /** What names it in a copy: a file's path, a text's id. */
  key: string;
  /** The block with its text, or a file's reason it could not be read. */
  full: string;
  /** The block naming it without its text, for a copy after one that gave it. */
  given: string;
  /** Whether `full` carries text. */
  hasText: boolean;
  bytes: number;
};

export type PreparedPinnedFiles = {
  header: string;
  blocks: PinnedBlock[];
  /** The entry's text: the header and every block in full. */
  text: string;
  unreadable: number;
  bytes: number;
};

/**
 * What the model is told the entry is. It reaches the model as a user-role
 * message with no "[System message]" label and is never promoted to a system
 * role (`system-message-context.ts`). The wording frames the job and does not
 * guard against the team: directives are not a security matter, the team is
 * trusted and has write access nearly everywhere (operator ruling, 2026-11-10).
 */
export const PINNED_FILES_HEADER =
  "Your pinned files and notes set your standing job. Each says who pinned it: you, or your manager. Each is shown in full as it reads now, and all are given again after every compaction.";

/**
 * Closes a copy written because the pins changed. Copies are append-only, so
 * the earlier ones stay in view: without this a pin removed since would still
 * read as pinned (review of lane D, finding 4).
 */
export const PINNED_FILES_REPLACED_NOTE =
  'This copy replaces every earlier copy of your pinned files and notes: one not named here is no longer pinned, and one marked given="earlier" is as an earlier copy showed it.';

/**
 * Anything in pinned text that could end its block early, open a block of
 * its own, or pass for a platform message is defused, so a file or a note
 * cannot fake another pin or speak outside its own block.
 */
export function fencePinnedFileText(text: string): string {
  return text
    .replace(/<(\s*\/?\s*pinned-(?:file|note))/gi, "&lt;$1")
    .replace(/\[(\s*system(?:\s+message)?\s*)\]/gi, "($1)")
    .replace(/\s+$/, "");
}

/**
 * Who pinned it, as the session reads it: itself, or a session above it. A
 * pin stored before pins recorded who was given by the session's creator when
 * it has one, and is its own when nothing created it (arc lanes B and D).
 */
function pinnedByWord(pin: SessionPin, sessionKey: string, hasLead: boolean): "you" | "your manager" {
  if (pin.by) {
    return pin.by.sessionKey === sessionKey ? "you" : "your manager";
  }
  return hasLead ? "your manager" : "you";
}

function blockFor(pin: SessionPin, by: string, read: PinnedFileRead | undefined): PinnedBlock {
  if (pin.kind === "text") {
    const open = `<pinned-note id=${JSON.stringify(pin.id)}${pin.title ? ` title=${JSON.stringify(fencePinnedFileText(pin.title))}` : ""} by="${by}"`;
    return {
      key: pin.id,
      full: `${open}>\n${fencePinnedFileText(pin.value)}\n</pinned-note>`,
      given: `${open} given="earlier" />`,
      hasText: true,
      bytes: Buffer.byteLength(pin.value, "utf8"),
    };
  }
  const open = `<pinned-file path=${JSON.stringify(pin.value)} by="${by}"`;
  const given = `${open} given="earlier" />`;
  if (read?.ok) {
    return {
      key: pin.value,
      full: `${open}>\n${fencePinnedFileText(read.text)}\n</pinned-file>`,
      given,
      hasText: true,
      bytes: read.bytes,
    };
  }
  return {
    key: pin.value,
    full: `${open} unreadable="${read && !read.ok ? read.failure : "refused"}" />`,
    given,
    hasText: false,
    bytes: 0,
  };
}

/** The entry's text from its blocks: each in full, or named when `given` holds its key. */
export function renderPinnedFilesText(
  prepared: Pick<PreparedPinnedFiles, "header" | "blocks">,
  given?: ReadonlySet<string>,
): string {
  const blocks = prepared.blocks.map((block) => (given?.has(block.key) ? block.given : block.full));
  const tail = prepared.blocks.some((block) => !block.hasText)
    ? ["A file marked unreadable could not be read this time; tell whoever pinned it if you need it."]
    : [];
  return [prepared.header, ...blocks, ...tail, ...(given ? [PINNED_FILES_REPLACED_NOTE] : [])].join("\n\n");
}

/**
 * Read a session's pinned files and texts for this attempt, or undefined when
 * it has none, so a session nobody pinned anything to reads nothing and sends
 * byte-for-byte what it sent before.
 */
export async function preparePinnedFiles(params: {
  cfg?: PlayerOneConfig;
  sessionKey?: string;
  entry?: Pick<SessionEntry, "pins" | "pinnedFiles" | "spawnedWorkspaceDir" | "spawnedBy" | "parentSessionKey">;
}): Promise<PreparedPinnedFiles | undefined> {
  const sessionKey = params.sessionKey;
  const pins = readSessionPins(params.entry).filter(isDeliveredPin);
  if (pins.length === 0 || !sessionKey) {
    return undefined;
  }
  const paths = pins.filter((pin) => pin.kind === "file").map((pin) => pin.value);
  const reads = new Map<string, PinnedFileRead>();
  if (paths.length > 0) {
    // A fault here must not fail the turn: the session still runs, and its
    // copy says its files could not be read.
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
      for (const read of await loadPinnedFiles({ root: root.root, pins: paths })) {
        reads.set(read.pin, read);
      }
    }
  }
  const hasLead = Boolean(leadKeyOf(params.entry));
  const blocks = pins.map((pin) => blockFor(pin, pinnedByWord(pin, sessionKey, hasLead), reads.get(pin.value)));
  const prepared = { header: PINNED_FILES_HEADER, blocks };
  return {
    ...prepared,
    text: renderPinnedFilesText(prepared),
    unreadable: blocks.filter((block) => !block.hasText).length,
    bytes: blocks.reduce((sum, block) => sum + block.bytes, 0),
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
 * text can never open a block (`fencePinnedFileText`). Copies written before
 * notes existed (`<pinned-file path="...">` alone) read the same way.
 */
const BLOCK_OPEN = /<pinned-(?:file path|note id)=("(?:[^"\\\n]|\\.)*")((?: [a-z]+="(?:[^"\\\n]|\\.)*")*)( \/)?>/g;

/**
 * The pins a copy was made for, in order, and which of them it gave with
 * their text. A copy keeps no other trace of its pins once it is replayed
 * (conversion drops its typed metadata), so they are read back from the text
 * in every shape.
 */
export function pinnedCopyBlocks(text: string): Array<{ key: string; withText: boolean }> {
  const blocks: Array<{ key: string; withText: boolean }> = [];
  for (const match of text.matchAll(BLOCK_OPEN)) {
    try {
      const key: unknown = JSON.parse(match[1] ?? "");
      if (typeof key === "string") {
        blocks.push({ key, withText: match[3] === undefined });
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
export function pinnedCopyMessageBlocks(message: unknown): Array<{ key: string; withText: boolean }> {
  return pinnedCopyBlocks(copyText(message));
}
