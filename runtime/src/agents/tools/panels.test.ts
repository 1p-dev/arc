import { describe, expect, it, vi } from "vitest";
import type { PanelsService } from "../../panels/service.js";
import { EMPTY_PANELS_STATE, type PanelsState, type PanelTab } from "../../panels/types.js";
import { createPanelsTool, PANELS_TOOL_NAME } from "./panels.js";
import { PanelsInput } from "./registry/tool-schemas.js";

type ToolResult = { content: Array<{ text: string }> };

function payload(result: unknown): Record<string, any> {
  return JSON.parse((result as ToolResult).content[0].text) as Record<string, any>;
}

const tab: PanelTab = {
  id: "t1",
  kind: "url",
  title: "Site",
  source: { url: "https://bank.test/", blocked: { reason: "x-frame-options", header: "X-Frame-Options: deny" } },
  openedBy: "agent",
  openedAt: 1,
};
const state: PanelsState = { ...EMPTY_PANELS_STATE, tabs: [tab], activeTabId: "t1", nextId: 2, rev: 1 };

function fakeService(): PanelsService & { open: ReturnType<typeof vi.fn> } {
  return {
    get: () => ({ exists: true, state }),
    open: vi.fn(async () => ({ ok: true as const, state, change: { type: "opened" as const, tab, existed: false } })),
    focus: () => ({ ok: true as const, state, change: { type: "focused" as const, tab } }),
    update: async () => ({ ok: true as const, state, change: { type: "updated" as const, tab } }),
    close: () => ({ ok: false as const, code: "no_such_tab", message: "No tab." }),
    saveView: () => ({ ok: true as const, state, change: { type: "view" as const, tab } }),
    fileSaved: () => ({ ok: true as const, state, change: { type: "view" as const, tab } }),
    notices: { record: () => undefined, flushAll: async () => undefined, recordSaved: () => undefined },
  } as PanelsService & { open: ReturnType<typeof vi.fn> };
}

describe("the panels tool", () => {
  it("is named panels and advertises every action and kind", () => {
    expect(PANELS_TOOL_NAME).toBe("panels");
    expect(PanelsInput.properties.action.enum).toEqual(["open", "list", "focus", "update", "close"]);
    expect(PanelsInput.properties.kind.enum).toEqual([
      "file",
      "folder",
      "url",
      "browser",
      "flow",
      "forge",
      "provider-approval",
      "card",
    ]);
  });

  it("opens through the service as the agent, on its own chat, and lists every tab in the result", async () => {
    const service = fakeService();
    const tool = createPanelsTool({ sessionKey: "agent:main:aa:x", agentId: "main" }, () => service);
    const result = payload(
      await tool.execute("c", { action: "open", kind: "url", title: "Site", url: "https://bank.test/", focus: false }),
    );
    expect(service.open).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:x",
        kind: "url",
        title: "Site",
        source: { url: "https://bank.test/" },
        focus: false,
        opener: expect.objectContaining({ actor: "agent" }),
      }),
    );
    expect(result.opened).toBe("t1");
    expect(result.tabs).toEqual([
      expect.objectContaining({ id: "t1", title: "Site", kind: "url", visible: true, openedBy: "agent" }),
    ]);
    // A site that refuses to be framed is a success the agent has to explain.
    expect(result.note).toContain("X-Frame-Options");
  });

  it("refuses on a messaging channel, where there are no tabs", async () => {
    const tool = createPanelsTool({ sessionKey: "agent:main:telegram:1", messageChannel: "telegram" }, fakeService);
    expect(payload(await tool.execute("c", { action: "list" }))).toMatchObject({ error: "panels_unsupported_channel" });
  });

  it("passes a refusal through with its code and the service's message", async () => {
    const tool = createPanelsTool({ sessionKey: "agent:main:aa:x" }, fakeService);
    expect(payload(await tool.execute("c", { action: "close", tabId: "t9" }))).toMatchObject({
      error: "no_such_tab",
      message: "No tab.",
    });
    expect(payload(await tool.execute("c", { action: "explode" }))).toMatchObject({ error: "invalid_action" });
  });
});
