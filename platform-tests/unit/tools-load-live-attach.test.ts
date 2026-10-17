import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadTools } from "../../runtime/src/agents/tools/policy/session-loaded-tools.js";
import {
  clearAutoContinuationPending,
  markAutoContinuationPending,
  peekAutoContinuationPending,
} from "../../runtime/src/agents/announce-suppression/auto-bump.js";
import { createToolsLoadTool } from "../../runtime/src/agents/tools/policy/tools-load.js";

vi.mock("../../runtime/src/agents/tools/policy/session-loaded-tools.js", () => ({
  loadTools: vi.fn(),
}));

// This suite exercises live attachment, not registration-policy discovery.
// Policy reader behavior has its own fail-closed integration coverage.
// The loader reads its policy from these two modules directly (they are
// its siblings now, not seam imports), so this is where the doubles go.
vi.mock("../../runtime/src/agents/tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: () => null,
}));

vi.mock("../../runtime/src/agents/tools/policy/not-found.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/not-found.js")>()),
  policyDeniedRemedy: () => "Tool policy denied the request.",
}));

const mockedLoadTools = vi.mocked(loadTools);

describe("tools_load live attach", () => {
  beforeEach(() => {
    mockedLoadTools.mockResolvedValue({ added: ["web_search"], alreadyPresent: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("returns a same-turn result with the deferred-loading marker and no continuation", async () => {
    const sessionKey = "agent:main:aa:live-attach-success";
    const tool = createToolsLoadTool(undefined, "main", true);

    const result: Record<string, any> = await tool.execute(
      "call-live-attach",
      { tools: ["web_search"] },
      { sessionKey, agentId: "main" },
    );

    expect(result).toMatchObject({
      status: "ok",
      loaded: ["web_search"],
      addedToolNames: ["web_search"],
      autoBump: { scheduled: false, skipped: "live-attach" },
    });
    expect(result.message).toContain("Now available:");
    expect(result.message).toContain("current run");
    expect(result.message).not.toContain("[[oc:tools-loaded]]");
    expect(result.message).not.toContain("NO_REPLY");
  });

  it("corrects the singular toolset parameter", async () => {
    const tool = createToolsLoadTool(undefined, "main", true);

    const result: Record<string, any> = await tool.execute(
      "call-invalid-toolset",
      { toolset: "job-admin" },
      { sessionKey: "agent:main:aa:invalid-toolset", agentId: "main" },
    );

    expect(result).toMatchObject({
      status: "error",
      error: "invalid_argument",
      message:
        '`toolset` is not valid for tools_load. Use `tools: ["<name>"]` or `toolsets: ["<id>"]`.',
    });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("teaches exact-tool loading as the default", () => {
    const tool = createToolsLoadTool(undefined, "main", true);

    // Naming the tool is the default; a toolset is for work that needs most
    // of a group; and no tool or toolset is named as an example, so nothing
    // primes the agent towards one bundle (operator ruling 2026-09-16).
    expect(tool.description).toContain("Name what you need");
    expect(tool.description).toContain("tools: ['<name>', ...]");
    expect(tool.description).toContain("to reach one tool, name that tool");
    expect(tool.description).not.toMatch(/job[-_]|workspace-use|site_admin|oc_browser/);
  });

  it("teaches several tools per load, with `call` as a shortcut for exactly one", () => {
    // An agent read "To load one tool and call it" beside a refusal as "a load
    // takes one tool" and loaded each tool on its own (2026-10-17).
    const tool = createToolsLoadTool(undefined, "main", true);
    const properties = tool.parameters.properties as Record<string, { description: string }>;

    expect(tool.description).toContain(
      "`call` is an optional shortcut for exactly one tool: `tools_load({ tools: ['<name>'], call: { ... } })` loads it, runs it with those arguments and returns that tool's result.",
    );
    expect(tool.description).toContain("Beside several names or a toolset, everything still loads and `call` does not run.");
    expect(tool.description).not.toContain("To load one tool");
    expect(properties.tools.description).toBe("Exact tool names to attach, every one you need in this one call.");
    expect(properties.call.description).toContain("Optional shortcut");
    expect(properties.call.description).toContain("runs only when `tools` names exactly one tool and no `toolsets` are given");
    expect(properties.call.description).not.toContain("the one tool named in `tools`");
  });

  it("recognises the unprefixed session reports tool", async () => {
    mockedLoadTools.mockResolvedValue({ added: ["session_reports"], alreadyPresent: [] });
    const tool = createToolsLoadTool(undefined, "main", true);

    const result: Record<string, any> = await tool.execute(
      "call-session-reports",
      { tools: ["session_reports"] },
      { sessionKey: "agent:main:aa:session-reports", agentId: "main" },
    );

    expect(result).toMatchObject({
      status: "ok",
      loaded: ["session_reports"],
      addedToolNames: ["session_reports"],
    });
  });

  it("no-ops an already-loaded tool without a marker", async () => {
    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: ["web_search"] });
    const sessionKey = "agent:main:aa:live-attach-noop";
    const tool = createToolsLoadTool(undefined, "main", true);

    const result: Record<string, any> = await tool.execute(
      "call-live-attach-noop",
      { tools: ["web_search"] },
      { sessionKey, agentId: "main" },
    );

    expect(result).toMatchObject({
      status: "ok",
      loaded: [],
      autoBump: { scheduled: false, skipped: "noop" },
    });
    expect(result).not.toHaveProperty("addedToolNames");
    expect(result.message).toContain("Already loaded");
  });

  it("explains missing owner authority and the run origin", async () => {
    const sessionKey = "agent:main:aa:owner-authority-diagnostic";
    const tool = createToolsLoadTool(undefined, "main", false, {
      channel: "cron-event",
    });

    const result: Record<string, any> = await tool.execute(
      "call-owner-only",
      { tools: ["oc_cron"] },
      { sessionKey, agentId: "main" },
    );

    expect(result).toMatchObject({
      status: "error",
      error: "owner_only",
    });
    expect(result.message).toContain(
      "Owner authority was not present when this cron-event run registered its tools",
    );
    expect(result.message).toContain("Do NOT retry");
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("does not let an older continuation clear the current pending state", () => {
    // auto-bump-pending survives for coordinator-wake and silent-exit-reminder;
    // tools_load itself no longer schedules continuations.
    const sessionKey = "agent:main:aa:correlated-clear";
    markAutoContinuationPending(sessionKey, "tools_load", "current-continuation");

    clearAutoContinuationPending(sessionKey, "older-continuation");
    expect(peekAutoContinuationPending(sessionKey)?.continuationId).toBe("current-continuation");

    clearAutoContinuationPending(sessionKey, "current-continuation");
    expect(peekAutoContinuationPending(sessionKey)).toBeNull();
  });
});
