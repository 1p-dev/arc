// What kind of thing a step names, and the colour it wears. A step's label is
// a verb and, after the separator, the thing it works on: a skill, a tool, a
// file, a command, a query, a URL or a plain name. The line colours those
// words by kind and the log colours the same words in the same palette, so
// the kind reads at a glance (operator, 2026-09-06: "skill name might be
// a colour, and a tool name another colour").

export type ProgressHintKind = "skill" | "tool" | "file" | "command" | "query" | "url" | "name" | "action";

/** The thing a step names, typed. */
export type ProgressHint = { text: string; kind: ProgressHintKind };

/** The separator between a step's verb and the thing it names. */
export const PROGRESS_HINT_SEPARATOR = " · ";

/**
 * Classes for the thing a step names, on the line and in the log (the page's
 * own theme, light and dark). Skills
 * and tools sit far apart on the wheel, violet against orange, since those
 * two are the ones read side by side (operator, 2026-09-06: "skills and tools
 * should look more different"); commands take a cool grey so they stay clear
 * of the orange.
 */
export const PROGRESS_HINT_LINE_CLASS: Record<ProgressHintKind, string> = {
  skill: "text-violet-600 dark:text-violet-400",
  tool: "text-orange-600 dark:text-orange-400",
  file: "text-emerald-600 dark:text-emerald-400",
  command: "text-slate-600 dark:text-slate-400",
  query: "text-fuchsia-600 dark:text-fuchsia-400",
  url: "text-cyan-600 dark:text-cyan-400",
  name: "text-foreground",
  // What a node or the vault was asked to do (the tool's action and its
  // subject): the tools' colour, at the operator's word.
  action: "text-orange-600 dark:text-orange-400",
};

/**
 * A label in its parts for rendering: the verb, the thing it names, and any
 * suffix the label carries after it (a repeat number). Labels without a typed
 * hint come back whole.
 */
export function splitProgressLabel(
  label: string,
  verb: string | undefined,
  hint: ProgressHint | undefined,
): { verb: string; hint: ProgressHint; suffix: string } | null {
  if (!verb || !hint) return null;
  const head = `${verb}${PROGRESS_HINT_SEPARATOR}${hint.text}`;
  if (!label.startsWith(head)) return null;
  return { verb, hint, suffix: label.slice(head.length) };
}
