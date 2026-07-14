export const COMPOSER_DRAFT_STORAGE_PREFIX = "agency-agent:composer-draft:";
export const COMPOSER_DRAFT_TTL_MS = 2 * 24 * 60 * 60 * 1000;
export const COMPOSER_DRAFT_IDLE_SAVE_MS = 1000;
export const COMPOSER_DRAFT_MAX_WAIT_MS = 5000;

const COMPOSER_DRAFT_VERSION = 1;

interface ComposerDraftRecord {
  version: typeof COMPOSER_DRAFT_VERSION;
  text: string;
  updatedAt: number;
}

interface DraftStorageOptions {
  storage?: Storage;
  now?: number;
}

export interface ComposerDraftScheduler {
  schedule: () => void;
  flush: () => void;
  cancel: () => void;
}

export function createComposerDraftScheduler(
  save: () => void,
  idleMs = COMPOSER_DRAFT_IDLE_SAVE_MS,
  maxWaitMs = COMPOSER_DRAFT_MAX_WAIT_MS,
): ComposerDraftScheduler {
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;

  const cancel = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (maxWaitTimer) clearTimeout(maxWaitTimer);
    idleTimer = null;
    maxWaitTimer = null;
  };

  const flush = () => {
    cancel();
    save();
  };

  const schedule = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(flush, idleMs);
    if (!maxWaitTimer) maxWaitTimer = setTimeout(flush, maxWaitMs);
  };

  return { schedule, flush, cancel };
}

function resolveStorage(storage?: Storage): Storage | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  return window.localStorage;
}

function storageKey(draftId: string): string {
  return `${COMPOSER_DRAFT_STORAGE_PREFIX}${draftId}`;
}

function serialiseDraft(text: string, updatedAt: number): string {
  return JSON.stringify({
    version: COMPOSER_DRAFT_VERSION,
    text,
    updatedAt,
  } satisfies ComposerDraftRecord);
}

function parseDraftRecord(raw: string): ComposerDraftRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ComposerDraftRecord> | null;
    if (
      parsed?.version === COMPOSER_DRAFT_VERSION
      && typeof parsed.text === "string"
      && typeof parsed.updatedAt === "number"
      && Number.isFinite(parsed.updatedAt)
    ) {
      return parsed as ComposerDraftRecord;
    }
  } catch {
    // Plain strings are drafts written by the previous storage format.
  }
  return null;
}

function isExpired(updatedAt: number, now: number): boolean {
  return now - updatedAt >= COMPOSER_DRAFT_TTL_MS;
}

export function composerDraftStorageKey(draftId: string): string {
  return storageKey(draftId);
}

export function chatComposerDraftId({
  sessionKey,
  agentId,
  projectId,
}: {
  sessionKey?: string | null;
  agentId: string;
  projectId: string;
}): string {
  if (sessionKey) return sessionKey;

  const chatPath = agentId === "main" ? "/chat" : `/chat/${encodeURIComponent(agentId)}`;
  return `url:${chatPath}?project=${encodeURIComponent(projectId)}`;
}

export function pruneComposerDrafts(options: DraftStorageOptions = {}): void {
  const storage = resolveStorage(options.storage);
  if (!storage) return;
  const now = options.now ?? Date.now();

  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key?.startsWith(COMPOSER_DRAFT_STORAGE_PREFIX)) keys.push(key);
    }

    for (const key of keys) {
      const raw = storage.getItem(key);
      if (!raw) {
        storage.removeItem(key);
        continue;
      }

      const record = parseDraftRecord(raw);
      if (!record) {
        // Preserve legacy plain-text drafts once, but put them onto the same
        // two-day lifecycle as every new record.
        storage.setItem(key, serialiseDraft(raw, now));
        continue;
      }

      if (!record.text || isExpired(record.updatedAt, now)) storage.removeItem(key);
    }
  } catch {
    // Draft persistence is best-effort when browser storage is unavailable.
  }
}

export function readComposerDraft(
  draftId: string,
  options: DraftStorageOptions = {},
): string | null {
  const storage = resolveStorage(options.storage);
  if (!storage) return null;
  const now = options.now ?? Date.now();
  const key = storageKey(draftId);

  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const record = parseDraftRecord(raw);

    if (!record) {
      storage.setItem(key, serialiseDraft(raw, now));
      return raw;
    }

    if (!record.text || isExpired(record.updatedAt, now)) {
      storage.removeItem(key);
      return null;
    }

    return record.text;
  } catch {
    return null;
  }
}

export function writeComposerDraft(
  draftId: string,
  text: string,
  options: DraftStorageOptions = {},
): void {
  const storage = resolveStorage(options.storage);
  if (!storage) return;
  const now = options.now ?? Date.now();

  pruneComposerDrafts({ storage, now });
  try {
    const key = storageKey(draftId);
    if (text) storage.setItem(key, serialiseDraft(text, now));
    else storage.removeItem(key);
  } catch {
    // Draft persistence is best-effort when browser storage is unavailable.
  }
}

export function removeComposerDraft(
  draftId: string,
  options: Pick<DraftStorageOptions, "storage"> = {},
): void {
  const storage = resolveStorage(options.storage);
  if (!storage) return;
  try {
    storage.removeItem(storageKey(draftId));
  } catch {
    // Draft persistence is best-effort when browser storage is unavailable.
  }
}
