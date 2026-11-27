/**
 * What a creating agent hands the session it starts, beside its label, title,
 * description, model and first message (arc, "Creating a session hands it its
 * skill, directive and description in one act"): files and texts pinned to
 * it, skills kept for its life, and tools loaded for it. `teammate` start
 * takes them, validates them here before anything is created, and pins them
 * once the new session's row and project exist (`agents/session-hand-over-apply.ts`),
 * so a file that cannot be read or a tool that cannot be loaded fails the
 * start visibly and the half-made session is unwound. `sessions_spawn` takes
 * none: its agent-chat path is deprecated for `teammate` start.
 *
 * Everything goes through the `pins` paths (`agents/pins/pins-apply.ts`):
 * files and texts into the session's `pins`, skills into `loadedSkills` as
 * `skills_load({ persistent: true })` puts them, tools into `loadedTools` as
 * `tools_load` does, each recorded as pinned by the creating session.
 */
import type { PlayerOneConfig } from "../config/config.js";
import { type PinnedFileFailure, loadPinnedFiles } from "./pinned-file-read.js";
import { type PinnedFilesRoot, resolvePinnedFilesRoot } from "./pinned-files-root.js";
import { MAX_PIN_BYTES, MAX_PINS, readPinnedFiles } from "./pinned-files.js";
import { PIN_TRIGGERS, type PinTrigger, readTextPin } from "./session-pins.js";
import { readStartSkills } from "./start-skills.js";

export type SessionHandOverTriggers = Partial<Record<PinTrigger, string[]>>;

export type SessionHandOver = {
  pinnedFiles?: string[];
  pinnedText?: string[];
  skills?: string[];
  tools?: string[];
  pinTriggers?: SessionHandOverTriggers;
};

export type SessionHandOverRead = { ok: true; value: SessionHandOver } | { ok: false; message: string };

function readPinnedText(raw: unknown): { ok: true; value?: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "pinnedText must be an array of texts" };
  }
  const texts: string[] = [];
  for (const item of raw) {
    const read = readTextPin(item);
    if (!read.ok) {
      return { ok: false, message: `pinnedText: ${read.message}` };
    }
    texts.push(read.value);
  }
  return texts.length > 0 ? { ok: true, value: texts } : { ok: true };
}

function readStartTools(raw: unknown): { ok: true; value?: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (!Array.isArray(raw) || raw.some((name) => typeof name !== "string" || !name.trim())) {
    return { ok: false, message: "tools must be an array of tool names or toolset ids" };
  }
  const names = [...new Set(raw.map((name: string) => name.trim()))];
  return names.length > 0 ? { ok: true, value: names } : { ok: true };
}

function matchesHandOverPin(
  target: string,
  pins: { pinnedFiles?: string[]; pinnedText?: string[]; skills?: string[] },
): boolean {
  if (target.startsWith("file:")) {
    return Boolean(pins.pinnedFiles?.includes(target.slice("file:".length)));
  }
  if (target.startsWith("text:")) {
    return Boolean(pins.pinnedText?.includes(target.slice("text:".length)));
  }
  if (target.startsWith("skill:")) {
    return Boolean(pins.skills?.includes(target.slice("skill:".length)));
  }
  return Boolean(
    pins.pinnedFiles?.includes(target) || pins.pinnedText?.includes(target) || pins.skills?.includes(target),
  );
}

function readHandOverPinTriggers(
  raw: unknown,
  pins: { pinnedFiles?: string[]; pinnedText?: string[]; skills?: string[] },
): { ok: true; value?: SessionHandOverTriggers } | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      message: `pinTriggers must be an object mapping trigger names (${PIN_TRIGGERS.join(", ")}) to arrays of pinned items`,
    };
  }
  const result: SessionHandOverTriggers = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!PIN_TRIGGERS.includes(key as PinTrigger)) {
      return {
        ok: false,
        message: `pinTriggers: unknown trigger ${JSON.stringify(key)}; supported triggers: ${PIN_TRIGGERS.join(", ")}`,
      };
    }
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
      return { ok: false, message: `pinTriggers.${key} must be an array of pinned files, texts or skills` };
    }
    const items: string[] = [];
    for (const rawItem of value as string[]) {
      const normalized = rawItem.startsWith("text:") ? rawItem : rawItem.trim();
      const target = matchesHandOverPin(rawItem, pins) ? rawItem : normalized;
      if (!matchesHandOverPin(target, pins)) {
        return {
          ok: false,
          message: `pinTriggers.${key}: ${JSON.stringify(rawItem.slice(0, 80))} must match one of pinnedFiles, pinnedText or skills (tools cannot carry triggers)`,
        };
      }
      if (!items.includes(target)) {
        items.push(target);
      }
    }
    if (items.length > 0) {
      result[key as PinTrigger] = items;
    }
  }
  return Object.keys(result).length > 0 ? { ok: true, value: result } : { ok: true };
}

