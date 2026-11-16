/**
 * A NUL byte cannot reach a program. The operating system ends every argument,
 * path and environment value at the first one, so Node refuses such a spawn
 * with a raw argument error ("The argument 'args[1]' must be a string without
 * null bytes") that names neither the field nor what to do. Test arc 7 on the
 * dev host (2026-11-11) met it when a model used NULs as placeholders in a
 * heredoc. `exec` refuses the call before anything runs, in a sentence that
 * names the field. The value is never repeated: an env value may be a secret.
 */

const NUL = "\u0000";

type ExecTextFields = {
  command: string;
  workdir?: string;
  shell?: string;
  outputFile?: unknown;
  env?: Record<string, string>;
};

const holdsNul = (value: unknown): boolean => typeof value === "string" && value.includes(NUL);
// A variable is named in the refusal only when its name is an ordinary one.
const PLAIN_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;

/** The refusal for the first field of an `exec` call that holds a NUL byte, or undefined. */
export function describeExecNulByte(params: ExecTextFields): string | undefined {
  if (holdsNul(params.command)) {
    return "The command holds a NUL byte (\\0), which no command can carry: the system ends an argument at the first one. Take it out and run the command again; to write a NUL byte, have the command make it, as printf '\\0' does.";
  }
  for (const field of ["workdir", "shell", "outputFile"] as const) {
    if (holdsNul(params[field])) {
      return `${field} holds a NUL byte (\\0), which no path can carry. Take it out and run the command again.`;
    }
  }
  const env = params.env && typeof params.env === "object" ? params.env : {};
  for (const [name, value] of Object.entries(env)) {
    if (holdsNul(name) || holdsNul(value)) {
      const which = PLAIN_ENV_NAME.test(name) ? `env ${name}` : "An env entry";
      return `${which} holds a NUL byte (\\0), which no environment variable can carry. Take it out and run the command again.`;
    }
  }
  return undefined;
}
