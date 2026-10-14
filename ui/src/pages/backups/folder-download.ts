// "Download all" into a folder the operator picks once (the File System
// Access API, in Chromium browsers): each part is fetched and streamed
// straight into its own file there, so the browser never asks about each file.
// A part already partly saved resumes by `Range`; one already complete is left
// as it is. Feature-detected, never polyfilled: elsewhere Download all clicks
// each link in turn (downloads.ts) and the single file is offered instead.

/** The part of a writable file this uses. */
export interface FolderWritable {
  seek(position: number): Promise<void>;
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** The part of a file handle this uses. */
export interface FolderFile {
  getFile(): Promise<{ size: number }>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<FolderWritable>;
}

/** The part of a directory handle this uses. */
export interface SaveFolder {
  name?: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FolderFile>;
}

type PickerWindow = typeof globalThis & {
  showDirectoryPicker?: (options?: { id?: string; mode?: "read" | "readwrite" }) => Promise<SaveFolder>;
};

/** True where the browser can save into a folder the operator picks. */
export function canSaveToFolder(scope: typeof globalThis = globalThis): boolean {
  return typeof (scope as PickerWindow).showDirectoryPicker === "function";
}

/** Asks for the folder; null when the operator closes the picker. Call it straight from the click. */
export async function pickSaveFolder(scope: typeof globalThis = globalThis): Promise<SaveFolder | null> {
  const picker = (scope as PickerWindow).showDirectoryPicker;
  if (!picker) return null;
  try {
    return await picker({ id: "player-one-backup", mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

/** One file to save: its name in the folder, its link and, when known, its size. */
export interface FolderTarget {
  name: string;
  url: string;
  bytes: number | null;
}

/** What `saveToFolder` reads of a response. */
interface Answer {
  status: number;
  headers?: { get(name: string): string | null } | null;
  body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null;
}

/** Where a `206` answer's bytes start, from its Content-Range; null when it does not say. */
function rangeStart(answer: Answer): number | null {
  const match = /^bytes (\d+)-/.exec(answer.headers?.get("Content-Range") ?? "");
  return match ? Number(match[1]) : null;
}

/**
 * Saves one file into the folder, resuming what is already there by `Range`.
 * `onProgress` hears the bytes on disk so far. Whatever arrived is kept when
 * the stream breaks, so the next try carries on from there. Throws when the
 * server answers with anything but the file or the rest of it, or the stream
 * breaks or comes up short.
 */
export async function saveToFolder(
  folder: SaveFolder,
  target: FolderTarget,
  onProgress: (savedBytes: number) => void,
  fetcher: (url: string, init?: { headers?: Record<string, string> }) => Promise<Answer> = (url, init) => fetch(url, init),
): Promise<void> {
  const handle = await folder.getFileHandle(target.name, { create: true });
  let offset = (await handle.getFile()).size;
  if (target.bytes !== null && offset === target.bytes) {
    onProgress(offset);
    return;
  }
  if (target.bytes !== null && offset > target.bytes) offset = 0;
  let answer = await fetcher(target.url, offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {});
  // Nothing past what is saved: the file was already whole (a manifest or note saved by an earlier run).
  if (offset > 0 && answer.status === 416) {
    onProgress(offset);
    return;
  }
  // A range that is not the rest of this file: start it again from the beginning.
  if (offset > 0 && answer.status === 206 && rangeStart(answer) !== offset) {
    offset = 0;
    answer = await fetcher(target.url, {});
  }
  if (answer.status === 200) {
    offset = 0;
  } else if (answer.status !== 206 || offset === 0) {
    throw new Error(`The server answered ${answer.status} for ${target.name}.`);
  }
  if (!answer.body) throw new Error(`Nothing came back for ${target.name}.`);
  const writable = await handle.createWritable({ keepExistingData: offset > 0 });
  let saved = offset;
  try {
    if (offset > 0) await writable.seek(offset);
    const reader = answer.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      await writable.write(value);
      saved += value.byteLength;
      onProgress(saved);
    }
  } catch (error) {
    // Keep what arrived: the next try resumes from it instead of starting over.
    await writable.close().catch(() => writable.abort().catch(() => undefined));
    throw error;
  }
  await writable.close();
  if (target.bytes !== null && saved !== target.bytes) {
    throw new Error(`${target.name} stopped at ${saved} of ${target.bytes} bytes.`);
  }
}
