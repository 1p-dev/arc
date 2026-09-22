/**
 * Naming a connection after the pairing: the page's RPC and the agent's tool,
 * through the one function they share.
 *
 * Nothing could set `a2a_peers.label` once a pairing had finished, so every
 * connection approved from an incoming request (which never carries a name) was
 * named by its host for ever. What is pinned here is the whole of the rule:
 * trimmed, bounded, empty or null clears, the label and `updated_at` are the
 * only columns that move, this instance's own row and an unknown peer are
 * refused, and the page and the tool reach the same answer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aConnectionsTool } from "../../agents/tools/a2a-connections.js";
import { GATEWAY_CLIENT_MODES } from "../../gateway/protocol/client-info.js";
import { a2aHandlers } from "../../gateway/server-methods/a2a.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_RPC_METHODS } from "../contract.js";
import { A2A_PEER_LABEL_MAX_CHARS } from "../peer-text.js";
import { ensureSelfA2aPeer } from "../service.js";
import { getA2aPeer, upsertA2aPeer } from "../store/peers.js";
import { renameA2aPeerForCaller } from "./rename-peer.js";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-peer-rename-");
});

afterEach(() => {
  env.dispose();
});

type Respond = ReturnType<typeof vi.fn>;

async function call(params: Record<string, unknown>, scopes = ["operator.pairing"]): Promise<Respond> {
  const respond = vi.fn();
  await a2aHandlers[A2A_RPC_METHODS.peerRename]?.({
    params,
    respond,
    client: { connect: { role: "operator", scopes, client: { mode: GATEWAY_CLIENT_MODES.UI } } },
  } as never);
  return respond;
}

function answerOf(respond: Respond): { ok: boolean; result?: Record<string, unknown>; reason?: string } {
  const [ok, result, error] = respond.mock.calls[0] ?? [];
  return { ok: ok === true, result, reason: ok === false ? error?.details?.reason : undefined };
}

/** A peer approved from an incoming request: no name, as the pairing leaves it. */
async function unnamedPeer() {
  return await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, now: () => 1_000 });
}

describe("a2a.peer.rename", () => {
  it("names a connection, trimmed, and moves nothing but the label and updated_at", async () => {
    const peer = await unnamedPeer();
    const answer = answerOf(await call({ peerId: peer.peerId, label: "  Nordvik office  " }));
    expect(answer.ok).toBe(true);
    expect(answer.result).toEqual({
      peer: { peerId: peer.peerId, keyId: peer.keyId, label: "Nordvik office", isSelf: false, createdAtMs: 1_000 },
    });
    const stored = getA2aPeer(peer.peerId);
    expect(stored).toMatchObject({
      peerId: peer.peerId,
      keyId: peer.keyId,
      publicKey: peer.publicKey,
      label: "Nordvik office",
      isSelf: false,
      createdAtMs: 1_000,
    });
    expect(stored?.updatedAtMs).toBeGreaterThan(1_000);
  });

  it.each([
    ["null", null],
    ["an empty string", ""],
    ["whitespace", "   "],
  ])("clears the name with %s", async (_what, label) => {
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
    const answer = answerOf(await call({ peerId: peer.peerId, label }));
    expect(answer.ok).toBe(true);
    expect(answer.result?.peer).not.toHaveProperty("label");
    expect(getA2aPeer(peer.peerId)?.label).toBeUndefined();
  });

  it("takes a name exactly at the bound and refuses one past it, leaving the old name", async () => {
    const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
    const atBound = "n".repeat(A2A_PEER_LABEL_MAX_CHARS);
    expect(answerOf(await call({ peerId: peer.peerId, label: atBound })).ok).toBe(true);
    const past = answerOf(await call({ peerId: peer.peerId, label: `${atBound}n` }));
    expect(past).toMatchObject({ ok: false, reason: "invalid_label" });
    expect(getA2aPeer(peer.peerId)?.label).toBe(atBound);
  });

  it("refuses a name that would not stay on one line", async () => {
    const peer = await unnamedPeer();
    for (const label of ["two\nlines", `right${String.fromCodePoint(0x202e)}left`]) {
      expect(answerOf(await call({ peerId: peer.peerId, label }))).toMatchObject({
        ok: false,
        reason: "invalid_label",
      });
    }
    expect(getA2aPeer(peer.peerId)?.label).toBeUndefined();
  });

  it("refuses this instance's own row and a peer it does not know", async () => {
    const self = await ensureSelfA2aPeer();
    if (!self.ok) {
      throw new Error("self peer unavailable");
    }
    expect(answerOf(await call({ peerId: self.peer.peerId, label: "me" }))).toMatchObject({
      ok: false,
      reason: "unknown_peer",
    });
    expect(getA2aPeer(self.peer.peerId)?.label).toBeUndefined();
    expect(answerOf(await call({ peerId: "no-such-peer", label: "x" }))).toMatchObject({
      ok: false,
      reason: "unknown_peer",
    });
  });

  it("needs the pairing scope, as every other connection change does", async () => {
    const peer = await unnamedPeer();
    expect(answerOf(await call({ peerId: peer.peerId, label: "x" }, ["operator.read"]))).toMatchObject({
      ok: false,
      reason: "missing_scope",
    });
    expect(getA2aPeer(peer.peerId)?.label).toBeUndefined();
  });

  it("refuses parameters that are not a peer id and a string or null", async () => {
    const peer = await unnamedPeer();
    for (const params of [{ label: "x" }, { peerId: peer.peerId }, { peerId: peer.peerId, label: 7 }]) {
      const respond = await call(params);
      expect(respond.mock.calls[0]?.[0]).toBe(false);
    }
    expect(getA2aPeer(peer.peerId)?.label).toBeUndefined();
  });
});

describe("the tool's rename", () => {
  const tool = createA2aConnectionsTool();
  const run = async (args: Record<string, unknown>): Promise<string> =>
    (await tool.execute("call-1", args as never)).content.map((part) => part.text).join("\n");

  it("lists connections by id and renames one through the same function as the page", async () => {
    const peer = await unnamedPeer();
    expect(await run({ action: "list" })).toContain(peer.peerId);

    expect(await run({ action: "rename", peerId: peer.peerId, label: "Nordvik" })).toContain('"Nordvik"');
    expect(getA2aPeer(peer.peerId)?.label).toBe("Nordvik");
    expect(await run({ action: "list" })).toContain(`${peer.peerId}: Nordvik`);

    expect(await run({ action: "rename", peerId: peer.peerId, label: "" })).toMatch(/^Cleared/);
    expect(getA2aPeer(peer.peerId)?.label).toBeUndefined();
  });

  it("answers a refusal with what to do next", async () => {
    expect(await run({ action: "rename" })).toContain("`list`");
    expect(await run({ action: "rename", peerId: "no-such-peer", label: "x" })).toContain("no such connection");
    const peer = await unnamedPeer();
    expect(
      await run({ action: "rename", peerId: peer.peerId, label: "n".repeat(A2A_PEER_LABEL_MAX_CHARS + 1) }),
    ).toContain(String(A2A_PEER_LABEL_MAX_CHARS));
  });

  it("is the same function the RPC calls, with the agent's authority", async () => {
    const peer = await unnamedPeer();
    const result = await renameA2aPeerForCaller({ peerId: peer.peerId, label: " x ", caller: { kind: "agent" } });
    expect(result).toMatchObject({ ok: true, peer: { label: "x" } });
  });
});
