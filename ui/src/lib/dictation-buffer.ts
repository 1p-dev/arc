/**
 * Pure, edit-safe text buffer for live composer dictation.
 *
 * Invariant (D-1206, Frank 6 Dec 2026):
 *   Interim (auto-correcting) text NEVER overwrites anything the operator typed,
 *   edited, or pasted. If the user edits before the active dictation anchor, the
 *   anchor shifts with their edit and their cursor stays put. If the user edits
 *   or pastes inside the active interim span, the span is detached as user-owned
 *   text and subsequent dictation appends cleanly after their edit.
 */

export interface TextSelection {
  start: number;
  end: number;
}

export interface SettledFinalSegment {
  /** Start index in `lastWrittenText` (including any auto-inserted leading space). */
  start: number;
  /** End index in `lastWrittenText`. */
  end: number;
  /** Trimmed final text of this segment. */
  text: string;
}

export interface DictationBufferState {
  /** Character index where the current interim span begins (or where the next utterance inserts). */
  anchorStart: number;
  /** Length of the currently active interim span in `lastWrittenText` (0 when settled). */
  interimLength: number;
  /** Exact full text last produced by this buffer. */
  lastWrittenText: string;
  /** Span inserted during this dictation take (used by Cancel when user made no edits). */
  takeStart: number;
  takeLength: number;
  /** True once the user typed, deleted, or pasted during this dictation take. */
  userEditedDuringTake: boolean;
  /** Contiguous segment finals since the last utterance replacement or user edit. */
  recentFinals: SettledFinalSegment[];
  /** Normalized words of the most recent cumulative utterance final (drops same-ms trailing duplicates). */
  lastUtteranceFinalNorm: string;
}

