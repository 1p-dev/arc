/**
 * What a file is CALLED on its way to another instance, for a WHOLE set at once.
 *
 * THE COMPONENT REFUSES, IT NEVER REPAIRS (`instance-transfer/README.md`, "Wire
 * and integrity"): one name with a colon, a trailing dot, a control or format
 * character, a non-NFC spelling or a reserved device name refuses the WHOLE
 * offer `unsafe_path`, and so do two entries that differ only by case or a file
 * that is also another entry's directory. A person attaching a folder must not
 * lose all of it over what one file is called, so this module turns the names a
 * person chose into names the component takes, BEFORE the offer is made, and it
 * is the one place that does.
 *
 * IT TAKES THE WHOLE LIST, because a collision is a fact about two names and no
 * per-name function can see it.
 *
 * PATHS ARE KEPT, RELATIVE TO WHAT THE FILES SHARE. Each file's place is its
 * workspace-relative path with the directories common to the whole set taken
 * off, so a folder of files arrives as that folder's tree and an upload's
 * dated attachment directory never crosses. Nor does the random folder the web
 * chat gives each upload, which would otherwise split two files attached
 * together over two folders. One file is its name alone. The
 * leaf is the person's own name for the file when there is one, because that is
 * what they would look for at the far end.
 *
 * NOTHING HERE IS A SECURITY BOUNDARY. The component validates every path again
 * on both instances and the receiver's `publish` resolves each one under its
 * own inbox. This is the difference between a set that is offered and a set
 * that is refused, nothing more, and its test holds every output against the
 * component's own validator so the two cannot drift.
 */

import path from "node:path";
import { webUploadOwnFolder } from "../../sessions/inbound-media-dir.js";

/**
 * Names that are not files on Windows, with or without an extension.
 *
 * `CON`, `NUL`, `AUX`, `PRN`, `COM1`-`COM9` and `LPT1`-`LPT9` are devices: a
 * write to `NUL.txt` succeeds and stores nothing, and `CON` reads from the
 * console. Checked on the STEM, because the rule applies whatever follows the
 * first dot.
 */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * The characters that make a name read as something it is not.
 *
 * The bidirectional overrides and isolates. `U+202E` in `invoice<RLO>fdp.exe`
 * renders as `invoicexe.pdf` in every listing a person reads, and the name is
 * what the workspace stores and what the person clicks.
 */
// eslint-disable-next-line no-misleading-character-class
const BIDI_CONTROLS = /[‎‏‪-‮⁦-⁩]/g;

/**
 * The peer's display name as one safe filename segment.
 *
 * A peer names what the file is CALLED and never where it goes. Separators,
 * dot segments and control characters are replaced rather than rejected,
 * because a receiver refusing a transfer over a colon in a filename is a worse
 * product than one that stores it under a sane name; what must not survive is
 * anything that changes which directory the file lands in, anything that makes
 * the name read as a different name, and anything that is not a file at all on
 * a platform this runtime also runs on.
 *
 * TRAILING DOTS AND SPACES GO, because Windows drops them silently: `report.txt.`
 * and `report.txt ` both open `report.txt` there, so two shares that look
 * different would be one file, and a name a person read would not be the name on
 * disk.
 */
export function a2aSafeAttachmentName(raw: string | undefined, fallback: string): string {
  const base = path.basename((raw ?? "").replace(/\\/g, "/"));
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/:*?"<>|]/g, "_")
    .replace(BIDI_CONTROLS, "")
    .replace(/^\.+/, "")
    .trim()
    // After the trim, so a name ending in a dot and a space loses both.
    .replace(/[. ]+$/, "");
  const trimmed = cleaned.slice(0, 120).replace(/[. ]+$/, "");
  if (!trimmed) {
    return fallback;
  }
  // Prefixed rather than rejected, for the same reason the separators are
  // replaced: the file is stored under a sane name instead of the transfer
  // failing over what somebody called something.
  const stem = trimmed.slice(0, trimmed.indexOf(".") === -1 ? trimmed.length : trimmed.indexOf("."));
  return WINDOWS_DEVICE_NAME.test(stem) ? `_${trimmed}` : trimmed;
}

/** A set's relative paths may be this long in UTF-8. The component's `LIMITS.pathBytes`, pinned in the test. */
const RELATIVE_PATH_MAX_BYTES = 1024;

