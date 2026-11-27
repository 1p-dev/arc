/**
 * File and text pins, for `pins-service.ts`: whether they can reach a
 * session at all, their sizes as delivery reads them, and their writes to
 * the session's `pins`.
 */
import fs from "node:fs";
import path from "node:path";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveSessionModelRef } from "../../gateway/session-utils.js";
import { isAcpSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolvePinnedFilesRoot } from "../../sessions/pinned-files-root.js";
import { isAbsolutePin, type WorkspacePin, workspaceRelativePin } from "../../sessions/pinned-files.js";
import { pinnedFilesRootRefusal } from "../../sessions/session-hand-over.js";
import {
  isDeliveredPin,
  newPinId,
  type PinTrigger,
  pinSizeLabel,
  readSessionPins,
  type SessionPin,
  withoutPin,
  withPin,
  withPinTriggers,
} from "../../sessions/session-pins.js";
import { isCliProvider } from "../model-selection.js";
import { preparePinnedFiles } from "../pi-embedded-runner/pinned-files-context.js";
import type { PinContext, PinsRefusal } from "./pins-service.js";
import { writeSessionPins } from "./pins-store.js";

export type DeliveredItem = {
  kind: "file" | "text";
  value: string;
  triggers?: PinTrigger[];
  updateTriggers?: boolean;
};
export type PinSize = { id: string; label: string; bytes: number; unreadable?: string };

/**
 * Why a file or a text could never reach this session, or undefined. A
 * coding harness and a CLI-backed model run turns that never pass through
 * what delivers them (arc lane B review, finding 4).
 */
export function deliveryRefusal(cfg: PlayerOneConfig, sessionKey: string, entry: SessionEntry): string | undefined {
  if (isAcpSessionKey(sessionKey) || entry.acp) {
    return "Files and texts cannot be pinned to a coding-harness session: its turns never pass through what delivers them.";
  }
  const { provider } = resolveSessionModelRef(cfg, entry, resolveAgentIdFromSessionKey(sessionKey));
  return provider && isCliProvider(provider, cfg)
    ? `Files and texts cannot be pinned to a session on a CLI-backed model (${provider}): its turns never pass through what delivers them.`
    : undefined;
}

/** Is there anything at `relative` in the workspace `root`, a link included? */
function existsAt(root: string, relative: string): boolean {
  try {
    fs.lstatSync(path.join(root, relative));
    return true;
  } catch {
    return false;
  }
}

/**
 * The files and texts as they are stored: a file named by an absolute path
 * inside the session's workspace in its relative form, which is what skills
 * that write files by full path make a session pin. One outside the workspace
 * is refused, naming it. A session with no workspace to read from is refused
 * only when a path needs one. Inside either of the session's two workspaces,
 * its own or its chat's project's, is inside.
 */
export function placeFilePins(
  ctx: PinContext,
  entry: SessionEntry,
  items: readonly DeliveredItem[],
): { ok: true; items: DeliveredItem[] } | PinsRefusal {
  if (!items.some((item) => item.kind === "file" && isAbsolutePin(item.value))) {
    return { ok: true, items: [...items] };
  }
  const root = resolvePinnedFilesRoot({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    spawnedWorkspaceDir: entry.spawnedWorkspaceDir,
  });
  if (!root.ok) {
    return { ok: false, message: pinnedFilesRootRefusal(root.reason) };
  }
  // Inside either of the session's workspaces, its own or its project's: the first that holds the path.
  const roots = [root.root, ...(root.also ?? [])];
  const judge = (value: string): WorkspacePin => {
    const judged = roots.map((workspace) => workspaceRelativePin(value, workspace));
    const at = judged.findIndex((one) => one.ok);
    const hit = judged[at];
    // A relative pin is read from the first workspace that has the name, so one that an earlier workspace also
    // has would be another file than the one named: refused, not stored as that other file.
    if (hit?.ok && roots.slice(0, at).some((earlier) => existsAt(earlier, hit.pin))) {
      return {
        ok: false,
        refusal:
          "has the same name as a file in the session's other workspace, which a pin by that name would read instead",
      };
    }
    return hit ?? judged.find((one) => !one.ok && !one.outside) ?? judged[0];
  };
  const placed: DeliveredItem[] = [];
  for (const item of items) {
    const file = item.kind === "file" ? judge(item.value) : undefined;
    if (file && !file.ok) {
      return { ok: false, message: `${JSON.stringify(item.value.slice(0, 80))} ${file.refusal}.` };
    }
    const stored: DeliveredItem = file ? { ...item, kind: "file", value: file.pin } : item;
    // One file named both ways is one pin, and weighed once.
    if (!placed.some((held) => held.kind === stored.kind && held.value === stored.value)) {
      placed.push(stored);
    }
  }
  return { ok: true, items: placed };
}

