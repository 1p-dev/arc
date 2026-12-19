import type { ActiveContactMode, ContactNotificationMode } from "@/gateway/notificationsApi";

/**
 * The Inbox top bar's two-way mode switch: the operator's day mode, and Sleep. No mode name is fixed here: a
 * customer's modes are their own.
 *
 * - The day segment is the active mode when it is not Sleep; while Sleep is on, the mode Sleep was switched from
 *   (`previousModeId`), else the last non-Sleep mode this browser saw, else the built-in Current.
 * - The Sleep segment is the built-in Sleep.
 * - The day segment is labelled with its mode's real name, so on an install whose day mode is "Desk" it reads
 *   "Desk | Sleep".
 */
export const SLEEP_MODE_ID = "sleep";
export const FALLBACK_DAY_MODE_ID = "current";
/** The last non-Sleep mode this browser saw active, kept only when the runtime gives no `previousModeId`. */
export const LAST_DAY_MODE_KEY = "player-one:inbox-last-day-mode";

export type ModeSegment = { modeId: string; label: string };

export type ModeSwitchModel = {
  day: ModeSegment;
  sleep: ModeSegment;
  /** Which segment is on: "day" or "sleep". */
  selected: "day" | "sleep";
  /** Every other mode, for the panel's menu. */
  others: ModeSegment[];
};

function nameOf(modes: readonly ContactNotificationMode[], id: string, fallback: string): string {
  return modes.find((m) => m.id === id)?.name ?? fallback;
}

export function modeSwitchModel(params: {
  active: ActiveContactMode | null;
  modes: readonly ContactNotificationMode[];
  /** The last non-Sleep mode remembered by this browser, if any. */
  rememberedDayModeId?: string | null;
}): ModeSwitchModel {
  const { active, modes } = params;
  const activeId = active?.modeId ?? null;
  const sleepOn = activeId === SLEEP_MODE_ID;
  let dayId: string;
  let dayLabel: string;
  if (active && !sleepOn) {
    // Whatever is on and isn't Sleep is the day segment, named as it is: the switch never misreports.
    dayId = activeId ?? FALLBACK_DAY_MODE_ID;
    dayLabel = active.modeName || nameOf(modes, dayId, "Current");
  } else {
    const previous = sleepOn && active?.previousModeId && active.previousModeId !== SLEEP_MODE_ID ? active.previousModeId : null;
    const remembered =
      params.rememberedDayModeId && params.rememberedDayModeId !== SLEEP_MODE_ID && modes.some((m) => m.id === params.rememberedDayModeId)
        ? params.rememberedDayModeId
        : null;
    dayId = previous ?? remembered ?? FALLBACK_DAY_MODE_ID;
    dayLabel = nameOf(modes, dayId, "Current");
  }
  const sleep = { modeId: SLEEP_MODE_ID, label: nameOf(modes, SLEEP_MODE_ID, "Sleep") };
  const others = modes
    .filter((m) => m.id !== dayId && m.id !== SLEEP_MODE_ID)
    .map((m) => ({ modeId: m.id, label: m.name }));
  return { day: { modeId: dayId, label: dayLabel }, sleep, selected: sleepOn ? "sleep" : "day", others };
}

export function readRememberedDayMode(): string | null {
  try {
    return globalThis.localStorage?.getItem(LAST_DAY_MODE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function rememberDayMode(modeId: string | null | undefined): void {
  if (!modeId || modeId === SLEEP_MODE_ID) return;
  try {
    globalThis.localStorage?.setItem(LAST_DAY_MODE_KEY, modeId);
  } catch {
    /* private mode: the runtime's previousModeId still covers the usual case */
  }
}
