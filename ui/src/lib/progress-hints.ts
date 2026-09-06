// What kind of thing a step names, and the colour it wears. A step's label is
// a verb and, after the separator, the thing it works on: a skill, a tool, a
// file, a command, a query, a URL or a plain name. The line colours those
// words by kind and the log colours the same words in its console palette,
// so the kind reads at a glance (operator, 2026-09-06: "skill name might be
// a colour, and a tool name another colour").

export type ProgressHintKind = "skill" | "tool" | "file" | "command" | "query" | "url" | "name";

/** The thing a step names, typed. */
export type ProgressHint = { text: string; kind: ProgressHintKind };

/** The separator between a step's verb and the thing it names. */
export const PROGRESS_HINT_SEPARATOR = " · ";

/** Classes for the words on the progress line (the page's own theme). */
export const PROGRESS_HINT_LINE_CLASS: Record<ProgressHintKind, string> = {
  skill: "text-violet-600 dark:text-violet-400",
  tool: "text-sky-600 dark:text-sky-400",
  file: "text-emerald-600 dark:text-emerald-400",
  command: "text-amber-600 dark:text-amber-400",
  query: "text-fuchsia-600 dark:text-fuchsia-400",
  url: "text-cyan-600 dark:text-cyan-400",
  name: "text-foreground",
};

/** Classes for the same words in the log's dark console. */
export const PROGRESS_HINT_CONSOLE_CLASS: Record<ProgressHintKind, string> = {
  skill: "text-violet-300",
  tool: "text-sky-300",
  file: "text-emerald-300",
  command: "text-amber-300",
  query: "text-fuchsia-300",
  url: "text-cyan-300",
  name: "text-gray-100",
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