/** Validate a creating tool's hand-over at the boundary. All absent is an empty hand-over. */
export function readSessionHandOver(raw: {
  pinnedFiles?: unknown;
  pinnedText?: unknown;
  skills?: unknown;
  tools?: unknown;
  pinTriggers?: unknown;
}): SessionHandOverRead {
  const pins = readPinnedFiles(raw.pinnedFiles);
  if (!pins.ok) {
    return pins;
  }
  const texts = readPinnedText(raw.pinnedText);
  if (!texts.ok) {
    return texts;
  }
  const skills = readStartSkills(raw.skills, "skills");
  if (!skills.ok) {
    return skills;
  }
  // Files, texts and skills count towards the limit; tools never (operator, 2026-11-10).
  if ((pins.value?.length ?? 0) + (texts.value?.length ?? 0) + (skills.value?.length ?? 0) > MAX_PINS) {
    return { ok: false, message: `pinnedFiles, pinnedText and skills may name at most ${MAX_PINS} pins together` };
  }
  const tools = readStartTools(raw.tools);
  if (!tools.ok) {
    return tools;
  }
  const pinTriggers = readHandOverPinTriggers(raw.pinTriggers, {
    pinnedFiles: pins.value,
    pinnedText: texts.value,
    skills: skills.value,
  });
  if (!pinTriggers.ok) {
    return pinTriggers;
  }
  return {
    ok: true,
    value: {
      ...(pins.value ? { pinnedFiles: pins.value } : {}),
      ...(texts.value ? { pinnedText: texts.value } : {}),
      ...(skills.value ? { skills: skills.value } : {}),
      ...(tools.value ? { tools: tools.value } : {}),
      ...(pinTriggers.value ? { pinTriggers: pinTriggers.value } : {}),
    },
  };
}

/** True when there is nothing to hand over, so a start without these parameters does exactly what it did before. */
export function isEmptyHandOver(handOver: SessionHandOver): boolean {
  return !handOver.pinnedFiles && !handOver.pinnedText && !handOver.skills && !handOver.tools && !handOver.pinTriggers;
}

/** What a start that refused its hand-over left undone. */
export const HAND_OVER_LEFT_UNDONE = "No session was created.";

const FAILURE_WORDS: Record<PinnedFileFailure, string> = {
  missing: "is not in the session's workspace or its project's workspace",
  refused:
    "cannot be pinned: it must be a regular file inside the session's workspace or its project's workspace, not a link, and not a protected file",
  changing: "changed while it was being read: try again when nothing is writing it",
  "too-large": `is larger than ${MAX_PIN_BYTES} bytes, more than a pin can hold`,
  "not-text": "is not UTF-8 text",
};

/** Why no file can be pinned to a session whose pinned-files root does not resolve: the add's refusal, and what the operator's surface says before one. */
export function pinnedFilesRootRefusal(reason: Extract<PinnedFilesRoot, { ok: false }>["reason"]): string {
  return reason === "sandboxed"
    ? "Files cannot be pinned to a session that runs in a sandbox."
    : "Files cannot be pinned: the session has no workspace to read them from.";
}

/**
 * Every file must be readable from the session's workspace now, and each
 * one's size is returned for the add's size check. Called once the session's
 * row exists and its project is set, with the same inputs every later
 * delivery uses (`pinned-files-root.ts`), so a file that passes here is read
 * from the same folder later.
 */
export async function checkPinnedFiles(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  pins: readonly string[];
  /** The entry's `spawnedWorkspaceDir`, as delivery passes it. */
  spawnedWorkspaceDir?: string;
}): Promise<{ ok: true; bytes: Map<string, number> } | { ok: false; message: string }> {
  const root = resolvePinnedFilesRoot({
    cfg: params.cfg,
    sessionKey: params.sessionKey,
    spawnedWorkspaceDir: params.spawnedWorkspaceDir,
  });
  if (!root.ok) {
    return { ok: false, message: pinnedFilesRootRefusal(root.reason) };
  }
  const reads = await loadPinnedFiles({ root: root.root, also: root.also, pins: params.pins });
  const failed = reads.flatMap((read) =>
    read.ok ? [] : [`${JSON.stringify(read.pin)} ${FAILURE_WORDS[read.failure]}`],
  );
  if (failed.length > 0) {
    return { ok: false, message: `${failed.join("; ")}.` };
  }
  return { ok: true, bytes: new Map(reads.flatMap((read) => (read.ok ? [[read.pin, read.bytes] as const] : []))) };
}
