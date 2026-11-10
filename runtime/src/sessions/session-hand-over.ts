/**
 * What a creating agent hands the session it starts, beside its label, title,
 * description, model and first message (arc, "Creating a session hands it its
 * skill, directive and description in one act"): the files pinned to it, and
 * skills kept for its life. `teammate` start takes them, validates them here
 * before anything is created, and checks the files here once the new
 * session's row and project exist, so a missing or refused file fails the
 * start visibly and the half-made session is unwound. `sessions_spawn` takes
 * neither: its agent-chat path is deprecated for `teammate` start.
 *
 * Skills land in `loadedSkills` exactly as `skills_load({ persistent: true })`
 * would put them (`start-skills.ts`), so they stay through compaction. Pins land
 * in `pinnedFiles` (`pinned-files.ts`).
 */
import type { PlayerOneConfig } from "../config/config.js";
import { type PinnedFileFailure, loadPinnedFiles } from "./pinned-file-read.js";
import { resolvePinnedFilesRoot } from "./pinned-files-root.js";
import { MAX_PINNED_TOTAL_BYTES, readPinnedFiles } from "./pinned-files.js";
import { readStartSkills } from "./start-skills.js";

export type SessionHandOver = { pinnedFiles?: string[]; skills?: string[] };

export type SessionHandOverRead = { ok: true; value: SessionHandOver } | { ok: false; message: string };

/** Validate a creating tool's `pinnedFiles` and `skills` at the boundary. Both absent is an empty hand-over. */
export function readSessionHandOver(raw: { pinnedFiles?: unknown; skills?: unknown }): SessionHandOverRead {
  const pins = readPinnedFiles(raw.pinnedFiles);
  if (!pins.ok) {
    return pins;
  }
  const skills = readStartSkills(raw.skills, "skills");
  if (!skills.ok) {
    return skills;
  }
  return {
    ok: true,
    value: {
      ...(pins.value ? { pinnedFiles: pins.value } : {}),
      ...(skills.value ? { skills: skills.value } : {}),
    },
  };
}

/** True when there is nothing to hand over, so a start without these parameters does exactly what it did before. */
export function isEmptyHandOver(handOver: SessionHandOver): boolean {
  return !handOver.pinnedFiles && !handOver.skills;
}

const FAILURE_WORDS: Record<PinnedFileFailure, string> = {
  missing: "is not in the session's workspace",
  refused:
    "cannot be pinned: it must be a regular file inside the session's workspace, not a link, and not a protected file",
  "too-large": "is too large to pin",
  "over-total": `would take the pinned files past ${MAX_PINNED_TOTAL_BYTES} bytes together`,
  "not-text": "is not UTF-8 text",
};

/**
 * Every pin must be readable from the new session's workspace now. Called once
 * the session's row exists and its project is set, with the same inputs every
 * later delivery uses (`pinned-files-root.ts`), so a pin that passes here is
 * read from the same folder later.
 */
export async function checkPinnedFilesAtCreation(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  pins: readonly string[];
}): Promise<{ ok: true } | { ok: false; message: string }> {
  // A `teammate` start records no inherited workspace, so neither does this:
  // delivery reads the entry's (absent) `spawnedWorkspaceDir` and lands here too.
  const root = resolvePinnedFilesRoot({ cfg: params.cfg, sessionKey: params.sessionKey });
  if (!root.ok) {
    return {
      ok: false,
      message:
        root.reason === "sandboxed"
          ? "pinnedFiles cannot be used for a session that runs in a sandbox."
          : "pinnedFiles cannot be used: the new session has no workspace to read them from.",
    };
  }
  const reads = await loadPinnedFiles({ root: root.root, pins: params.pins });
  const failed = reads.flatMap((read) =>
    read.ok ? [] : [`pinnedFiles: ${JSON.stringify(read.pin)} ${FAILURE_WORDS[read.failure]}`],
  );
  return failed.length === 0 ? { ok: true } : { ok: false, message: `${failed.join("; ")}. No session was created.` };
}
