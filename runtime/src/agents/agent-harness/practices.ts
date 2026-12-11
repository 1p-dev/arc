/**
 * The practices every harness agent is handed (Frank, 21 Nov 2026): one shared
 * file, `HARNESS-AGENTS.md` beside the site-wide `ALL-AGENTS.md`
 * (`instructions/store.ts` `resolveHarnessAgentsFilePath`), which the operator
 * edits or empties in one place. The hand-over carries it into every harness
 * session after the site file, and leaves it out when it is empty or holds only
 * comments (`hand-over.ts`). Each agent's own AGENTS.md stays its one line.
 *
 * Written once, with the short set below, by the one-time step
 * `migrations/2026-11-21-harness-agents-practices.ts`, and never again: an
 * edited, emptied or removed file stays as the operator left it.
 *
 * WHO CAN CHANGE IT. The operator, at once (`instructions.set` scope
 * `harness`). An agent only with the operator's yes on a card, through the
 * `instructions` tool, since the file tools refuse it (Frank, 22 Nov 2026;
 * `instructions/locations.ts`); the review's L8 had accepted any agent's edit
 * the day before. An agent's `exec` asks to confirm once on a plain direct
 * write to it in every mode (`infra/exec-permission-files.ts`). Known limit: a
 * harness's own shell where no sandbox runs, and the `1p` CLI on the host, can
 * still write it. It is read through one held handle, so a link put at its
 * name is refused, never followed.
 */

export const DEFAULT_HARNESS_PRACTICES = [
  "# Practices for harness agents",
  "",
  "These apply to every harness agent on this installation. Edit or empty this file to change them for all of them at once; an empty file, or one holding only comments, is left out.",
  "",
  "- Read a repository's own instruction files (AGENTS.md, CLAUDE.md, CONTRIBUTING.md) before you change anything in it, and follow them where they differ from this list.",
  "- Work on a branch or worktree of your own, never on the default branch unless you are asked to.",
  "- Keep each commit small and to one purpose, with a message that says why.",
  "- Add or update tests with every change, and run the ones it touches before you say it works.",
  "- Never commit or print a secret, key or token; use the key files you are given.",
  "- Say what you did not check.",
  "",
].join("\n");
