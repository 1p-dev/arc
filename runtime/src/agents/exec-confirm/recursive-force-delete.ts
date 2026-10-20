import {
  isDynamicProgramWord,
  isRecursiveForceDelete,
  mentionsRecursiveForceDelete,
  programNameOf,
  runsCode,
  segmentHasDynamicProgramWord,
  segmentMayRecursivelyForceDelete,
} from "../../canon/exec-permission-modes.js";
import type { ExecCommandSegment } from "../../infra/exec-approvals-analysis.js";
import { looselyDeletesRecursively } from "./loose-delete-scan.js";
import type { ClassOperands, ConfirmLine, ExecConfirmClass } from "./types.js";

/**
 * The first confirm class: a recursive forced delete (`rm` with a recursive
 * and a force flag, however spelled or hidden). Detection is the reading the
 * permission modes have used since 2026-09-24 (section 4 of the plan): the
 * text scan, every parsed segment's argv, and, when the parse was refused, a
 * program came from an expansion or a here-document feeds a shell, a looser
 * scan of each simple command whose program is or could be `rm`
 * (`loose-delete-scan.ts`).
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
      segmentMayRecursivelyForceDelete(argvOf(segment), {
        programDynamic: segment.programDynamic,
        argDynamic: segment.argDynamic,
      }),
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
const ATTACHED_REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)./u;
const BARE_REDIRECT = /^\d*(?:>>?|<<?<?|>\||&>>?|>&|<&)$/u;
/** What ends a `find -exec` command; no operand. */
const EXEC_TERMINATORS = new Set([";", "+"]);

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
    program = rest.findIndex((word) => isDynamicProgramWord(word));
    if (program < 0) {
      return null;
    }
  }
  const notes: string[] = [];
  const before = rest.slice(0, program).map((word) => bare(word));
  if (before.some((word) => programNameOf(word) === "xargs")) {
    notes.push("xargs adds more operands from its input, which are known only when it runs");
  }
  const fromFind = before.some((word) => ["-exec", "-execdir", "-ok", "-okdir"].includes(word));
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
