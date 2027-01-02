import { describe, expect, it, vi } from "vitest";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import type { HostedSiteFolder } from "./hosted-folders.js";
import { createPanelsHandlers, PANELS_GET_METHOD } from "./rpc.js";
import type { PanelsService } from "./service.js";
import type { PanelsState, PanelTab } from "./types.js";

/**
 * `panels.get` tells the owner's own page the folder of a hosted site it shows, and nobody else: not an agent, an app,
 * a caller from outside, or a connection that lacks the owner's scope.
 */

const OWNER_SCOPES = ["operator.admin", "operator.read", "operator.write"];

const urlTab = (id: string, url: string, workspaceId?: string): PanelTab<"url"> => ({
  id,
  kind: "url",
  title: id,
  source: { url, ...(workspaceId ? { workspaceId } : {}) },
  openedBy: "agent",
  openedAt: 1,
});
const appTab = (id: string, appName: string, projectId?: string): PanelTab<"app"> => ({
  id,
  kind: "app",
  title: id,
  source: { appName, ...(projectId ? { projectId } : {}) },
  openedBy: "agent",
  openedAt: 1,
});
const PROJECT_APP = appTab("a1", "html-editor", "11111111-1111-4111-8111-111111111111");
const ARC_APP = appTab("a2", "arc-live");

const HOSTED = urlTab("t1", "/__files__/site1/", "ws1");

function client(
  id: string,
  options: { scopes?: string[]; displayName?: string; internal?: Record<string, unknown> } = {},
): GatewayClient {
  return {
    connect: {
      client: { id, displayName: options.displayName },
      role: "operator",
      scopes: options.scopes ?? OWNER_SCOPES,
    },
    internal: options.internal,
  } as unknown as GatewayClient;
}
const OWNER = client(GATEWAY_CLIENT_IDS.CONTROL_UI);

async function read(
  caller: GatewayClient | null,
  tabs: PanelTab[] = [HOSTED],
  siteFolder = vi.fn<HostedSiteFolder>(async (address, workspace) =>
    address.includes("/__files__/site1/") && workspace === "ws1" ? "shop" : undefined,
  ),
  appWorkspace?: (projectId: string) => Promise<string | undefined> | string | undefined,
) {
  const state: PanelsState = { v: 1, tabs, activeTabId: tabs[0]?.id ?? null, nextId: 9, rev: 1 };
  const before = structuredClone(state);
  const service = { get: () => ({ exists: true, state }) } as unknown as PanelsService;
  const respond = vi.fn();
  const handler = createPanelsHandlers({
    service: () => service,
    siteFolder,
    ...(appWorkspace ? { appWorkspace } : {}),
  } as Parameters<typeof createPanelsHandlers>[0])[PANELS_GET_METHOD];
  await handler({ params: { sessionKey: "agent:main:aa:chat" }, respond, client: caller } as never);
  // Added to the answer only: the stored tabs are what an agent's tool and a shared chat read.
  expect(state).toEqual(before);
  expect(respond).toHaveBeenCalledWith(true, expect.anything());
  const answer = respond.mock.calls[0][1] as { state: PanelsState };
  return { sources: answer.state.tabs.map((tab) => tab.source), siteFolder };
}

