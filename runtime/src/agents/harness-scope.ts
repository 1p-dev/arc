/**
 * The routing scope a coding harness's rule names, `harness:<name>` (`claude`, `codex`, ...): the scope the harness's
 * model is resolved for at spawn (`harness-model.ts`), the one its pool's rule is found by (`gateway/harness-pool/`),
 * and the name a harness session's own seat key is recorded under (`seat-keys/harness-session-seat.ts`). One owner,
 * so the three cannot drift. Light on purpose: the seat-key gate imports it.
 */

export const HARNESS_SCOPE_PREFIX = "harness:";

/** A harness's name as its routing scope spells it (`claude`, `codex`, `gemini`, ...): lower case, one word. */
export const HARNESS_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

export function harnessRoutingScope(harness: string): string {
  return `${HARNESS_SCOPE_PREFIX}${harness}`;
}

/**
 * A harness's name as the pages say it ("Claude Code"), for what the runtime words to the operator (a card's question);
 * the routing name itself for a harness with no name here. The UI's copy is `ui/src/lib/acp-harness.ts`, pinned by
 * `harness-scope.ui-parity.test.ts`.
 */
export const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  kimi: "Kimi Code",
  opencode: "OpenCode",
  pi: "Pi",
};

export function harnessDisplayName(harness: string): string {
  return HARNESS_DISPLAY_NAMES[harness] ?? harness;
}
