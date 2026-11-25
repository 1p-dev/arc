/**
 * What `arc.records.list` needs from a git checkout, read from the files in
 * its `.git` folder rather than by running git: git reads the checkout's own
 * config, and a config an agent can write can name a program git runs. Pure
 * parsers over text the walk (`walk.ts`) reads.
 *
 * An origin URL can carry a token (`https://x-access-token:...@github.com/...`),
 * so the URL never leaves `githubOwnerRepo`: only the owner and repository
 * name parsed from its path do, and nothing here logs.
 *
 * Every file parsed here is one an agent can write, so each parser works on
 * bounded text (the walk caps the files, `LINE_MAX_CHARS` each line,
 * `REMOTE_URL_MAX_CHARS` the URL) and is plain string handling (split on the
 * first `=`, trim, compare): no pattern runs over text an agent wrote, so none
 * can backtrack over it.
 */

import { hasControlOrInvisibleCharacter } from "../../shared/text/control-characters.js";

export type OwnerRepo = { owner: string; repo: string };

/** `refs/heads/` and a branch name of up to six folders. */
export const MAX_REF_SEGMENTS = 8;
/** A folder name is at most this many bytes on any file system git runs on; one longer cannot be opened. */
const NAME_MAX_BYTES = 255;
/** A line of a git file longer than this is not read: a URL is capped below it, and a ref name is a few dozen. */
export const LINE_MAX_CHARS = 2_100;

/**
 * A remote URL longer than this names no repository this reads (a GitHub URL is under 150 characters), so it is not
 * parsed: a config an agent can write must not hand the parsers a long string.
 */
export const REMOTE_URL_MAX_CHARS = 2_048;
/** The hosts a GitHub repository is reached at, as `url` in an item says: the only remotes that match. */
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

type Remote = { host: string; path: string };

const isSpace = (char: string): boolean => char.trim() === "";

function hasSpace(text: string): boolean {
  for (const char of text) {
    if (isSpace(char)) {
      return true;
    }
  }
  return false;
}

/** The whitespace-separated words of a line, by a scan. */
function wordsOf(text: string): string[] {
  const words: string[] = [];
  let start = -1;
  for (let at = 0; at <= text.length; at += 1) {
    const char = at < text.length ? text.charAt(at) : " ";
    if (isSpace(char)) {
      if (start >= 0) {
        words.push(text.slice(start, at));
        start = -1;
      }
    } else if (start < 0) {
      start = at;
    }
  }
  return words;
}

function isHex(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) {
      return false;
    }
  }
  return true;
}

/** A git object name: 40 hex digits, or 64 for SHA-256. */
function isSha(text: string): boolean {
  return (text.length === 40 || text.length === 64) && isHex(text);
}

/** An owner or repository segment's characters: letters, digits, dot, dash and underscore. */
function isNameChars(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    const letterOrDigit = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!letterOrDigit && code !== 46 && code !== 45 && code !== 95) {
      return false;
    }
  }
  return true;
}

const startsWithLetterOrDigit = (text: string): boolean => {
  const code = text.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};

/** `user@host:path`, the form git calls scp-like: `user` and `host` have no space, slash or colon, `path` does not start with one. */
function parseScp(text: string): Remote | null {
  const at = text.indexOf("@");
  const colon = at < 0 ? -1 : text.indexOf(":", at + 1);
  if (at < 1 || colon < 0) {
    return null;
  }
  const user = text.slice(0, at);
  const host = text.slice(at + 1, colon);
  const path = text.slice(colon + 1);
  const plain = (name: string) => !hasSpace(name) && !name.includes("/") && !name.includes(":");
  if (!plain(user) || host === "" || !plain(host) || path === "" || path.startsWith("/")) {
    return null;
  }
  return { host: host.toLowerCase(), path };
}

/** The host and path of a remote URL: `git@host:owner/repo.git`, `ssh://...`, `https://user:token@host/...`. */
function parseRemote(url: string): Remote | null {
  // A URL a reader of GitHub URLs meets is a line of printable text: a control or invisible character (the tab and
  // line breaks `new URL` would silently drop included) makes it something else.
  if (url.length > REMOTE_URL_MAX_CHARS || hasControlOrInvisibleCharacter(url)) {
    return null;
  }
  const trimmed = url.trim();
  const scp = parseScp(trimmed);
  if (scp) {
    return scp;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "file:"
      ? null
      : { host: parsed.hostname.toLowerCase(), path: decodeURIComponent(parsed.pathname) };
  } catch {
    return null;
  }
}

/** The text without the slashes at either end, by a scan. */
function trimSlashes(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 47) {
    start += 1;
  }
  while (end > start && text.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return text.slice(start, end);
}

