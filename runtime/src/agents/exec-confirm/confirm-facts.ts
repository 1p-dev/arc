import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { deadlineSignal } from "../../infra/timeout.js";
import { anchorByIdentity, resolveAnchorIdentities, type AnchorIdentity } from "./anchor-identity.js";
import { expandGlob } from "./glob.js";
import {
  anchorReachedByPattern,
  anchorRemovedBy,
  leavesWorkspaceThroughLink,
  protectedPathRefusal,
  type HardStopAnchor,
} from "./hard-stops.js";
import { collectOperands, type OperandContext } from "./operands.js";
import { escapeGlob, resolveShellWord } from "./shell-words.js";
import { gatherTargetFacts, type TargetFacts, type WalkBudget } from "./target-facts.js";
import type { ConfirmLine, ExecConfirmClass, UnresolvedOperand } from "./types.js";

/**
 * Everything the gate knows about what a confirm-class command would act on:
 * each operand resolved (globs listed, variables expanded where that is safe),
 * the facts about each target, what could not be resolved, whether a hard stop
 * applies, and a fingerprint the token is bound to.
 */

/** How long the gate may spend reading the filesystem for one command. */
const FACTS_DEADLINE_MS = 1_500;
/** How many directory entries the walks may read in total. */
const MAX_ENTRIES_WALKED = 20_000;
/** How many paths one pattern may expand to before the rest are left unlisted. */
const MAX_GLOB_MATCHES = 1_000;

export type ConfirmFacts = {
  targets: TargetFacts[];
  unresolved: UnresolvedOperand[];
  /** Why no confirmation can unlock this command, or absent. */
  hardStop?: string;
  /** A target outside the workspace, or one that could not be resolved. */
  extraCare: boolean;
  fingerprint: string;
};

function describe(target: string, label: string, anchor: string): string {
  return target === anchor ? `${target} is ${label}` : `${target} holds ${label} (${anchor})`;
}

async function hardStopFor(
  facts: TargetFacts,
  anchors: readonly HardStopAnchor[],
  identities: () => Promise<ReadonlyMap<string, AnchorIdentity>>,
  workspaceRoots: readonly string[],
): Promise<string | undefined> {
  for (const candidate of new Set([facts.path, facts.removes])) {
    const anchor = anchorRemovedBy(candidate, anchors);
    if (anchor) {
      return describe(candidate, anchor.label, anchor.path);
    }
  }
  // By identity too: a bind mount or a case variant spells an anchor otherwise.
  // A link is removed as itself, so only a real entry is compared.
  const removed = await fs.lstat(facts.removes).catch(() => null);
  if (removed && !removed.isSymbolicLink()) {
    const hit = anchorByIdentity(`${removed.dev}:${removed.ino}`, await identities());
    if (hit) {
      return hit.self
        ? `${facts.removes} is the same folder as ${hit.anchor.label} (${hit.anchor.path})`
        : `${facts.removes} is the same folder as ${hit.path}, which holds ${hit.anchor.label} (${hit.anchor.path})`;
    }
  }
  if (leavesWorkspaceThroughLink(facts, workspaceRoots)) {
    return `${facts.path} is inside the workspace, but a symlink takes the delete out of it, to ${facts.removes}`;
  }
  for (const candidate of new Set([facts.path, facts.removes])) {
    const refusal = await protectedPathRefusal(candidate);
    if (refusal) {
      return `${candidate} is a protected path: ${refusal}`;
    }
  }
  return undefined;
}

async function identityOf(dir: string): Promise<string> {
  const stat = await fs.lstat(dir).catch(() => null);
  const real = await fs.realpath(dir).catch(() => dir);
  return stat ? `${stat.dev}:${stat.ino}:${real}` : `absent:${real}`;
}

/** What the token is bound to: what each target is now, not how big it is. */
function fingerprintOf(cwdIdentity: string, targets: readonly TargetFacts[], unresolved: readonly UnresolvedOperand[]) {
  const shape = targets
    .map((target) => [
      target.path,
      target.removes,
      target.identity,
      target.kind ?? "",
      target.symlink?.destination ?? "",
    ])
    .toSorted((left, right) => (left[0] ?? "").localeCompare(right[0] ?? ""));
  return createHash("sha256")
    .update(JSON.stringify({ cwd: cwdIdentity, targets: shape, unresolved: unresolved.map((entry) => entry.operand) }))
    .digest("hex");
}

