/**
 * Which files a hydrated search may inline a span from. It inlines without
 * the agent asking, so a hit's path decides alone; a refused note is a
 * pointer, which the agent can still open with the read tool under that
 * tool's own policy.
 *
 * Nothing hidden, secret or write-only is inlined from anywhere: no segment
 * that starts with a dot (`.env`, `.git/`, `.ssh/`, the `.1p/` and
 * `.openclaw/` state), no credential or key store by name (the backup's
 * `isSecretPath`, which also keeps them out of an archive and off a card:
 * auth-profiles.json, the device and node stores, `*.pem`, `*.key`, a
 * `credentials/` folder), and not the file a jailed agent writes and never
 * reads back (`isAgentWriteOnlyWorkspaceFile`). From this host's disk a note
 * is also prose: Markdown, plain text, reStructuredText or AsciiDoc, never
 * source or config. The file tools' policy on canonical store locations
 * (`infra/agent-protected-path.ts`) is checked on the opened file as well,
 * through span.runtime.ts.
 *
 * The rules read a path relative to the root it is read from, never the
 * absolute one: a root may itself sit under a dot folder (`~/.1p/...`).
 */

import path from "node:path";
import { isSecretPath } from "../../backup/pack-files.js";
import { isAgentWriteOnlyWorkspaceFile } from "../../canon/agent-write-only-workspace-files.js";
import { hasControlOrInvisibleCharacter } from "../../shared/text/control-characters.js";

/** The extensions a memory note is written in. */
const NOTE_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".markdown", ".txt", ".rst", ".adoc"]);

/**
 * A path's segments as a file system that folds them may open them: in
 * Unicode's compatibility form (a fullwidth `．ｅｎｖ` is `.env`), lower case,
 * and without characters that draw as nothing. Null for a path with a control
 * or invisible character (`shared/text/control-characters.ts`).
 */
function foldedSegments(relativePath: string): string[] | null {
  if (relativePath === "" || hasControlOrInvisibleCharacter(relativePath)) {
    return null;
  }
  return relativePath.split(/[\\/]/).map((segment) =>
    segment
      .normalize("NFKC")
      .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
      .toLowerCase(),
  );
}

/**
 * A segment that is hidden, empty, or ends in a dot or a space, which Windows
 * drops (`.env.` and `auth-profiles.json ` open the store without them).
 */
function isHiddenOrAmbiguous(segment: string): boolean {
  return segment === "" || segment.startsWith(".") || /[. ]$/.test(segment);
}

/** True when the path names anything hidden, secret or write-only, however its name is spelt. */
export function namesProtectedFile(relativePath: string): boolean {
  const segments = foldedSegments(relativePath);
  if (!segments || segments.some(isHiddenOrAmbiguous)) {
    return true;
  }
  const folded = segments.join("/");
  return isSecretPath(folded) || isAgentWriteOnlyWorkspaceFile(folded);
}

/** True when a file on this host may give a span: a note, in prose, and nothing protected. */
export function isNotePath(relativePath: string): boolean {
  if (namesProtectedFile(relativePath)) {
    return false;
  }
  const name = foldedSegments(relativePath)?.at(-1) ?? "";
  return NOTE_EXTENSIONS.has(path.posix.extname(name));
}
