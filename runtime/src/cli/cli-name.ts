import { CLI_COMMAND_NAME } from "../canon/cli-launcher.js";

/**
 * What the CLI calls itself in its own output.
 *
 * Every example the CLI prints -- root help, per-command help, the "run this to
 * fix it" lines in the config guard and the update flow -- is stored spelled
 * with the command name and rewritten here at render time, so a run invoked
 * under any basename (`node 1p.mjs`, a dist entry, a daemon unit, a test
 * runner) prints examples a person can paste. The command name is the canon's
 * (`canon/cli-launcher.ts`).
 */
export const DEFAULT_CLI_NAME = CLI_COMMAND_NAME;

const CLI_PREFIX_RE = new RegExp(`^(?:((?:pnpm|npm|bunx|npx)\\s+))?(${CLI_COMMAND_NAME})\\b`);

export function resolveCliName(): string {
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
 * Does this command line start with the CLI? The profile splice in
 * `command-format.ts` asks AFTER `replaceCliName` has run.
 */
export function startsWithCliName(command: string): boolean {
  return CLI_PREFIX_RE.test(command);
}

/** The command-name prefix, for the one caller that has to splice after it. */
export function replaceCliNamePrefix(command: string, replacer: (match: string) => string): string {
  return command.replace(CLI_PREFIX_RE, replacer);
}