export async function gatherConfirmFacts(params: {
  cls: ExecConfirmClass;
  line: ConfirmLine;
  context: OperandContext;
  workspaceRoots: readonly string[];
  anchors: readonly HardStopAnchor[];
}): Promise<ConfirmFacts> {
  const scan = collectOperands(params.cls, params.line, params.context);
  const unresolved = [...scan.unresolved];
  // A workspace reached through a link (`/data/ws` -> `/mnt/ws`) is still the
  // workspace when a target's real path is compared with it.
  const workspaceRoots = [
    ...new Set([
      ...params.workspaceRoots,
      ...(await Promise.all(params.workspaceRoots.map(async (root) => await fs.realpath(root).catch(() => root)))),
    ]),
  ];
  const targets: TargetFacts[] = [];
  let hardStop: string | undefined;
  const deadline = deadlineSignal({ timeoutMs: FACTS_DEADLINE_MS, label: "exec confirm facts" });
  const budget: WalkBudget = { entriesLeft: MAX_ENTRIES_WALKED, signal: deadline.signal };
  const seen = new Set<string>();
  let identities: Promise<ReadonlyMap<string, AnchorIdentity>> | undefined;
  const anchorIdentities = () => (identities ??= resolveAnchorIdentities(params.anchors));
  const addTarget = async (operand: string, rawPath: string, pattern?: string) => {
    const key = `${operand}\u0000${rawPath}`;
    // Once a hard stop is found the answer is a refusal, so nothing more is read.
    if (seen.has(key) || hardStop) {
      return;
    }
    seen.add(key);
    // The path as written is checked before anything under it is walked.
    const named = path.resolve(rawPath);
    const anchor = anchorRemovedBy(named, params.anchors);
    if (anchor) {
      hardStop = describe(named, anchor.label, anchor.path);
      return;
    }
    const facts = await gatherTargetFacts({ operand, rawPath, workspaceRoots, budget, pattern });
    targets.push(facts);
    hardStop ??= await hardStopFor(facts, params.anchors, anchorIdentities, workspaceRoots);
  };
  try {
    for (const ref of scan.refs) {
      if (hardStop) {
        break;
      }
      const resolved = resolveShellWord(ref.word, { variable: ref.variable });
      if (resolved.kind === "none") {
        continue;
      }
      if (resolved.kind === "unresolved") {
        unresolved.push({ operand: ref.word, reason: resolved.reason });
        continue;
      }
      // A variable that expands to a flag (`f=-rf; rm $f dir`) is a flag.
      if (resolved.kind === "literal" && resolved.value.startsWith("-") && /[$`]/u.test(ref.word)) {
        continue;
      }
      const written = resolved.kind === "literal" ? resolved.value : resolved.pattern;
      const absolute = written.startsWith("/");
      if (!absolute && ref.cwd === null) {
        unresolved.push({
          operand: ref.word,
          reason: "the line changes folder before this, to one that is known only when it runs",
        });
        continue;
      }
      if (resolved.kind === "literal") {
        await addTarget(ref.word, absolute ? written : `${ref.cwd}/${written}`);
        continue;
      }
      const pattern = absolute ? written : `${escapeGlob(ref.cwd ?? "")}/${written}`;
      const reached = anchorReachedByPattern(pattern, params.anchors);
      if (reached) {
        hardStop ??=
          reached.matched === reached.anchor.path
            ? `the pattern ${ref.word} can match ${reached.anchor.label} (${reached.matched})`
            : `the pattern ${ref.word} can match ${reached.matched}, which holds ${reached.anchor.label} (${reached.anchor.path})`;
      }
      const expansion = await expandGlob(pattern, {
        maxMatches: MAX_GLOB_MATCHES,
        maxEntriesRead: MAX_ENTRIES_WALKED,
        signal: deadline.signal,
      });
      if (expansion.truncated) {
        unresolved.push({ operand: ref.word, reason: "the pattern matches more than could be listed here" });
      }
      if (expansion.matches.length === 0) {
        // Bash passes a pattern that matches nothing as it is written.
        await addTarget(ref.word, pattern.replace(/\\(.)/gsu, "$1"), ref.word);
      }
      for (const match of expansion.matches) {
        await addTarget(ref.word, match, ref.word);
      }
    }
  } finally {
    deadline.clear();
  }
  const extraCare = unresolved.length > 0 || targets.some((target) => !target.inWorkspace);
  const cwdIdentity = await identityOf(path.resolve(params.context.cwd));
  return {
    targets,
    unresolved,
    ...(hardStop ? { hardStop } : {}),
    extraCare,
    fingerprint: fingerprintOf(cwdIdentity, targets, unresolved),
  };
}