export interface DictationBufferResult {
  state: DictationBufferState;
  text: string;
  selection: TextSelection;
  /** Highlight range for the active interim draft, or null when settled. */
  interimRange: { start: number; end: number } | null;
  /** True if the user edited the input since the previous buffer write. */
  detectedUserEdit: boolean;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function needsLeadingSpace(prefix: string): boolean {
  if (prefix.length === 0) return false;
  return !/\s$/.test(prefix);
}

/**
 * Compute minimal single-edit span `[oldStart, oldEnd)` -> `[newStart, newEnd)`
 * between `prev` and `next` via common prefix / common suffix matching.
 */
function diffSingleEdit(prev: string, next: string): {
  oldStart: number;
  oldEnd: number;
  newEnd: number;
  delta: number;
} {
  let prefix = 0;
  const maxPrefix = Math.min(prev.length, next.length);
  while (prefix < maxPrefix && prev.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = Math.min(prev.length - prefix, next.length - prefix);
  while (
    suffix < maxSuffix &&
    prev.charCodeAt(prev.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) {
    suffix++;
  }
  return {
    oldStart: prefix,
    oldEnd: prev.length - suffix,
    newEnd: next.length - suffix,
    delta: next.length - prev.length,
  };
}

function normalizeWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strip non-speech audio-event tags emitted by Whisper, Grok, OpenAI, and ElevenLabs
 * (`[Music]`, `[Noise]`, `[BLANK_AUDIO]`, `(sighs)`, `♪ ... ♪`, `*music*`) and check
 * whether a transcript has enough real speech to auto-send in hands-free mode.
 */
const BRACKETED_NON_SPEECH_RE = /(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪[^♪]*♪|♪+)/gu;

const NON_SPEECH_PHRASES = new Set([
  "sound",
  "music",
  "sound music",
  "background music",
  "background noise",
  "noise",
  "silence",
  "applause",
  "laughter",
  "cough",
  "coughing",
  "sigh",
  "sighing",
  "breathing",
  "static",
  "blank audio",
  "inaudible",
  "unintelligible",
  "thank you for watching",
  "thanks for watching",
  "please subscribe",
  "subtitles by",
  "oh god",
  "oh god oh",
  "oh my god",
  "oh no",
]);

const FILLER_WORDS = new Set([
  "uh",
  "uhh",
  "um",
  "umm",
  "ah",
  "ahh",
  "oh",
  "hmm",
  "hm",
  "mm",
  "mhm",
  "huh",
  "er",
  "erm",
  "eh",
]);

export const MIN_AUTO_SEND_WORDS = 3;

/**
 * Guard for automatic submission (never blocks manual Send/Enter):
 * rejects non-speech tags/hallucinations ("Sound music.", "[Music]"), filler-only
 * utterances ("Oh god. Oh.", "Uh hmm"), and near-empty clips (< 3 real words).
 */
export function isAutoSendEligibleTranscript(rawText: string): boolean {
  const withoutTags = rawText.replace(BRACKETED_NON_SPEECH_RE, " ");
  const normalized = normalizeWords(withoutTags);
  if (!normalized) return false;
  if (NON_SPEECH_PHRASES.has(normalized)) return false;
  const words = normalized.split(" ").filter(Boolean);
  if (words.length < MIN_AUTO_SEND_WORDS) return false;
  // Reject utterances made up exclusively of fillers or repeated non-speech tokens.
  const substantive = words.filter(
    (w) => !FILLER_WORDS.has(w) && w !== "sound" && w !== "music" && w !== "noise",
  );
  if (substantive.length === 0) return false;
  // Also reject short exclamation-only loops like "oh god oh".
  const uniqueSubstantive = new Set(substantive);
  if (uniqueSubstantive.size === 1 && substantive.every((w) => w === "god" || w === "yeah" || w === "okay" || w === "ok")) {
    return false;
  }
  return true;
}

/** Initialize a fresh dictation buffer at the user's current caret (or end of text). */
export function createDictationBuffer(
  currentText: string,
  selection?: TextSelection | null,
): DictationBufferState {
  const anchor = selection ? clamp(selection.end, 0, currentText.length) : currentText.length;
  return {
    anchorStart: anchor,
    interimLength: 0,
    lastWrittenText: currentText,
    takeStart: anchor,
    takeLength: 0,
    userEditedDuringTake: false,
    recentFinals: [],
    lastUtteranceFinalNorm: "",
  };
}

/**
 * Reconcile any user typing, deletion, or paste that occurred since `lastWrittenText`.
 * Never alters `currentText`; only adjusts `anchorStart` / `interimLength`.
 */
function reconcileUserEdit(
  state: DictationBufferState,
  currentText: string,
  selection: TextSelection,
): { state: DictationBufferState; detectedUserEdit: boolean } {
  if (currentText === state.lastWrittenText) {
    return { state, detectedUserEdit: false };
  }

  const diff = diffSingleEdit(state.lastWrittenText, currentText);
  const interimStart = state.anchorStart;
  const interimEnd = state.anchorStart + state.interimLength;

  // Edit occurred strictly before the active dictation anchor: shift anchor with the edit.
  if (diff.oldEnd <= interimStart) {
    const nextAnchor = clamp(interimStart + diff.delta, 0, currentText.length);
    const earliestFinal = state.recentFinals[0]?.start ?? interimStart;
    const shiftedFinals =
      diff.oldEnd <= earliestFinal
        ? state.recentFinals.map((seg) => ({
            ...seg,
            start: clamp(seg.start + diff.delta, 0, currentText.length),
            end: clamp(seg.end + diff.delta, 0, currentText.length),
          }))
        : [];
    return {
      detectedUserEdit: true,
      state: {
        ...state,
        anchorStart: nextAnchor,
        lastWrittenText: currentText,
        userEditedDuringTake: true,
        recentFinals: shiftedFinals,
        lastUtteranceFinalNorm: diff.oldEnd <= earliestFinal ? state.lastUtteranceFinalNorm : "",
      },
    };
  }

  // Edit occurred strictly after the active interim span: keep anchor and interim intact.
  if (diff.oldStart >= interimEnd && state.interimLength > 0) {
    return {
      detectedUserEdit: true,
      state: {
        ...state,
        lastWrittenText: currentText,
        userEditedDuringTake: true,
      },
    };
  }

  // Edit touched or landed inside the active interim span (or at a settled anchor):
  // detach the old interim span so user's text is never overwritten, and place
  // the new anchor after the user's edit / caret.
  const nextAnchor = clamp(
    Math.max(diff.newEnd, selection.end),
    0,
    currentText.length,
  );
  return {
    detectedUserEdit: true,
    state: {
      ...state,
      anchorStart: nextAnchor,
      interimLength: 0,
      lastWrittenText: currentText,
      userEditedDuringTake: true,
      recentFinals: [],
      lastUtteranceFinalNorm: "",
    },
  };
}

function adjustSelectionAfterReplace(
  selection: TextSelection,
  replaceStart: number,
  oldEnd: number,
  newEnd: number,
  textLength: number,
): TextSelection {
  const delta = newEnd - oldEnd;
  // Caret was strictly before the replaced dictation span (or at the start of an
  // existing non-empty span): keep the user's caret untouched.
  if (selection.end < replaceStart || (selection.end === replaceStart && oldEnd > replaceStart)) {
    return {
      start: clamp(selection.start, 0, textLength),
      end: clamp(selection.end, 0, textLength),
    };
  }
  // Caret was at or after the replaced dictation span (including fresh insertion at anchor): shift by delta.
  if (selection.start >= oldEnd) {
    return {
      start: clamp(selection.start + delta, 0, textLength),
      end: clamp(selection.end + delta, 0, textLength),
    };
  }
  // Caret was inside the old interim span: place it at the end of the updated dictation span.
  return { start: clamp(newEnd, 0, textLength), end: clamp(newEnd, 0, textLength) };
}

/**
 * Apply an auto-correcting interim (draft) update without touching user-typed text.
 */
export function applyDictationInterim(
  prevState: DictationBufferState,
  currentText: string,
  selection: TextSelection,
  rawInterim: string,
): DictationBufferResult {
  const { state: reconciled, detectedUserEdit } = reconcileUserEdit(prevState, currentText, selection);
  const cleaned = rawInterim.trim();

  const replaceStart = clamp(reconciled.anchorStart, 0, currentText.length);
  const replaceEnd = clamp(reconciled.anchorStart + reconciled.interimLength, replaceStart, currentText.length);
  const before = currentText.slice(0, replaceStart);
  const after = currentText.slice(replaceEnd);

  const inserted = cleaned
    ? (needsLeadingSpace(before) ? ` ${cleaned}` : cleaned)
    : "";
  const nextText = `${before}${inserted}${after}`;
  const newEnd = replaceStart + inserted.length;
  const nextSelection = adjustSelectionAfterReplace(selection, replaceStart, replaceEnd, newEnd, nextText.length);

  // Highlight starts after any auto-inserted leading space so only words look underlined.
  const highlightStart = inserted.startsWith(" ") ? replaceStart + 1 : replaceStart;
  const interimRange = cleaned.length > 0 ? { start: highlightStart, end: newEnd } : null;

  const nextState: DictationBufferState = {
    ...reconciled,
    anchorStart: replaceStart,
    interimLength: inserted.length,
    lastWrittenText: nextText,
    takeLength: reconciled.userEditedDuringTake
      ? reconciled.takeLength
      : Math.max(0, newEnd - reconciled.takeStart),
  };

  return {
    state: nextState,
    text: nextText,
    selection: nextSelection,
    interimRange,
    detectedUserEdit,
  };
}

/**
 * Apply a settled (final) transcript segment, replacing any active interim span
 * and advancing the anchor for the next spoken phrase.
 *
 * Also defends against streaming transcribers (notably xAI Grok) that emit per-segment
 * finals followed by a cumulative utterance-level final (or a same-ms trailing segment
 * final right after an utterance final):
 * - If `rawFinal` restates/extends a contiguous suffix of `recentFinals` right before
 *   `anchorStart` (never crossing any user edit), it replaces those segment finals in place.
 * - If `rawFinal` arrives right after a cumulative utterance final and its words already
 *   appear as the suffix of that utterance final, it is dropped cleanly.
 */
export function applyDictationFinal(
  prevState: DictationBufferState,
  currentText: string,
  selection: TextSelection,
  rawFinal: string,
): DictationBufferResult {
  const { state: reconciled, detectedUserEdit } = reconcileUserEdit(prevState, currentText, selection);
  const cleaned = rawFinal.trim();
  const normNew = normalizeWords(cleaned);

  let replaceStart = clamp(reconciled.anchorStart, 0, currentText.length);
  const replaceEnd = clamp(reconciled.anchorStart + reconciled.interimLength, replaceStart, currentText.length);

  // Case B (e.g. fc330882): trailing segment final arriving right after an utterance final
  // that already contains it at the end. Drop it without touching the box.
  if (
    normNew.length > 0 &&
    reconciled.recentFinals.length === 0 &&
    reconciled.lastUtteranceFinalNorm.length > 0 &&
    reconciled.lastUtteranceFinalNorm.endsWith(normNew)
  ) {
    const before = currentText.slice(0, replaceStart);
    const after = currentText.slice(replaceEnd);
    const nextText = `${before}${after}`;
    const nextSelection = adjustSelectionAfterReplace(selection, replaceStart, replaceEnd, replaceStart, nextText.length);
    return {
      state: {
        ...reconciled,
        anchorStart: replaceStart,
        interimLength: 0,
        lastWrittenText: nextText,
        lastUtteranceFinalNorm: "",
      },
      text: nextText,
      selection: nextSelection,
      interimRange: null,
      detectedUserEdit,
    };
  }

  // Case A (e.g. 4514455b, 77363078, fc330882): cumulative utterance-level final restating
  // contiguous segment finals since the last utterance boundary.
  let replacedUtteranceBoundary = false;
  if (normNew.length > 0 && reconciled.recentFinals.length > 0) {
    const lastSeg = reconciled.recentFinals[reconciled.recentFinals.length - 1];
    if (lastSeg && lastSeg.end === replaceStart) {
      for (let k = 0; k < reconciled.recentFinals.length; k++) {
        const joined = reconciled.recentFinals
          .slice(k)
          .map((seg) => seg.text)
          .join(" ");
        const normJoined = normalizeWords(joined);
        if (
          normJoined.length >= 4 &&
          (normNew === normJoined ||
            (normNew.length >= normJoined.length &&
              (normNew.startsWith(normJoined) || normNew.endsWith(normJoined))))
        ) {
          replaceStart = clamp(reconciled.recentFinals[k].start, 0, currentText.length);
          replacedUtteranceBoundary = true;
          break;
        }
      }
    }
  }

  const before = currentText.slice(0, replaceStart);
  const after = currentText.slice(replaceEnd);

  const inserted = cleaned
    ? (needsLeadingSpace(before) ? ` ${cleaned}` : cleaned)
    : "";
  // Keep a space before following non-whitespace text if the user dictated in the middle of a sentence.
  const trailingSpace = inserted && after.length > 0 && !/^\s/.test(after) ? " " : "";
  const nextText = `${before}${inserted}${trailingSpace}${after}`;
  const newEnd = replaceStart + inserted.length;
  const nextSelection = adjustSelectionAfterReplace(
    selection,
    replaceStart,
    replaceEnd,
    newEnd + trailingSpace.length,
    nextText.length,
  );

  const nextRecentFinals: SettledFinalSegment[] = replacedUtteranceBoundary
    ? []
    : cleaned
      ? [...reconciled.recentFinals, { start: replaceStart, end: newEnd, text: cleaned }].slice(-24)
      : reconciled.recentFinals;

  const nextState: DictationBufferState = {
    ...reconciled,
    anchorStart: newEnd,
    interimLength: 0,
    lastWrittenText: nextText,
    takeLength: reconciled.userEditedDuringTake
      ? reconciled.takeLength
      : Math.max(0, newEnd - reconciled.takeStart),
    recentFinals: nextRecentFinals,
    lastUtteranceFinalNorm: replacedUtteranceBoundary ? normNew : "",
  };

  return {
    state: nextState,
    text: nextText,
    selection: nextSelection,
    interimRange: null,
    detectedUserEdit,
  };
}

/**
 * Settle any remaining active interim span in place (used on Stop or Send).
 */
export function commitDictationBuffer(
  prevState: DictationBufferState,
  currentText: string,
  selection: TextSelection,
): DictationBufferResult {
  const { state: reconciled, detectedUserEdit } = reconcileUserEdit(prevState, currentText, selection);
  const settledEnd = clamp(reconciled.anchorStart + reconciled.interimLength, 0, currentText.length);
  return {
    state: {
      ...reconciled,
      anchorStart: settledEnd,
      interimLength: 0,
      lastWrittenText: currentText,
    },
    text: currentText,
    selection,
    interimRange: null,
    detectedUserEdit,
  };
}

/**
 * Cancel dictation (× button):
 * - If the user never edited during this take, removes all text added during this take
 *   so Cancel restores the pre-dictation composer cleanly.
 * - If the user DID type/edit/paste during this take, preserves every settled/user edit
 *   and drops ONLY the currently active uncommitted interim span.
 */
export function cancelDictationBuffer(
  prevState: DictationBufferState,
  currentText: string,
  selection: TextSelection,
): DictationBufferResult {
  const { state: reconciled, detectedUserEdit } = reconcileUserEdit(prevState, currentText, selection);
  const edited = reconciled.userEditedDuringTake || detectedUserEdit;

  if (!edited && reconciled.takeLength > 0) {
    const start = clamp(reconciled.takeStart, 0, currentText.length);
    const end = clamp(reconciled.takeStart + reconciled.takeLength, start, currentText.length);
    const nextText = `${currentText.slice(0, start)}${currentText.slice(end)}`;
    const nextSel = adjustSelectionAfterReplace(selection, start, end, start, nextText.length);
    return {
      state: {
        ...reconciled,
        anchorStart: start,
        interimLength: 0,
        takeLength: 0,
        lastWrittenText: nextText,
      },
      text: nextText,
      selection: nextSel,
      interimRange: null,
      detectedUserEdit,
    };
  }

  // User made edits: drop ONLY the uncommitted interim span, never touch settled/user text.
  if (reconciled.interimLength > 0) {
    const start = clamp(reconciled.anchorStart, 0, currentText.length);
    const end = clamp(reconciled.anchorStart + reconciled.interimLength, start, currentText.length);
    const nextText = `${currentText.slice(0, start)}${currentText.slice(end)}`;
    const nextSel = adjustSelectionAfterReplace(selection, start, end, start, nextText.length);
    return {
      state: {
        ...reconciled,
        anchorStart: start,
        interimLength: 0,
        lastWrittenText: nextText,
      },
      text: nextText,
      selection: nextSel,
      interimRange: null,
      detectedUserEdit,
    };
  }

  return {
    state: { ...reconciled, interimLength: 0, lastWrittenText: currentText },
    text: currentText,
    selection,
    interimRange: null,
    detectedUserEdit,
  };
}
