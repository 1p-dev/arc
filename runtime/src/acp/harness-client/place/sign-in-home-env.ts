/**
 * The environment a harness on its own sign-in runs with when its agent has a sign-in home of its own on a paired
 * computer (`agent_harness.sign_in_home`, T-1215): `HOME` is that folder under the account's home, so the CLI keeps its
 * sign-in, settings and conversations there (agy writes only `.gemini/` in a home), apart from every other home on the
 * computer.
 *
 * git, gh, pnpm and npm read `HOME` too, and a new home has none of their settings, so commits would have no author and
 * pushes no credentials. Their settings stay the account's own: `GIT_CONFIG_GLOBAL` names its `~/.gitconfig`, and the
 * XDG folders its own config (gh's), cache and data (the package stores), so nothing is copied into the new home.
 * `PATH` is not touched: the place's launch keeps the account's real `~/.local/bin`, where the CLI is found. ssh reads
 * the account's home from the system, not from `HOME`. Paths only, never a secret.
 *
 * POSIX only: a Windows computer keeps its one isolated store, and a home is refused there before anything runs.
 */

import type { PlacePaths } from "./types.js";

/** The variables a sign-in home sets on every run of the CLI there, by the account's own home on that computer. */
export function signInHomeEnv(
  params: { accountHome: string; home: string },
  paths: Pick<PlacePaths, "join">,
): Record<string, string> {
  const { accountHome, home } = params;
  return {
    HOME: paths.join(accountHome, home),
    GIT_CONFIG_GLOBAL: paths.join(accountHome, ".gitconfig"),
    XDG_CONFIG_HOME: paths.join(accountHome, ".config"),
    XDG_CACHE_HOME: paths.join(accountHome, ".cache"),
    XDG_DATA_HOME: paths.join(accountHome, ".local", "share"),
  };
}

/** Why a sign-in home cannot run on that computer: the one sentence, for the start, the probe and the quota read. */
export function signInHomeWindowsRefusal(params: { displayName: string; computerName: string; home: string }): string {
  return `${params.displayName} was not started on ${params.computerName}: its agent has the sign-in home ~/${params.home}, and sign-in homes are not supported on Windows yet. Clear its signInHome to run it in the account's own store there.`;
}
