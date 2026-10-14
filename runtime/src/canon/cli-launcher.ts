/**
 * Canon fact: the runtime CLI's command name and its launcher file.
 *
 * The launcher is the small `.mjs` bootstrap that checks the Node version and
 * imports the built entry. It is named after the command, `1p.mjs`, and the
 * file PATH is written down in places this repository does not own: the
 * container `CMD`, `ExecStart` in hand-written units on the hosts, the
 * per-developer deploy scripts, an operator's shell history.
 *
 * The basename is not decoration. Five modules branch on it, and the first of
 * them decides whether the CLI runs at all:
 *
 *   - `../entry.ts` passes `CLI_WRAPPER_ENTRY_PAIRS` to `isMainModule`. The
 *     launcher imports `dist/entry.js`, so `argv[1]` is the launcher and the
 *     entry file is not the main module by the ordinary test; the pairing is
 *     what tells it otherwise. A launcher basename missing from this list means
 *     `1p gateway` exits 0 having done nothing at all.
 *   - `../infra/gateway-process-argv.ts` recognises a running runtime by its
 *     argv (restart, stale-pid cleanup, port ownership).
 *   - `../agents/context.ts` recognises "this process is the CLI".
 *   - `../cli/update-cli/shared.ts` and `../commands/doctor-completion.ts`
 *     spawn the launcher out of a resolved package root to write the
 *     completion cache.
 */

/** The command a person types, and the package's one `bin` key. */
export const CLI_COMMAND_NAME = "1p";

/** The launcher, named after the command. `bin["1p"]` points here. */
export const PLAYER_ONE_CLI_LAUNCHER = "1p.mjs";

export type CliWrapperEntryPair = {
  /** The launcher's basename, as it appears in `argv[1]`. */
  wrapperBasename: string;
  /** The built entry it imports, as it appears in `import.meta.url`. */
  entryBasename: string;
};

/** The launcher-to-entry pairing `isMainModule` needs. */
export const CLI_WRAPPER_ENTRY_PAIRS: readonly CliWrapperEntryPair[] = [
  { wrapperBasename: PLAYER_ONE_CLI_LAUNCHER, entryBasename: "entry.js" },
];
