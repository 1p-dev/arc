import type { HarnessOfferedModels } from "@/lib/harness-agent-features";

/**
 * The effort levels a harness agent's default effort may be for a model on an account: the runtime's own list
 * (`choices.models`, from the one function the chat's picker reads), for the model the default names or, with none,
 * for Automatic. Undefined where the harness takes no effort at all; an empty list where this model takes none. In both
 * the page shows no control. Never a table of levels in the page: they are the harness's own words, and differ by
 * harness, by model and by account.
 */
export function effortLevelsFor(
  offered: HarnessOfferedModels | undefined,
  account: "arc" | "own",
  model: string | null,
): string[] | undefined {
  if (!offered?.efforts) return undefined;
  if (model === null) return offered.automaticEfforts?.[account] ?? [];
  return offered.efforts[account][model] ?? [];
}

/** A level as the page says it: the harness's word with its first letter capitalised (`xhigh` is `Xhigh`, `on` is `On`). */
export function effortLabel(level: string): string {
  return level.charAt(0).toUpperCase() + level.slice(1);
}
