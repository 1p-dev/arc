import { describe, expect, it, vi } from "vitest";

/**
 * agency-agent#865: the startup-file path (ROLE.md for every agent, AGENTS.md
 * for sandboxed ones) cut an oversized file to 90% of its limit with only an
 * inline marker. It now uses the instruction limit's budget and wording
 * (instructions/prompt-limit.ts), tells the agent above the text what is
 * missing, and logs the cut once.
 */

const { warnings } = vi.hoisted(() => ({ warnings: [] as string[] }));
vi.mock("../logging/subsystem.js", () => {
  const logger = {
    warn: (line: string) => warnings.push(line),
    info: () => {},
    error: () => {},
    debug: () => {},
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});

const { buildBootstrapContextFiles } = await import("./pi-embedded-helpers.js");
const { buildBootstrapInjectionStats } = await import("./bootstrap-budget.js");

const role = (content: string, path = "/workspace/ada/ROLE.md") => ({
  name: "ROLE.md" as const,
  path,
  content,
  missing: false,
});

describe("a startup file over the per-file limit", () => {
  it("keeps the whole budget, says what is missing above the text, and marks the gap", () => {
    const content = `${"h".repeat(20_000)}${"m".repeat(88)}${"t".repeat(5_000)}`;

    const [injected] = buildBootstrapContextFiles([role(content)]);

    expect(injected?.truncated).toBe(true);
    expect(
      injected?.content.startsWith(
        "Shown cut: ROLE.md is 25,088 characters, over the 25,000-character limit for always-on instructions, " +
          "so characters 20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.",
      ),
    ).toBe(true);
    expect(injected?.content).toContain(`${"h".repeat(20_000)}\n\n…[88 characters of ROLE.md left out here`);
    expect(injected?.content.endsWith("t".repeat(5_000))).toBe(true);
    expect(injected?.content).not.toContain("mmmm");
  });

  it("logs evt=instructions.cut once per file size, not on every turn", () => {
    warnings.length = 0;
    const file = role("x".repeat(25_500), "/workspace/logged/ROLE.md");

    buildBootstrapContextFiles([file]);
    buildBootstrapContextFiles([file]);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('evt=instructions.cut file="/workspace/logged/ROLE.md" chars=25500 limit=25000');
  });

  it("counts as truncated in the budget report though its notice makes it longer than the file", () => {
    const file = role("x".repeat(25_010), "/workspace/stats/ROLE.md");
    const injected = buildBootstrapContextFiles([file]);
    expect(injected[0].content.length).toBeGreaterThan(25_010);

    const [stat] = buildBootstrapInjectionStats({ bootstrapFiles: [file], injectedFiles: injected });

    expect(stat?.truncated).toBe(true);
  });
});
