import { maskSecrets } from "@/components/assistant-ui/thread/utils";

/**
 * The unsaved text of the files edited in tabs, so leaving a file does not lose what was typed in it. A draft is in the
 * page's memory at once and, a moment later, in this browser tab's `sessionStorage`, where a reload finds it. It goes
 * when it is saved or discarded, when its text is the file's again, when the login form shows (`clearFileDrafts`), and
 * with the browser tab. It has no time limit: one would drop edits without a word.
 *
 * Text that looks as if it holds a key, that is too long, or that the browser won't store stays in memory alone, and
 * `notStored` says which.
 *
 * Each pane that edits a file holds a draft of its own, so the same file edited in two tabs of one page makes two
 * drafts and neither overwrites the other. A pane that goes away lets go of its draft, and the next pane to open the
 * file takes it up.
 */

export interface DraftFile {
  workspaceId: string;
  path: string;
}

export type NotStored = "key" | "size" | "refused";

/** One pane's hold on one file's draft (`draftHolder`). */
export interface DraftHolder {
  readonly file: DraftFile;
  /** The draft it holds, or held last. */
  draft: Draft | null;
  /** The text last typed in the pane, also when it equals the file's and so is no draft. */
  text: string | null;
  /** The pane has gone away. A save it started may still be running. */
  left: boolean;
  /** `clears` when the pane opened. */
  readonly clears: number;
}

interface Draft {
  readonly id: string;
  readonly file: DraftFile;
  text: string;
  /** The fingerprint of the file's text the edits started from. Never that text itself: it may hold a key. */
  readonly base: string;
  notStored: NotStored | null;
  /** The pane that has it, or had it last: it is free to take once that pane has gone. Null after a reload. */
  holder: DraftHolder | null;
}

const PREFIX = "player-one:file-tab-draft:";
/** Looking for keys and writing take time on a long text, so they wait for a pause in the typing. */
const STORE_AFTER_MS = 400;
/** Some browsers give a site 5 MB here at two bytes a character, shared with everything else it keeps. */
export const MAX_STORED_CHARS = 1_000_000;

const drafts = new Map<string, Draft>();
const waiting = new Map<Draft, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();
let loaded = false;
/** How often everything was cleared, so a save that outlives a sign-out puts nothing back. */
let clears = 0;

export function draftHolder(file: DraftFile): DraftHolder {
  return { file, draft: null, text: null, left: false, clears };
}

/** Takes up the file's kept draft that no other pane holds. `fileText` is the file as it is now. */
export function openFileDraft(holder: DraftHolder, fileText: string): { text: string; fileChanged: boolean } | null {
  load();
  holder.text = null;
  for (const draft of draftsOf(holder.file)) {
    if (draft.holder && !draft.holder.left && draft.holder !== holder) continue;
    if (draft.text === fileText) {
      remove(draft);
      continue;
    }
    draft.holder = holder;
    holder.draft = draft;
    holder.text = draft.text;
    return { text: draft.text, fileChanged: draft.base !== fingerprint(fileText) };
  }
  return null;
}

/** Keeps what was typed. Text that is the file's again is nothing to keep. */
export function keepFileDraft(holder: DraftHolder, text: string, fileText: string): void {
  load();
  holder.text = text;
  if (text === fileText) removeOwn(holder);
  else write(holder, text, fileText);
}

/** The person discarded the edits. */
export function discardFileDraft(holder: DraftHolder): void {
  holder.text = null;
  removeOwn(holder);
}

/**
 * `saved` is in the file now. What was typed while it was being written stays a draft on top of it, and the answer is
 * then true. Works after the pane has gone too, unless another pane has taken the draft up.
 */
export function fileDraftSaved(holder: DraftHolder, saved: string): boolean {
  const typed = holder.text;
  removeOwn(holder);
  // Another pane may hold the same words, in the file now too.
  for (const draft of draftsOf(holder.file)) if (draft.text === saved) remove(draft);
  if (typed === null || typed === saved) {
    holder.text = null;
    return false;
  }
  write(holder, typed, saved);
  return true;
}

/** The save failed and the file is still `fileText`: what was typed is a draft on top of that again. */
export function fileDraftNotSaved(holder: DraftHolder, fileText: string): void {
  if (holder.text !== null) keepFileDraft(holder, holder.text, fileText);
}

/** The pane goes away and its draft stays for the next one. Answers whether there is one, and if it could be stored. */
export function leaveFileDraft(holder: DraftHolder): { stored: boolean } | null {
  holder.left = true;
  const draft = ownDraft(holder);
  if (!draft) return null;
  storeNow(draft);
  return { stored: draft.notStored === null };
}

/** Whether the draft the holder had is still kept. */
export function hasFileDraft({ draft }: DraftHolder): boolean {
  return draft !== null && drafts.get(draft.id) === draft;
}

