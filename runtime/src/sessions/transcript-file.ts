import fs from "node:fs";

/**
 * Opening a chat's transcript never follows a link in its place (#169).
 *
 * A transcript is `<state>/agents/<agent>/sessions/<sessionId>.jsonl`. Every open here uses `O_NOFOLLOW` on the
 * transcript's own name, so a link answers `ELOOP` and nothing is read
 * or written through it; a missing file answers `ENOENT` as before. The folders above are followed as they always
 * were: the sessions folder or the state dir itself linked elsewhere is a deliberate layout some installs and
 * migrations use. Windows has no `O_NOFOLLOW`; there `refuseTranscriptLink` is the check.
 *
 * Delete, archive and restore resolve a transcript the same way (`transcriptCandidateOnDisk`, #167).
 */

const NO_FOLLOW = process.platform !== "win32" ? (fs.constants.O_NOFOLLOW ?? 0) : 0;
const READ = fs.constants.O_RDONLY | NO_FOLLOW;
const APPEND = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NO_FOLLOW;
// O_APPEND on the create too: between this open and its write, a writer finding the file empty (`intoEmpty`) may
// append its header; written at offset 0, this one would land over it and leave a fragment as the second line.
const CREATE = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW;
const APPEND_EXISTING = fs.constants.O_WRONLY | fs.constants.O_APPEND | NO_FOLLOW;
const WRITE_EXISTING = fs.constants.O_WRONLY | NO_FOLLOW;
const READ_WRITE_EXISTING = fs.constants.O_RDWR | NO_FOLLOW;

/** The error a link in a transcript's place answers where the platform cannot refuse it at the open. */
function linkRefused(transcriptPath: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `ELOOP: a link in the transcript's place is not followed, open '${transcriptPath}'`,
  );
  error.code = "ELOOP";
  error.path = transcriptPath;
  return error;
}

/**
 * Throws `ELOOP` when the transcript's own name is a link, used before handing a transcript path to `SessionManager`.
 */
export function refuseTranscriptLink(transcriptPath: string): void {
  if (fs.lstatSync(transcriptPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw linkRefused(transcriptPath);
  }
}

/** Opens a transcript to read; the caller closes the descriptor. */
export function openTranscriptSync(transcriptPath: string): number {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  return fs.openSync(transcriptPath, READ);
}

/** Opens an existing transcript for read/write without following a symlink; the caller closes the descriptor. */
export function openTranscriptReadWriteSync(transcriptPath: string): number {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  return fs.openSync(transcriptPath, READ_WRITE_EXISTING);
}

/** Opens a transcript to read, asynchronously; the caller closes the handle. */
export async function openTranscript(transcriptPath: string): Promise<fs.promises.FileHandle> {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  return await fs.promises.open(transcriptPath, READ);
}

/**
 * A read stream over a transcript, on a descriptor `openTranscriptSync` opened, which the stream closes. A link or a
 * missing file throws here, at the call, rather than on the stream.
 */
export function createTranscriptReadStream(
  transcriptPath: string,
  options: { encoding?: BufferEncoding; start?: number; highWaterMark?: number } = {},
): fs.ReadStream {
  return fs.createReadStream(transcriptPath, { ...options, fd: openTranscriptSync(transcriptPath), autoClose: true });
}

/** A whole transcript as text. */
export function readTranscriptFileSync(transcriptPath: string): string {
  const fd = openTranscriptSync(transcriptPath);
  try {
    return fs.readFileSync(fd, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

/** A whole transcript as text, asynchronously. */
export async function readTranscriptFile(transcriptPath: string): Promise<string> {
  const handle = await openTranscript(transcriptPath);
  try {
    return await handle.readFile("utf-8");
  } finally {
    await handle.close();
  }
}

/** Appends `text` to a transcript, making it when it is not there, as `appendFileSync` did. */
export function appendTranscriptSync(transcriptPath: string, text: string): void {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  const fd = fs.openSync(transcriptPath, APPEND, 0o666);
  try {
    fs.writeFileSync(fd, text, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes a new transcript's first line, and answers whether it did.
 *
 * Made with `O_CREAT|O_EXCL`, so of two writers racing to make the transcript one makes it with its header and the
 * other finds it there (`EEXIST`) and carries on: that one re-opens it for append without following its name (a link
 * there answers `ELOOP`) and leaves it as it is. Before #169 the second wrote over the first. With `intoEmpty`, an
 * empty file there takes the header, by append under that handle and only while it is still empty, so a header is
 * never laid over another; two writers both finding the same file empty at once can each append one, which readers
 * already take as a duplicated header line.
 */
export async function writeTranscriptHeader(
  transcriptPath: string,
  text: string,
  options: { intoEmpty?: boolean } = {},
): Promise<boolean> {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  let created: fs.promises.FileHandle | undefined;
  try {
    created = await fs.promises.open(transcriptPath, CREATE, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  if (created) {
    try {
      await created.writeFile(text, "utf-8");
    } finally {
      await created.close();
    }
    return true;
  }
  const existing = await fs.promises.open(transcriptPath, APPEND_EXISTING);
  try {
    const stat = await existing.stat();
    if (!stat.isFile()) {
      throw linkRefused(transcriptPath);
    }
    if (!options.intoEmpty || stat.size > 0) {
      return false;
    }
    await existing.writeFile(text, "utf-8");
    return true;
  } finally {
    await existing.close();
  }
}

/** `writeTranscriptHeader`, synchronously. */
export function writeTranscriptHeaderSync(
  transcriptPath: string,
  text: string,
  options: { intoEmpty?: boolean } = {},
): boolean {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(transcriptPath, CREATE, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  if (fd !== undefined) {
    try {
      fs.writeFileSync(fd, text, "utf-8");
    } finally {
      fs.closeSync(fd);
    }
    return true;
  }
  const existing = fs.openSync(transcriptPath, APPEND_EXISTING);
  try {
    const stat = fs.fstatSync(existing);
    if (!stat.isFile()) {
      throw linkRefused(transcriptPath);
    }
    if (!options.intoEmpty || stat.size > 0) {
      return false;
    }
    fs.writeFileSync(existing, text, "utf-8");
    return true;
  } finally {
    fs.closeSync(existing);
  }
}

/**
 * Cuts a transcript back to `length` bytes when it has grown past them, checked and cut through one descriptor, never
 * through a link in its place. Answers whether it cut.
 */
export async function cutTranscriptBackTo(transcriptPath: string, length: number): Promise<boolean> {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  const handle = await fs.promises.open(transcriptPath, WRITE_EXISTING);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= length) {
      return false;
    }
    await handle.truncate(length);
    return true;
  } finally {
    await handle.close();
  }
}
