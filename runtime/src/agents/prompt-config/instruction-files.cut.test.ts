import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * old tracker #859: an always-on instruction file over the prompt limit was cut
 * with no log line, and the prompt gave the agent only a marker in the middle
 * of the text. The cut is now logged once per file size, and the agent is told
 * before the text that the file is not whole, and where the gap is.
 */

const { dirs, warnings } = vi.hoisted(() => ({ dirs: { site: "" }, warnings: [] as string[] }));

vi.mock("../../instructions/store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveAllAgentsFilePath: () => path.join(dirs.site, "ALL-AGENTS.md"),
}));
vi.mock("../../projects/store.js", () => ({
  getSessionProjectId: () => {
    throw new Error("no project");
  },
  getProject: () => undefined,
}));
vi.mock("../../logging/subsystem.js", () => {
  const logger = {
    warn: (line: string) => warnings.push(line),
    info: () => {},
    error: () => {},
    debug: () => {},
    child: () => logger,
  };
  return { createSubsystemLogger: () => logger };
});

const { buildPersistentInstructionsSection } = await import("./instruction-files.js");

let workspace: string;

beforeEach(() => {
  dirs.site = mkdtempSync(path.join(tmpdir(), "player-one-site-"));
  workspace = mkdtempSync(path.join(tmpdir(), "player-one-workspace-"));
  warnings.length = 0;
});

afterEach(() => {
  rmSync(dirs.site, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

async function build() {
  return await buildPersistentInstructionsSection({
    sessionKey: "agent:ada:main",
    workspaceDir: workspace,
    includeAgentScope: true,
  });
}

describe("an always-on instruction file over the prompt limit", () => {
  it("tells the agent before the text that the file is cut, and where", async () => {
    writeFileSync(path.join(workspace, "AGENTS.md"), `${"h".repeat(20_000)}${"m".repeat(88)}${"t".repeat(5_000)}`);

    const section = await build();

    const agentScope = section.scopes.find((scope) => scope.fileName === "AGENTS.md");
    expect(agentScope?.truncated).toBe(true);
    expect(agentScope?.cut).toEqual(expect.objectContaining({ chars: 25_088, cutFromChar: 20_001, cutToChar: 20_088 }));
    const block = section.text.slice(section.text.indexOf("## AGENTS.md"));
    const notice = block.indexOf(
      "Shown cut: AGENTS.md is 25,088 characters, over the 25,000-character limit for always-on instructions, " +
        "so characters 20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.",
    );
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(block.indexOf("h".repeat(100)));
    expect(block).toContain("h".repeat(20_000));
    expect(block).toContain("t".repeat(5_000));
    expect(block).not.toContain("mmmm");
  });

  it("logs the cut once per file size, not on every turn", async () => {
    writeFileSync(path.join(workspace, "AGENTS.md"), "x".repeat(25_088));
    await build();
    await build();
    writeFileSync(path.join(workspace, "AGENTS.md"), "x".repeat(26_000));
    await build();

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("evt=instructions.cut");
    expect(warnings[0]).toContain(`file="${path.join(workspace, "AGENTS.md")}" chars=25088 limit=25000`);
    expect(warnings[1]).toContain("chars=26000");
  });

  it("carries a file within the limit whole, with no notice and no log", async () => {
    writeFileSync(path.join(dirs.site, "ALL-AGENTS.md"), "x".repeat(25_000));

    const section = await build();

    expect(section.text).toContain("x".repeat(25_000));
    expect(section.text).not.toContain("Shown cut:");
    expect(warnings).toEqual([]);
  });
});
