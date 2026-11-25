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
 * bounded text (the walk caps the files, `REMOTE_URL_MAX_CHARS` the URL) and
 * uses no regex that backtracks over a long run of one character.
 */

export type OwnerRepo = { owner: string; repo: string };

const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const REPO = /^[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** `refs/heads/` and a branch name of up to six folders. */
export const MAX_REF_SEGMENTS = 8;

/**
 * A remote URL longer than this names no repository this reads (a GitHub URL is under 150 characters), so it is not
 * parsed: a config an agent can write must not hand the parsers a long string.
 */
export const REMOTE_URL_MAX_CHARS = 2_048;
/** The hosts a GitHub repository is reached at, as `url` in an item says: the only remotes that match. */
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

type Remote = { host: string; path: string };

/** The host and path of a remote URL: `git@host:owner/repo.git`, `ssh://...`, `https://user:token@host/...`. */
function parseRemote(url: string): Remote | null {
  if (url.length > REMOTE_URL_MAX_CHARS) {
    return null;
  }
  const trimmed = url.trim();
  const scp = /^[^\s/@:]+@([^\s/:]+):(?!\/)(.+)$/.exec(trimmed);
  if (scp) {
    return { host: scp[1].toLowerCase(), path: scp[2] };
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

/** The text without the slashes at either end, by a scan: a regex over a hostile run of slashes is quadratic. */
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

function ownerRepoOfPath(path: string): OwnerRepo | null {
  const segments = trimSlashes(path)
    .replace(/\.git$/i, "")
    .split("/");
  const repo = segments.pop() ?? "";
  const owner = segments.join("/");
  if (!OWNER.test(owner) || !REPO.test(repo) || owner.includes("..") || repo === "." || repo === "..") {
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

/** The `url` of `[remote "origin"]` in a git config's text, or null. */
export function originUrlOfConfig(text: string): string | null {
  let inOrigin = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      inOrigin = /^\[\s*remote\s+"origin"\s*\]$/.test(line);
      continue;
    }
    const url = inOrigin ? /^url\s*=\s*(.+)$/.exec(line) : null;
    if (url) {
      return url[1].trim().replace(/^"(.*)"$/, "$1");
    }
  }
  return null;
}

/** What `.git/HEAD` says: a detached sha, or the branch ref it points at. */
export type HeadOf = { sha: string } | { ref: string } | null;

export function readHead(text: string): HeadOf {
  const line = text.trim();
  if (SHA.test(line)) {
    return { sha: line };
  }
  const ref = /^ref:\s*(refs\/heads\/[^\s]+)$/.exec(line)?.[1];
  const parts = ref?.split("/") ?? [];
  // Each segment is a folder the walk holds open on its way to the ref, so a ref is at most a few deep.
  // A NUL in a name would make Node throw when the walk opens it, which would fail the whole call.
  const plain = !parts.some((part) => part === "" || part === "." || part === "..") && !ref?.includes("\0");
  return ref && parts.length <= MAX_REF_SEGMENTS && plain ? { ref } : null;
}

/** The sha a ref has in a `packed-refs` text, or null. */
export function shaInPackedRefs(text: string, ref: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && sha && SHA.test(sha)) {
      return sha;
    }
  }
  return null;
}

/** A loose ref file's sha, or null. */
export function shaOfRefFile(text: string): string | null {
  const line = text.trim();
  return SHA.test(line) ? line : null;
}
