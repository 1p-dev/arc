import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerFaultsCli } from "./faults-cli.js";

describe("faults CLI wiring", () => {
  function createProgram() {
    const program = new Command();
    program.exitOverride();
    registerFaultsCli(program);
    return program;
  }

  it("registers the three subcommands mapping onto the faults.* RPCs", () => {
    const program = createProgram();
    const faults = program.commands.find((cmd) => cmd.name() === "faults");
    expect(faults).toBeTruthy();
    const names = faults?.commands.map((cmd) => cmd.name()).toSorted();
    expect(names).toEqual(["clear", "list", "set"]);
  });

  it("requires a reason on set, so a drill can never be anonymous", () => {
    const program = createProgram();
    const faults = program.commands.find((cmd) => cmd.name() === "faults");
    const set = faults?.commands.find((cmd) => cmd.name() === "set");
    const reason = set?.options.find((opt) => opt.long === "--reason");
    expect(reason?.required).toBe(true);
  });

  it("offers exactly one entity flag set on both set and clear", () => {
    const program = createProgram();
    const faults = program.commands.find((cmd) => cmd.name() === "faults");
    for (const name of ["set", "clear"]) {
      const sub = faults?.commands.find((cmd) => cmd.name() === name);
      const longs = (sub?.options ?? []).map((opt) => opt.long);
      expect(longs).toContain("--provider");
      expect(longs).toContain("--account");
      expect(longs).toContain("--model");
    }
  });
});
