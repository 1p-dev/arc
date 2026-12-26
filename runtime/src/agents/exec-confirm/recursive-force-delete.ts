import {
  isDynamicProgramWord,
  isRecursiveForceDelete,
  mentionsRecursiveForceDelete,
  programNameOf,
  runsCode,
  segmentMayRecursivelyForceDelete,
  SHELL_PROGRAMS,
} from "../../canon/exec-permission-modes.js";
import type { ExecCommandSegment } from "../../infra/exec-approvals-analysis.js";
import { blankShellData } from "./data-regions.js";
import { looselyDeletesRecursively } from "./loose-delete-scan.js";
import { pinnedToPlainDelete } from "./pinned-arguments.js";
import { ATTACHED_REDIRECT, BARE_REDIRECT, FIND_EXEC_ACTIONS, programPlaces } from "./program-places.js";
import { isRmSubcommand } from "./rm-subcommand.js";
import type { ClassOperands, ConfirmLine, ExecConfirmClass } from "./types.js";

/**
 * The first confirm class: a recursive forced delete (`rm` with a recursive
 * and a force flag, however spelled or hidden). Detection is the reading the
 * permission modes have used since 2026-09-24 (section 4 of the plan): the
 * text scan, every parsed segment's argv (an `rm` with an argument from an
 * expansion counts unless the line pins that argument), and a looser scan of
 * each simple command whose program is or could be `rm`
 * (`loose-delete-scan.ts`) when the parse was refused, a program came from an
 * expansion, a here-document feeds a shell, or a shell or an interpreter is
 * handed code in an argument.
 */

const RUNS_CODE_ARG = new Set(["eval", "flock", "runuser", "ssh", "su"]);

function argvOf(segment: ExecCommandSegment): readonly string[] {
  return segment.resolution?.effectiveArgv ?? segment.argv;
}

/** Whether one of the programs a segment runs passes the test: its own past launchers, or a `find -exec` one. */
function runsProgram(segment: ExecCommandSegment, test: (word: string) => boolean): boolean {
  const argv = argvOf(segment);
  return programPlaces(argv).some((place) => test(argv[place] ?? ""));
}

/**
 * A line that turns aliases on and defines one can run `rm` with flags no
 * word of it shows (`alias rm='rm -r'`, then `rm -f old.log zz`).
 */
