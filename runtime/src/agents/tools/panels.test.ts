import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelsService } from "../../panels/service.js";
import { EMPTY_PANELS_STATE, type PanelsState, type PanelTab } from "../../panels/types.js";
import { createPanelsTool, PANELS_TOOL_NAME } from "./panels.js";
import { PanelsInput } from "./registry/tool-schemas.js";

const side = vi.hoisted(() => ({
  current: "right" as "right" | "left",
  refusal: undefined as undefined | "reach" | "outside",
}));
vi.mock("../../panels/side.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../panels/side.js")>()),
  readPanelsSide: () => side.current,
  setPanelsSide: (next: "right" | "left") => {
    const previous = side.current;
    side.current = next;
    return { side: next, previous };
  },
}));
vi.mock("./inside-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inside-turn.js")>()),
  readInsideTurnRefusal: () => side.refusal,
}));

beforeEach(() => {
  side.current = "right";
  side.refusal = undefined;
});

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
    expect(PanelsInput.properties.action.enum).toEqual(["open", "list", "focus", "update", "close", "side"]);
    expect(PanelsInput.properties.side.enum).toEqual(["right", "left"]);
    expect(PanelsInput.properties.kind.enum).toEqual([
      "file",
      "folder",
      "url",
      "browser",
      "flow",
      "forge",
      "provider-approval",
      "card",
      "app",
      "page",
    ]);
    // An app tab names its app, and a page tab names its configurable page.
    expect(PanelsInput.properties.appName.type).toBe("string");
    expect(PanelsInput.properties.pageId.type).toBe("string");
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

  it("opens one of Arc's own apps by its name", async () => {
    const service = fakeService();
    const tool = createPanelsTool({ sessionKey: "agent:main:aa:x", agentId: "main" }, () => service);
    await tool.execute("c", { action: "open", kind: "app", appName: "arc-live", title: "Live arc" });
    expect(service.open).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:x",
        kind: "app",
        title: "Live arc",
        source: { appName: "arc-live" },
      }),
    );
  });

  it("advertises projectId for app tabs and forwards it to the service", async () => {
    const projectId = "11111111-1111-4111-8111-111111111111";
    expect(PanelsInput.properties.projectId.type).toBe("string");
    expect(PanelsInput.properties.kind.description).toContain("a project's or Arc's own app");
    const service = fakeService();
    const tool = createPanelsTool({ sessionKey: "agent:main:aa:x", agentId: "main" }, () => service);
    await tool.execute("c", {
      action: "open",
      kind: "app",
      appName: "html-editor",
      projectId,
      title: "HTML Editor",
    });
    expect(service.open).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:x",
        kind: "app",
        title: "HTML Editor",
        source: { appName: "html-editor", projectId },
      }),
    );
  });

  it("opens a configurable page by its pageId", async () => {
    const service = fakeService();
    const tool = createPanelsTool({ sessionKey: "agent:main:aa:x", agentId: "main" }, () => service);
    await tool.execute("c", { action: "open", kind: "page", pageId: "dashboard", title: "Dashboard" });
    expect(service.open).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:aa:x",
        kind: "page",
        title: "Dashboard",
        source: { pageId: "dashboard" },
      }),
    );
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

  describe("the side action, the person's own setting for which side of the chat the tabs open on", () => {
    it("reads the side, and says a phone has none, with no chat's tabs needed", async () => {
      const tool = createPanelsTool({ sessionKey: "agent:main:aa:x" }, fakeService);
      const result = payload(await tool.execute("c", { action: "side" }));
      expect(result).toMatchObject({ side: "right", default: "right" });
      expect(result.note).toContain("phone");
    });

    it("sets it for the operator's turn and says what it was", async () => {
      const tool = createPanelsTool({ sessionKey: "agent:main:aa:x" }, fakeService);
      expect(payload(await tool.execute("c", { action: "side", side: "left" }))).toMatchObject({
        side: "left",
        previous: "right",
      });
      expect(payload(await tool.execute("c", { action: "side" }))).toMatchObject({ side: "left" });
    });

    it("works on a messaging channel, which has no tabs but a person with a layout", async () => {
      const tool = createPanelsTool({ sessionKey: "agent:main:telegram:1", messageChannel: "telegram" }, fakeService);
      expect(payload(await tool.execute("c", { action: "side", side: "left" }))).toMatchObject({ side: "left" });
    });

    it("refuses a word that is not a side, and changes nothing", async () => {
      const tool = createPanelsTool({ sessionKey: "agent:main:aa:x" }, fakeService);
      expect(payload(await tool.execute("c", { action: "side", side: "top" }))).toMatchObject({
        error: "invalid_side",
      });
      expect(side.current).toBe("right");
    });

    it.each([
      ["a turn from outside", "outside" as const, "outside this installation"],
      ["a session that must not reach it", "reach" as const, "sandboxed session"],
    ])("refuses %s, which leaves the person's layout alone, though it may read", async (_name, refusal, words) => {
      side.refusal = refusal;
      const tool = createPanelsTool({ sessionKey: "agent:main:aa:x" }, fakeService);
      const refused = payload(await tool.execute("c", { action: "side", side: "left" }));
      expect(refused).toMatchObject({ error: "owner_only" });
      expect(refused.message).toContain(words);
      expect(side.current).toBe("right");
      expect(payload(await tool.execute("c", { action: "side" }))).toMatchObject({ side: "right" });
    });

    it("has no chat to change the layout from without a session", async () => {
      const tool = createPanelsTool({}, fakeService);
      expect(payload(await tool.execute("c", { action: "side", side: "left" }))).toMatchObject({ error: "no_chat" });
    });
  });
});
