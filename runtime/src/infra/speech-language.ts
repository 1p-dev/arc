/**
 * Is this a language code the runtime accepts for what a person speaks? The
 * one rule, for every write path that stores one: the operator card's
 * `language` (the contacts RPC and `operator_notes`), which the voice-note
 * transcriber is then handed as its language hint.
 *
 * STRICT, BY DESIGN, like the time zone beside it (`./iana-time-zone.ts`): an
 * agent sets it, and the transcription provider refuses a code it does not
 * know, so a wrong one would fail every voice note rather than one write.
 * Accepted: a two-letter ISO 639-1 code, in lower case, that the transcriber
 * takes (`SPEECH_LANGUAGE_CODES`). Refused: names (`English`), regional or
 * script tags (`en-GB`, `zh-Hans`), three-letter codes (`eng`), retired codes
 * (`iw`), other casing, surrounding spaces, and the transcriber's codes that
 * are not ISO 639-1. A refusal names the expected form and suggests the
 * nearest valid codes, so a model can correct itself and retry; nothing is
 * stored on one.
 *
 * Pure: `Intl` only, no I/O, so any module may import it.
 */

export const INVALID_LANGUAGE_CODE = "invalid_language";

/** The expected form, as a refusal names it. */
export const SPEECH_LANGUAGE_EXPECTED =
  "a two-letter ISO 639-1 language code in lower case that voice transcription supports, such as en or mt";

/**
 * The languages the voice-note transcriber takes (Groq's Whisper
 * transcription model, which accepts Whisper's own list), as ISO 639-1
 * codes. Whisper also lists `haw` (Hawaiian), `yue` (Cantonese) and `jw` (its
 * spelling of Javanese); none of them is ISO 639-1, so they are not here.
 */
export const SPEECH_LANGUAGE_CODES: readonly string[] = [
  "en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms",
  "cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn",
  "et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be",
  "tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt ln ha ba",
  "su",
].flatMap((row) => row.split(" "));

const ACCEPTED: ReadonlySet<string> = new Set(SPEECH_LANGUAGE_CODES);
const MAX_SUGGESTIONS = 5;
const MAX_INPUT_LENGTH = 64;

export type SpeechLanguageCheck =
  | { ok: true; language: string }
  | { ok: false; code: typeof INVALID_LANGUAGE_CODE; message: string; expected: string; suggestions: string[] };

let englishNames: Intl.DisplayNames | undefined;

/** The language's name in English (`mt` -> Maltese), or the code when this runtime has no name for it. */
export function speechLanguageName(code: string): string {
  try {
    englishNames ??= new Intl.DisplayNames(["en"], { type: "language" });
    return englishNames.of(code) ?? code;
  } catch {
    return code;
  }
}

/** Check a language code. */
export function checkSpeechLanguage(value: unknown): SpeechLanguageCheck {
  if (typeof value === "string" && ACCEPTED.has(value)) {
    return { ok: true, language: value };
  }
  const input = typeof value === "string" ? value.slice(0, MAX_INPUT_LENGTH) : "";
  const suggestions = suggestLanguages(input);
  const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
  return {
    ok: false,
    code: INVALID_LANGUAGE_CODE,
    message:
      `${shown} is not a language code this instance accepts. Use ${SPEECH_LANGUAGE_EXPECTED}; ` +
      `language names (English), regional tags (en-GB) and three-letter codes (eng) are refused.` +
      (suggestions.length > 0
        ? ` Nearest valid codes: ${suggestions.join(", ")}.`
        : " Ask the operator which language they speak."),
    expected: SPEECH_LANGUAGE_EXPECTED,
    suggestions,
  };
}

// ---------------------------------------------------------------------------
// Suggestions: best effort, never a decision. The refusal is what matters; the
// suggestions only save a round trip.
// ---------------------------------------------------------------------------

/** Lower case, accents stripped, runs of spaces, `_` and `-` as one space. */
function normalizeName(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[\s_-]+/g, " ")
    .trim();
}

/** The base language a tag names, canonicalised by `Intl` (`en-GB` -> en, `eng` -> en, `iw` -> he). */
function baseLanguageOf(input: string): string | undefined {
  const first = input.trim().split(/[\s_-]/)[0] ?? "";
  if (!/^[A-Za-z]{2,8}$/.test(first)) {
    return undefined;
  }
  try {
    return new Intl.Locale(first).language;
  } catch {
    return undefined;
  }
}

let namesMemo: { code: string; names: string[] }[] | undefined;
/** Each accepted code with its English name and its own name, normalised. */
function namedCodes(): { code: string; names: string[] }[] {
  if (!namesMemo) {
    namesMemo = SPEECH_LANGUAGE_CODES.map((code) => {
      const names = [speechLanguageName(code)];
      try {
        names.push(new Intl.DisplayNames([code], { type: "language" }).of(code) ?? "");
      } catch {
        // No name in its own language here: the English one serves.
      }
      return { code, names: [...new Set(names.map(normalizeName).filter((name) => name.length >= 2))] };
    });
  }
  return namesMemo;
}

function editDistance(left: string, right: string, ceiling: number): number {
  if (Math.abs(left.length - right.length) > ceiling) {
    return ceiling + 1;
  }
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= right.length; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      const cell = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      current.push(cell);
      rowMin = Math.min(rowMin, cell);
    }
    if (rowMin > ceiling) {
      return ceiling + 1;
    }
    previous = current;
  }
  return previous[right.length];
}

/** Codes whose English or own name reads like one of `queries`: `Maltese`, `Malti`, `Englsh`. */
function nameMatches(queries: string[]): string[] {
  const usable = [...new Set(queries.map(normalizeName))].filter((query) => /\p{L}/u.test(query) && query.length >= 3);
  if (usable.length === 0) {
    return [];
  }
  const scored: { code: string; score: number; index: number }[] = [];
  namedCodes().forEach(({ code, names }, index) => {
    let best = Number.POSITIVE_INFINITY;
    for (const query of usable) {
      for (const name of names) {
        if (name === query) {
          best = Math.min(best, 0);
        } else if (name.startsWith(query) || (query.startsWith(name) && name.length >= 4)) {
          best = Math.min(best, 1);
        } else if (query.length >= 4 && name.includes(query)) {
          best = Math.min(best, 2);
        } else if (query.length >= 4) {
          const distance = editDistance(name, query, 2);
          if (distance <= 2) {
            best = Math.min(best, 3 + distance);
          }
        }
      }
    }
    if (Number.isFinite(best)) {
      scored.push({ code, score: best, index });
    }
  });
  return scored.toSorted((a, b) => a.score - b.score || a.index - b.index).map((entry) => entry.code);
}

function suggestLanguages(input: string): string[] {
  const out: string[] = [];
  const add = (code: string | undefined) => {
    if (code && ACCEPTED.has(code) && !out.includes(code)) {
      out.push(code);
    }
  };
  const base = baseLanguageOf(input);
  add(base);
  // A tag for a language the transcriber lists under another code
  // (`nb`, Norwegian Bokmål -> `no`) is matched by its names.
  const queries = [input];
  if (base) {
    let ownName: string | undefined;
    try {
      ownName = new Intl.DisplayNames([base], { type: "language" }).of(base);
    } catch {
      // No name in its own language here.
    }
    // `Intl` answers an unknown code with the code itself, which names nothing.
    queries.push(...[speechLanguageName(base), ownName ?? ""].filter((name) => name && name !== base));
  }
  for (const code of nameMatches(queries)) {
    add(code);
  }
  return out.slice(0, MAX_SUGGESTIONS);
}
