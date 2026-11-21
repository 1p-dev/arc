/**
 * Where a harness's ACP adapter comes from, read from the command that starts it (old tracker #852), so a notice can
 * name what the operator can change: an adapter package a runner fetches (`npx`), whose version Arc pins in the
 * harness's definition, or a CLI on the gateway's PATH, which the operator installs and updates. And the plain account
 * of an adapter npm could not fetch. Pure.
 */

import path from "node:path";
import type { AcpAgentSource } from "../runtime/types.js";

/** Whitespace-separated words, with single or double quotes grouping. */
function commandWords(command: string): string[] {
  const words: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    words.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return words;
}

/** A package spec without its version: `@scope/name@^1.2` is `@scope/name`, `name@1` is `name`. */
function packageName(spec: string): string {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
}

/**
 * The package spec a package runner is asked to run, as written (with its
 * version or range), when `words` start with one: `npx`, `bunx` and `uvx` run
 * their first argument, `npm exec`, `pnpm dlx` and `yarn dlx` theirs after the
 * verb, and a `--package=` flag names it outright.
 */
function runnerPackageSpec(words: string[]): string | undefined {
  const [runner, ...rest] = words;
  const executable = path.basename(runner ?? "");
  let args: string[];
  if (executable === "npx" || executable === "bunx" || executable === "uvx") {
    args = rest;
  } else if (
    (executable === "npm" && (rest[0] === "exec" || rest[0] === "x")) ||
    ((executable === "pnpm" || executable === "yarn") && rest[0] === "dlx")
  ) {
    args = rest.slice(1);
  } else {
    return undefined;
  }
  const flagged = args.find((arg) => arg.startsWith("--package="));
  if (flagged) {
    return flagged.slice("--package=".length);
  }
  return args.find((arg) => !arg.startsWith("-"));
}

/**
 * Where an agent command comes from: a package a runner fetches (`bundled`,
 * with its package name) or an executable on PATH (`path`, with its name).
 */
export function classifyAgentCommand(command: string): AcpAgentSource | undefined {
  const words = commandWords(command.trim());
  if (words.length === 0) {
    return undefined;
  }
  const spec = runnerPackageSpec(words);
  if (spec) {
    return { kind: "bundled", package: packageName(spec) };
  }
  return { kind: "path", command: path.basename(words[0] ?? "") };
}

/**
 * npm's own failure to fetch a package for `npm exec` / `npx`, from what the
 * adapter's start printed when it exited before initialize: npm's `code` line
 * (`npm error code <CODE>`, or `npm ERR! code` before npm 9) and, as the
 * reason, the fetch's `reason:`, else npm's `notarget` or `404` detail, else
 * the code. Undefined when the text carries no npm error code.
 */
export function parseNpmFetchFailure(text: string): { code: string; reason: string } | undefined {
  const code = text.match(/npm (?:error|ERR!) code (\S+)/)?.[1];
  if (!code) {
    return undefined;
  }
  const until = String.raw`(?=\s+npm (?:error|ERR!|notice)(?:\s|$)|$)`;
  const reason =
    text.match(new RegExp(String.raw`reason: (.+?)` + until))?.[1] ??
    text.match(new RegExp(String.raw`npm (?:error|ERR!) (?:notarget|404) (.+?)` + until))?.[1];
  return { code, reason: reason?.trim() || `npm ${code}` };
}

/**
 * The plain account of an adapter Player One could not fetch (old tracker #852):
 * "Player One couldn't fetch its <harness> adapter (<package@version>): <reason>",
 * when `command` runs a package through a runner and `text` is npm's failure
 * to fetch it; undefined otherwise. It names the fetch, never the operator's
 * CLI, since the operator installed nothing.
 */
export function describeAdapterFetchFailure(params: {
  harness: string;
  command: string;
  text: string;
}): string | undefined {
  const spec = runnerPackageSpec(commandWords(params.command.trim()));
  const failure = parseNpmFetchFailure(params.text);
  if (!spec || !failure) {
    return undefined;
  }
  return `Player One couldn't fetch its ${params.harness} adapter (${spec}): ${failure.reason}`;
}
