import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxBackendCommandParams, SandboxBackendCommandResult } from "./sandbox/backend.js";
import { inMemorySandboxBridge } from "./sandbox/in-memory-fs-bridge.test-helpers.js";

const principal = vi.hoisted(() => ({ jailed: new Set<string>() }));
vi.mock("./policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: (agentId: string | null | undefined) => principal.jailed.has(agentId ?? ""),
  readAgentJailStatus: (agentId: string | null | undefined) =>
    principal.jailed.has(agentId ?? "") ? "jailed" : "not_jailed",
}));

import { createPlayerOneTools } from "./player-one-tools.js";

afterEach(() => {
  principal.jailed.clear();
});

describe("summarise_file registration", () => {
  it("keeps the system-wide tool unprefixed for ordinary agents", () => {
    const names = createPlayerOneTools({ agentSessionKey: "agent:main:test" }).map((tool) => tool.name);
    expect(names).toContain("summarise_file");
    expect(names).not.toContain("oc_summarise_file");
  });

  it("does not add tools to the passthrough agent", () => {
    const names = createPlayerOneTools({ agentSessionKey: "agent:passthrough:test" }).map((tool) => tool.name);
    expect(names).not.toContain("summarise_file");
  });
});

// A sandboxed run's documents are converted inside its sandbox, through the
// sandbox's own command channel (public sandbox audit 2026-10-19, item A5).
// Without the channel the tool refuses them: safe, but every jailed agent would
// be left unable to read a document.
describe("summarise_file in a sandboxed run", () => {
  it("converts through the sandbox backend the run was built with", async () => {
    principal.jailed.add("shopbot");
    const runShellCommand = vi.fn(
      async (_command: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult> => ({
        code: 0,
        stdout: Buffer.from("# Menu\nSoup of the day."),
        stderr: Buffer.alloc(0),
      }),
    );
    const summarise = createPlayerOneTools({
      agentSessionKey: "agent:shopbot:main",
      sandboxRoot: "/host/agents/shopbot",
      sandboxFsBridge: inMemorySandboxBridge({ "menu.pdf": Buffer.from("%PDF-1.7") }),
      sandboxBackend: { runShellCommand },
    }).find((tool) => tool.name === "summarise_file");

    const result = await summarise!.execute("preview", { path: "menu.pdf" });

    expect(runShellCommand).toHaveBeenCalledTimes(1);
    expect(runShellCommand.mock.calls[0][0].args?.[0]).toBe("/jail/workspace/menu.pdf");
    expect(result.details).toMatchObject({ status: "ready", format: "document", extractedBytes: 23 });
  });

  it("converts in the sandbox when the run is for a jailed agent under another agent's session key", async () => {
    principal.jailed.add("shopbot");
    const runShellCommand = vi.fn(
      async (_command: SandboxBackendCommandParams): Promise<SandboxBackendCommandResult> => ({
        code: 0,
        stdout: Buffer.from("# Menu"),
        stderr: Buffer.alloc(0),
      }),
    );
    const summarise = createPlayerOneTools({
      agentSessionKey: "agent:main:main",
      requesterAgentIdOverride: "shopbot",
      sandboxRoot: "/host/agents/shopbot",
      sandboxFsBridge: inMemorySandboxBridge({ "wine-list.pdf": Buffer.from("%PDF-1.7") }),
      sandboxBackend: { runShellCommand },
    }).find((tool) => tool.name === "summarise_file");

    // Its own file: the instance's conversion gate keeps Markdown between calls.
    await summarise!.execute("preview", { path: "wine-list.pdf" });

    expect(runShellCommand).toHaveBeenCalledTimes(1);
  });
});
