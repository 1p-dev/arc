import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadTools } from "../../runtime/src/agents/tools/policy/session-loaded-tools.js";
import { readAgentToolAllowlist } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { listToolsets } from "../../runtime/src/agents/tools/registry/toolsets.js";
import { recordPluginTool } from "../../runtime/src/agents/tools/registry/catalog.js";
import { createToolsLoadTool } from "../../runtime/src/agents/tools/policy/tools-load.js";

/**
 * Chunk 07 stage two characterisation: the tools_load contract the other
 * three suites (live-attach, hard-excluded, owner-only-authority) do not pin
 * -- the definition bytes the model reads, the argument errors, toolset
 * expansion and clamping, the "Now available" summary lines, and the
 * load_failed envelope. Written before the loader moves to the runtime;
 * every case here must pass unchanged after.
 */

vi.mock("../../runtime/src/agents/tools/policy/session-loaded-tools.js", () => ({
  loadTools: vi.fn(),
}));

// The loader reads its policy from these two modules directly (they are
// its siblings now, not seam imports), so this is where the doubles go.
vi.mock("../../runtime/src/agents/tools/policy/allowlist.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/allowlist.js")>()),
  readAgentToolAllowlist: vi.fn(),
}));

vi.mock("../../runtime/src/agents/tools/policy/not-found.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/not-found.js")>()),
  policyDeniedRemedy: (label: string) => `ask the operator to add ${label} in Agents > Advanced > Tools`,
}));

const mockedLoadTools = vi.mocked(loadTools);
const mockedAllowlist = vi.mocked(readAgentToolAllowlist);

// Three lengths of first sentence. The cut is 137 past 140, but the marker
// ("... This description is truncated at 137 characters. The original is N.")
// costs about 70 characters, and truncateForModel lets the text through when
// the cut plus the marker is not shorter than the original (the operator's
// rule); so a sentence between 141 and roughly 210 characters is NOT cut.
// Synthetic sentences of exact length (the period ends the first sentence).
const LONG_FIRST_SENTENCE = `${"l".repeat(259)}. Second sentence.`; // first sentence: 260
const MID_FIRST_SENTENCE = `${"m".repeat(159)}. Second sentence.`; // first sentence: 160
const EXACT_140 = `${"x".repeat(139)}.`;

describe("tools_load: the definition the model reads", () => {
  it("has stable name, label, description and parameters", () => {
    const tool = createToolsLoadTool(undefined, "main", true);
    expect({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
    }).toMatchSnapshot();
  });
});

