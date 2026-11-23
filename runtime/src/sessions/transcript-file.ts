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
const CREATE = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW;
const WRITE_EXISTING = fs.constants.O_WRONLY | NO_FOLLOW;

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
export function readTranscriptSync(transcriptPath: string): string {
  const fd = openTranscriptSync(transcriptPath);
  try {
    return fs.readFileSync(fd, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}

/** A whole transcript as text, asynchronously. */
export async function readTranscript(transcriptPath: string): Promise<string> {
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
 * Writes a new transcript's first line. Fails with `EEXIST` when anything, a link included, is already at the path;
 * with `intoEmpty`, an empty file there takes the line instead and a file with anything in it is left as it is, still
 * never through a link.
 */
export async function writeTranscriptHeader(
  transcriptPath: string,
  text: string,
  options: { intoEmpty?: boolean } = {},
): Promise<void> {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(transcriptPath, CREATE, 0o600);
  } catch (error) {
    if (!options.intoEmpty || (error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
    handle = await fs.promises.open(transcriptPath, WRITE_EXISTING);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 0) {
      await handle.close();
      if (!stat.isFile()) {
        throw linkRefused(transcriptPath);
      }
      return;
    }
  }
  try {
    await handle.writeFile(text, "utf-8");
  } finally {
    await handle.close();
  }
}

/** `writeTranscriptHeader`, synchronously, without `intoEmpty`. */
export function writeTranscriptHeaderSync(transcriptPath: string, text: string): void {
  if (!NO_FOLLOW) {
    refuseTranscriptLink(transcriptPath);
  }
  const fd = fs.openSync(transcriptPath, CREATE, 0o600);
  try {
    fs.writeFileSync(fd, text, "utf-8");
  } finally {
    fs.closeSync(fd);
  }
}
