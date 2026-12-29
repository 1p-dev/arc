import { afterEach, describe, expect, it, vi } from "vitest";
import { handleGatewayRequest } from "../../gateway/server-methods.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { appConnectionMark } from "../../gateway/server/ws-connection/app-credential-connect.js";
import { getAppCredentialStore } from "../app-credential.js";
import { APPS_RAIL_METHODS } from "../rpc.js";
import { APP_METHOD_REFUSED_CODE, APP_RAIL_METHODS } from "./index.js";
import * as installation from "./installation.js";

/**
 * No app's connection calls the app rail's methods: not this installation's own app opened by the owner, not one
 * opened on another project, not a downloaded one. Each case goes through the gate every request takes.
 */

const connect = {
  minProtocol: 1,
  maxProtocol: 1,
  role: "operator",
  scopes: ["operator.admin", "operator.read", "operator.write"],
  client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
};

function appClient(): GatewayClient {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Arc live",
    mintedByOwner: true,
  });
  return {
    connect: { ...connect, client: { ...connect.client, id: "player-one-app", mode: "app" } },
    internal: { app: appConnectionMark(record) },
  } as unknown as GatewayClient;
}

async function call(method: string, client: GatewayClient) {
  const respond = vi.fn();
  const handler = vi.fn(({ respond: answer }: { respond: (ok: boolean) => void }) => answer(true));
  await handleGatewayRequest({
    req: { type: "req", id: "1", method, params: {} },
    respond,
    client,
    isWebchatConnect: () => false,
    context: { logGateway: { warn: vi.fn() } } as never,
    extraHandlers: { [method]: handler as never },
  });
  const [ok, , error] = respond.mock.calls[0] ?? [];
  return { ok, details: error?.details, reached: handler.mock.calls.length > 0 };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the app rail and an app's connection", () => {
  it("fences every rail method there is", () => {
    expect([...APP_RAIL_METHODS].toSorted()).toEqual([...APPS_RAIL_METHODS].toSorted());
  });

  it.each([...APPS_RAIL_METHODS])(
    "refuses %s to this installation's own app, and lets the person's page through",
    async (method) => {
      expect(await call(method, appClient())).toEqual({
        ok: false,
        details: { code: APP_METHOD_REFUSED_CODE },
        reached: false,
      });
      expect(await call(method, { connect } as unknown as GatewayClient)).toMatchObject({ ok: true, reached: true });
    },
  );

  it.each([...APPS_RAIL_METHODS])("refuses %s to a downloaded app", async (method) => {
    vi.spyOn(installation, "appIsThisInstallations").mockReturnValue(false);
    expect(await call(method, appClient())).toMatchObject({ ok: false, reached: false });
  });
});