/** What the component refuses anywhere in a path and `a2aSafeAttachmentName` does not already replace. */
const REFUSED_ANYWHERE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu;

/** The superscript digits the component also reads as a device number (`COM\u00b9`). */
const SUPERSCRIPT_DEVICE = /^(com|lpt)[\u00b9\u00b2\u00b3](?:\.|$)/i;

function safeSegment(raw: string, fallback: string): string {
  let cleaned = a2aSafeAttachmentName(raw.normalize("NFC").replace(REFUSED_ANYWHERE, ""), fallback);
  // The length cut counts UTF-16 units, so it can halve a pair and leave a lone surrogate behind.
  const whole = cleaned.replace(REFUSED_ANYWHERE, "");
  if (whole !== cleaned) {
    cleaned = a2aSafeAttachmentName(whole, fallback);
  }
  return SUPERSCRIPT_DEVICE.test(cleaned) ? `_${cleaned}` : cleaned;
}

function segmentsOf(relativePath: string): string[] {
  return relativePath
    .replace(/\\/g, "/")
    .split("/")
    .filter((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** The directories a file is in, without an upload's own random folder: that one means nothing to anybody. */
function directoriesOf(segments: readonly string[]): string[] {
  const directories = segments.slice(0, -1);
  return webUploadOwnFolder(directories.join("/")) ? directories.slice(0, -1) : directories;
}

function withSuffix(leaf: string, attempt: number): string {
  const dot = leaf.lastIndexOf(".");
  return dot <= 0 ? `${leaf} (${attempt})` : `${leaf.slice(0, dot)} (${attempt})${leaf.slice(dot)}`;
}

/** One file of a set, as this instance knows it. */
export type A2aTransferNamedFile = {
  /** Workspace-relative. */
  path: string;
  /** The person's own name for it, when they gave one. */
  fileName?: string;
};

/**
 * One relative path per file, in order, that the component will take as a set.
 *
 * Never throws and never drops a file: a name with nothing usable left in it
 * becomes `file`, and a collision gets a number.
 */
export function a2aSafeTransferRelativePaths(files: readonly A2aTransferNamedFile[]): string[] {
  const split = files.map((file) => segmentsOf(file.path));
  const directories = split.map(directoriesOf);
  // The directories EVERY file shares. One file shares all of its own.
  let shared = directories[0]?.length ?? 0;
  for (const directory of directories) {
    let same = 0;
    while (same < shared && same < directory.length && directory[same] === directories[0][same]) {
      same += 1;
    }
    shared = same;
  }

  // The first spelling of a directory is every file's spelling of it, so `Docs/` and `docs/` are one folder.
  const spelling = new Map<string, string>();
  const candidates = files.map((file, index) => {
    const kept: string[] = [];
    for (const raw of directories[index].slice(shared)) {
      const safe = safeSegment(raw, "folder");
      const key = [...kept, safe].join("/").toLowerCase();
      const first = spelling.get(key) ?? safe;
      spelling.set(key, first);
      kept.push(first);
    }
    const leaf = safeSegment(file.fileName?.trim() || split[index].at(-1) || "", "file");
    const whole = [...kept, leaf].join("/");
    // A path the component would refuse for its LENGTH keeps its name and loses its place.
    return Buffer.byteLength(whole) > RELATIVE_PATH_MAX_BYTES - 16 ? { kept: [] as string[], leaf } : { kept, leaf };
  });

  const folders = new Set<string>();
  for (const { kept } of candidates) {
    for (let depth = 1; depth <= kept.length; depth += 1) {
      folders.add(kept.slice(0, depth).join("/").toLowerCase());
    }
  }
  const taken = new Set<string>();
  return candidates.map(({ kept, leaf }) => {
    let attempt = 1;
    let relativePath = [...kept, leaf].join("/");
    // Case-blind, as the component compares them, against every name given out AND every folder in the set.
    while (taken.has(relativePath.toLowerCase()) || folders.has(relativePath.toLowerCase())) {
      attempt += 1;
      relativePath = [...kept, withSuffix(leaf, attempt)].join("/");
    }
    taken.add(relativePath.toLowerCase());
    return relativePath;
  });
}