/** Each file's and text's size now, read exactly as delivery reads it, in pinned order. */
export async function deliveredSizes(
  cfg: PlayerOneConfig,
  sessionKey: string,
  entry: SessionEntry,
): Promise<PinSize[]> {
  const delivered = readSessionPins(entry).filter(isDeliveredPin);
  const blocks = (await preparePinnedFiles({ cfg, sessionKey, entry }))?.blocks ?? [];
  return delivered.map((pin, index) => ({
    id: pin.id,
    label: pinSizeLabel(pin),
    bytes: blocks[index]?.bytes ?? 0,
    ...(blocks[index]?.unreadable ? { unreadable: blocks[index]?.unreadable } : {}),
  }));
}

/** Write files and texts, in order, in one write. The count and the size were judged before (`pinsSizeVerdict`). */
export async function writeDeliveredPins(
  ctx: PinContext,
  items: readonly DeliveredItem[],
): Promise<{ ok: true; added: SessionPin[]; existing: SessionPin[]; updated: SessionPin[] } | PinsRefusal> {
  const added: SessionPin[] = [];
  const existing: SessionPin[] = [];
  const updated: SessionPin[] = [];
  const written = await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) => {
      added.length = 0;
      existing.length = 0;
      updated.length = 0;
      let next = pins;
      for (const item of items) {
        const pin: SessionPin = {
          id: newPinId(item.kind),
          kind: item.kind,
          value: item.value,
          ...(item.triggers && item.triggers.length > 0 ? { triggers: item.triggers } : {}),
          by: ctx.pinnedBy,
          at: ctx.now,
        };
        const result = withPin(next, pin, { updateTriggers: item.updateTriggers });
        next = result.pins;
        if (result.updated && result.existing) {
          updated.push(result.existing);
        } else if (result.existing) {
          existing.push(result.existing);
        } else {
          added.push(next[next.length - 1]);
        }
      }
      return added.length === 0 && updated.length === 0 ? null : next;
    },
  });
  return written.ok ? { ok: true, added, existing, updated } : written;
}

/** Replace the triggers on an existing file or text pin by id. */
export async function updateDeliveredPinTriggers(
  ctx: PinContext,
  id: string,
  triggers: readonly PinTrigger[],
): Promise<{ pin: SessionPin; changed: boolean } | undefined | PinsRefusal> {
  let target: SessionPin | undefined;
  let changed = false;
  const written = await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) => {
      const result = withPinTriggers(pins, id, triggers);
      target = result.target;
      changed = result.changed;
      return result.changed ? result.pins : null;
    },
  });
  if (!written.ok) {
    return written;
  }
  return target ? { pin: target, changed } : undefined;
}

/** Take the file or text `id` names out of the session's pins. */
export async function removeDeliveredPin(ctx: PinContext, id: string): Promise<SessionPin | undefined | PinsRefusal> {
  let removed: SessionPin | undefined;
  const written = await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) => {
      const result = withoutPin(pins, id);
      removed = result.removed;
      return removed ? result.pins : null;
    },
  });
  return written.ok ? removed : written;
}
