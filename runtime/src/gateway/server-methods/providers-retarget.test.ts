/**
 * providers.retarget (router plan B-7): the operator's own call. Without a fingerprint it is the dry run; an apply
 * needs the fingerprint of a dry run that still holds. An agent's tool over the loopback is pointed at the `providers`
 * tool's retarget, which confirms.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RetargetStores } from "../../agents/providers/retarget/retarget.js";
import { maiShapedInstall } from "../../agents/providers/retarget/retarget.test-helpers.js";
import { readRoutingTable, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { isAdminOnlyMethod, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import type { GatewayClient } from "./types.js";

const live = vi.hoisted(() => ({ stores: undefined as RetargetStores | undefined }));
vi.mock("../../agents/providers/retarget/stores.js", () => ({ liveRetargetStores: () => live.stores }));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { providersRetargetHandlers } = await import("./providers-retarget.js");

function client(id: string, displayName?: string): GatewayClient {
  return { connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } } } as GatewayClient;
}
const OPERATOR = client("player-one-control-ui", "Player One");

async function call(who: GatewayClient | null, params: Record<string, unknown>) {
  const respond = vi.fn();
  await providersRetargetHandlers["providers.retarget"]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "1", method: "providers.retarget" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { message: string }?];
}

afterEach(() => {
  setRoutingDbPathForTests(null);
});

describe("providers.retarget", () => {
  it("needs the operator's admin scope", () => {
    expect(resolveRequiredOperatorScopeForMethod("providers.retarget")).toBe("operator.admin");
    expect(isAdminOnlyMethod("providers.retarget")).toBe(true);
  });

  it("answers the dry run, then applies it with its fingerprint", async () => {
    const install = await maiShapedInstall();
    live.stores = install.stores;
    const [ok, dry] = await call(OPERATOR, { from: "1p-provider", to: "player-one-provider" });
    expect(ok).toBe(true);
    expect(dry).toMatchObject({ dryRun: true });
    expect(install.writes).toEqual({ config: 0, sessions: 0, harnessAgents: 0 });
    const plan = dry?.plan as { fingerprint: string } | undefined;
    const fingerprint = plan?.fingerprint;
    expect(fingerprint).toBeTruthy();
    const [applied] = await call(OPERATOR, { from: "1p-provider", to: "player-one-provider", fingerprint });
    expect(applied).toBe(true);
    expect(readRoutingTable().providerOrder).toContain("player-one-provider");
  });

  it("writes nothing for a fingerprint that is not the current dry run's", async () => {
    const install = await maiShapedInstall();
    live.stores = install.stores;
    const [ok, , error] = await call(OPERATOR, {
      from: "1p-provider",
      to: "player-one-provider",
      fingerprint: "f".repeat(32),
    });
    expect(ok).toBe(false);
    expect(error?.message).toContain("plan_changed");
    expect(install.writes).toEqual({ config: 0, sessions: 0, harnessAgents: 0 });
  });

  it("points an agent's tool over the loopback at the providers tool, writing nothing", async () => {
    const install = await maiShapedInstall();
    live.stores = install.stores;
    const [ok, , error] = await call(client("gateway-client", "agent"), {
      from: "1p-provider",
      to: "player-one-provider",
    });
    expect(ok).toBe(false);
    expect(error?.message).toContain("providers tool's retarget");
  });
});
