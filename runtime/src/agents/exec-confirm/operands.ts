import path from "node:path";
import { programNameOf, SHELL_PROGRAMS } from "../../canon/exec-permission-modes.js";
import { analyzeCompleteShellCommand } from "../../infra/exec-approvals-allowlist.js";
import { isDirectoryBuiltinSegment } from "../../infra/exec-approvals-analysis.js";
import { blankQuotedHeredocBodies } from "./data-regions.js";
import { lexShellWords } from "./shell-lex.js";
import { resolveShellWord } from "./shell-words.js";
import type { ConfirmLine, ExecConfirmClass, OperandRef, UnresolvedOperand } from "./types.js";

/**
 * Walk a line in order and collect the operands a confirm class acts on, each
 * with the working directory and the variables in force where it sits: a
 * top-level `cd` with a literal target is followed, a top-level `NAME=value`
 * with a value that can be worked out is remembered, and `sh -c '...'` is read
 * inside. Anything the walk cannot follow makes the operands it affects
 * unresolved rather than guessed.
 */

export type OperandScan = {
  refs: OperandRef[];
  unresolved: UnresolvedOperand[];
};

export type OperandContext = {
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  /**
   * Inside `sh -c '...'`: the variables as the outer line leaves them. The
   * parse has dropped the quotes, so whether the outer shell expanded a name
   * before the inner one ran is unknown, and a name the outer line sets is
   * therefore unknown inside it.
   */
  inherited?: (name: string) => string | undefined | null;
};

/** How deep `sh -c '...'` is read into. */
const MAX_SHELL_DEPTH = 2;
const WHOLE_LINE = "(the whole line)";

/**
 * Whether the line may set `name` somewhere the walk does not follow: a word
 * `name` that is not a `$name` or `${name}` reference, beyond the assignments
 * the walk itself tracked (`for name in`, `read name`, `export name=`).
 * Quoted here-document bodies are data, not mentions
 * (`blankQuotedHeredocBodies`).
 */
function countBareNames(command: string, name: string): number {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return [...command.matchAll(new RegExp(`(?<![\\w$\\{])${escaped}(?!\\w)`, "gu"))].length;
}

