import type { ExecCommandSegment } from "../../infra/exec-approvals-analysis.js";

/**
 * The shapes the agent-confirm gate shares between its parts
 * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 4 as amended by
 * the operator on 2026-10-20).
 */

/** The confirm classes there are; each is one entry in `EXEC_CONFIRM_CLASSES`. */
export type ExecConfirmClassId = "recursive-force-delete";

/** A command line as the gate reads it: the text, and the allowlist parser's complete parse (null when it refused). */
export type ConfirmLine = {
  command: string;
  segments: ExecCommandSegment[] | null;
};

/** What a class reads from one simple command: the words it would act on, as written. */
export type ClassOperands = {
  operands: string[];
  /** Why some of what it acts on cannot be named before it runs (`xargs` input, `find`'s `{}`). */
  notes: string[];
};

/**
 * One kind of command that needs the agent's own confirmation. Adding a kind is
 * adding one of these to `EXEC_CONFIRM_CLASSES`; the gate does the rest
 * (resolving the operands, the facts, the hard stops and the token).
 */
export type ExecConfirmClass = {
  id: ExecConfirmClassId;
  /**
   * What the agent's result and the log call this line, after "a": "recursive
   * forced delete" where the line shows one, else what is known about it.
   */
  labelOf: (line: ConfirmLine) => string;
  /** Whether the line runs a command of this class anywhere in it. */
  matches: (line: ConfirmLine) => boolean;
  /**
   * For one simple command given as quote-kept words: the operands it acts on,
   * or null when the command is not of this class.
   */
  operandsOf: (words: readonly string[], segment?: ExecCommandSegment) => ClassOperands | null;
  /** What the agent checks before it confirms. */
  checklist: readonly string[];
};

/** An operand word, with the working directory and variables in force where it sits. */
export type OperandRef = {
  word: string;
  /** The directory it is relative to; null when the line changes directory in a way that cannot be followed. */
  cwd: string | null;
  variable: (name: string) => string | undefined | null;
};

/** Something the gate could not pin down, which the agent is asked to treat with extra care. */
export type UnresolvedOperand = {
  operand: string;
  reason: string;
};
