/**
 * `models ask_pin` with a kind (Frank, 2026-11-16: a one-off call naming a model outside the routing asks first, and
 * the ask suggests adding it to the routing): the card for ONE call of that kind, whose yes the call spends. The
 * loopback gateway is faked with one Making images list; the routing store and the permission-request registry are
 * real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const row = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  provider: key.split("/")[0],
  id: key.split("/")[1],
  name: `Fixture ${key.split("/")[1]}`,
  billing: "pay_per_use",
  decidedBy: "account",
  usable: true,
  placed: true,
  ...extra,
});

const lists = {
  routable: [row("player-one-fixture-a/image-ok", { decidedBy: "nothing" })],
  notRoutable: [
    // Kept out by an account that cannot bill: used only when picked, so it asks.
    row("player-one-fixture-b/image-out", { billing: "plan" }),
    row("player-one-fixture-c/image-held", {
      decidedBy: "allowed",
      needsOk: true,
      needsOkAccount: "c:default",
      accountBills: true,
      billingAccount: "c:default",
    }),
    // Never allowed, on an account that bills and is kept out: refused with use_for, no card.
    row("player-one-fixture-e/image-bills", { accountBills: true, billingAccount: "e:default" }),
  ],
  off: [row("player-one-fixture-d/image-off", { decidedBy: "off" })],
};

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) =>
        method === "models.purposes" ? { purposes: { "image-generation": { lists } } } : {},
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

// Each provider's account for Making images: b is a plan kept out (cannot bill), c and e are keys kept out (bill),
// and x is a connection discovered live, with no row, on a key kept out. Anything else is placed.
const KEPT_OUT: Record<string, { bills: boolean; account?: string }> = {
  "player-one-fixture-b": { bills: false },
  "player-one-fixture-c": { bills: true, account: "c:default" },
  "player-one-fixture-e": { bills: true, account: "e:default" },
  "player-one-fixture-x": { bills: true, account: "x:key" },
};
vi.mock("../routing/kind-sources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/kind-sources.js")>()),
  kindAccountFacts: () => ({
    accountReason: (row: { provider: string }) => (KEPT_OUT[row.provider] ? "placed_not_routable" : undefined),
    accountCanBill: (row: { provider: string }) => KEPT_OUT[row.provider]?.bills ?? true,
    needsOkAccount: (row: { provider: string }) => KEPT_OUT[row.provider]?.account,
    noteNeedsOk: () => undefined,
    storeReadable: () => true,
  }),
}));

// Whether the accounts behind a row can bill; undefined, no account tells.
const billing = vi.hoisted(() => ({ canBill: undefined as boolean | undefined }));
vi.mock("../availability/known-can-bill.js", () => ({ knownCanBill: () => billing.canBill }));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }, { id: "helper" }] } }),
}));

const { createModelsTool } = await import("./models.js");
const { oneCallGrantKey } = await import("../one-call-grant.js");
const {
  grantModelPin,
  redeemModelPinGrant,
  setAgentsMayAskOutsideRouting,
  setRoutingDbPathForTests,
  closeRoutingStore,
} = await import("../routing/store.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

const HELPER = "agent:helper:main";
const OUT = "player-one-fixture-b/image-out";

type ToolResult = Record<string, unknown>;

function ask(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({
      sessionKey: HELPER,
      operatorDeviceTurn: {
        sessionKey: HELPER,
        agentId: "helper",
        runId: "run-ask-once",
        origin: { origin: "operator", passedOn: false },
      },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", { action: "ask_pin", kind: "image-generation", reason: "The poster needs it", ...params });
}

beforeEach(() => {
  billing.canBill = undefined;
  setRoutingDbPathForTests(":memory:");
  setAgentsMayAskOutsideRouting(true);
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
    apply: async (record) => {
      if (record.change.kind === "model-pin" && record.change.routingKind && record.change.rowKey) {
        grantModelPin(
          oneCallGrantKey(
            record.change.routingKind,
            record.change.rowKey,
            record.sessionKey ?? `agent:${record.requesterId}`,
          ),
          Date.now() + 60_000,
        );
      }
    },
    appendPassive: async () => undefined,
    deliverTurn: async () => undefined,
  });
});

afterEach(() => {
  resetPermissionRequestsForTests();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

describe("models ask_pin for one call of a kind", () => {
  it("raises the one-call card, names the page for next time, and the yes is one grant for that call", async () => {
    const result = await ask({ model: OUT });
    expect(result).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      model: OUT,
      kind: "image-generation",
      question:
        "Helper asks to use Fixture image-out once for making images, although it is used only when picked and may bill per use",
    });
    expect(String(result.note)).toContain("one call");
    expect(String(result.note)).toContain("add it to the list on Routing & Models → Other Uses → Images");
    const [request] = listPermissionRequests();
    expect(request?.change).toMatchObject({ kind: "model-pin", routingKind: "image-generation", rowKey: OUT });
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(redeemModelPinGrant(OUT)).toBe(false);
    expect(redeemModelPinGrant(oneCallGrantKey("image-generation", OUT, HELPER))).toBe(true);
  });

  it("asks nothing for a row used automatically, a row turned off, or a row whose account bills and is not allowed", async () => {
    await expect(ask({ model: "player-one-fixture-a/image-ok" })).resolves.toMatchObject({
      status: "ok",
      asked: false,
    });
    await expect(ask({ model: "player-one-fixture-d/image-off" })).resolves.toMatchObject({ error: "turned_off" });
    const held = await ask({ model: "player-one-fixture-c/image-held" });
    expect(held).toMatchObject({ error: "needs_ok" });
    expect(String(held.message)).toContain('providers(action=use_for, profileId="c:default"');
    const bills = await ask({ model: "player-one-fixture-e/image-bills" });
    expect(bills).toMatchObject({ error: "needs_ok" });
    expect(String(bills.message)).toContain("its account bills and is not allowed for making images");
    expect(String(bills.message)).toContain('providers(action=use_for, profileId="e:default"');
    expect(listPermissionRequests()).toEqual([]);
  });

  it("is refused with no card while agents may not ask, without mentioning a chat model picker, and points at the Admin routing page", async () => {
    setAgentsMayAskOutsideRouting(false);
    const result = await ask({ model: OUT });
    expect(result).toMatchObject({ error: "outside_routing_off" });
    expect(String(result.message)).toContain(`models(action=allow, model="${OUT}", kind="image-generation")`);
    expect(String(result.message)).toContain("Routing & Models → Other Uses → Images");
    expect(String(result.message)).not.toContain("model picker");
    expect(listPermissionRequests()).toEqual([]);
  });

  it("warns of a bill unless no account behind the row can add to one", async () => {
    expect(String((await ask({ model: OUT })).warning)).toContain("it may bill per use");
    billing.canBill = false;
    const inPlan = await ask({ model: OUT });
    expect(String(inPlan.warning)).not.toMatch(/bill/);
    expect(String(inPlan.question)).toContain("although it is used only when picked");
    expect(String(inPlan.question)).not.toMatch(/bill/);
    setAgentsMayAskOutsideRouting(false);
    const refused = await ask({ model: OUT });
    expect(refused).toMatchObject({ error: "outside_routing_off" });
    expect(String(refused.message)).not.toMatch(/bill/);
  });

  // The re-review of 16 Nov: the gate judged a model no row lists by its provider's account and told the agent to ask,
  // and this answered "not a row of the list", so the call could never be made.
  it("asks for a model no row lists on a plan kept out of the kind, the one the gate refused", async () => {
    const unlisted = "player-one-fixture-b/image-next";
    const result = await ask({ model: unlisted });
    expect(result).toMatchObject({ status: "ok", asked: true, model: unlisted });
    expect(listPermissionRequests()[0]?.change).toMatchObject({ routingKind: "image-generation", rowKey: unlisted });
  });

  it("refuses a model on a connection with no row whose key is kept out, with the way to the account's yes", async () => {
    const result = await ask({ model: "player-one-fixture-x/flux-dev" });
    expect(result).toMatchObject({ error: "needs_ok" });
    expect(String(result.message)).toContain('profileId="x:key"');
    expect(listPermissionRequests()).toEqual([]);
  });

  it("finds the row by a bare id or another case, and refuses a kind that has no list", async () => {
    await expect(ask({ model: "IMAGE-OUT" })).resolves.toMatchObject({ asked: true, model: OUT });
    await expect(ask({ model: OUT, kind: "nonsense" })).resolves.toMatchObject({ error: "invalid_kind" });
  });
});
