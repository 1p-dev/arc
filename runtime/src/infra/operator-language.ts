/**
 * The language the operator's voice notes are transcribed in: the one reader.
 *
 * TWO SOURCES, like the time zone (`./operator-time-zone.ts`). The operator
 * card's `language` (#752), which the operator or an agent sets on purpose;
 * else the browser's language, which the UI sends once on connect
 * (`contacts.operator.languageHint.set`) and which is only a HINT: kept here,
 * never written to the card by itself. With neither, the transcriber detects
 * the language, which a short clip often gets wrong (mai, 2026-09-26: a
 * note transcribed as Icelandic while the card had no language).
 *
 * The hint is the browser's primary language subtag (`en-GB` -> `en`), held
 * to the same codes the card accepts (`./speech-language.ts`).
 *
 * LIGHT ON PURPOSE, like the time zone: a process-wide slot backed by one
 * small file under the state directory, which the contacts registration loads
 * at boot (`loadOperatorLanguageHint`), so it survives a restart until the
 * browser next says otherwise. A process that never loaded it reads no hint.
 */

import fs from "node:fs";
import path from "node:path";
import { playerOneStatePath } from "../canon/paths.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readOperatorCardFacts } from "./operator-card-facts.js";
import { checkSpeechLanguage, type SpeechLanguageCheck } from "./speech-language.js";

export type OperatorLanguage = {
  language: string;
  /** `card`: set on the operator card. `hint`: the browser's language, not confirmed. */
  source: "card" | "hint";
};

type OperatorLanguageState = { hint?: string };

const state = resolveGlobalSingleton<OperatorLanguageState>(Symbol.for("player-one.operatorLanguage"), () => ({}));

/** The file the hint survives a restart in, under the state directory. */
export const OPERATOR_LANGUAGE_HINT_FILENAME = "operator-language-hint.json";

function hintPath(): string {
  return playerOneStatePath(OPERATOR_LANGUAGE_HINT_FILENAME);
}

/**
 * A browser language tag as a card code: the primary subtag, lower case
 * (`en-GB` -> `en`, `mt` -> `mt`), then held to the card's codes. Anything
 * else is refused, so a hint can never name a language the card could not.
 */
export function checkBrowserLanguage(value: unknown): SpeechLanguageCheck {
  const primary = typeof value === "string" ? value.trim().split(/[-_]/u)[0]?.toLowerCase() : value;
  return checkSpeechLanguage(primary);
}

/** Load the remembered hint from disk. The gateway calls this once at boot. */
export function loadOperatorLanguageHint(): string | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(hintPath(), "utf8")) as { language?: unknown };
    const check = checkSpeechLanguage(parsed?.language);
    state.hint = check.ok ? check.language : undefined;
  } catch {
    // No file yet, or one this runtime cannot read: no hint.
    state.hint = undefined;
  }
  return state.hint;
}

/** The browser's language as last reported, or undefined. */
export function readOperatorLanguageHint(): string | undefined {
  return state.hint;
}

/**
 * Remember the browser's language. Strict (a refusal stores nothing); written
 * to disk only when it changed, so a UI reconnecting costs no writes.
 */
export function setOperatorLanguageHint(value: unknown): SpeechLanguageCheck {
  const check = checkBrowserLanguage(value);
  if (!check.ok || state.hint === check.language) {
    return check;
  }
  state.hint = check.language;
  try {
    const target = hintPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(
      temporary,
      `${JSON.stringify({ language: check.language, updatedAt: new Date().toISOString() })}\n`,
    );
    fs.renameSync(temporary, target);
  } catch {
    // Kept in memory for this process; the browser sends it again on its next connect.
  }
  return check;
}

/** The operator's language: the card's, else the browser's hint, else none. */
export function resolveOperatorLanguage(): OperatorLanguage | undefined {
  const card = readOperatorCardFacts()?.language;
  if (card) {
    return { language: card, source: "card" };
  }
  const hint = readOperatorLanguageHint();
  return hint ? { language: hint, source: "hint" } : undefined;
}

/** Tests only: forget the hint held in memory. */
export function resetOperatorLanguageForTests(): void {
  state.hint = undefined;
}

/** Tests only: hold a hint in memory, as a browser's connect would, without the file. */
export function setOperatorLanguageHintForTests(value: unknown): SpeechLanguageCheck {
  const check = checkBrowserLanguage(value);
  if (check.ok) {
    state.hint = check.language;
  }
  return check;
}