function aliasesMayDelete(command: string): boolean {
  const plain = command.replace(/['"\\]/gu, "");
  return /\bexpand_aliases\b/u.test(plain) && /\balias\b/u.test(plain) && /\brm\b/u.test(plain);
}

function matchesRecursiveForceDelete(line: ConfirmLine): boolean {
  // The text scans read the line with its data blanked: quoted arguments of
  // non-code/non-rm commands and non-shell here-document bodies
  // (data-regions.ts). The parsed segments below are judged from the parse as
  // before.
  const text = blankShellData(line.command);
  if (mentionsRecursiveForceDelete(text) || aliasesMayDelete(text)) {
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
  // pins it (pinned-arguments.ts). Until 2026-10-30 any expansion counted, so
  // `TMPF=/tmp/x.jpg ... rm -f "$TMPF"` was asked about as a recursive forced
  // delete (mai, an agent tidying one temporary file); and only an rm in the
  // first word was read, so `sudo rm -f "$X"` was not asked about at all. The
  // parse keeps a `$"-r"` word as `$-r` and calls it no expansion.
  if (
    segments.some(
      (segment) =>
        (segment.argDynamic === true || /\$['"]/u.test(segment.raw)) &&
        runsProgram(segment, (word) => programNameOf(word) === "rm") &&
        !pinnedToPlainDelete(line.command, segments, segment),
    )
  ) {
    return true;
  }
  // A dynamic program word is not always the segment's first word: a launcher
  // builtin (`command $c`, `env $c`) or `find -exec $c` runs it.
  const programDynamic = segments.some(
    (segment) => segment.programDynamic === true || runsProgram(segment, isDynamicProgramWord),
  );
  // A here-document that feeds a shell or interpreter runs its body as code.
  const heredocToRunner = segments.some(
    (segment) =>
      segment.heredoc === true &&
      runsProgram(segment, (word) => {
        const name = programNameOf(word);
        return runsCode(name) || name === "ssh" || name === "su" || name === "runuser";
      }),
  );
  // A pipeline whose output feeds a shell (`echo "rm -f ~/\$X zz" | bash`, `cat <<EOF | sh`)
  // executes earlier segments' output as code; the loose scan reads the blanked line whole.
  const pipedToShell =
    segments.length > 1 &&
    /(?<!\|)\|(?!\|)/u.test(text) &&
    segments.slice(1).some((segment) =>
      runsProgram(segment, (word) => {
        const name = programNameOf(word);
        return (
          SHELL_PROGRAMS.has(name) ||
          name === "pwsh" ||
          name === "powershell" ||
          name === "ssh" ||
          name === "su" ||
          name === "runuser"
        );
      }),
    );
  if (
    (line.segments === null || programDynamic || heredocToRunner || pipedToShell) &&
    looselyDeletesRecursively(text)
  ) {
    return true;
  }
  // Code handed to a shell, an interpreter, `eval`, or `ssh` (`bash -c "rm -f $X zz"`)
  // is one word to the parse; the loose scan reads it as code, data blanked where the
  // segment is found in the line.
  return segments.some(
    (segment) =>
      runsProgram(segment, (word) => {
        const name = programNameOf(word);
        return runsCode(name) || RUNS_CODE_ARG.has(name);
      }) && looselyDeletesRecursively(blankedRaw(line.command, text, segment.raw)),
  );
}

/**
 * What to call a held line. Many are held only because an rm argument, or the
 * line itself, cannot be read before it runs (`rm -f $a $b` with two `mktemp`
 * names); calling those recursive sent agents looking for a `-r` that was not
 * there (mai, December 2026).
 */
function labelOf(line: ConfirmLine): string {
  if (
    mentionsRecursiveForceDelete(blankShellData(line.command)) ||
    line.segments?.some((segment) => isRecursiveForceDelete(argvOf(segment)))
  ) {
    return "recursive forced delete";
  }
  return line.segments === null
    ? "delete in a line that could not be read in full"
    : "delete that may be recursive and forced";
}

/**
 * A segment's raw text as it reads in the blanked line. The parse records no
 * offset for a segment, and its raw text drops backslash-newlines, so the place
 * is taken only when the raw text occurs exactly once in the line; otherwise
 * the segment is read as it is, unblanked (a missed clear, never a missed hold).
 */
function blankedRaw(command: string, text: string, raw: string): string {
  const at = command.indexOf(raw);
  if (at < 0 || command.indexOf(raw, at + 1) >= 0) {
    return raw;
  }
  return text.slice(at, at + raw.length);
}

/** A word with its quotes and escapes taken out, for judging flags and program names. */
function bare(word: string): string {
  return word.replace(/['"\\]/gu, "");
}

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/u;
/** What ends a `find -exec` command; no operand. */
const EXEC_TERMINATORS = new Set([";", "+"]);

/**
 * Where a program the line builds sits: a dynamic word in the program's place,
 * past launchers (`sudo $c`, `env $c`), or after a `find -exec`. A dynamic
 * argument to a fixed program (`file "$f"`) is no program; until 2026-10-30 it
 * was taken for one, and every command with a `$` argument was listed as "may
 * be rm".
 */
function dynamicProgramIndex(words: readonly string[]): number {
  return programPlaces(words).find((place) => isDynamicProgramWord(words[place] ?? "")) ?? -1;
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
  // The rm a launcher runs, not a launcher option value named rm (`env -u rm -- rm -rf x`).
  const isRm = (word: string) => programNameOf(bare(word)) === "rm";
  let program = programPlaces(rest).find((place) => isRm(rest[place] ?? "")) ?? rest.findIndex(isRm);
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
  // An argument known only at run time could be a flag, but not for `docker rm
  // $id` or `git rm $f`: beside a real delete, those are no targets of it.
  const mayBeFlagged = segment?.argDynamic === true && !isRmSubcommand(rest, program);
  if (!isRecursiveForceDelete(["rm", ...flags]) && !mayBeFlagged) {
    return null;
  }
  return { operands, notes };
}

export const RECURSIVE_FORCE_DELETE: ExecConfirmClass = {
  id: "recursive-force-delete",
  labelOf,
  matches: matchesRecursiveForceDelete,
  operandsOf: recursiveForceDeleteOperands,
  checklist: [
    "Check that each target is the path you mean, above all any outside your workspace or listed as unresolved.",
    "Check the symlinks: a target that ends in / removes what its link points to, not the link.",
    "Consider a dry run first, such as ls -la on a target or find <target> -maxdepth 2 -print.",
    "Give a short reason for the delete in reason when you confirm.",
  ],
};
