/**
 * Reading the few files of a checkout's `.git` folder that
 * `arc.records.list` needs (`config`, `HEAD`, the ref HEAD names, and
 * `packed-refs`), through the held `.git` folder and within a cap each. Every
 * one is a file an agent can write, so each read is counted against the
 * search's byte budget (`walk.ts`) and the text goes to the pure parsers of
 * `git-facts.ts`.
 */

import type { TreeFolder } from "../../workspaces/pinned-tree-folders.js";
import { type PlainRead, readPlain, withSubfolder } from "./folders.js";
import {
  githubOwnerRepo,
  type OwnerRepo,
  originUrlOfConfig,
  readHead,
  shaInPackedRefs,
  shaOfRefFile,
} from "./git-facts.js";

/** A real `.git/config` is a few hundred bytes; one past this is not read. */
export const GIT_CONFIG_MAX_BYTES = 64 * 1024;
/** `.git/HEAD` and a loose ref are one line. */
export const GIT_HEAD_MAX_BYTES = 1024;
const PACKED_REFS_MAX_BYTES = 1024 * 1024;
const REFS_HEADS = "refs/heads/";

/** What may still be read; every git file read takes its length from it. */
export type ByteBudget = { bytes: number };

/** What HEAD says of a checkout. */
export type HeadFacts = {
  /** The sha HEAD stands at, or null when it cannot be read. */
  head: string | null;
  /** The branch HEAD is on, or null when detached or unread. */
  branch: string | null;
  /** When HEAD or the ref it names last changed (ms since the epoch); 0 when neither was read. */
  touched: number;
};

export const NO_HEAD: HeadFacts = { head: null, branch: null, touched: 0 };

/** A git file's text, counted against the budget. */
async function readGitFile(folder: TreeFolder, name: string, max: number, budget?: ByteBudget): Promise<PlainRead> {
  const read = await readPlain(folder, name, max);
  if (budget && read.kind === "text") {
    budget.bytes -= read.bytes.length;
  }
  return read;
}

type Sha = { sha: string; mtimeMs: number };

/** The sha `ref` (`refs/heads/...`) has in the `.git` folder `git`: its loose file, else `packed-refs`. */
async function shaOfRef(git: TreeFolder, ref: string, budget?: ByteBudget): Promise<Sha | null> {
  const readLoose = async (folder: TreeFolder, rest: string[]): Promise<Sha | null> => {
    if (rest.length === 1) {
      const read = await readGitFile(folder, rest[0], GIT_HEAD_MAX_BYTES, budget);
      const sha = read.kind === "text" ? shaOfRefFile(read.bytes.toString("utf8")) : null;
      return read.kind === "text" && sha ? { sha, mtimeMs: read.mtimeMs } : null;
    }
    return await withSubfolder(folder, rest[0], (sub) => readLoose(sub, rest.slice(1)));
  };
  const loose = await readLoose(git, ref.split("/"));
  if (loose) {
    return loose;
  }
  const packed = await readGitFile(git, "packed-refs", PACKED_REFS_MAX_BYTES, budget);
  const sha = packed.kind === "text" ? shaInPackedRefs(packed.bytes.toString("utf8"), ref) : null;
  return packed.kind === "text" && sha ? { sha, mtimeMs: packed.mtimeMs } : null;
}

/** The GitHub repository `config` names as origin, or null (no config, one past its cap, no GitHub origin). */
export async function readOrigin(git: TreeFolder, budget?: ByteBudget): Promise<OwnerRepo | null> {
  const config = await readGitFile(git, "config", GIT_CONFIG_MAX_BYTES, budget);
  const url = config.kind === "text" ? originUrlOfConfig(config.bytes.toString("utf8")) : null;
  return url === null ? null : githubOwnerRepo(url);
}

/** The sha HEAD stands at and the branch it is on, with when either last changed. */
export async function readHeadFacts(git: TreeFolder, budget?: ByteBudget): Promise<HeadFacts> {
  const read = await readGitFile(git, "HEAD", GIT_HEAD_MAX_BYTES, budget);
  if (read.kind !== "text") {
    return NO_HEAD;
  }
  const head = readHead(read.bytes.toString("utf8"));
  if (!head) {
    return { ...NO_HEAD, touched: read.mtimeMs };
  }
  if ("sha" in head) {
    return { head: head.sha, branch: null, touched: read.mtimeMs };
  }
  const ref = await shaOfRef(git, head.ref, budget);
  return {
    head: ref?.sha ?? null,
    branch: head.ref.slice(REFS_HEADS.length),
    touched: Math.max(read.mtimeMs, ref?.mtimeMs ?? 0),
  };
}