describe("the folder of a hosted site in panels.get", () => {
  it("is told to the owner's own page", async () => {
    const { sources } = await read(OWNER);
    expect(sources).toEqual([{ url: "/__files__/site1/", workspaceId: "ws1", folder: "shop" }]);
  });

  it("is told for a site on the content host too, and for no other tab", async () => {
    const content = "https://content.example/__files__/site1/menu.html";
    const { sources } = await read(OWNER, [
      urlTab("t1", content, "ws1"),
      urlTab("t2", "/__files__/site1/"),
      urlTab("t3", "/__files__/site1/", "ws2"),
      urlTab("t4", "https://example.com/", "ws1"),
    ]);
    expect(sources.map((source) => ("folder" in source ? source.folder : null))).toEqual(["shop", null, null, null]);
  });

  // Opened by the owner's own device, so the app is the operator elsewhere: here it is still an app.
  const app = (source: string) => ({
    app: { source, name: "example", scopeProjectId: "p1", credential: "c", mintedByOwner: true },
  });
  it.each<[string, GatewayClient | null]>([
    [
      "a sandboxed agent's tool",
      client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, { displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME }),
    ],
    ["any other tool or plugin on the loopback", client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT)],
    ["an agent's process", client(GATEWAY_CLIENT_IDS.CLI, { internal: { localRuntimeCapability: { id: "cap" } } })],
    ["an outside app", client(GATEWAY_CLIENT_IDS.APP, { internal: app("downloaded") })],
    ["one of this installation's apps", client(GATEWAY_CLIENT_IDS.APP, { internal: app("arc") })],
    ["software from outside", client(GATEWAY_CLIENT_IDS.SOFTWARE, { internal: { platformCaller: { id: "s" } } })],
    ["an API key", client(GATEWAY_CLIENT_IDS.CLI, { internal: { apiKeyCaller: { scopes: ["mcp.read"] } } })],
    ["somebody without access to the workspace", client(GATEWAY_CLIENT_IDS.CONTROL_UI, { scopes: ["operator.read"] })],
    ["no connection", null],
  ])("is left out for %s, who still reads the tabs", async (_who, caller) => {
    const { sources, siteFolder } = await read(caller);
    expect(sources).toEqual([{ url: "/__files__/site1/", workspaceId: "ws1" }]);
    expect(siteFolder).not.toHaveBeenCalled();
  });

  it("is left out when the hosting registry can't be read", async () => {
    const unreadable = vi.fn<HostedSiteFolder>(async () => Promise.reject(new Error("unreadable")));
    const { sources } = await read(OWNER, [HOSTED], unreadable);
    expect(sources).toEqual([HOSTED.source]);
  });
});

describe("a project app's workspace in panels.get", () => {
  const lookup = () =>
    vi.fn((projectId: string) => (projectId === PROJECT_APP.source.projectId ? "ws-project" : undefined));

  it("is told to the owner's own page for a project app, and left out for Arc's own apps or projects without a default workspace", async () => {
    const otherProjectApp = appTab("a3", "notes", "22222222-2222-4222-8222-222222222222");
    const appWorkspace = lookup();
    const { sources } = await read(OWNER, [PROJECT_APP, ARC_APP, otherProjectApp], undefined, appWorkspace);
    expect(sources).toEqual([
      { appName: "html-editor", projectId: PROJECT_APP.source.projectId, workspaceId: "ws-project" },
      { appName: "arc-live" },
      { appName: "notes", projectId: otherProjectApp.source.projectId },
    ]);
  });

  const app = (source: string) => ({
    app: { source, name: "example", scopeProjectId: "p1", credential: "c", mintedByOwner: true },
  });
  it.each<[string, GatewayClient | null]>([
    [
      "a sandboxed agent's tool",
      client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, { displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME }),
    ],
    ["any other tool or plugin on the loopback", client(GATEWAY_CLIENT_IDS.GATEWAY_CLIENT)],
    ["an agent's process", client(GATEWAY_CLIENT_IDS.CLI, { internal: { localRuntimeCapability: { id: "cap" } } })],
    ["an outside app", client(GATEWAY_CLIENT_IDS.APP, { internal: app("downloaded") })],
    ["one of this installation's apps", client(GATEWAY_CLIENT_IDS.APP, { internal: app("arc") })],
    ["software from outside", client(GATEWAY_CLIENT_IDS.SOFTWARE, { internal: { platformCaller: { id: "s" } } })],
    ["an API key", client(GATEWAY_CLIENT_IDS.CLI, { internal: { apiKeyCaller: { scopes: ["mcp.read"] } } })],
    ["somebody without access to the workspace", client(GATEWAY_CLIENT_IDS.CONTROL_UI, { scopes: ["operator.read"] })],
    ["no connection", null],
  ])("is left out for %s, without calling the workspace lookup", async (_who, caller) => {
    const appWorkspace = lookup();
    const { sources } = await read(caller, [PROJECT_APP], undefined, appWorkspace);
    expect(sources).toEqual([PROJECT_APP.source]);
    expect(appWorkspace).not.toHaveBeenCalled();
  });

  it("is left out when the workspace lookup throws or rejects", async () => {
    const throwing = vi.fn(() => {
      throw new Error("boom");
    });
    const rejecting = vi.fn(async () => Promise.reject(new Error("boom")));
    expect((await read(OWNER, [PROJECT_APP], undefined, throwing)).sources).toEqual([PROJECT_APP.source]);
    expect((await read(OWNER, [PROJECT_APP], undefined, rejecting)).sources).toEqual([PROJECT_APP.source]);
  });
});