/** For the mark on the file's tab: null without a draft, else "stored" or why it isn't. */
export function fileDraftState(file: DraftFile): "stored" | NotStored | null {
  load();
  const found = draftsOf(file);
  if (!found.length) return null;
  return found.find((draft) => draft.notStored)?.notStored ?? "stored";
}

export function subscribeFileDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Drops every draft: the next person at this browser must not find them. */
export function clearFileDrafts(): void {
  load();
  clears += 1;
  for (const draft of [...drafts.values()]) remove(draft);
}

/** What a reload does: memory is gone, and what was stored is read again. */
export function forgetFileDraftMemoryForTests(): void {
  for (const timer of waiting.values()) clearTimeout(timer);
  waiting.clear();
  drafts.clear();
  loaded = false;
}

function draftsOf(file: DraftFile): Draft[] {
  return [...drafts.values()].filter((draft) => sameFile(draft.file, file));
}

export function sameFile(a: DraftFile, b: DraftFile): boolean {
  return a.workspaceId === b.workspaceId && a.path === b.path;
}

/** The holder's draft, unless it is gone or another pane has taken it up since. */
function ownDraft(holder: DraftHolder): Draft | null {
  return hasFileDraft(holder) && holder.draft.holder === holder ? holder.draft : null;
}

function removeOwn(holder: DraftHolder): void {
  const draft = ownDraft(holder);
  if (draft) remove(draft);
}

function write(holder: DraftHolder, text: string, startedFrom: string): void {
  let draft = ownDraft(holder);
  if (!draft) {
    // Another pane took the draft up, with these words in it. What became of them there stands, also when the draft is
    // gone since: a save that outlives its pane must not bring them back.
    if (holder.draft && holder.draft.holder !== holder) return;
    if (holder.left && holder.clears !== clears) return;
    draft = {
      id: freeId(holder.file),
      file: holder.file,
      text,
      base: fingerprint(startedFrom),
      notStored: null,
      holder,
    };
    drafts.set(draft.id, draft);
    holder.draft = draft;
    changed();
  }
  draft.text = text;
  const kept = draft;
  clearTimeout(waiting.get(kept));
  waiting.set(kept, setTimeout(() => storeNow(kept), STORE_AFTER_MS));
}

function freeId(file: DraftFile): string {
  let place = 1;
  while (drafts.has(`${place}:${file.workspaceId}:${file.path}`)) place += 1;
  return `${place}:${file.workspaceId}:${file.path}`;
}

function remove(draft: Draft): void {
  clearTimeout(waiting.get(draft));
  waiting.delete(draft);
  drafts.delete(draft.id);
  unstore(draft.id);
  changed();
}

/** Stores a draft that is still waiting to be. */
function storeNow(draft: Draft): void {
  if (!waiting.has(draft)) return;
  clearTimeout(waiting.get(draft));
  waiting.delete(draft);
  const notStored = store(draft);
  // An older text left behind would come back after a reload as if it were the last one.
  if (notStored) unstore(draft.id);
  if (notStored === draft.notStored) return;
  draft.notStored = notStored;
  changed();
}

function store({ id, file, text, base }: Draft): NotStored | null {
  if (text.length > MAX_STORED_CHARS) return "size";
  if (maskSecrets(text) !== text) return "key";
  try {
    window.sessionStorage.setItem(PREFIX + id, JSON.stringify({ file, text, base }));
    return null;
  } catch (error) {
    return /quota/i.test(String((error as { name?: unknown } | null)?.name)) ? "size" : "refused";
  }
}

function unstore(id: string): void {
  try {
    window.sessionStorage.removeItem(PREFIX + id);
  } catch {
    // Storage is blocked, so nothing was written either.
  }
}

/** Once per page: what the page before a reload stored, and the listener that stores the last words before the next. */
function load(): void {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    window.addEventListener("pagehide", storeAll);
    for (const key of Object.keys(window.sessionStorage)) {
      if (!key.startsWith(PREFIX)) continue;
      const draft = parse(key.slice(PREFIX.length), window.sessionStorage.getItem(key));
      if (draft) drafts.set(draft.id, draft);
    }
  } catch {
    // Storage is blocked: drafts live in memory.
  }
}

function storeAll(): void {
  for (const draft of [...waiting.keys()]) storeNow(draft);
}

function parse(id: string, raw: string | null): Draft | null {
  try {
    const { file, text, base } = JSON.parse(raw ?? "") as Partial<Draft>;
    if (typeof text !== "string" || typeof base !== "string") return null;
    if (typeof file?.workspaceId !== "string" || typeof file.path !== "string") return null;
    return { id, file: { workspaceId: file.workspaceId, path: file.path }, text, base, notStored: null, holder: null };
  } catch {
    return null;
  }
}

/** Tells two texts apart without keeping either: the length and a 53-bit hash (cyrb53). Not for secrets. */
function fingerprint(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${text.length}:${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}`;
}

/** After the current work: a pane takes a draft up while it is being drawn, when nothing else may be redrawn. */
function changed(): void {
  queueMicrotask(() => {
    for (const listener of [...listeners]) listener();
  });
}
