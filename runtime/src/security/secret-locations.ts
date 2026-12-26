/**
 * The places on a computer where credentials are kept: key folders, sign-in stores, browser profiles and cookie
 * stores, password managers, keyrings, shell histories, `.env` files. One list, for every check that must not let an
 * outside party read them without the operator's own yes. Today that is a device take-on's read
 * (`agents/tools/policy/device-take-over.ts`): a read here goes to the operator's
 * card, every other read stays on the agent's own confirm.
 *
 * Pure, with no imports, so any check can use it without pulling in policy code.
 *
 * To add a place: put a folder or file name that is a secret wherever it sits in `SECRET_PATH_PARTS`; a run of folders
 * that is one only together (an app's profile path) in `SECRET_PATH_SEQUENCES`, lower case with `/`; a file-name
 * pattern in `SECRET_FILE_NAMES`. Add a path for it to `secret-locations.test.ts`. Matching is on what the computer
 * opens: any case, `\\` or `/`, Windows trailing dots and spaces and stream names stripped, and an 8.3 short name
 * (`SSH~1`) counted as one, since which long name it stands for cannot be told here. Callers evaluating paths on a
 * paired computer resolve the canonical path before calling this check.
 *
 * Not the same list as `namesSecretBearingFile` (`workspaces/protected-names.ts`), which decides what a published
 * site folder never serves (a `.git`, `.ssh`, `.npmrc` or `.env` inside the folder, `.env.example` allowed): that one
 * is about a workspace's own files, this one about a whole computer.
 */

const SECRET_PATH_PARTS: ReadonlySet<string> = new Set([
  ".ssh",
  ".gnupg",
  ".gpg",
  ".1p",
  ".player-one",
  ".config",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".password-store",
  ".netrc",
  ".git-credentials",
  ".npmrc",
  ".pypirc",
  ".claude",
  ".codex",
  ".gemini",
  ".cursor",
  "keychains",
  "keyrings",
  "credentials",
  "protect",
  "vault",
]);
const SECRET_PATH_SEQUENCES: readonly string[] = [
  "google/chrome",
  "chromium",
  "bravesoftware",
  "vivaldi",
  "yandex/yandexbrowser",
  "application support/arc",
  "github cli",
  "microsoft/edge",
  "mozilla/firefox",
  ".mozilla",
  "library/cookies",
  "1password",
  "bitwarden",
  "keepass",
  "lastpass",
  // VS Code's (and its forks') secret store.
  "code/user/globalstorage",
  "code - insiders/user/globalstorage",
  "cursor/user/globalstorage",
];
const SECRET_FILE_NAMES =
  /^(\.env(\..*)?|cookies(-journal)?|id_(rsa|dsa|ecdsa|ed25519)(_sk)?|login data(-journal)?|web data|local state|key[34]\.db|logins\.json|cert9\.db|\.?[^/]*_history(\.txt)?|\.history|.*\.(pem|key|p12|pfx|kdbx|keychain(-db)?))$/u;
/** Folders known by how their name starts: the Arc browser's Windows package (`TheBrowserCompany.Arc_…`). */
const SECRET_PART_PREFIXES: readonly string[] = ["thebrowsercompany.arc"];
/** A Windows 8.3 short name (`SSH~1`): which long name it stands for cannot be told here, so it is treated as one. */
const SHORT_NAME = /~\d+(\.[^./]*)?$/u;

/** Pure. Whether a path names a place credentials are kept, or a file of them, on any computer. */
export function pathIsSecretLocation(path: unknown): boolean {
  if (typeof path !== "string" || !path.trim()) {
    return false;
  }
  const parts = path
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\\/gu, "/")
    .split("/")
    // Windows opens `.ssh.` and `.ssh ` as `.ssh`, and `id_rsa:stream` as a stream of `id_rsa`: match what it opens.
    .map((part, index) => (index === 0 ? part : part.replace(/:.*$/u, "")).trim().replace(/[. ]+$/u, ""))
    .filter((part) => part !== "");
  const joined = `/${parts.join("/")}/`;
  return (
    parts.some((part) => SECRET_PATH_PARTS.has(part) || SECRET_FILE_NAMES.test(part) || SHORT_NAME.test(part)) ||
    SECRET_PATH_SEQUENCES.some((sequence) => joined.includes(`/${sequence}/`)) ||
    parts.some((part) => SECRET_PART_PREFIXES.some((prefix) => part.startsWith(prefix)))
  );
}
