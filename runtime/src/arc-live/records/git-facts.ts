/**
 * What `arc.records.list` needs from a git checkout, read from the files in
 * its `.git` folder rather than by running git: git reads the checkout's own
 * config, and a config an agent can write can name a program git runs. Pure
 * parsers over text the walk (`walk.ts`) reads.
 *
 * An origin URL can carry a token (`https://x-access-token:...@github.com/...`),
 * so the URL never leaves `remoteOwnerRepo`: only the owner and repository
 * name parsed from its path do, and nothing here logs.
 */

export type OwnerRepo = { owner: string; repo: string };

const OWNER = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const REPO = /^[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** `refs/heads/` and a branch name of up to six folders. */
export const MAX_REF_SEGMENTS = 8;

/** The path part of a remote URL: `git@host:owner/repo.git`, `ssh://...`, `https://user:token@host/...`. */
function remotePath(url: string): string | null {
  const scp = /^[^\s/@:]+@[^\s/:]+:(?!\/)(.+)$/.exec(url);
  if (scp) {
    return scp[1];
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "file:" ? null : decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
}

/** The owner and repository a remote URL names, or null when it names none this reads. */
export function remoteOwnerRepo(url: string): OwnerRepo | null {
  const path = remotePath(url.trim());
  if (!path) {
    return null;
  }
  const segments = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .split("/");
  const repo = segments.pop() ?? "";
  const owner = segments.join("/");
  if (!OWNER.test(owner) || !REPO.test(repo) || owner.includes("..") || repo === "." || repo === "..") {
    return null;
  }
  return { owner, repo };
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
  return ref && parts.length <= MAX_REF_SEGMENTS && !parts.some((part) => part === "" || part === "." || part === "..")
    ? { ref }
    : null;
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
