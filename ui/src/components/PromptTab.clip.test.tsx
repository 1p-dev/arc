/**
 * The prompt tab's expandable cards never put their body inside an
 * `overflow-hidden` clip.
 *
 * A captured system prompt runs past 100,000 characters, which renders as a
 * block 27,000+ px tall. Inside a rounded `overflow-hidden` card, Chrome's GPU
 * raster has to draw the whole clipped block at once, goes past the texture
 * limit and paints nothing: the box keeps its size, the cursor still changes
 * over the text, and neither the text nor a Ctrl+A selection shows
 * (2026-10-08). The headers round their own hover fill instead, so only they
 * may clip. jsdom computes no layout, so this pins the class contract that
 * keeps the bodies out of a clip.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import type { PromptConfig } from "@/monitors/hooks";
import { PromptTab } from "./PromptTab";

const CONFIG: PromptConfig = {
  version: 2,
  basePrompt: { mode: "custom" },
  bootstrap: { standard: { "AGENTS.md": true }, custom: [] },
  plugin: { jobContext: true, skillPreload: true },
};

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  usePromptConfig: () => ({ config: CONFIG, isDefault: false, availableFiles: [], loading: false, error: null, refetch: () => {} }),
  useSkillList: () => [],
  getSkillDefaults: async () => ({ forceLoaded: [], hinted: [] }),
}));

const INSPECT = {
  sections: [{ name: "AGENTS.md", kind: "bootstrap", chars: 30, tokens: 8, enabled: true, content: "Bootstrap body text" }],
  basePromptMode: "custom",
};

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
    eagerTools: { count: 1, bytes: 512, tokens: 128 },
    deferredTools: { count: 1, bytes: 512, tokens: 128 },
    callBytes: 2560,
    callTokens: 640,
  },
};

const gateway = {
  status: "connected",
  error: null,
  request: vi.fn(async (method: string) => {
    if (method === "prompt-config.inspect") return { ok: true, payload: INSPECT };
    if (method === "prompt-config.assemble") return { ok: true, payload: ASSEMBLY };
    return { ok: true, payload: {} };
  }),
  on: () => () => {},
  onStatus: () => () => {},
};

function mount() {
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <PromptTab agentId="main" agents={[]} />
    </GatewayContext.Provider>,
  );
}

/** The nearest clipping ancestor of `el`, or null when nothing clips it. */
const clipOf = (el: HTMLElement) => el.parentElement?.closest(".overflow-hidden") ?? null;

afterEach(() => cleanup());

describe("PromptTab expandable cards", () => {
  it("draws the assembled system prompt outside any clip", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /^System prompt/ }));
    const body = await screen.findByText("Assembled system prompt body");
    expect(clipOf(body)).toBeNull();
  });

  it("draws the tool list outside any clip", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /Tool prompt/ }));
    const row = await screen.findByText("read");
    // Each tool row clips its own small schema; the list holding the rows must not be clipped.
    expect(clipOf(row.closest(".rounded-lg") as HTMLElement)).toBeNull();
  });

  it("draws a bootstrap file's body outside any clip", async () => {
    mount();
    await waitFor(() => expect(screen.getByText("AGENTS.md")).toBeTruthy());
    fireEvent.click(screen.getByText("AGENTS.md"));
    const body = await screen.findByText("Bootstrap body text");
    expect(clipOf(body)).toBeNull();
  });
});
