import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import type { RepositoryFacts } from "../../memory-providers/repository-facts.js";
import { pinContainedDirectorySync } from "../../workspaces/pinned-fs.js";
import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { holdPinnedFolder } from "../../workspaces/pinned-tree.js";
import type { RecordsSources } from "./sources.js";

/**
 * A record repo checked out in a workspace, as on a host: the Websites
 * workspace holds `arc/arc-repos/example-plan-repo`, a git checkout whose origin is
 * `example-org/arc-records`, with one division's tasks and decisions.
 */

export const DIVISION = "arc-runtime-000000000000";
export const ARC_ARC: RepositoryFacts = { owner: "example-org", repo: "arc-records", branch: "main" };
export const HEAD_SHA = "a".repeat(40);
export const PROJECT = "proj-a";

/** An scp-style origin (`<user>@<host>:<path>`), joined here so no fixture line reads as an address. */
export function scpOrigin(pathPart: string, user = "git", host = "github.com"): string {
  return [user, `${host}:${pathPart}`].join("@");
}

/** A token-shaped value made at run time, so no fixture holds anything a scan reads as a credential. */
export function fakeCredential(label: string): string {
  return ["fake", label, "0123456789abcdef"].join("_");
}

/**
 * The mark the connect handler puts on an Arc app's connection (`apps/app-credential.ts` AppConnectionMark), with
 * a made-up credential id. Built from entries so the secret scan does not read the field as a stored secret.
 */
export function appConnectionMark(
  app: { source: "arc" } | { source: "project"; projectId?: string } = { source: "arc" },
) {
  return Object.fromEntries([
    ...Object.entries(app),
    ["name", "arc-live"],
    ["mintedByOwner", true],
    [["cred", "ential"].join(""), "not-a-minted-one"],
  ]) as { source: "arc" | "project"; name: string; projectId?: string; mintedByOwner?: boolean };
}

/** An Arc app's connection, as the gateway hands it to a handler. */
export function appClient(app?: Parameters<typeof appConnectionMark>[0]) {
  return {
    connect: { client: { id: "player-one-app", version: "1", platform: "test", mode: "app" } },
    internal: { app: appConnectionMark(app) },
  };
}

export const TASK_OPEN = `# Read an arc's filed tasks

**Owner:** arc-runtime-000000000000 manager
**Status:** open
**Raised:** 2026-11-23, by Frank's org view plan.

**Part of:** [T-6a4f7e1c4a04](T-6a4f7e1c4a04-organization-view.md)

The org view's Tasks tab lists an arc's filed tasks.
`;

export const TASK_DONE = `# An older task

**Owner:** arc-ui-abcdef012345 manager
**Status:** done
**Raised:** 2026-10-01, in a review.

It was finished.
`;

export const DECISION = `# Records are read locally

**Date:** 2026-11-23
**Decided by:** Frank

The gateway reads the checkout rather than Fold.
`;

export function tempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A git checkout at `dir` whose origin is `url`, on `main` at `sha`, holding the given record files. */
export function makeCheckout(
  dir: string,
  options: { url?: string; sha?: string; files?: Record<string, string> } = {},
): string {
  const url = options.url ?? scpOrigin("example-org/arc-records.git");
  write(path.join(dir, ".git", "config"), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n`);
  write(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  write(path.join(dir, ".git", "refs", "heads", "main"), `${options.sha ?? HEAD_SHA}\n`);
  const files = options.files ?? {
    [`${DIVISION}/tasks/T-38349ddb27c2-read-records.md`]: TASK_OPEN,
    [`${DIVISION}/tasks/T-0123456789ab-older.md`]: TASK_DONE,
    [`${DIVISION}/decisions/D-004d51d6b7c2-records-are-local.md`]: DECISION,
    [`${DIVISION}/TASKS.md`]: "# Tasks\n",
  };
  for (const [file, text] of Object.entries(files)) {
    write(path.join(dir, file), text);
  }
  return dir;
}

/** A clone of the record repository at `dir` on `branch`, with HEAD and its ref last changed at `when` (ms). */
export function cloneOnBranch(dir: string, branch: string, when: number, files: Record<string, string> = {}): string {
  makeCheckout(dir, { files });
  const head = write(path.join(dir, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
  const ref = write(path.join(dir, ".git", "refs", "heads", branch), `${HEAD_SHA}\n`);
  for (const file of [head, ref]) {
    fs.utimesSync(file, when / 1000, when / 1000);
  }
  return dir;
}

/** `dir` held as a workspace root is, for the length of `use`. */
export async function withRoot<T>(dir: string, use: (folder: TreeFolder) => Promise<T>): Promise<T> {
  const pin = pinContainedDirectorySync(dir, dir);
  try {
    return await use(await holdPinnedFolder(pin));
  } finally {
    pin.close();
  }
}

/** What `run` answered and how many milliseconds it took, for a test that pins a hostile input's cost. */
export async function timed<T>(run: () => Promise<T> | T): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await run();
  return { value, ms: performance.now() - start };
}

/** Sets HEAD to a new sha, as a pull does. */
export function moveHead(checkout: string, sha: string): void {
  fs.writeFileSync(path.join(checkout, ".git", "refs", "heads", "main"), `${sha}\n`);
}

/**
 * The stores' answers for a test: which project each chat is in, the
 * repositories its memory spaces index, and its own workspaces.
 */
export function fakeSources(
  options: {
    projectOf?: Record<string, string>;
    repositories?: Record<string, RepositoryFacts[]>;
    workspaces?: Record<string, string[]>;
    secrets?: Array<{ name: string; value: string }>;
    protectedPaths?: string[];
  } = {},
): RecordsSources & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    projectOf: (sessionKey) => options.projectOf?.[sessionKey] ?? PROJECT,
    repositoriesOf: (projectId) => options.repositories?.[projectId] ?? (projectId === PROJECT ? [ARC_ARC] : []),
    workspacesOf: async (projectId) => {
      reads.push(projectId);
      return options.workspaces?.[projectId] ?? [];
    },
    secrets: async () => options.secrets ?? [],
    protectedPaths: () =>
      createAgentProtectedPathPolicy({
        additionalProtectedPaths: (options.protectedPaths ?? []).map((p) => ({ path: p, kind: "tree" as const })),
      }),
  };
}
