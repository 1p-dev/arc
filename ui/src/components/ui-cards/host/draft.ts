/**
 * A card's draft (live check 2, fault 2): what a person has typed into an open card and, for a form, the step it
 * is on, kept in this tab's sessionStorage under `uc-draft:<uiId>:<revision>`, so that a remount of the card (the
 * thread drawn again when the layout crosses the phone width, a later turn) or a reload brings it back exactly.
 * UiSurface writes it on change and clears it on a dismiss or a press that settles the card; FormFlow clears it on
 * its own submit and skip; a new revision starts clean. A cleared draft is put aside until the card is answered or
 * closed (chat/sent-draft.ts), and read again when its answer was refused. Only the card's declared field paths are written or read
 * back (`declaredFieldPaths`, which leaves out every `/__vault/` binding). A secret typed into a VaultField lives
 * only in its input and never reaches the data model, so it is never written here. Storage that is missing, full
 * or blocked (a private window) leaves the card working as before, without a draft.
 */

import { KEPT_PREFIX, onForgetAllTyping, typingChanged } from "../chat/kept-typing";
import { dropSentDrafts, keepSentDraft, readSentDraft } from "../chat/sent-draft";

export type CardDraft = {
  /** Values by the field's absolute bound path (`/answers/name`). */
  values: Record<string, unknown>;
  /** The step each FormFlow is on, by the FormFlow's component id. */
  steps: Record<string, number>;
};

const PREFIX = KEPT_PREFIX.draft;

/** In-memory fallback used only when `sessionStorage` is unavailable or throws (e.g. opaque-origin app frame). */
const memoryFallback = new Map<string, string>();
onForgetAllTyping(() => memoryFallback.clear());

const keyOf = (uiId: string, revision: number) => `${PREFIX}${uiId}:${revision}`;

function store(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The draft for this card and revision, or null when there is none or what is stored is not a draft. */
export function readDraft(uiId: string, revision: number): CardDraft | null {
  const key = keyOf(uiId, revision);
  let raw: string | null = null;
  const storage = store();
  if (storage) {
    try {
      raw = storage.getItem(key);
    } catch {
      raw = memoryFallback.get(key) ?? null;
    }
  } else {
    raw = memoryFallback.get(key) ?? null;
  }
  raw ??= readSentDraft(uiId, revision);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.values) || !isRecord(parsed.steps)) return null;
    const steps: Record<string, number> = {};
    for (const [formId, step] of Object.entries(parsed.steps)) {
      if (typeof step === "number" && Number.isInteger(step) && step >= 0) steps[formId] = step;
    }
    return { values: parsed.values, steps };
  } catch {
    return null;
  }
}

/** Change the draft for this card and revision (starting from an empty one). */
export function updateDraft(uiId: string, revision: number, change: (draft: CardDraft) => CardDraft): void {
  const key = keyOf(uiId, revision);
  const serialized = JSON.stringify(change(readDraft(uiId, revision) ?? { values: {}, steps: {} }));
  const storage = store();
  if (!storage) {
    memoryFallback.set(key, serialized);
    return;
  }
  try {
    storage.setItem(key, serialized);
  } catch {
    memoryFallback.set(key, serialized);
  }
  typingChanged(uiId);
}

/**
 * End every draft of the card, whatever its revision: what they held is put aside until the card is answered or closed.
 * With `keep`, the other revisions' drafts are void, and gone for good.
 */
export function clearDraft(uiId: string, keep?: number): void {
  const prefix = `${PREFIX}${uiId}:`;
  const kept = keep === undefined ? null : keyOf(uiId, keep);
  const putAside = (key: string, draft: string | null | undefined) => {
    if (keep === undefined && draft) keepSentDraft(uiId, key.slice(prefix.length), draft);
  };
  if (keep !== undefined) dropSentDrafts(uiId, keep);
  for (const key of [...memoryFallback.keys()]) {
    if (!key.startsWith(prefix) || key === kept) continue;
    putAside(key, memoryFallback.get(key));
    memoryFallback.delete(key);
  }
  const storage = store();
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key?.startsWith(prefix) && key !== kept) keys.push(key);
    }
    for (const key of keys) {
      putAside(key, storage.getItem(key));
      storage.removeItem(key);
    }
  } catch {
    // Blocked: nothing was written either.
  }
  typingChanged(uiId);
}
