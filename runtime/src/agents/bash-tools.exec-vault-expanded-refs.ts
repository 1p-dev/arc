import { analyzeShellCommand } from "../infra/exec-approvals.js";
import { maskSecretShapes } from "../infra/redact-command-text.js";
import { findVaultReferenceOccurrences } from "../vault/agent-exec-use.js";

/**
 * Vault references the shell would fill in (`vault:$ref` in a loop).
 *
 * The gateway prepares each reference before the command starts, reading it from
 * the command as written. One completed by a variable or a `$(...)` is not known
 * then, so the launcher would find nothing prepared for it.
 */

export function isPlayerOneVaultExecutable(executable: string | undefined): boolean {
  return executable === "player-one-vault" || executable === "/usr/local/bin/player-one-vault";
}

/** The two forms that bind references to names before the command they run. */
const BINDING_COMMAND = /^\S+\s+(file|env)(?=\s)/u;
/** One word as written, its quotes kept. */
const WORD = /\s+((?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+)/uy;
const BINDING = /^["']?[A-Za-z_][A-Za-z0-9_]*=/u;
/** `vault:` and an expansion as a binding's whole value. Single quotes keep the text as it is, so they don't match. */
const EXPANDED_VALUE = /^"?\w+="?vault:(?:"?(?:\$\w+|\$\{[^}]*\})"?$|"?\$\(|"?`)/u;
/** The same with the reference's own braces around the expansion. */
const EXPANDED_IN_BRACES = /^"?\w+="?vault:\{"?\$\{[^}]*\}"?\}"?$/u;

/**
 * Whether a `file` or `env` binding takes its reference from the shell. `file`
 * binds references alone. An `env` value such as `vault:$PORT` may be a host and
 * its port, which the launcher passes on as it is, so there only the braces tell.
 * The words after the bindings are the command's own.
 */
function bindsExpandedReference(raw: string): boolean {
  const head = BINDING_COMMAND.exec(raw);
  if (!head) {
    return false;
  }
  WORD.lastIndex = head[0].length;
  for (let match = WORD.exec(raw); match; match = WORD.exec(raw)) {
    const word = match[1] ?? "";
    if (!BINDING.test(word)) {
      return false;
    }
    if (EXPANDED_IN_BRACES.test(word) || (head[1] === "file" && EXPANDED_VALUE.test(word))) {
      return true;
    }
  }
  return false;
}

/**
 * Why this command cannot run: a `player-one-vault` command in it, at the top of
 * the line or in a loop, binds a name to a reference the shell fills in. Null when
 * none does. A command that also writes a reference out in full is left to the shape
 * check in `bash-tools.exec-host-gateway.ts`.
 */
export function describeExpandedVaultReferenceRefusal(input: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  if (!input.command.includes("vault:") || findVaultReferenceOccurrences(input.command).length > 0) {
    return null;
  }
  // player-one-vault is a Linux boundary, whichever platform runs this source.
  const analysis = analyzeShellCommand({ ...input, platform: "linux" });
  const segment = analysis.ok
    ? analysis.segments.find(
        (candidate) => isPlayerOneVaultExecutable(candidate.argv[0]) && bindsExpandedReference(candidate.raw),
      )
    : undefined;
  if (!segment) {
    return null;
  }
  return (
    `exec denied: the Vault reference in \`${maskSecretShapes(segment.raw)}\` is filled in by the shell, ` +
    "and a reference is prepared only when the command writes it out in full. " +
    "Write one player-one-vault command for each item, each with its own vault:{item-id}, " +
    "and join them with && or ; or run each in its own exec."
  );
}
