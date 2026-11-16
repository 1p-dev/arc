/**
 * A kind's order and a model's switch as two writes (the routing experience):
 * a drag writes the order and no switch; one model's switch is written on its
 * own, blocking is free to an agent, and allowing one (or taking a block away)
 * is the operator's. Real handlers over a real routing store.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeRoutingStore,
  readKindLists,
  readModelSwitches,
  setModelSwitch,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { ROUTING_KINDS } from "../../canon/routing-kinds.js";
import { routingKindListsHandlers } from "./routing-kind-lists.js";
import type { GatewayClient } from "./types.js";

type Reply = [boolean, Record<string, unknown>?, { message?: string }?];

function client(id: string, displayName?: string): GatewayClient {
  return { connect: { client: { id, displayName, version: "1", platform: "test", mode: "ui" } } } as GatewayClient;
}
const operatorUi = client("player-one-control-ui", "Player One");
// The `models` tool connects over the loopback, as the runtime's backend client.
const agentTool = client("gateway-client", "agent");

async function call(
  method: keyof typeof routingKindListsHandlers,
  params: unknown,
  who: GatewayClient | null = operatorUi,
) {
  const respond = vi.fn();
  await routingKindListsHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: who,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as Reply;
}

describe("a kind's order and a model's switch, over the routing RPCs", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-kind-order-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("writes an order and sets no switch, so a drag marks no row as placed", async () => {
    setModelSwitch("judgement", "x/blocked", "never");
    const result = await call("routing.kind.order.set", { kind: "judgement", order: ["b/2", "a/1", "x/blocked"] });
    expect(result[0]).toBe(true);
    expect(readKindLists("judgement")).toEqual({ routable: ["b/2", "a/1", "x/blocked"], notRoutable: ["x/blocked"] });
    expect(readModelSwitches("judgement").allowed).toEqual([]);
  });

  it("refuses an order for a kind that has none, chat included", async () => {
    for (const kind of ["chat", "embedding-not-a-kind"]) {
      const result = await call("routing.kind.order.set", { kind, order: ["a/1"] });
      expect(result[0], kind).toBe(false);
    }
  });

  it("sets one switch for any kind, canonicalising a model key and leaving the order alone", async () => {
    for (const kind of ROUTING_KINDS) {
      const set = await call("routing.model.setSwitch", { kind, modelKey: " openai / gpt-6 ", switch: "always" });
      expect(set[0], kind).toBe(true);
      expect(set[1]).toMatchObject({ kind, changed: true });
    }
    expect(readModelSwitches("chat").allowed).toEqual(["openai/gpt-6"]);
    expect(readKindLists("judgement").routable).toEqual([]);
    expect(
      (await call("routing.model.setSwitch", { kind: "chat", modelKey: "openai/gpt-6", switch: null }))[1],
    ).toMatchObject({ changed: true });
    expect(
      (await call("routing.model.setSwitch", { kind: "chat", modelKey: "openai/gpt-6", switch: null }))[1],
    ).toMatchObject({ changed: false });
  });

  it("lets an agent block a model for any kind, and never allow one or lift a block", async () => {
    for (const kind of ROUTING_KINDS) {
      expect(
        (await call("routing.model.setSwitch", { kind, modelKey: "p/m", switch: "never" }, agentTool))[0],
        kind,
      ).toBe(true);
      const allow = await call("routing.model.setSwitch", { kind, modelKey: "p/m2", switch: "always" }, agentTool);
      expect(allow[0], `${kind} allow`).toBe(false);
      expect(allow[2]?.message).toMatch(/operator/);
      const lift = await call("routing.model.setSwitch", { kind, modelKey: "p/m", switch: null }, agentTool);
      expect(lift[0], `${kind} lift`).toBe(false);
      expect(readModelSwitches(kind)).toEqual({ allowed: [], blocked: ["p/m"], off: [] });
    }
  });

  it("lets an agent take an allow away, which only makes the model follow its account", async () => {
    setModelSwitch("chat", "p/m", "always");
    expect((await call("routing.model.setSwitch", { kind: "chat", modelKey: "p/m", switch: null }, agentTool))[0]).toBe(
      true,
    );
    expect(readModelSwitches("chat")).toEqual({ allowed: [], blocked: [], off: [] });
  });

  it("refuses a request with no connection on a move that makes a model automatic", async () => {
    expect((await call("routing.model.setSwitch", { kind: "chat", modelKey: "p/m", switch: "always" }, null))[0]).toBe(
      false,
    );
  });

  it("lets an agent block, and never lift a block, through the older writes", async () => {
    setModelSwitch("judgement", "p/blocked", "never");
    // Writing the lists whole with the block still in place is not lifting it.
    expect(
      (
        await call(
          "routing.kind.set",
          { kind: "judgement", routable: ["a/1"], notRoutable: ["p/blocked", "q/new"] },
          agentTool,
        )
      )[0],
    ).toBe(true);
    expect(readModelSwitches("judgement").blocked.toSorted()).toEqual(["p/blocked", "q/new"]);
    // Leaving a stored block out of the write, or resetting the kind, lifts it.
    const lift = await call(
      "routing.kind.set",
      { kind: "judgement", routable: ["a/1"], notRoutable: ["q/new"] },
      agentTool,
    );
    expect(lift[0]).toBe(false);
    expect(lift[2]?.message).toMatch(/operator/);
    expect((await call("routing.kind.reset", { kind: "judgement" }, agentTool))[0]).toBe(false);
    expect(readModelSwitches("judgement").blocked.toSorted()).toEqual(["p/blocked", "q/new"]);
    // The operator may.
    expect((await call("routing.kind.set", { kind: "judgement", routable: [], notRoutable: ["q/new"] }))[0]).toBe(true);
    expect((await call("routing.kind.reset", { kind: "judgement" }))[0]).toBe(true);
    expect(readModelSwitches("judgement").blocked).toEqual([]);
  });

  it("lets an agent reset a kind that has no blocks", async () => {
    setModelSwitch("judgement", "p/allowed", "always");
    expect((await call("routing.kind.reset", { kind: "judgement" }, agentTool))[0]).toBe(true);
  });

  // Frank, 2026-11-15: a model turned off for one kind, the third switch.
  describe("turning a model off for a kind", () => {
    it("takes off for every kind but chat, from the operator or an agent, and leaves the model's other kinds alone", async () => {
      for (const kind of ROUTING_KINDS.filter((candidate) => candidate !== "chat")) {
        expect(
          (await call("routing.model.setSwitch", { kind, modelKey: " p / m ", switch: "off" }, agentTool))[0],
        ).toBe(true);
        expect(readModelSwitches(kind).off).toEqual(["p/m"]);
      }
      setModelSwitch("judgement", "q/m", "never");
      expect((await call("routing.model.setSwitch", { kind: "judgement", modelKey: "q/m", switch: "off" }))[0]).toBe(
        true,
      );
      expect(readModelSwitches("judgement")).toEqual({ allowed: [], blocked: [], off: ["p/m", "q/m"] });
      expect(readModelSwitches("chat").off).toEqual([]);
    });

    it("refuses off for chat and says what chat has instead", async () => {
      const reply = await call("routing.model.setSwitch", { kind: "chat", modelKey: "p/m", switch: "off" });
      expect(reply[0]).toBe(false);
      expect(reply[2]?.message).toMatch(/ignored/);
      expect(readModelSwitches("chat").off).toEqual([]);
    });

    it("lets only the operator turn one back on, by any switch, and by a reset", async () => {
      setModelSwitch("image-generation", "p/m", "off");
      for (const back of ["never", "always", null]) {
        const reply = await call(
          "routing.model.setSwitch",
          { kind: "image-generation", modelKey: "p/m", switch: back },
          agentTool,
        );
        expect(reply[0]).toBe(false);
        expect(reply[2]?.message).toMatch(/operator/);
      }
      expect((await call("routing.kind.reset", { kind: "image-generation" }, agentTool))[0]).toBe(false);
      expect(readModelSwitches("image-generation").off).toEqual(["p/m"]);
      // The operator's Turn back on: below the line, never used by itself.
      expect(
        (await call("routing.model.setSwitch", { kind: "image-generation", modelKey: "p/m", switch: "never" }))[0],
      ).toBe(true);
      expect(readModelSwitches("image-generation")).toEqual({ allowed: [], blocked: ["p/m"], off: [] });
    });

    it("is not lifted by an agent's older two-list write", async () => {
      setModelSwitch("judgement", "p/m", "off");
      expect(
        (
          await call(
            "routing.kind.set",
            { kind: "judgement", routable: ["p/m"], notRoutable: ["p/m", "q/m"] },
            agentTool,
          )
        )[0],
      ).toBe(true);
      expect(readModelSwitches("judgement")).toEqual({ allowed: [], blocked: ["q/m"], off: ["p/m"] });
      expect(readKindLists("judgement").off).toEqual(["p/m"]);
    });
  });
});
