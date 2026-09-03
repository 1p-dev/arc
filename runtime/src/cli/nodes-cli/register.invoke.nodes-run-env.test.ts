import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerNodesInvokeCommands } from "./register.invoke.js";

/**
 * `easy nodes run --env K=V` accumulates into an array, and the accumulator has
 * to survive the FIRST occurrence.
 *
 * Commander calls an option's `parseArg(value, previous)` with `previous` set to
 * whatever the option currently holds, which is `undefined` until the option has
 * been seen once. The collector spreads `previous`, so the default parameter
 * (`prev: string[] = []`) is what makes the first `--env` work at all; without
 * it the very first `--env` throws "prev is not iterable" and the command is
 * dead on its first use.
 *
 * The linter's type-aware `no-useless-default-assignment` removed that default
 * in 9bd964e96 -- the declared type is `string[]`, so on the types the default
 * is unreachable, and commander's runtime disagrees with the types. Nothing
 * pinned it, so the release battery found it as a blocker rather than a red
 * test. This drives the REAL registered option, so it cannot be satisfied by a
 * re-implemented collector.
 */

function nodesRunCommand(): Command {
  const root = new Command();
  registerNodesInvokeCommands(root);
  const run = root.commands.find((cmd) => cmd.name() === "run");
  if (!run) {
    throw new Error("nodes run command was not registered");
  }
  return run;
}

async function parseEnvArgs(args: string[]): Promise<string[] | undefined> {
  const run = nodesRunCommand();
  let seen: string[] | undefined;
  // Replace the action so the pin stops at option parsing and never reaches the
  // gateway. Everything before this line is the production registration.
  run.action((_command: string[], opts: { env?: string[] }) => {
    seen = opts.env;
  });
  run.exitOverride();
  run.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  await run.parseAsync(args, { from: "user" });
  return seen;
}

describe("nodes run --env", () => {
  it("collects a single --env into a one-element array", async () => {
    await expect(parseEnvArgs(["--env", "K=V", "echo"])).resolves.toEqual(["K=V"]);
  });

  it("accumulates repeated --env in order", async () => {
    await expect(parseEnvArgs(["--env", "A=1", "--env", "B=2", "--env", "C=3", "echo"])).resolves.toEqual([
      "A=1",
      "B=2",
      "C=3",
    ]);
  });

  it("leaves env unset when the flag is absent", async () => {
    await expect(parseEnvArgs(["echo"])).resolves.toBeUndefined();
  });

  /**
   * The control: the collector is called by commander with `undefined` on the
   * first occurrence. Read straight off the registered option so a change to the
   * registration shape (a `.default([])`, a different collector) still has to
   * keep the first call working.
   */
  it("the registered option's own parseArg survives an undefined accumulator", () => {
    const run = nodesRunCommand();
    const option = run.options.find((opt) => opt.long === "--env");
    expect(option).toBeDefined();
    const parseArg = option?.parseArg as ((value: string, previous: unknown) => string[]) | undefined;
    expect(typeof parseArg).toBe("function");
    expect(parseArg?.("K=V", run.getOptionValue("env"))).toEqual(["K=V"]);
    expect(parseArg?.("B=2", ["A=1"])).toEqual(["A=1", "B=2"]);
  });
});
