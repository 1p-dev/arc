import path from "node:path";
import { PLAYER_ONE_PACKAGE_NAME, GATEWAY_PACKAGE_NAMES } from "../canon/env-names.js";

/**
 * What the CLI calls itself in its own output.
 *
 * Every example the CLI prints -- root help, per-command help, the "run this to
 * fix it" lines in the config guard and the update flow -- is STORED spelled
 * `openclaw` and rewritten here at render time. So the default below is the
 * product's name in its own words, and it answers for every invocation whose
 * `argv[1]` is not one of the two bin names: `node 1p.mjs`, a dist entry, a
 * daemon unit, a test runner.
 *
 * Both bin names stay recognised. Someone who typed `openclaw` gets examples
 * they can paste back, rather than examples for a command they did not run.
 * The pair itself is the canon's (`canon/env-names.ts`), so the Player One
 * spelling leaves this file at the cut along with everything else.
 */
export const DEFAULT_CLI_NAME = PLAYER_ONE_PACKAGE_NAME;

const KNOWN_CLI_NAMES = new Set<string>(GATEWAY_PACKAGE_NAMES);
const CLI_PREFIX_RE = new RegExp(`^(?:((?:pnpm|npm|bunx|npx)\\s+))?(${GATEWAY_PACKAGE_NAMES.join("|")})\\b`);

export function resolveCliName(argv: string[] = process.argv): string {
  const argv1 = argv[1];
  if (!argv1) {
    return DEFAULT_CLI_NAME;
  }
  const base = path.basename(argv1).trim();
  if (KNOWN_CLI_NAMES.has(base)) {
    return base;
  }
  return DEFAULT_CLI_NAME;
}

export function replaceCliName(command: string, cliName = resolveCliName()): string {
  if (!command.trim()) {
    return command;
  }
  if (!CLI_PREFIX_RE.test(command)) {
    return command;
  }
  return command.replace(CLI_PREFIX_RE, (_match, runner: string | undefined) => {
    return `${runner ?? ""}${cliName}`;
  });
}

/**
 * Does this command line start with the CLI, under either of its names? The
 * profile splice in `command-format.ts` asks AFTER `replaceCliName` has run, so
 * it has to accept the Player One spelling too; matching only the stored spelling is
 * how the splice silently stopped firing the moment the default flipped.
 */
export function startsWithCliName(command: string): boolean {
  return CLI_PREFIX_RE.test(command);
}

/** The command-name prefix, for the one caller that has to splice after it. */
export function replaceCliNamePrefix(command: string, replacer: (match: string) => string): string {
  return command.replace(CLI_PREFIX_RE, replacer);
}
