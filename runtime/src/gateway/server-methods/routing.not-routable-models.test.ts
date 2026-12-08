/**
 * The Not routable model list at the gateway (routable model lists plan, phase 3):
 * the RPC that writes it, `routing.get` reporting it, Simulate saying what it
 * passed over, and `routing.set` refusing a chain that lists one as a fallback.
 * Real handlers over a real routing store.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadModelCatalog = vi.fn();
vi.mock("../../agents/model-catalog.runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/model-catalog.runtime.js")>();
  return { ...actual, loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args) };
});

const { setProvidersDbPathForTests, upsertProvider } = await import("../../agents/providers/store.js");
const { flushRouterCaches } = await import("../../agents/routing/router.js");
const { closeRoutingStore, readNotRoutableModelKeys, readRoutingTable, setRoutingDbPathForTests, writeRoutingTable } =
  await import("../../agents/routing/store.js");
const { routingHandlers } = await import("./routing.js");

const A = "anthropic/claude-test-opus";
const B = "openai/gpt-test-4";

type Reply = [boolean, Record<string, unknown>?, { message?: string }?];

function clientOf(id: string, displayName?: string) {
  return { connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } } } as never;
}
const operatorUi = clientOf("player-one-control-ui", "Player One");
// The `models` tool connects over the loopback, as the runtime's backend client.
const agentTool = clientOf("gateway-client", "agent");

async function call(method: keyof typeof routingHandlers, params: unknown, who: unknown = operatorUi): Promise<Reply> {
  const respond = vi.fn();
  await routingHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who as never,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as Reply;
}

describe("the Not routable model list over the routing RPCs", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-not-routable-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    flushRouterCaches();
    loadModelCatalog.mockReset();
    loadModelCatalog.mockResolvedValue(
      [A, B].map((ref) => ({
        provider: ref.slice(0, ref.indexOf("/")),
        id: ref.slice(ref.indexOf("/") + 1),
        contextWindow: 200_000,
        input: ["text"],
      })),
    );
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    flushRouterCaches();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("lets an agent block a model and never lift a block", async () => {
    expect((await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: true }, agentTool))[0]).toBe(true);
    expect([...readNotRoutableModelKeys()]).toEqual([B]);
    const [ok, , error] = await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: false }, agentTool);
    expect(ok).toBe(false);
    expect(error?.message).toMatch(/operator/);
    expect([...readNotRoutableModelKeys()]).toEqual([B]);
    // Taking away a block that is not there is nothing to refuse, and the operator may lift it.
    expect((await call("routing.model.setNotRoutable", { modelKey: A, notRoutable: false }, agentTool))[0]).toBe(true);
    expect((await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: false }))[0]).toBe(true);
    expect(readNotRoutableModelKeys().size).toBe(0);
  });

  it("writes the canonical key, and routing.get lists it", async () => {
    const [ok, payload] = await call("routing.model.setNotRoutable", { modelKey: ` ${B} `, notRoutable: true });
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ changed: true, modelKey: B, notRoutable: true });
    expect([...readNotRoutableModelKeys()]).toEqual([B]);
    const [, got] = await call("routing.get", {});
    expect(got?.notRoutableModels).toEqual([B]);
    await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: false });
    expect(((await call("routing.get", {}))[1] as { notRoutableModels: string[] }).notRoutableModels).toEqual([]);
  });

  it("refuses a bare model id: the key is a full provider/model", async () => {
    const [ok] = await call("routing.model.setNotRoutable", { modelKey: "gpt-test-4", notRoutable: true });
    expect(ok).toBe(false);
  });

  it("Simulate passes over a model kept out, with the reason and the words", async () => {
    // Connect A's and B's providers in this test's own providers.db, so the only
    // reason left to pass a model over is the switch this test throws.
    for (const id of ["anthropic", "openai"]) {
      upsertProvider({ id, type: id, enabled: true, discovery: false }, "operator");
    }
    flushRouterCaches();
    writeRoutingTable({ default: { models: [A, B] } });
    await call("routing.model.setNotRoutable", { modelKey: A, notRoutable: true });
    const [ok, payload] = await call("routing.test", { context: { agentId: "probe" } });
    expect(ok).toBe(true);
    const body = payload as {
      route: { primary: { provider: string; model: string } };
      passedOver: Array<{ ref: string; reason: string; why: string }>;
    };
    expect(`${body.route.primary.provider}/${body.route.primary.model}`).toBe(B);
    expect(body.passedOver).toEqual([{ ref: A, reason: "model_not_routable", why: "switched off for chat by you" }]);
  });

  it("refuses a table that puts a model kept out in the default chain, and accepts one that does not", async () => {
    await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: true });
    const [ok, , error] = await call("routing.set", { table: { default: { models: [A, B] } } });
    expect(ok).toBe(false);
    expect(error?.message).toContain("introduces new semantic errors");
    expect(readRoutingTable().default).toBeUndefined();
    const [accepted] = await call("routing.set", { table: { default: { models: [A] } } });
    expect(accepted).toBe(true);
  });

  it("allows it as a rule's first model and refuses it as the rule's fallback", async () => {
    await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: true });
    const rule = (models: string[]) => ({
      table: { rules: [{ id: "agent-nova", when: [{ provider: "agent", value: "nova" }], use: { models } }] },
    });
    expect((await call("routing.set", rule([B, A])))[0]).toBe(true);
    expect((await call("routing.set", rule([A, B])))[0]).toBe(false);
  });

  it("does not lock out a repair: a table that already holds one is saved once it is taken out", async () => {
    writeRoutingTable({ default: { models: [A, B] } });
    await call("routing.model.setNotRoutable", { modelKey: B, notRoutable: true });
    expect((await call("routing.set", { table: { default: { models: [A, B] } } }))[0]).toBe(true);
    expect((await call("routing.set", { table: { default: { models: [A] } } }))[0]).toBe(true);
  });
});