describe("tools_load: arguments and context", () => {
  beforeEach(() => {
    recordPluginTool({ name: "web_search", description: "Search the web" });
    recordPluginTool({ name: "site_admin", description: "Administer the site" });
    recordPluginTool({ name: "zz_tlc_long", description: LONG_FIRST_SENTENCE });
    recordPluginTool({ name: "zz_tlc_mid", description: MID_FIRST_SENTENCE });
    recordPluginTool({ name: "zz_tlc_exact", description: EXACT_140 });
    mockedAllowlist.mockResolvedValue(null);
    mockedLoadTools.mockImplementation(async (_agent, _session, names) => ({
      added: [...names],
      alreadyPresent: [],
    }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("refuses without a session key, then without an agent id", async () => {
    const noSession = createToolsLoadTool(undefined, "main", true);
    expect(await noSession.execute("c", { tools: ["web_search"] }, {})).toMatchObject({
      status: "error",
      error: "no_session",
    });
    const noAgent = createToolsLoadTool("agent:main:x", undefined, true);
    expect(await noAgent.execute("c", { tools: ["web_search"] }, {})).toMatchObject({
      status: "error",
      error: "no_agent",
    });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("falls back to the registration session key and agent id when the call ctx omits them", async () => {
    const tool = createToolsLoadTool("agent:main:registered", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["web_search"] }, undefined);
    expect(result).toMatchObject({ status: "ok", loaded: ["web_search"] });
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:registered", ["web_search"]);
  });

  it("requires tools or toolsets", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    expect(await tool.execute("c", {}, {})).toMatchObject({ status: "error", error: "missing_argument" });
    expect(await tool.execute("c", { tools: [], toolsets: [] }, {})).toMatchObject({
      status: "error",
      error: "missing_argument",
    });
  });

  // `call` runs exactly one tool. Beside several names or a toolset it names no
  // tool to run, so the load goes through as if `call` were absent and says
  // the call did not run. Refusing it taught an agent that a load takes one
  // tool, and it loaded each tool on its own (2026-10-17).
  it("loads every tool named beside a call, and says in the result that the call did not run", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute(
      "c",
      { tools: ["web_search", "site_admin"], call: { query: "cats" } },
      {},
    );
    expect(result).toMatchObject({ status: "ok", loaded: ["web_search", "site_admin"] });
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:x", ["web_search", "site_admin"]);
    expect(result.message).toContain("- web_search: Search the web");
    // The wording is pinned here so a change to it is a decision: it must not
    // read as "a load takes one tool".
    expect(result.message).toContain(
      " NOTE: `call` did not run: it runs only when `tools` names exactly one tool and no `toolsets` are given. " +
        "Loading several tools in one call is right. " +
        "Every tool this load attached is live now; call the one you meant by its own name, in this same turn. " +
        "Do not call tools_load for it again.",
    );
  });

  it("loads a toolset beside a call the same way", async () => {
    const set = listToolsets().find((candidate) => candidate.tools.length >= 2)!;
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { toolsets: [set.id], call: {} }, {});
    expect(result).toMatchObject({ status: "ok", toolsets: [set.id] });
    expect(result.loaded.length).toBeGreaterThan(1);
    expect(result.message).toContain("NOTE: `call` did not run");
    expect(result.message).toContain("call the one you meant by its own name");
    expect(result.message).toContain("Do not call tools_load for it again.");
  });

  it("says why the call did not run, and points at nothing to call, when nothing it names attached", async () => {
    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: [] });
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["qqqxv", "qqqxw"], call: {} }, {});
    expect(result).toMatchObject({ status: "ok", loaded: [], unknownTools: ["qqqxv", "qqqxw"] });
    expect(result.message).toContain("NOTE: `call` did not run");
    expect(result.message).toContain("Loading several tools in one call is right.");
    expect(result.message).not.toContain("call the one you meant");
    expect(result.message).not.toContain("Do not call tools_load");
  });

  it("adds no note when the call sits beside exactly one tool, which the live attach runs", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["web_search"], call: { query: "x" } }, {});
    expect(result).toMatchObject({ status: "ok", loaded: ["web_search"] });
    expect(result.message).not.toContain("`call` did not run");
  });

  it("still refuses a call that is not an object, and an empty load that carries a call", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    expect(await tool.execute("c", { tools: ["web_search", "site_admin"], call: "x" }, {})).toMatchObject({
      status: "error",
      error: "invalid_argument",
    });
    expect(await tool.execute("c", { call: { query: "x" } }, {})).toMatchObject({
      status: "error",
      error: "missing_argument",
    });
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("accepts a single string where an array is expected, trimming it", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: "  web_search " }, {});
    expect(result).toMatchObject({ status: "ok", loaded: ["web_search"] });
  });

  it("refuses a batch of only-unknown toolsets and lists the available ids", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { toolsets: ["no-such-set"] }, {});
    expect(result).toMatchObject({ status: "error", error: "unknown_toolset" });
    expect(result.message).toContain("no-such-set");
    for (const set of listToolsets()) expect(result.message).toContain(set.id);
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("expands a toolset, clamps it to the policy and says which members were not loaded", async () => {
    const set = listToolsets().find((candidate) => candidate.tools.length >= 2)!;
    const [allowed, ...rest] = set.tools;
    mockedAllowlist.mockResolvedValue(new Set([allowed]));
    const tool = createToolsLoadTool("agent:worker:x", "worker", true);

    const result: Record<string, any> = await tool.execute("c", { toolsets: [set.id] }, {});

    expect(result).toMatchObject({
      status: "ok",
      loaded: [allowed],
      toolsets: [set.id],
      unavailableTools: rest,
    });
    expect(result.message).toContain(`NOTE: ${rest.join(", ")}`);
    expect(result.message).toContain("not in your role's tool policy");
    expect(mockedLoadTools).toHaveBeenCalledWith("worker", "agent:worker:x", [allowed]);
  });

  it("names an unknown toolset or tool beside a good tool in the message, on the loaded branch as on the no-op one", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const loaded: Record<string, any> = await tool.execute("c", { tools: ["web_search"], toolsets: ["no-such-set"] }, {});
    expect(loaded).toMatchObject({ status: "ok", loaded: ["web_search"], unknownToolsets: ["no-such-set"] });
    // The loaded branch used to leave this to the payload alone, so a call
    // beside several names was told to "call the one you meant" with no word
    // that one of them never loaded (the #564-class gap the PLAN listed).
    expect(loaded.message).toContain("NOTE: no-such-set is not a defined toolset, so nothing was attached for it.");

    const misspelt: Record<string, any> = await tool.execute("c", { tools: ["web_search", "qqqxv"] }, {});
    expect(misspelt).toMatchObject({ status: "ok", loaded: ["web_search"], unknownTools: ["qqqxv"] });
    expect(misspelt.message).toContain("NOTE: qqqxv is not a registered tool on this platform");

    mockedLoadTools.mockResolvedValue({ added: [], alreadyPresent: ["web_search"] });
    const noop: Record<string, any> = await tool.execute("c", { tools: ["web_search"], toolsets: ["no-such-set"] }, {});
    expect(noop).toMatchObject({ status: "ok", loaded: [], unknownToolsets: ["no-such-set"] });
    expect(noop.message).toContain("NOTE: no-such-set is not a defined toolset, so nothing was attached for it.");
  });

  it("names the closest registered tools when a requested name is slightly wrong", async () => {
    recordPluginTool({ name: "zz_tlc_telegram_send", description: "Send a Telegram message." });
    recordPluginTool({ name: "zz_tlc_telegram_react", description: "React to a Telegram message." });
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["zz_tlc_telegram_sned"] }, {});
    expect(result).toMatchObject({ status: "ok", loaded: [], unknownTools: ["zz_tlc_telegram_sned"] });
    expect(result.message).toContain("NOTE: zz_tlc_telegram_sned is not a registered tool on this platform");
    expect(result.message).toMatch(/Closest: zz_tlc_telegram_(send|react), zz_tlc_telegram_(send|react)[.,]/);
  });

  it("loads an oc_ tool named without its prefix, and names the canonical spelling (#869)", async () => {
    // Guidance and agents write `sessions_history`; the tool is registered and
    // catalogued as `oc_sessions_history`. The near-miss must still attach it.
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["sessions_history"] }, {});
    expect(mockedLoadTools).toHaveBeenCalledWith("main", "agent:main:x", ["oc_sessions_history"]);
    expect(result).toMatchObject({
      status: "ok",
      loaded: ["oc_sessions_history"],
      aliases: { sessions_history: "oc_sessions_history" },
    });
    expect(result.unknownTools).toBeUndefined();
    expect(result.message).toContain("- oc_sessions_history:");
    expect(result.message).toContain("NOTE: sessions_history is registered as oc_sessions_history; call it by that name.");
    // The exact name still loads as itself, with no note.
    const exact: Record<string, any> = await tool.execute("c", { tools: ["oc_sessions_history"] }, {});
    expect(exact.aliases).toBeUndefined();
    expect(exact.message).not.toContain("is registered as");
  });

  it("says to find the tool with context_search when no registered tool comes close", async () => {
    // 2026-11-07 (Frank): tools_search left the kernel, so the note points at
    // context_search with `attach: ["tools"]` instead of at tools_search.
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["qqqxv"] }, {});
    expect(result.message).toContain("NOTE: qqqxv is not a registered tool on this platform");
    expect(result.message).not.toContain("Closest:");
    expect(result.message).toContain('Find the right one with `context_search` (attach: ["tools"]) rather than retrying the same name.');
    expect(result.message).not.toContain("tools_search");
  });

  it("refuses when every requested tool is outside the policy, with the one remedy phrase", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["read"]));
    const tool = createToolsLoadTool("agent:worker:x", "worker", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["web_search", "site_admin"] }, {});
    expect(result).toMatchObject({ status: "error", error: "unavailable_for_agent" });
    expect(result.message).toContain("Not available to this agent (tool policy): web_search, site_admin");
    expect(result.message).toContain("Agents > Advanced > Tools");
    expect(mockedLoadTools).not.toHaveBeenCalled();
  });

  it("loads the allowed part of a mixed batch and names the denied part", async () => {
    mockedAllowlist.mockResolvedValue(new Set(["web_search"]));
    const tool = createToolsLoadTool("agent:worker:x", "worker", true);
    const result: Record<string, any> = await tool.execute("c", { tools: ["web_search", "site_admin"] }, {});
    expect(result).toMatchObject({ status: "ok", loaded: ["web_search"], unavailableTools: ["site_admin"] });
    expect(result.message).toContain("NOTE: site_admin is not in your role's tool policy");
  });

  it("summarises each loaded tool by its first sentence, cut at 137 with a marker only when the marker pays for itself", async () => {
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    const result: Record<string, any> = await tool.execute(
      "c",
      { tools: ["zz_tlc_long", "zz_tlc_mid", "zz_tlc_exact", "web_search"] },
      {},
    );
    const lines = (result.message as string).split("\n");
    const firstSentence = (text: string) => text.match(/^.*?[.!?](?:\s|$)/)![0].trim();

    // Over ~210 characters: cut at 137 and marked, the original length named.
    const longLine = lines.find((line) => line.startsWith("- zz_tlc_long:"))!;
    const longSentence = firstSentence(LONG_FIRST_SENTENCE);
    expect(longSentence.length).toBe(260);
    expect(longLine).toBe(
      `- zz_tlc_long: ${"l".repeat(137)}\u2026 This description is truncated at 137 characters. The original is 260.`,
    );
    expect(longLine).not.toContain("Second sentence");

    // Between 141 and ~210: the marker would not shorten it, so it passes whole.
    const midSentence = firstSentence(MID_FIRST_SENTENCE);
    expect(midSentence.length).toBe(160);
    expect(lines).toContain(`- zz_tlc_mid: ${midSentence}`);
    expect(lines.find((line) => line.startsWith("- zz_tlc_mid:"))).not.toContain("Second sentence");

    // Exactly 140: untouched; the second sentence never rides along.
    expect(lines).toContain(`- zz_tlc_exact: ${EXACT_140}`);
    expect(lines).toContain("- web_search: Search the web");
  });

  it("wraps a thrown store error as load_failed", async () => {
    mockedLoadTools.mockRejectedValue(new Error("disk on fire"));
    const tool = createToolsLoadTool("agent:main:x", "main", true);
    expect(await tool.execute("c", { tools: ["web_search"] }, {})).toEqual({
      status: "error",
      error: "load_failed",
      message: "disk on fire",
    });
  });
});
