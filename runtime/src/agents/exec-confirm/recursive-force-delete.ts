import {
  effectiveProgramIndex,
  isDynamicProgramWord,
  isRecursiveForceDelete,
  mentionsRecursiveForceDelete,
  programNameOf,
  runsCode,
  segmentHasDynamicProgramWord,
  segmentMayRecursivelyForceDelete,
} from "../../canon/exec-permission-modes.js";
import type { ExecCommandSegment } from "../../infra/exec-approvals-analysis.js";
import { COMPOUND_KEYWORDS, looselyDeletesRecursively } from "./loose-delete-scan.js";
import { ATTACHED_REDIRECT, BARE_REDIRECT, pinnedToPlainDelete } from "./pinned-arguments.js";
import type { ClassOperands, ConfirmLine, ExecConfirmClass } from "./types.js";

/**
 * The first confirm class: a recursive forced delete (`rm` with a recursive
 * and a force flag, however spelled or hidden). Detection is the reading the
 * permission modes have used since 2026-09-24 (section 4 of the plan): the
 * text scan, every parsed segment's argv (an `rm` with an argument from an
 * expansion counts unless the line pins that argument), and, when the parse
 * was refused, a program came from an expansion or a here-document feeds a
 * shell, a looser scan of each simple command whose program is or could be
 * `rm` (`loose-delete-scan.ts`).
 */

function argvOf(segment: ExecCommandSegment): readonly string[] {
  return segment.resolution?.effectiveArgv ?? segment.argv;
}

function matchesRecursiveForceDelete(line: ConfirmLine): boolean {
  if (mentionsRecursiveForceDelete(line.command)) {
    return true;
  }
  const segments = line.segments ?? [];
  if (
    segments.some((segment) =>
      segmentMayRecursivelyForceDelete(argvOf(segment), { programDynamic: segment.programDynamic }),
    )
  ) {
    return true;
  }
  // An rm argument from an expansion or a glob could be `-rf`, unless the line
  // pins it (pinned-arguments.ts). Until 2026-10-30 any expansion counted, so `TMPF=/tmp/x.jpg ...
  // rm -f "$TMPF"` was asked about as a recursive forced delete (mai, an agent
  // tidying one temporary file).
  if (
    segments.some(
      (segment) =>
        segment.argDynamic === true &&
        programNameOf(argvOf(segment)[0] ?? "") === "rm" &&
        !pinnedToPlainDelete(line.command, segments, segment),
    )
  ) {
    return true;
  }
  // A dynamic program word is not always the segment's first word: a launcher
  // builtin (`command $c`, `env $c`) runs the inner program.
  const programDynamic = segments.some((segment) =>
    segmentHasDynamicProgramWord(argvOf(segment), segment.programDynamic),
  );
  // A here-document that feeds a shell or interpreter runs its body as code.
  const heredocToRunner = segments.some(
    (segment) => segment.heredoc === true && runsCode(programNameOf(argvOf(segment)[0] ?? "")),
  );
  return (line.segments === null || programDynamic || heredocToRunner) && looselyDeletesRecursively(line.command);
}

/** A word with its quotes and escapes taken out, for judging flags and program names. */
function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/u;
/** What ends a `find -exec` command; no operand. */
const EXEC_TERMINATORS = new Set([";", "+"]);
/** The `find` actions that run the next word as a program. */
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/**
 * Where a program the line builds sits: a dynamic word in the program's place,
 * past launchers (`sudo $c`, `env $c`), or after a `find -exec`. A dynamic
 * argument to a fixed program (`file "$f"`) is no program; until 2026-10-30 it
 * was taken for one, and every command with a `$` argument was listed as "may
 * be rm".
 */
function dynamicProgramIndex(words: readonly string[]): number {
  // A segment's raw words keep the `{`, `do` or `then` that opens it.
  let start = 0;
  while (start < words.length && COMPOUND_KEYWORDS.has(words[start] ?? "")) {
    start += 1;
  }
  const found = effectiveProgramIndex(words.slice(start).map((word) => bare(word)));
  const program = found < 0 ? -1 : start + found;
  return words.findIndex(
    (word, index) =>
      isDynamicProgramWord(word) && (index === program || FIND_EXEC_ACTIONS.has(bare(words[index - 1] ?? ""))),
  );
}

/**
 * The operands of one simple command if it is a recursive forced delete: the
 * words after `rm` that are not flags or redirections. For a program the line
 * builds at run time (`$c -rf zz`), the words after it. Null when the command
 * is no recursive forced delete.
 */
function recursiveForceDeleteOperands(words: readonly string[], segment?: ExecCommandSegment): ClassOperands | null {
  let start = 0;
  while (start < words.length && ASSIGNMENT.test(words[start] ?? "")) {
    start += 1;
  }
  const rest = words.slice(start);
  let program = rest.findIndex((word) => programNameOf(bare(word)) === "rm");
  const dynamic = program < 0;
  if (dynamic) {
    program = dynamicProgramIndex(rest);
    if (program < 0) {
      return null;
    }
  }
  const notes: string[] = [];
  const before = rest.slice(0, program).map((word) => bare(word));
  if (before.some((word) => programNameOf(word) === "xargs")) {
    notes.push("xargs adds more operands from its input, which are known only when it runs");
  }
  const fromFind = before.some((word) => FIND_EXEC_ACTIONS.has(word));
  if (dynamic) {
    notes.push("the program is built when the line runs, so it may be rm");
  }
  const flags: string[] = [];
  const operands: string[] = [];
  let afterDoubleDash = false;
  const after = rest.slice(program + 1);
  for (let index = 0; index < after.length; index += 1) {
    const word = after[index] ?? "";
    const plain = bare(word);
    if (!afterDoubleDash && BARE_REDIRECT.test(word)) {
      index += 1;
      continue;
    }
    if (!afterDoubleDash && ATTACHED_REDIRECT.test(word)) {
      continue;
    }
    if (!afterDoubleDash && plain === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && plain.startsWith("-") && plain !== "-") {
      flags.push(plain);
      continue;
    }
    if (fromFind && (plain === "{}" || EXEC_TERMINATORS.has(plain))) {
      continue;
    }
    operands.push(word);
  }
  if (fromFind) {
    notes.push("find passes the paths it finds, which are known only when it runs");
  }
  if (!isRecursiveForceDelete(["rm", ...flags]) && segment?.argDynamic !== true) {
    return null;
  }
  return { operands, notes };
}

export const RECURSIVE_FORCE_DELETE: ExecConfirmClass = {
  id: "recursive-force-delete",
  label: "recursive forced delete",
  matches: matchesRecursiveForceDelete,
  operandsOf: recursiveForceDeleteOperands,
  checklist: [
    "Check that each target is the path you mean, above all any outside your workspace or listed as unresolved.",
    "Check the symlinks: a target that ends in / removes what its link points to, not the link.",
    "Consider a dry run first, such as ls -la on a target or find <target> -maxdepth 2 -print.",
    "Give a short reason for the delete in reason when you confirm.",
  ],
};
