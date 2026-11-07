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
  counts: { systemBytes: 2048, systemTokens: 512, toolCount: 2, toolsBytes: 1024, toolsTokens: 256 },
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
    expect(screen.getByText(/assembled \d+s ago · new web chat · 2 tools \(1 deferred\)/)).toBeTruthy();
    // The runtime's counts, summed: 2 KB + 1 KB, 512 + 256 tokens.
    expect(screen.getByText("3.0 KB")).toBeTruthy();
    expect(screen.getByText("~768")).toBeTruthy();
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
