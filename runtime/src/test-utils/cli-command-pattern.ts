import { CLI_COMMAND_NAME } from "../canon/cli-launcher.js";

/**
 * A pattern matching a CLI command line as `formatCliCommand` renders it: the
 * canon's command name, an optional `--profile`, then `tail`.
 *
 * `tail` is matched literally; regex metacharacters in it are escaped.
 */
export function cliCommandPattern(tail: string, options?: { profileFlag?: boolean }): RegExp {
  const profile = options?.profileFlag === false ? "" : "( --profile [a-z0-9_-]+)?";
  return new RegExp(`(?:${CLI_COMMAND_NAME})${profile} ${escapeRegExp(tail)}`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
