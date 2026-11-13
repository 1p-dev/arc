/**
 * What the operator's `pins.list` gives beside the pins, for the chat settings
 * modal's Pinned items tab (ui/src/components/chat-settings/pinned/): the
 * limits an add is judged against, whether files and texts can reach the
 * session at all, and the folder a pinned file's path is relative to, as a
 * registered workspace and a path inside it, so the tab can offer the files
 * there through the workspace's own file methods.
 *
 * Only the gateway's answer carries this. The `pins` tool and `listPins` are
 * unchanged: an agent already knows its own workspace, and is told a limit
 * when an add passes it.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { MAX_PINS } from "../../sessions/pinned-files.js";
import { resolvePinnedFilesRoot } from "../../sessions/pinned-files-root.js";
import { pinnedFilesRootRefusal } from "../../sessions/session-hand-over.js";
import { MAX_PIN_TEXT_BYTES, PINS_REFUSE_BYTES, PINS_WARNING_BYTES } from "../../sessions/session-pins.js";
import { resolveWorkspaceFolder } from "../session-project-workspace.js";
import { deliveryRefusal } from "./pins-files.js";

export type PinsOperatorView = {
  /**
   * Files, texts and skills together: how many, the size past which an add is refused, and past which it is warned;
   * and the most one text may be, which the tab checks before it sends one.
   */
  limits: { pins: number; bytes: number; warningBytes: number; textBytes: number };
  /** Why no file or text can reach this session (a coding harness, a CLI-backed model), when none can. */
  refused?: string;
  /** Why no file can be pinned here (a sandbox, no workspace), when texts still can. */
  filesRefused?: string;
  /** The folder a file's path is relative to, inside a registered workspace; absent when no workspace is registered there. */
  filesRoot?: { workspaceId: string; path: string };
};

export const PINS_LIMITS: PinsOperatorView["limits"] = {
  pins: MAX_PINS,
  bytes: PINS_REFUSE_BYTES,
  warningBytes: PINS_WARNING_BYTES,
  textBytes: MAX_PIN_TEXT_BYTES,
};

/** The limits, and where files and texts can come from, for the session `entry` is. */
export function pinsOperatorView(cfg: PlayerOneConfig, sessionKey: string, entry: SessionEntry): PinsOperatorView {
  const refused = deliveryRefusal(cfg, sessionKey, entry);
  if (refused) {
    return { limits: PINS_LIMITS, refused };
  }
  const root = resolvePinnedFilesRoot({ cfg, sessionKey, spawnedWorkspaceDir: entry.spawnedWorkspaceDir });
  if (!root.ok) {
    return { limits: PINS_LIMITS, filesRefused: pinnedFilesRootRefusal(root.reason) };
  }
  const filesRoot = resolveWorkspaceFolder(root.root);
  return { limits: PINS_LIMITS, ...(filesRoot ? { filesRoot } : {}) };
}
