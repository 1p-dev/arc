import { beforeEach, describe, expect, it, vi } from "vitest";
import { APPS_TOOL_FAILED_EVT, type AppsLog } from "../../apps/apps-log.js";
import type { AppsService } from "../../apps/service.js";
import { APP_PLACES } from "../../apps/types.js";
import type { AgentProfileId } from "../agent-profiles/table.js";
import {
  APPS_TOOL_ACTIONS,
  APPS_TOOL_DESCRIPTION,
  APPS_TOOL_NAME,
  CODING_APPS_ACTIONS,
  createAppsTool,
  type AppsToolContext,
  type AppsToolDeps,
} from "./apps-tool.js";
import { AppsInput } from "./registry/tool-schemas.js";

const turn = vi.hoisted(() => ({ refusal: undefined as undefined | "reach" | "outside" }));
vi.mock("./inside-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./inside-turn.js")>()),
  readInsideTurnRefusal: () => turn.refusal,
}));

const CHAT_PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER_PROJECT = "22222222-2222-4222-8222-222222222222";
const SESSION = "agent:main:aa:x";

type ToolResult = { content: Array<{ text: string }> };
const payload = (result: unknown) => JSON.parse((result as ToolResult).content[0].text) as Record<string, unknown>;

let service: AppsService;
let manage: "allow" | "deny";
let profile: AgentProfileId;

beforeEach(() => {
  turn.refusal = undefined;
  manage = "allow";
  profile = "worker";
  const view = { page: [], panel: [], tile: [], window: [] };
  service = {
    list: vi.fn(async () => []),
    get: vi.fn(async () => null),
    add: vi.fn(async (p: { projectId: string }) => ({
      ok: true as const,
      ref: { source: "project" as const, projectId: p.projectId, name: "x" },
    })),
    copy: vi.fn(async (p: { projectId: string }) => ({
      ok: true as const,
      ref: { source: "project" as const, projectId: p.projectId, name: "x" },
    })),
    remove: vi.fn(async () => ({ ok: true as const, removed: false, plan: { files: 1, bytes: 1 }, places: [] })),
    place: vi.fn(async () => ({ ok: true as const, placements: view })),
    unplace: vi.fn(async () => ({ ok: true as const, placements: view })),
    placements: vi.fn(async () => view),
    listPages: vi.fn(async () => []),
    createPage: vi.fn(async () => ({ ok: true as const, pages: [] })),
    updatePage: vi.fn(async () => ({ ok: true as const, pages: [] })),
    deletePage: vi.fn(async () => ({ ok: true as const, pages: [] })),
    resetPage: vi.fn(async () => ({ ok: true as const, pages: [] })),
  };
});

function tool(ctx: AppsToolContext = { sessionKey: SESSION }, extra: Partial<AppsToolDeps> = {}) {
  const deps: AppsToolDeps = {
    ...extra,
    service: () => service,
    projectOf: () => CHAT_PROJECT,
    requireManage: async () => {
      if (manage === "deny") {
        throw new Error("workspace_not_found_or_inaccessible");
      }
    },
    profileOf: () => profile,
  };
  return createAppsTool(ctx, deps);
}