function clip(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

/** A variable's value from outside the line being read. */
function base(context: OperandContext, name: string): string | undefined | null {
  return context.inherited ? context.inherited(name) : context.env[name];
}

function textFallback(
  cls: ExecConfirmClass,
  command: string,
  context: OperandContext,
): { refs: OperandRef[]; notes: string[] } {
  const pieces = lexShellWords(command, { pieces: true });
  const changesDirectory = pieces.some((words) => ["cd", "pushd", "popd"].includes(words[0] ?? ""));
  const mentionText = blankQuotedHeredocBodies(command);
  const variable = (name: string) => (countBareNames(mentionText, name) > 0 ? null : base(context, name));
  const refs: OperandRef[] = [];
  const notes: string[] = [];
  for (const words of pieces) {
    const found = cls.operandsOf(words);
    if (!found) {
      continue;
    }
    for (const word of found.operands) {
      refs.push({ word, cwd: changesDirectory ? null : context.cwd, variable });
    }
    notes.push(...found.notes);
  }
  return { refs, notes };
}

export function collectOperands(
  cls: ExecConfirmClass,
  line: ConfirmLine,
  context: OperandContext,
  depth = 0,
): OperandScan {
  const unresolved: UnresolvedOperand[] = [];
  const refs: OperandRef[] = [];
  if (line.segments === null) {
    const fallback = textFallback(cls, line.command, context);
    unresolved.push({
      operand: WHOLE_LINE,
      reason: "the line's shape could not be read in full, so it may act on more than the targets listed",
    });
    unresolved.push(...fallback.notes.map((reason) => ({ operand: WHOLE_LINE, reason })));
    return { refs: fallback.refs, unresolved };
  }
  const segments = line.segments;
  const mentionText = blankQuotedHeredocBodies(line.command);
  // A `cd` inside a loop, a conditional or a substitution moves later and
  // earlier iterations alike, so nothing nested has a known directory then.
  const nestedChdir = segments.some((segment) => segment.nested && isDirectoryBuiltinSegment(segment));
  let cwd: string | null = context.cwd;
  const assigned = new Map<string, string | null>();
  const tracked = new Map<string, number>();
  const scopeNow = () => {
    const snapshot = new Map(assigned);
    const here = cwd;
    return (name: string): string | undefined | null => {
      if (countBareNames(mentionText, name) > (tracked.get(name) ?? 0)) {
        return null;
      }
      if (snapshot.has(name)) {
        return snapshot.get(name) ?? null;
      }
      if (name === "PWD") {
        return here;
      }
      return base(context, name);
    };
  };
  for (const segment of segments) {
    const words = lexShellWords(segment.raw)[0] ?? [];
    const program = segment.argv[0] ?? "";
    if (isDirectoryBuiltinSegment(segment)) {
      if (segment.nested) {
        continue;
      }
      const target = words.slice(1).find((word) => !/^-[LPe@]+$/u.test(word));
      if (program !== "cd") {
        cwd = null;
      } else if (target === undefined) {
        cwd = context.env.HOME ?? null;
      } else {
        const resolved = resolveShellWord(target, { variable: scopeNow() });
        cwd =
          resolved.kind === "literal" && resolved.value !== "-"
            ? path.isAbsolute(resolved.value)
              ? path.resolve(resolved.value)
              : cwd === null
                ? null
                : path.resolve(cwd, resolved.value)
            : null;
      }
      continue;
    }
    if (words.length > 0 && words.every((word) => /^[A-Za-z_]\w*=/u.test(word)) && segment.resolution === null) {
      for (const word of words) {
        const name = word.slice(0, word.indexOf("="));
        tracked.set(name, (tracked.get(name) ?? 0) + 1);
        const resolved = resolveShellWord(word.slice(name.length + 1), { variable: scopeNow() });
        assigned.set(
          name,
          segment.nested
            ? null
            : resolved.kind === "literal"
              ? resolved.value
              : resolved.kind === "none"
                ? ""
                : resolved.kind === "glob"
                  ? resolved.pattern.replace(/\\(.)/gsu, "$1")
                  : null,
        );
      }
      continue;
    }
    const argv = segment.resolution?.effectiveArgv ?? segment.argv;
    const dashC = argv.indexOf("-c");
    if (SHELL_PROGRAMS.has(programNameOf(argv[0] ?? "")) && dashC > 0 && typeof argv[dashC + 1] === "string") {
      const script = argv[dashC + 1] ?? "";
      if (depth >= MAX_SHELL_DEPTH) {
        unresolved.push({ operand: clip(segment.raw), reason: "a shell runs a shell runs a shell, read no deeper" });
        continue;
      }
      const inner = collectOperands(
        cls,
        {
          command: script,
          segments: analyzeCompleteShellCommand({
            command: script,
            cwd: cwd ?? context.cwd,
            env: context.env,
            platform: context.platform,
          }),
        },
        {
          ...context,
          cwd: cwd ?? context.cwd,
          inherited: (name) => (countBareNames(mentionText, name) > 0 ? null : base(context, name)),
        },
        depth + 1,
      );
      refs.push(...inner.refs.map((ref) => (cwd === null ? { ...ref, cwd: null } : ref)));
      unresolved.push(...inner.unresolved);
      continue;
    }
    const found = cls.operandsOf(words, segment);
    if (!found) {
      continue;
    }
    const variable = scopeNow();
    const here = segment.nested && nestedChdir ? null : cwd;
    for (const word of found.operands) {
      refs.push({ word, cwd: here, variable });
    }
    unresolved.push(...found.notes.map((reason) => ({ operand: clip(segment.raw), reason })));
  }
  // A here-document that feeds a shell, or a command the parse could not see
  // into, can hold operands no segment shows: read the text too, and say so.
  if (segments.some((segment) => segment.heredoc === true)) {
    const fallback = textFallback(cls, line.command, context);
    const seen = new Set(refs.map((ref) => ref.word));
    refs.push(...fallback.refs.filter((ref) => !seen.has(ref.word)));
  }
  if (refs.length === 0 && unresolved.length === 0) {
    unresolved.push({
      operand: WHOLE_LINE,
      reason: "the command is put together when the line runs, so what it deletes is known only then",
    });
  }
  return { refs, unresolved };
}
