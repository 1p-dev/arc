import { describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import type { HostedSiteFolder } from "./hosted-folders.js";
import {
  createPanelsHandlers,
  PANELS_CLOSE_METHOD,
  PANELS_FILE_SAVED_METHOD,
  PANELS_FOCUS_METHOD,
  PANELS_GET_METHOD,
  PANELS_OPEN_METHOD,
  PANELS_SAVE_VIEW_METHOD,
} from "./rpc.js";
import type { PanelsService, PanelsServiceResult } from "./service.js";
import type { PanelsState } from "./types.js";

const SESSION_KEY = "agent:main:aa:chat";

const EMPTY_STATE: PanelsState = { v: 1, tabs: [], activeTabId: null, nextId: 1, rev: 1 };

const OK_RESULT: PanelsServiceResult = {
  ok: true,
  state: EMPTY_STATE,
  change: {
    type: "focused",
    tab: {
      id: "t1",
      kind: "url",
      title: "Example",
      source: { url: "https://example.invalid" },
      openedBy: "operator",
      openedAt: 1,
    },
  },
};

function makeClient(
  id: string,
  opts: { scopes: string[]; mode?: string; internal?: Record<string, unknown> },
): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: opts.scopes,
      client: { id, mode: opts.mode ?? "ui" },
    },
    ...(opts.internal ? { internal: opts.internal } : {}),
  } as unknown as GatewayClient;
}

const OWNER_DEVICE = makeClient(GATEWAY_CLIENT_IDS.CONTROL_UI, {
  scopes: ["operator.admin", "operator.read", "operator.write"],
});
const WRITE_ONLY_DEVICE = makeClient(GATEWAY_CLIENT_IDS.CONTROL_UI, {
  scopes: ["operator.read", "operator.write"],
});
const NON_OWNER_APP = makeClient("player-one-app", {
  scopes: ["operator.read", "operator.write"],
  mode: "app",
  internal: { app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false } },
});
const OWNER_APP = makeClient("player-one-app", {
  scopes: ["operator.read", "operator.write"],
  mode: "app",
  internal: { app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true } },
});

const WRITE_CALLS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  [
    PANELS_OPEN_METHOD,
    { sessionKey: SESSION_KEY, kind: "url", title: "Site", source: { url: "https://example.invalid" } },
  ],
  [PANELS_FOCUS_METHOD, { sessionKey: SESSION_KEY, tabId: "t1" }],
  [PANELS_CLOSE_METHOD, { sessionKey: SESSION_KEY, tabId: "t1" }],
  [PANELS_SAVE_VIEW_METHOD, { sessionKey: SESSION_KEY, tabId: "t1", view: { scrollTop: 10 } }],
  [PANELS_FILE_SAVED_METHOD, { sessionKey: SESSION_KEY, tabId: "t1", path: "notes.md" }],
];

describe("panels RPC caller checks", () => {
  function setup() {
    const service = {
      get: vi.fn(() => ({ exists: true, state: EMPTY_STATE })),
      open: vi.fn(async () => OK_RESULT),
      focus: vi.fn(() => OK_RESULT),
      close: vi.fn(() => OK_RESULT),
      saveView: vi.fn(() => OK_RESULT),
      fileSaved: vi.fn(() => OK_RESULT),
    };
    const siteFolder = vi.fn<HostedSiteFolder>(async () => undefined);
    const handlers = createPanelsHandlers({
      service: () => service as unknown as PanelsService,
      siteFolder,
    });
    return { service, handlers };
  }

  it("refuses write-only devices and non-owner-minted apps on every panel write", async () => {
    const { service, handlers } = setup();
    for (const caller of [WRITE_ONLY_DEVICE, NON_OWNER_APP]) {
      for (const [method, params] of WRITE_CALLS) {
        const respond = vi.fn();
        await handlers[method]({ params, respond, client: caller } as never);
        expect(respond, method).toHaveBeenCalledWith(true, {
          ok: false,
          code: "owner_only",
          message: "Only an owner connection may change chat panels.",
        });
      }
    }
    expect(service.open).not.toHaveBeenCalled();
    expect(service.focus).not.toHaveBeenCalled();
    expect(service.close).not.toHaveBeenCalled();
    expect(service.saveView).not.toHaveBeenCalled();
    expect(service.fileSaved).not.toHaveBeenCalled();
  });

  it("allows owner connections and owner-minted installation apps on every panel write, and keeps panels.get readable", async () => {
    const { service, handlers } = setup();
    for (const caller of [OWNER_DEVICE, OWNER_APP]) {
      for (const [method, params] of WRITE_CALLS) {
        const respond = vi.fn();
        await handlers[method]({ params, respond, client: caller } as never);
        expect(respond, method).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, tabId: "t1" }));
      }
    }
    expect(service.open).toHaveBeenCalledTimes(2);
    expect(service.focus).toHaveBeenCalledTimes(2);
    expect(service.close).toHaveBeenCalledTimes(2);
    expect(service.saveView).toHaveBeenCalledTimes(2);
    expect(service.fileSaved).toHaveBeenCalledTimes(2);

    const readRespond = vi.fn();
    await handlers[PANELS_GET_METHOD]({
      params: { sessionKey: SESSION_KEY },
      respond: readRespond,
      client: WRITE_ONLY_DEVICE,
    } as never);
    expect(readRespond).toHaveBeenCalledWith(true, expect.objectContaining({ exists: true }));
  });
});
