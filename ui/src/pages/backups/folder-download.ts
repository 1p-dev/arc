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
    return await picker({ id: "easy-backup", mode: "readwrite" });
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

/**
 * Saves one file into the folder, resuming what is already there by `Range`.
 * `onProgress` hears the bytes on disk so far. Throws when the server answers
 * with anything but the file or the rest of it, or the stream breaks.
 */
export async function saveToFolder(
  folder: SaveFolder,
  target: FolderTarget,
  onProgress: (savedBytes: number) => void,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const handle = await folder.getFileHandle(target.name, { create: true });
  let offset = (await handle.getFile()).size;
  if (target.bytes !== null && offset === target.bytes) {
    onProgress(offset);
    return;
  }
  if (target.bytes !== null && offset > target.bytes) offset = 0;
  const response = await fetcher(target.url, offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {});
  if (response.status === 200) {
    offset = 0;
  } else if (response.status !== 206) {
    throw new Error(`The server answered ${response.status} for ${target.name}.`);
  }
  if (!response.body) throw new Error(`Nothing came back for ${target.name}.`);
  const writable = await handle.createWritable({ keepExistingData: offset > 0 });
  try {
    if (offset > 0) await writable.seek(offset);
    const reader = response.body.getReader();
    let saved = offset;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await writable.write(value);
      saved += value.byteLength;
      onProgress(saved);
    }
    await writable.close();
    if (target.bytes !== null && saved !== target.bytes) {
      throw new Error(`${target.name} stopped at ${saved} of ${target.bytes} bytes.`);
    }
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}
