/**
 * The operator's time zone, as every agent is told it: the one reader.
 *
 * TWO SOURCES, NEVER THE SERVER'S (operator, 2026-09-23). The operator card's
 * `timezone` (`flowdown/runtime/operator-card.ts`), which the operator or an
 * agent sets on purpose; else the browser's zone, which the UI sends once on
 * connect (`contacts.operator.timezoneHint.set`) and which is only a HINT:
 * kept here, never written to the card by itself, and marked as a hint
 * wherever it is shown. With neither, there is no operator zone at all: the
 * host's zone is where the machine happens to run (usually a cloud region),
 * not where the person is, so it is never offered in their place.
 *
 * LIGHT ON PURPOSE. The per-turn time line is built on every turn by modules
 * far from the contacts store, so this module imports no store: the card's
 * reader is registered by the contacts registration at boot
 * (`registerOperatorCardTimeZoneReader`), and the hint is held here, in a
 * process-wide slot (the plugin loader evaluates modules twice) backed by one
 * small file under the state directory, so it survives a restart until the
 * browser next says otherwise.
 */

import fs from "node:fs";
import path from "node:path";
import { easyStatePath } from "../canon/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { checkIanaTimeZone, type TimeZoneCheck } from "./iana-time-zone.js";

export type OperatorTimeZone = {
  timeZone: string;
  /** `card`: set on the operator card. `hint`: the browser's zone, not confirmed. */
  source: "card" | "hint";
};

type OperatorTimeZoneState = {
  cardReader?: () => string | undefined;
  /** undefined until the file has been read once; null when there is no hint. */
  hint?: string | null;
};

const state = resolveGlobalSingleton<OperatorTimeZoneState>(Symbol.for("easy.operatorTimeZone"), () => ({}));

/** The file the hint survives a restart in, under the state directory. */
export const OPERATOR_TIME_ZONE_HINT_FILENAME = "operator-timezone-hint.json";

function hintPath(): string {
  return easyStatePath(OPERATOR_TIME_ZONE_HINT_FILENAME);
}

/**
 * How the card's zone is read. Registered once at boot by the contacts
 * registration; a later registration replaces the earlier one (idempotent
 * across the loader's passes).
 */
export function registerOperatorCardTimeZoneReader(reader: () => string | undefined): void {
  state.cardReader = reader;
}

function readCardTimeZone(): string | undefined {
  try {
    const value = state.cardReader?.();
    return typeof value === "string" && value ? value : undefined;
  } catch {
    // Fail open to the hint: a store that cannot be read this turn must not
    // take the turn down with it.
    return undefined;
  }
}

/** The browser's zone as last reported, or undefined. */
export function readOperatorTimeZoneHint(): string | undefined {
  if (state.hint === undefined) {
    state.hint = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(hintPath(), "utf8")) as { timeZone?: unknown };
      const check = checkIanaTimeZone(parsed?.timeZone);
      if (check.ok) {
        state.hint = check.timeZone;
      }
    } catch {
      // No file yet, or one this runtime cannot read: no hint.
    }
  }
  return state.hint ?? undefined;
}

/**
 * Remember the browser's zone. Strict like every other write (a refusal
 * stores nothing); written to disk only when it changed, so a UI reconnecting
 * every few seconds costs no writes.
 */
export function setOperatorTimeZoneHint(value: unknown): TimeZoneCheck {
  const check = checkIanaTimeZone(value);
  if (!check.ok) {
    return check;
  }
  if (readOperatorTimeZoneHint() === check.timeZone) {
    return check;
  }
  state.hint = check.timeZone;
  try {
    const target = hintPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(
      temporary,
      `${JSON.stringify({ timeZone: check.timeZone, updatedAt: new Date().toISOString() })}\n`,
    );
    fs.renameSync(temporary, target);
  } catch {
    // Kept in memory for this process; the browser sends it again on its next
    // connect.
  }
  return check;
}

/** The operator's zone: the card's, else the browser's hint, else none. */
export function resolveOperatorTimeZone(): OperatorTimeZone | undefined {
  const card = readCardTimeZone();
  if (card) {
    return { timeZone: card, source: "card" };
  }
  const hint = readOperatorTimeZoneHint();
  return hint ? { timeZone: hint, source: "hint" } : undefined;
}

/** Tests only: forget the registered reader and the cached hint. */
export function resetOperatorTimeZoneForTests(): void {
  state.cardReader = undefined;
  state.hint = undefined;
}