describe("the apps tool", () => {
  it("offers exactly its eighteen actions, no grant action, and drops 'where the operator asked' from its description", () => {
    expect(APPS_TOOL_NAME).toBe("apps");
    expect([...AppsInput.properties.action.enum]).toEqual([...APPS_TOOL_ACTIONS]);
    expect(APPS_TOOL_ACTIONS).toHaveLength(18);
    expect(APPS_TOOL_ACTIONS).not.toContain("grant" as never);
    expect(APPS_TOOL_DESCRIPTION).not.toContain("where the operator asked");
    expect(APPS_TOOL_DESCRIPTION).toContain("when it helps the person");
  });

  it("offers every place an app can be put, Window included, in its schema", () => {
    expect([...AppsInput.properties.place.enum]).toEqual([...APP_PLACES]);
    expect(AppsInput.properties.place.description).toContain("window");
  });

  it("does not claim side panel apps appear in an add menu", () => {
    expect(AppsInput.properties.action.description).not.toContain("add menu");
    expect(AppsInput.properties.action.description).toContain("as a side panel (panel)");
  });

  it("lets a coding agent list, get, add, copy and manage pages, while still refusing remove and placements", async () => {
    profile = "coding";
    for (const action of ["pages", "page_create", "page_update", "page_delete", "page_reset"]) {
      expect(CODING_APPS_ACTIONS).toContain(action);
    }
    for (const params of [
      { action: "remove", name: "x", confirm: true },
      { action: "place", source: "arc", name: "pulse", place: "page" },
      { action: "unplace", source: "arc", name: "pulse" },
      { action: "placements" },
      { action: "prefer", source: "arc", name: "arc-live", panel: "whole" },
    ]) {
      expect(
        payload(await tool({ sessionKey: SESSION, agentId: "coder" }).execute("c", params)),
        params.action,
      ).toMatchObject({
        error: "coding_profile",
      });
    }
    expect(service.remove).not.toHaveBeenCalled();
    expect(service.place).not.toHaveBeenCalled();
    expect(service.unplace).not.toHaveBeenCalled();
    expect(service.placements).not.toHaveBeenCalled();
    for (const params of [
      { action: "list" },
      { action: "get", source: "arc", name: "pulse" },
      { action: "add", name: "x", files: [] },
      { action: "copy", source: "arc", name: "pulse" },
      { action: "pages" },
      { action: "page_create", title: "Ops" },
      { action: "page_update", id: "ops", title: "Ops 2" },
      { action: "page_delete", id: "ops" },
      { action: "page_reset" },
    ]) {
      expect(
        payload(await tool({ sessionKey: SESSION, agentId: "coder" }).execute("c", params)),
        params.action,
      ).not.toHaveProperty("error", "coding_profile");
    }
    expect(service.add).toHaveBeenCalled();
    expect(service.copy).toHaveBeenCalled();
    expect(service.listPages).toHaveBeenCalled();
    expect(service.createPage).toHaveBeenCalled();
    expect(service.updatePage).toHaveBeenCalled();
    expect(service.deletePage).toHaveBeenCalled();
    expect(service.resetPage).toHaveBeenCalled();
  });

  it("takes the project from the chat and ignores a projectId argument naming another", async () => {
    await tool().execute("c", { action: "list", projectId: OTHER_PROJECT });
    expect(service.list).toHaveBeenCalledWith({ projectIds: [CHAT_PROJECT] });
    await tool().execute("c", { action: "add", name: "x", files: [], projectId: OTHER_PROJECT });
    expect(vi.mocked(service.add).mock.calls[0]?.[0].projectId).toBe(CHAT_PROJECT);
    await tool().execute("c", { action: "get", source: "project", name: "x", projectId: OTHER_PROJECT });
    expect(service.get).toHaveBeenCalledWith({ source: "project", projectId: CHAT_PROJECT, name: "x" });
  });

  it("needs manage on the project's workspace to add, copy or remove", async () => {
    manage = "deny";
    for (const params of [
      { action: "add", name: "x", files: [] },
      { action: "copy", source: "arc", name: "pulse" },
      { action: "remove", name: "x", confirm: true },
    ]) {
      expect(payload(await tool().execute("c", params))).toMatchObject({ error: "not_allowed" });
    }
    expect(service.add).not.toHaveBeenCalled();
    expect(service.copy).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
    // Control: with manage the same calls reach the service.
    manage = "allow";
    await tool().execute("c", { action: "copy", source: "arc", name: "pulse", newName: "mine" });
    expect(service.copy).toHaveBeenCalledWith({
      from: { source: "arc", name: "pulse" },
      projectId: CHAT_PROJECT,
      name: "mine",
    });
  });

  it.each([
    ["a turn from outside", "outside" as const, "outside this installation"],
    ["a sandboxed session", "reach" as const, "sandboxed session"],
  ])("refuses place and unplace on %s, though it may still read placements", async (_name, refusal, words) => {
    turn.refusal = refusal;
    for (const action of ["place", "unplace"]) {
      const refused = payload(await tool().execute("c", { action, source: "arc", name: "pulse", place: "page" }));
      expect(refused).toMatchObject({ error: "owner_only" });
      expect(refused.message).toContain(words);
    }
    expect(service.place).not.toHaveBeenCalled();
    expect(service.unplace).not.toHaveBeenCalled();
    expect(payload(await tool().execute("c", { action: "placements" }))).toHaveProperty("placements");
  });

  it("places on the operator's own turn, from their chat", async () => {
    await tool().execute("c", { action: "place", source: "arc", name: "pulse", place: "tile", position: 1 });
    expect(service.place).toHaveBeenCalledWith({ ref: { source: "arc", name: "pulse" }, place: "tile", position: 1 });
    expect(
      payload(await tool({}).execute("c", { action: "place", source: "arc", name: "pulse", place: "tile" })),
    ).toMatchObject({
      error: "no_chat",
    });
  });

  it("answers an action that throws with apps_failed and a safe sentence, never the raw error, and logs it once", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const log: AppsLog = {
      info: vi.fn(),
      warn: vi.fn(),
      error: (fields) => {
        lines.push(fields);
      },
    };
    // What a copy can throw: a long multibyte segment, a folder removed mid-copy, each naming a descriptor or host path.
    vi.mocked(service.copy).mockRejectedValueOnce(
      Object.assign(new Error(`ENAMETOOLONG: name too long, open '/proc/self/fd/31/${"é".repeat(200)}'`), {
        code: "ENAMETOOLONG",
      }),
    );
    vi.mocked(service.list).mockRejectedValueOnce(new Error("scandir '/home/someone/.1p/workspaces/x/apps' failed"));
    const copied = payload(
      await tool(undefined, { log }).execute("c", { action: "copy", source: "arc", name: "pulse" }),
    );
    const listed = payload(await tool(undefined, { log }).execute("c", { action: "list" }));
    expect(copied).toMatchObject({ error: "apps_failed" });
    expect(copied.message).toContain("copy (ENAMETOOLONG)");
    expect(listed).toMatchObject({ error: "apps_failed" });
    for (const answer of [copied, listed]) {
      expect(JSON.stringify(answer)).not.toMatch(/\/proc\/|\/home\//);
    }
    expect(lines).toEqual([
      expect.objectContaining({ evt: APPS_TOOL_FAILED_EVT, action: "copy", cause: "ENAMETOOLONG", session: SESSION }),
      expect.objectContaining({ evt: APPS_TOOL_FAILED_EVT, action: "list", cause: "unexpected" }),
    ]);
  });

  it("passes remove's confirm only when it is exactly true", async () => {
    await tool().execute("c", { action: "remove", name: "x", confirm: "true" });
    expect(service.remove).toHaveBeenCalledWith({
      ref: { source: "project", projectId: CHAT_PROJECT, name: "x" },
      confirm: false,
    });
  });

  // Frank, 25 Nov 2026, 13:08: the whole app or one tab in the side panel, "so people can decide with their agents".
  it("sets how an app opens in the side panel on the operator's own turn: the whole app, or one tab", async () => {
    const setPanelView = vi.fn((_ref: unknown, view: unknown) => view);
    const prefer = (params: Record<string, unknown>) =>
      tool(undefined, { setPanelView: setPanelView as never }).execute("c", {
        action: "prefer",
        source: "arc",
        name: "arc-live",
        ...params,
      });
    expect(payload(await prefer({ panel: "tab", tab: "decisions" }))).toMatchObject({
      panelView: { panel: "tab", tab: "decisions" },
    });
    expect(setPanelView).toHaveBeenLastCalledWith(
      { source: "arc", name: "arc-live" },
      { panel: "tab", tab: "decisions" },
    );
    expect(payload(await prefer({ panel: "whole" }))).toMatchObject({ panelView: { panel: "whole" } });
    for (const bad of [
      {},
      { panel: "tab" },
      { panel: "tab", tab: "../x" },
      { panel: "tab", tab: "Decisions" },
      { panel: "side" },
    ]) {
      expect(payload(await prefer(bad)), JSON.stringify(bad)).toMatchObject({ error: "invalid_view" });
    }
    expect(setPanelView).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a turn from outside", "outside" as const],
    ["a sandboxed session", "reach" as const],
  ])("refuses prefer on %s: the person's choice is theirs", async (_name, refusal) => {
    turn.refusal = refusal;
    const setPanelView = vi.fn();
    const refused = payload(
      await tool(undefined, { setPanelView: setPanelView as never }).execute("c", {
        action: "prefer",
        source: "arc",
        name: "arc-live",
        panel: "whole",
      }),
    );
    expect(refused).toMatchObject({ error: "owner_only" });
    expect(setPanelView).not.toHaveBeenCalled();
  });

  // Frank, 25 Nov 2026, 14:48: where Open full map opens is a setting, for every chat or one chat.
  it("sets where Full map opens, for every chat or this chat, on the operator's own turn", async () => {
    const setFullMapOpens = vi.fn((change: unknown) => ({ chats: {}, change }));
    const prefer = (params: Record<string, unknown>) =>
      tool(undefined, { setFullMapOpens: setFullMapOpens as never }).execute("c", { action: "prefer", ...params });
    await prefer({ fullMap: "window" });
    expect(setFullMapOpens).toHaveBeenLastCalledWith({ target: "window" });
    await prefer({ fullMap: "browser", scope: "chat" });
    expect(setFullMapOpens).toHaveBeenLastCalledWith({ target: "browser", chat: SESSION });
    await prefer({ fullMap: "default", scope: "chat" });
    expect(setFullMapOpens).toHaveBeenLastCalledWith({ target: null, chat: SESSION });
    for (const bad of [{ fullMap: "default" }, { fullMap: "tab" }, { fullMap: "" }]) {
      expect(payload(await prefer(bad)), JSON.stringify(bad)).toMatchObject({ error: "invalid_view" });
    }
    expect(setFullMapOpens).toHaveBeenCalledTimes(3);
    turn.refusal = "outside";
    expect(payload(await prefer({ fullMap: "panel" }))).toMatchObject({ error: "owner_only" });
    expect(setFullMapOpens).toHaveBeenCalledTimes(3);
  });

  it("runs page actions on owner-flagged turns directly, binds project item refs to the chat's project, and defaults item scope", async () => {
    const askOperator = vi.fn(async () => true);
    const ownerCtx: AppsToolContext = { sessionKey: SESSION, agentId: "helper", senderIsOwner: true };
    expect(payload(await tool(ownerCtx, { takeOnCard: { askOperator } }).execute("c", { action: "pages" }))).toEqual({
      pages: [],
    });
    expect(service.listPages).toHaveBeenCalledTimes(1);

    await tool(ownerCtx, { takeOnCard: { askOperator } }).execute("c", {
      action: "page_create",
      id: "ops",
      title: "Ops",
      onMenu: true,
      items: [
        {
          id: "sales",
          title: "Sales",
          what: { kind: "app", ref: { source: "project", projectId: OTHER_PROJECT, name: "sales" } },
        },
        {
          id: "tasks",
          title: "Tasks",
          scope: "site",
          what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" },
        },
      ],
    });
    expect(askOperator).not.toHaveBeenCalled();
    expect(service.createPage).toHaveBeenCalledWith({
      id: "ops",
      title: "Ops",
      onMenu: true,
      items: [
        {
          id: "sales",
          title: "Sales",
          scope: "project",
          what: { kind: "app", ref: { source: "project", projectId: CHAT_PROJECT, name: "sales" } },
        },
        {
          id: "tasks",
          title: "Tasks",
          scope: "site",
          what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" },
        },
      ],
      actor: "owner-turn",
      railAddedBy: "agent:helper",
    });

    await tool(ownerCtx).execute("c", { action: "page_update", id: "ops", title: "Ops 2", icon: "" });
    expect(service.updatePage).toHaveBeenCalledWith({
      id: "ops",
      title: "Ops 2",
      icon: null,
      actor: "owner-turn",
    });

    await tool(ownerCtx).execute("c", { action: "page_delete", id: "ops" });
    expect(service.deletePage).toHaveBeenCalledWith({ id: "ops" });

    await tool(ownerCtx).execute("c", { action: "page_reset" });
    expect(service.resetPage).toHaveBeenCalledWith({});

    expect(payload(await tool({}).execute("c", { action: "pages" }))).toMatchObject({ error: "no_chat" });
  });

  it("holds coding-profile site-scope writes for an operator approval card, writes on Allow, and skips on refuse or timeout", async () => {
    profile = "coding";
    const siteCreate = {
      action: "page_create",
      title: "Company",
      items: [{ id: "sales", title: "Sales", scope: "site", what: { kind: "app", ref: { name: "sales" } } }],
    };

    // Denied: card raised, nothing written.
    const deny = vi.fn(async (_ask: { line: string; operatorOnly?: boolean }) => false);
    const denied = payload(
      await tool(
        { sessionKey: SESSION, agentId: "coder", senderIsOwner: true },
        { agentName: () => "Wren", takeOnCard: { askOperator: deny } },
      ).execute("c", siteCreate),
    );
    expect(deny).toHaveBeenCalledTimes(1);
    expect(deny.mock.calls[0]?.[0]?.line).toBe("Let Wren show sales across every project on your Company page?");
    expect(deny.mock.calls[0]?.[0]?.operatorOnly).toBe(true);
    expect(denied).toMatchObject({ error: "approval_denied" });
    expect(service.createPage).not.toHaveBeenCalled();

    // Timed out: card raised, nothing written.
    const expire = vi.fn(async () => null);
    const expired = payload(
      await tool(
        { sessionKey: SESSION, agentId: "coder" },
        { agentName: () => "Wren", takeOnCard: { askOperator: expire } },
      ).execute("c", siteCreate),
    );
    expect(expire).toHaveBeenCalledTimes(1);
    expect(expired).toMatchObject({ error: "approval_expired" });
    expect(service.createPage).not.toHaveBeenCalled();

    // Allowed: card raised, write proceeds with card-allowed-agent actor.
    const allow = vi.fn(async () => true);
    const allowed = payload(
      await tool(
        { sessionKey: SESSION, agentId: "coder" },
        { agentName: () => "Wren", takeOnCard: { askOperator: allow } },
      ).execute("c", siteCreate),
    );
    expect(allow).toHaveBeenCalledTimes(1);
    expect(allowed).toMatchObject({ ok: true });
    expect(service.createPage).toHaveBeenCalledWith({
      title: "Company",
      items: [
        {
          id: "sales",
          title: "Sales",
          scope: "site",
          what: { kind: "app", ref: { source: "project", projectId: CHAT_PROJECT, name: "sales" } },
        },
      ],
      actor: "card-allowed-agent",
      railAddedBy: "agent:coder",
    });
  });

  it("lets a coding agent write scope: project directly without an approval card, and only asks on page_update when site scope is newly set", async () => {
    profile = "coding";
    const askOperator = vi.fn(async (_ask: { line: string }) => false);

    // Project-scope create is direct.
    const created = payload(
      await tool(
        { sessionKey: SESSION, agentId: "coder" },
        { agentName: () => "Wren", takeOnCard: { askOperator } },
      ).execute("c", {
        action: "page_create",
        title: "Team",
        items: [{ id: "board", title: "Board", scope: "project", what: { kind: "app", ref: { name: "board" } } }],
      }),
    );
    expect(created).toMatchObject({ ok: true });
    expect(askOperator).not.toHaveBeenCalled();
    expect(service.createPage).toHaveBeenCalledTimes(1);

    // Existing page already has arc-live/tasks at site scope; adding a project-scope tab stays direct.
    vi.mocked(service.listPages).mockResolvedValueOnce([
      {
        id: "ops",
        title: "Ops",
        onMenu: true,
        items: [
          {
            id: "tasks",
            title: "Tasks",
            scope: "site",
            what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" },
          },
        ],
      },
    ]);
    const updatedUnchangedSite = payload(
      await tool(
        { sessionKey: SESSION, agentId: "coder" },
        { agentName: () => "Wren", takeOnCard: { askOperator } },
      ).execute("c", {
        action: "page_update",
        id: "ops",
        items: [
          {
            id: "tasks",
            title: "Tasks",
            scope: "site",
            what: { kind: "app", ref: { source: "arc", name: "arc-live" }, view: "tasks" },
          },
          { id: "board", title: "Board", scope: "project", what: { kind: "app", ref: { name: "board" } } },
        ],
      }),
    );
    expect(updatedUnchangedSite).toMatchObject({ ok: true });
    expect(askOperator).not.toHaveBeenCalled();
    expect(service.updatePage).toHaveBeenCalledTimes(1);

    // Flipping board to site scope on page_update raises the card and refuses on deny.
    vi.mocked(service.listPages).mockResolvedValueOnce([
      {
        id: "ops",
        title: "Ops",
        onMenu: true,
        items: [
          {
            id: "board",
            title: "Board",
            scope: "project",
            what: { kind: "app", ref: { source: "project", projectId: CHAT_PROJECT, name: "board" } },
          },
        ],
      },
    ]);
    const flipped = payload(
      await tool(
        { sessionKey: SESSION, agentId: "coder" },
        { agentName: () => "Wren", takeOnCard: { askOperator } },
      ).execute("c", {
        action: "page_update",
        id: "ops",
        items: [{ id: "board", title: "Board", scope: "site", what: { kind: "app", ref: { name: "board" } } }],
      }),
    );
    expect(askOperator).toHaveBeenCalledTimes(1);
    expect(askOperator.mock.calls[0]?.[0]?.line).toBe("Let Wren show board across every project on your Ops page?");
    expect(flipped).toMatchObject({ error: "approval_denied" });
    expect(service.updatePage).toHaveBeenCalledTimes(1);
  });

  it("holds non-owner-flagged turns (even non-coding profiles) for an approval card on site-scope writes", async () => {
    profile = "worker";
    const askOperator = vi.fn(async () => false);
    const refused = payload(
      await tool(
        { sessionKey: SESSION, agentId: "helper", senderIsOwner: false },
        { agentName: () => "Helper", takeOnCard: { askOperator } },
      ).execute("c", {
        action: "page_create",
        title: "All",
        items: [
          { id: "p", title: "Pulse", scope: "site", what: { kind: "app", ref: { source: "arc", name: "pulse" } } },
        ],
      }),
    );
    expect(askOperator).toHaveBeenCalledTimes(1);
    expect(refused).toMatchObject({ error: "approval_denied" });
    expect(service.createPage).not.toHaveBeenCalled();
  });

  it.each([
    ["a turn from outside", "outside" as const, "outside this installation"],
    ["a sandboxed session", "reach" as const, "sandboxed session"],
  ])("refuses every page action on %s with the existing sentences", async (_name, refusal, words) => {
    turn.refusal = refusal;
    for (const params of [
      { action: "pages" },
      { action: "page_create", title: "Ops" },
      { action: "page_update", id: "dashboard", title: "Home" },
      { action: "page_delete", id: "ops" },
      { action: "page_reset" },
    ]) {
      const refused = payload(await tool().execute("c", params));
      expect(refused, params.action).toMatchObject({ error: "owner_only" });
      expect(refused.message, params.action).toContain(words);
    }
    expect(service.listPages).not.toHaveBeenCalled();
    expect(service.createPage).not.toHaveBeenCalled();
    expect(service.updatePage).not.toHaveBeenCalled();
    expect(service.deletePage).not.toHaveBeenCalled();
    expect(service.resetPage).not.toHaveBeenCalled();
  });
});
