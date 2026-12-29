import type { ActiveContactMode, ContactNotificationMode } from "@/gateway/notificationsApi";

/**
 * The Inbox top bar's mode switch: the operator's day mode, Away (when an Away mode exists), and Sleep.
 * No mode name is fixed here: a customer's modes are their own.
 *
 * - The day segment is the active mode when it is neither Away nor Sleep; while Away or Sleep is on, the mode
 *   it was switched from (`previousModeId`, provided it is not Away or Sleep), else the last day mode this
 *   browser saw, else the built-in Current.
 * - The Away segment is present when the install has a mode named "Away" (case-insensitive) or the built-in
 *   `away` mode; a customer's own mode named "Away" is used as it is. Installs without one show two buttons.
 * - The Sleep segment is the built-in Sleep.
 * - The day segment is labelled with its mode's real name, so on an install whose day mode is "Desk" it reads
 *   "Desk | Away | Sleep".
 */
export const AWAY_MODE_ID = "away";
export const SLEEP_MODE_ID = "sleep";
export const FALLBACK_DAY_MODE_ID = "current";
/** The last day mode (neither Away nor Sleep) this browser saw active, kept when the runtime gives no `previousModeId`. */
export const LAST_DAY_MODE_KEY = "player-one:inbox-last-day-mode";

export type ModeSegment = { modeId: string; label: string };
export type ModeSwitchSelection = "day" | "away" | "sleep";

export type ModeSwitchModel = {
  day: ModeSegment;
  /** Present when an Away mode exists on this install; null otherwise (two-button switch). */
  away?: ModeSegment | null;
  sleep: ModeSegment;
  /** Which segment is on: "day", "away" or "sleep". */
  selected: ModeSwitchSelection;
  /** Every other mode, for the panel's menu. */
  others: ModeSegment[];
};

function nameOf(modes: readonly ContactNotificationMode[], id: string, fallback: string): string {
  return modes.find((m) => m.id === id)?.name ?? fallback;
}

/**
 * Locate the install's Away mode, if any: a mode named "Away" (any case, never Sleep) first so a customer's own
 * Away mode is used as it is, else the built-in `away` mode (preserving any rename).
 */
export function findAwayMode(modes: readonly ContactNotificationMode[]): ContactNotificationMode | null {
  return (
    modes.find((m) => m.id !== SLEEP_MODE_ID && m.name.trim().toLowerCase() === "away") ??
    modes.find((m) => m.id === AWAY_MODE_ID) ??
    null
  );
}

function isNonDayModeId(modeId: string | null | undefined, awayId: string | null): boolean {
  if (!modeId) return true;
  if (modeId === SLEEP_MODE_ID || modeId === AWAY_MODE_ID) return true;
  return awayId !== null && modeId === awayId;
}

export function modeSwitchModel(params: {
  active: ActiveContactMode | null;
  modes: readonly ContactNotificationMode[];
  /** The last day mode remembered by this browser, if any. */
  rememberedDayModeId?: string | null;
}): ModeSwitchModel {
  const { active, modes } = params;
  const activeId = active?.modeId ?? null;
  const awayMode = findAwayMode(modes);
  const awayId = awayMode?.id ?? null;
  const away: ModeSegment | null = awayMode ? { modeId: awayMode.id, label: awayMode.name } : null;
  const sleepOn = activeId === SLEEP_MODE_ID;
  const awayOn = awayId !== null && activeId === awayId;
  const nonDayOn = sleepOn || awayOn;

  let dayId: string;
  let dayLabel: string;
  if (active && !nonDayOn) {
    // Whatever is on and isn't Away or Sleep is the day segment, named as it is: the switch never misreports.
    dayId = activeId ?? FALLBACK_DAY_MODE_ID;
    dayLabel = active.modeName || nameOf(modes, dayId, "Current");
  } else {
    const previous =
      nonDayOn && active?.previousModeId && !isNonDayModeId(active.previousModeId, awayId)
        ? active.previousModeId
        : null;
    const remembered =
      params.rememberedDayModeId &&
      !isNonDayModeId(params.rememberedDayModeId, awayId) &&
      modes.some((m) => m.id === params.rememberedDayModeId)
        ? params.rememberedDayModeId
        : null;
    dayId = previous ?? remembered ?? FALLBACK_DAY_MODE_ID;
    dayLabel = nameOf(modes, dayId, "Current");
  }
  const sleep = { modeId: SLEEP_MODE_ID, label: nameOf(modes, SLEEP_MODE_ID, "Sleep") };
  const others = modes
    .filter((m) => m.id !== dayId && m.id !== awayId && m.id !== SLEEP_MODE_ID)
    .map((m) => ({ modeId: m.id, label: m.name }));
  const selected: ModeSwitchSelection = sleepOn ? "sleep" : awayOn ? "away" : "day";
  return { day: { modeId: dayId, label: dayLabel }, away, sleep, selected, others };
}

export function readRememberedDayMode(): string | null {
  try {
    return globalThis.localStorage?.getItem(LAST_DAY_MODE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function rememberDayMode(
  modeId: string | null | undefined,
  modes?: readonly ContactNotificationMode[],
): void {
  const awayId = modes ? (findAwayMode(modes)?.id ?? null) : null;
  if (isNonDayModeId(modeId, awayId)) return;
  try {
    globalThis.localStorage?.setItem(LAST_DAY_MODE_KEY, modeId!);
  } catch {
    /* private mode: the runtime's previousModeId still covers the usual case */
  }
}