const withoutGitSuffix = (path: string): string =>
  path.length >= 4 && path.slice(-4).toLowerCase() === ".git" ? path.slice(0, -4) : path;

/** An owner: one or more slash-separated names, each starting with a letter or digit. */
function isOwner(owner: string): boolean {
  return owner
    .split("/")
    .every((segment) => segment !== "" && startsWithLetterOrDigit(segment) && isNameChars(segment));
}

function ownerRepoOfPath(path: string): OwnerRepo | null {
  const segments = withoutGitSuffix(trimSlashes(path)).split("/");
  const repo = segments.pop() ?? "";
  const owner = segments.join("/");
  if (!isOwner(owner) || repo === "" || !isNameChars(repo) || owner.includes("..") || repo === "." || repo === "..") {
    return null;
  }
  return { owner, repo };
}

/** The owner and repository a remote URL names on any host, or null when it names none this reads. */
export function remoteOwnerRepo(url: string): OwnerRepo | null {
  const remote = parseRemote(url);
  return remote ? ownerRepoOfPath(remote.path) : null;
}

/**
 * The owner and repository a remote URL names when it is a GitHub remote, else null. An item's `url` is a GitHub
 * page, so a checkout whose origin is `gitlab.com/example-org/private-repo` is another repository with the same name.
 */
export function githubOwnerRepo(url: string): OwnerRepo | null {
  const remote = parseRemote(url);
  return remote && GITHUB_HOSTS.has(remote.host) ? ownerRepoOfPath(remote.path) : null;
}

/** Whether a checkout's origin names the same repository as a memory space's facts (GitHub names fold case). */
export function sameRepository(left: OwnerRepo, right: OwnerRepo): boolean {
  return left.owner.toLowerCase() === right.owner.toLowerCase() && left.repo.toLowerCase() === right.repo.toLowerCase();
}

/** `[remote "origin"]`, with any space the format allows inside the brackets. */
function isOriginHeader(line: string): boolean {
  if (!line.startsWith("[") || !line.endsWith("]")) {
    return false;
  }
  const words = wordsOf(line.slice(1, -1));
  return words.length === 2 && words[0] === "remote" && words[1] === '"origin"';
}

/** The text after the first `=` of a `key = value` line when the key is `key`, else null. */
function valueOfKey(line: string, key: string): string | null {
  const equals = line.indexOf("=");
  return equals >= 0 && line.slice(0, equals).trim() === key ? line.slice(equals + 1).trim() : null;
}

/** The `url` of `[remote "origin"]` in a git config's text, or null. A line over `LINE_MAX_CHARS` is not read. */
export function originUrlOfConfig(text: string): string | null {
  let inOrigin = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = line.length <= LINE_MAX_CHARS && isOriginHeader(line);
      continue;
    }
    const value = inOrigin && line.length <= LINE_MAX_CHARS ? valueOfKey(line, "url") : null;
    if (value && !hasControlOrInvisibleCharacter(value)) {
      return value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
    }
  }
  return null;
}

/** What `.git/HEAD` says: a detached sha, or the branch ref it points at. */
export type HeadOf = { sha: string } | { ref: string } | null;

/** What every branch ref starts with. */
export const REFS_HEADS = "refs/heads/";

export function readHead(text: string): HeadOf {
  const line = text.trim();
  if (line.length > LINE_MAX_CHARS) {
    return null;
  }
  if (isSha(line)) {
    return { sha: line };
  }
  const ref = line.startsWith("ref:") ? line.slice(4).trim() : "";
  if (!ref.startsWith(REFS_HEADS) || ref.length === REFS_HEADS.length || hasSpace(ref)) {
    return null;
  }
  const parts = ref.split("/");
  // Each segment is a folder the walk holds open on its way to the ref, so a ref is at most a few deep. A NUL in a
  // name would make Node throw when the walk opens it, and a name past the system's limit makes `lstat` fail: either
  // would fail the whole call.
  const plain =
    !parts.some((part) => part === "" || part === "." || part === ".." || Buffer.byteLength(part) > NAME_MAX_BYTES) &&
    !ref.includes("\0");
  return parts.length <= MAX_REF_SEGMENTS && plain ? { ref } : null;
}

/** The sha a ref has in a `packed-refs` text, or null. A line over `LINE_MAX_CHARS` is not read. */
export function shaInPackedRefs(text: string, ref: string): string | null {
  for (const raw of text.split("\n")) {
    if (raw.length > LINE_MAX_CHARS) {
      continue;
    }
    const [sha, name] = wordsOf(raw);
    if (name === ref && sha && isSha(sha)) {
      return sha;
    }
  }
  return null;
}

/** A loose ref file's sha, or null. */
export function shaOfRefFile(text: string): string | null {
  const line = text.trim();
  return isSha(line) ? line : null;
}
