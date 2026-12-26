import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCompletionScript, installCompletion } from "./completion-cli.js";

function createCompletionProgram(): Command {
  const program = new Command();
  program.name("1p");
  program.description("CLI root");
  program.option("-v, --verbose", "Verbose output");

  const gateway = program.command("gateway").description("Gateway commands");
  gateway.option("--force", "Force the action");

  gateway.command("status").description("Show gateway status").option("--json", "JSON output");
  gateway.command("restart").description("Restart gateway");

  return program;
}

describe("completion-cli", () => {
  it("generates zsh functions for nested subcommands", () => {
    const script = getCompletionScript("zsh", createCompletionProgram());

    expect(script).toContain("_1p_gateway()");
    expect(script).toContain("(status) _1p_gateway_status ;;");
    expect(script).toContain("(restart) _1p_gateway_restart ;;");
    expect(script).toContain("--force[Force the action]");
  });

  it("generates PowerShell command paths without the executable prefix", () => {
    const script = getCompletionScript("powershell", createCompletionProgram());

    expect(script).toContain("if ($commandPath -eq 'gateway') {");
    expect(script).toContain("if ($commandPath -eq 'gateway status') {");
    expect(script).not.toContain("if ($commandPath -eq '1p gateway') {");
    expect(script).toContain("$completions = @('status','restart','--force')");
  });

  it("generates fish completions for root and nested command contexts", () => {
    const script = getCompletionScript("fish", createCompletionProgram());

    expect(script).toContain('complete -c 1p -n "__fish_use_subcommand" -a "gateway" -d \'Gateway commands\'');
    expect(script).toContain(
      'complete -c 1p -n "__fish_seen_subcommand_from gateway" -a "status" -d \'Show gateway status\'',
    );
    expect(script).toContain(
      "complete -c 1p -n \"__fish_seen_subcommand_from gateway\" -l force -d 'Force the action'",
    );
  });
});

describe("installCompletion on a shell profile that is not UTF-8", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("says why and leaves the profile as it was", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "completion-not-utf8-"));
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, "state"));
      const cache = path.join(home, "state", "completions", "1p.bash");
      await fs.mkdir(path.dirname(cache), { recursive: true });
      await fs.writeFile(cache, "# completion\n");
      const profile = path.join(home, ".bashrc");
      const bytes = Buffer.from("# caf\u00e9\n", "latin1");
      await fs.writeFile(profile, bytes);
      const said = vi.spyOn(console, "error").mockImplementation(() => {});

      await installCompletion("bash", true, "1p");

      expect(said).toHaveBeenCalledWith(expect.stringContaining("not valid UTF-8"));
      expect((await fs.readFile(profile)).equals(bytes)).toBe(true);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });
});
