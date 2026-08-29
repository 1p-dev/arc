import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const scriptPath = path.join(repoRoot, "plugin", "scripts", "sandbox-agent.sh");
const toolPath = path.join(repoRoot, "easyclaw", "src", "agents", "registry", "create.ts");

/**
 * The plugin shells out to `sandbox-agent`, a script in this repo that is
 * installed to /usr/local/bin on each host. Nothing type-checks that boundary:
 * the plugin builds an argv array, the script parses it, and a mismatch is only
 * discovered when an operator tries to create an agent.
 *
 * It happened on 2026-08-19. A commit about config transactions (`4f3c062c7`)
 * cut 164 lines from the script, including the `--name` / `--emoji` /
 * `--tool-profile` cases, while `agent-create.ts` kept sending all three. Every
 * sandboxed agent creation died on `unknown flag: --name`, and 62 unit tests
 * across the create path stayed green because none of them crosses the seam.
 */
function flagsSentByPlugin(): string[] {
  const body = readFileSync(toolPath, "utf8");
  const start = body.indexOf("const args = [");
  expect(start, "agent-create.ts no longer builds an `args` array").toBeGreaterThan(-1);
  // Read to the end of the provisioning helper, so conditional pushes count too.
  const region = body.slice(start, body.indexOf("await execFile(", start));
  return Array.from(new Set(region.match(/"--[a-z-]+"/g) ?? [])).map((raw) => raw.slice(1, -1));
}

function flagsAcceptedByCreate(): Set<string> {
  const body = readFileSync(scriptPath, "utf8");
  const start = body.indexOf("cmd_agent_create() {");
  expect(start, "sandbox-agent.sh no longer defines cmd_agent_create").toBeGreaterThan(-1);
  const region = body.slice(start, body.indexOf("\n}", start));
  const accepted = new Set<string>();
  // case arms look like:  --name)  shift 2 ;;   possibly `--a|--b)`
  for (const [, arm] of region.matchAll(/^\s*(--[a-z|-]+)\)/gm)) {
    for (const flag of arm.split("|")) accepted.add(flag);
  }
  return accepted;
}

describe("plugin -> sandbox-agent CLI contract", () => {
  it("the script accepts every flag agent_create sends", () => {
    const sent = flagsSentByPlugin();
    // Guard the guard: if the extraction breaks, this test must not pass empty.
    expect(sent.length).toBeGreaterThanOrEqual(4);
    expect(sent).toContain("--name");

    const accepted = flagsAcceptedByCreate();
    const rejected = sent.filter((flag) => !accepted.has(flag));
    expect(
      rejected,
      `sandbox-agent.sh cmd_agent_create would die with "unknown flag" on: ${rejected.join(", ")}. ` +
        "Either accept them (a no-op arm is fine, that is how --no-register is handled) " +
        "or stop agent-create.ts sending them -- but note an older installed script still uses them.",
    ).toEqual([]);
  });

  it("keeps the retired flags as no-ops rather than dropping them", () => {
    // Hosts are updated independently of the plugin, so both directions of
    // version skew have to survive.
    const accepted = flagsAcceptedByCreate();
    for (const retired of ["--no-register", "--name", "--emoji", "--tool-profile"]) {
      expect(accepted.has(retired), `${retired} must stay accepted for version skew`).toBe(true);
    }
  });
});
