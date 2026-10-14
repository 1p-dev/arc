/**
 * Canon fact: the runtime CLI's launcher file, in both spellings.
 *
 * The launcher is the small `.mjs` bootstrap that checks the Node version and
 * imports the built entry. Plan step 1.3 names it after the product --
 * `easy.mjs` -- and keeps `openclaw.mjs` beside it as a one-line shim, because
 * the file PATH is written down in places this repository does not own: the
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
 *
 * One owner, so that adding a third spelling -- or dropping the Player One one at
 * the cut -- is one edit rather than five and a defect.
 */

/** The launcher, named after the product. `bin.easy` and `bin.openclaw` both point here. */
export const PLAYER_ONE_CLI_LAUNCHER = "1p.mjs";

/**
 * The launcher's OpenClaw name, kept as a shim that imports the Easy one. It
 * dies at the cut, with the rest of the Player One compatibility surface.
 */
export const LEGACY_CLI_LAUNCHER = "1p.mjs";

/** Canonical name first, the way every other name pair in the canon is ordered. */
export const CLI_LAUNCHER_BASENAMES: readonly string[] = [PLAYER_ONE_CLI_LAUNCHER, LEGACY_CLI_LAUNCHER];

export type CliWrapperEntryPair = {
  /** The launcher's basename, as it appears in `argv[1]`. */
  wrapperBasename: string;
  /** The built entry it imports, as it appears in `import.meta.url`. */
  entryBasename: string;
};

/**
 * The launcher-to-entry pairing `isMainModule` needs. `player-one.js` is here for
 * installs that predate the `.mjs` launcher; it has no Player One twin because no
 * install has ever shipped one.
 */
export const CLI_WRAPPER_ENTRY_PAIRS: readonly CliWrapperEntryPair[] = [
  ...CLI_LAUNCHER_BASENAMES.map((wrapperBasename) => ({
    wrapperBasename,
    entryBasename: "entry.js",
  })),
  { wrapperBasename: "player-one.js", entryBasename: "entry.js" },
];
