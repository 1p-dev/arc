/**
 * The Prompt tab's system prompt and tools come from `prompt-config.assemble`,
 * a dry run of the real run pipeline for a new web chat, and never from a
 * captured turn.
 *
 * The card used to read the newest llm_input capture of ANY chat of the
 * agent, and its Capture button sent the agent a real message and waited for
 * that cache: the operator saw another chat's last turn, legacy tool names
 * the model never received, and paid for a model call to see it. Now the tab
 * asks for an assembly when it opens and when Rebuild is pressed, and shows
 * the model, when it was assembled and the runtime's own counts.
 *
 * Its headline is what one call carries. It once added the deferred tools in
 * as well, which the model does not hold until it loads one, and showed main
 * at ~189k tokens a call when its real first calls used about 34.4k.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import type { PromptConfig } from "@/monitors/hooks";
import { PromptTab } from "./PromptTab";

const CONFIG: PromptConfig = {
  version: 2,
  basePrompt: { mode: "custom" },
  bootstrap: { standard: {}, custom: [] },
  plugin: { jobContext: true, skillPreload: true },
};

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  usePromptConfig: () => ({ config: CONFIG, isDefault: false, availableFiles: [], loading: false, error: null, refetch: () => {} }),
  useSkillList: () => [],
  getSkillDefaults: async () => ({ forceLoaded: [], hinted: [] }),
}));

const ASSEMBLY = {
  agentId: "main",
  surface: "webchat",
  sessionKey: "agent:main:aa:prompt-dry-run-x",
  assembledAt: Date.now(),
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  systemPrompt: "Assembled system prompt body",
  tools: [
    { name: "read", description: "Read a file", parameters: { type: "object" } },
    { name: "web_fetch", description: "Fetch a page", parameters: { type: "object" } },
  ],
  deferredToolNames: ["web_fetch"],
  counts: {
    systemBytes: 2048,
    systemTokens: 512,
    eagerTools: { count: 1, bytes: 1024, tokens: 256 },
    deferredTools: { count: 1, bytes: 204800, tokens: 51200 },
    callBytes: 3072,
    callTokens: 768,
  },
};

const NOTHING_DEFERRED = {
  ...ASSEMBLY,
  deferredToolNames: [],
  counts: {
    systemBytes: 2048,
    systemTokens: 512,
    eagerTools: { count: 2, bytes: 2048, tokens: 512 },
    deferredTools: { count: 0, bytes: 0, tokens: 0 },
    callBytes: 4096,
    callTokens: 1024,
  },
};

let assembleReply: { ok: boolean; payload: unknown } = { ok: true, payload: ASSEMBLY };

const request = vi.fn(async (method: string) => {
  if (method === "prompt-config.inspect") return { ok: true, payload: { sections: [], basePromptMode: "custom" } };
  if (method === "prompt-config.assemble") return assembleReply;
  return { ok: true, payload: {} };
});

const gateway = { status: "connected", error: null, request, on: () => () => {}, onStatus: () => () => {} };

function mount() {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <PromptTab agentId="main" agents={[]} />
    </GatewayContext.Provider>,
  );
}

const callsOf = (method: string) => request.mock.calls.filter(([name]) => name === method);

beforeEach(() => {
  request.mockClear();
  assembleReply = { ok: true, payload: ASSEMBLY };
});
afterEach(() => cleanup());

describe("PromptTab assembled prompt", () => {
  it("assembles a new web chat's prompt on open and shows its model, time and counts", async () => {
    mount();
    expect(await screen.findByText("anthropic/claude-sonnet-5-5")).toBeTruthy();
    expect(callsOf("prompt-config.assemble")[0]).toEqual(["prompt-config.assemble", { agentId: "main", surface: "webchat" }]);
    expect(screen.getByText(/assembled \d+s ago · new web chat · 2 tools/)).toBeTruthy();
    // The runtime's per-call counts: 2 KB + 1 KB, 512 + 256 tokens.
    expect(screen.getByText("3.0 KB")).toBeTruthy();
    expect(screen.getByText("~768")).toBeTruthy();
  });

  // A dry run cannot show how a chat grows (test arc 7, dev host, 2026-11-11:
  // one chat's calls went from about 20k tokens to 165k while the tab read 22k).
  it("says its figures are a new chat's first call, which later calls grow past", async () => {
    mount();
    await screen.findByText("anthropic/claude-sonnet-5-5");
    expect(screen.getByText("tokens on a first call")).toBeTruthy();
    expect(screen.getByText("size of a first call")).toBeTruthy();
    expect(screen.getByText("~768 tokens on a first call")).toBeTruthy();
    expect(screen.getByText("~768").parentElement?.getAttribute("title")).toMatch(/first call.*later call.*conversation/);
    expect(screen.queryByText(/per call/)).toBeNull();
  });

  it("does not count deferred tools in the per-call total, and names them apart", async () => {
    mount();
    await screen.findByText("anthropic/claude-sonnet-5-5");
    expect(screen.getByText("~768")).toBeTruthy();
    // 512 + 256 + the deferred tool's 51,200 is the old, wrong headline.
    expect(screen.queryByText("~52.0k")).toBeNull();
    expect(screen.queryByText("203 KB")).toBeNull();
    expect(screen.getByText(/\b1 deferred tool\b.*~51\.2k tok/)).toBeTruthy();
    expect(screen.getByText(/\b1 sent in full\b.*1\.0 KB.*~256 tok/)).toBeTruthy();
    expect(screen.getByText(/\b1 deferred\b.*200 KB.*~51\.2k tok/)).toBeTruthy();
  });

  it("counts every tool when the model defers none, and says nothing about deferred tools", async () => {
    assembleReply = { ok: true, payload: NOTHING_DEFERRED };
    mount();
    await screen.findByText("anthropic/claude-sonnet-5-5");
    expect(screen.getByText("~1.0k")).toBeTruthy();
    expect(screen.getByText(/\b2 tools\b.*2\.0 KB.*~512 tok/)).toBeTruthy();
    expect(screen.queryByText(/deferred/)).toBeNull();
  });

  it("shows an error, not a crash, when the reply lacks the per-call counts", async () => {
    // A gateway older than the UI (a UI-only roll) answers with the old counts.
    const oldCounts = { systemBytes: 2048, systemTokens: 512, toolCount: 2, toolsBytes: 1024, toolsTokens: 256 };
    assembleReply = { ok: true, payload: { ...ASSEMBLY, counts: oldCounts } };
    mount();
    expect(await screen.findByText(/could not assemble: .*per-call counts/)).toBeTruthy();
    expect(screen.getByText("chars (est.)")).toBeTruthy();
    expect(screen.queryByText("anthropic/claude-sonnet-5-5")).toBeNull();
  });

  it("never reads a capture or sends the agent a message", async () => {
    mount();
    await screen.findByText("anthropic/claude-sonnet-5-5");
    expect(callsOf("prompt-config.system-prompt")).toHaveLength(0);
    expect(callsOf("agent")).toHaveLength(0);
  });

  it("assembles again on Rebuild", async () => {
    mount();
    await screen.findByText("anthropic/claude-sonnet-5-5");
    fireEvent.click(screen.getByRole("button", { name: /Rebuild/ }));
    await waitFor(() => expect(callsOf("prompt-config.assemble")).toHaveLength(2));
  });

  it("marks the deferred tools in the tool list", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /Tool prompt/ }));
    expect(await screen.findByText("deferred")).toBeTruthy();
    expect(screen.getByText("web_fetch")).toBeTruthy();
  });

  it("says why when the prompt cannot be assembled, and keeps the config estimate", async () => {
    assembleReply = { ok: false, payload: { error: "no_model", message: "No model is available for this agent" } };
    mount();
    expect(await screen.findByText(/could not assemble: No model is available for this agent/)).toBeTruthy();
    expect(screen.getByText("chars (est.)")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^System prompt/ })).toBeNull();
  });
});
