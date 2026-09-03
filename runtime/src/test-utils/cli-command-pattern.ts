import { GATEWAY_PACKAGE_NAMES } from "../canon/env-names.js";

/**
 * A pattern matching a CLI command line under EITHER of the command's names.
 *
 * Commands are STORED spelled `openclaw` and rewritten at render time by
 * `formatCliCommand` -> `replaceCliName`, whose default is whichever name the
 * run was invoked under and, failing that, the product's own name. So a pin on
 * rendered output cannot name one spelling: it has to accept the set, and the
 * set is the canon's (`GATEWAY_PACKAGE_NAMES`), which is what makes the next
 * rename free here.
 *
 * The two pins that used this shape had been rewritten to
 * `(?:openclaw|openclaw)` -- an alternation of one name with itself -- by the
 * identifier tool, and went red the moment the rendered name became `easy`.
 *
 * `tail` is matched literally; regex metacharacters in it are escaped.
 */
export function cliCommandPattern(tail: string, options?: { profileFlag?: boolean }): RegExp {
  const names = GATEWAY_PACKAGE_NAMES.join("|");
  const profile = options?.profileFlag === false ? "" : "( --profile [a-z0-9_-]+)?";
  return new RegExp(`(?:${names})${profile} ${escapeRegExp(tail)}`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
