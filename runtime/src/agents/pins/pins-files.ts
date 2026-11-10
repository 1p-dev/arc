/**
 * File and text pins, for `pins-service.ts`: whether they can reach a
 * session at all, their sizes as delivery reads them, and their writes to
 * the session's `pins`.
 */
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveSessionModelRef } from "../../gateway/session-utils.js";
import { isAcpSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { MAX_PINS } from "../../sessions/pinned-files.js";
import {
  isDeliveredPin,
  newPinId,
  pinSizeLabel,
  readSessionPins,
  type SessionPin,
  withoutPin,
  withPin,
} from "../../sessions/session-pins.js";
import { isCliProvider } from "../model-selection.js";
import { preparePinnedFiles } from "../pi-embedded-runner/pinned-files-context.js";
import type { PinContext, PinsRefusal } from "./pins-service.js";
import { writeSessionPins } from "./pins-store.js";

export type DeliveredItem = { kind: "file" | "text"; value: string; title?: string };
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

/** Whether `item` is already pinned, as `withPin` judges a repeat. */
export function isPinnedAlready(pins: readonly SessionPin[], item: DeliveredItem): boolean {
  return pins.some(
    (pin) =>
      pin.kind === item.kind &&
      pin.value === item.value &&
      (item.kind !== "text" || (pin.title ?? "") === (item.title ?? "")),
  );
}

/** Write files and texts, in order, in one write, holding files and texts together to `MAX_PINS`. */
export async function writeDeliveredPins(
  ctx: PinContext,
  items: readonly DeliveredItem[],
): Promise<{ ok: true; added: SessionPin[]; existing: SessionPin[] } | PinsRefusal> {
  const added: SessionPin[] = [];
  const existing: SessionPin[] = [];
  let overCount = false;
  const written = await writeSessionPins({
    cfg: ctx.cfg,
    sessionKey: ctx.sessionKey,
    change: (pins) => {
      added.length = 0;
      existing.length = 0;
      let next = pins;
      for (const item of items) {
        const pin: SessionPin = {
          id: newPinId(item.kind),
          kind: item.kind,
          value: item.value,
          ...(item.title ? { title: item.title } : {}),
          by: ctx.pinnedBy,
          at: ctx.now,
        };
        const result = withPin(next, pin);
        next = result.pins;
        (result.existing ? existing : added).push(result.existing ?? pin);
      }
      overCount = next.filter(isDeliveredPin).length > MAX_PINS;
      return overCount || added.length === 0 ? null : next;
    },
  });
  if (!written.ok) {
    return written;
  }
  if (overCount) {
    return {
      ok: false,
      message: `A session holds at most ${MAX_PINS} pinned files and texts together. Remove one first (pins action=remove with its id from action=list).`,
    };
  }
  return { ok: true, added, existing };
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
