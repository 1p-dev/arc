/**
 * The shared component's ports: A2A's own calls reach A2A unchanged, a
 * consumer's calls reach that consumer, and neither side's peer can be served
 * the other's sets.
 */

import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MOVE_AUTH_HEADER } from "../canon/wire-headers.js";
import type { InstanceTransferPorts, TransferEvent, TransferPurpose } from "../instance-transfer/index.js";
import {
  instanceTransferConsumers,
  publishSharedInstanceTransfer,
  registerInstanceTransferConsumer,
  resetInstanceTransferConsumersForTests,
  sharedInstanceTransfer,
  type InstanceTransferComponent,
  type InstanceTransferConsumer,
} from "./consumers.js";
import { composeInstanceTransferPorts } from "./dispatch.js";

const A2A_PEER = "0d6c7f0e-7c4b-4d2e-9a51-3f1f8e2b6a10";
const A2A_PURPOSE: TransferPurpose = { kind: "a2a-conversation", ref: "ctx-1" };
const MOVE_PURPOSE: TransferPurpose = { kind: "backup-move", ref: "exp1:1" };
const A2A_SOURCE = JSON.stringify({ v: 1, workspaceId: "w", path: "a.txt", actorAgentId: "main" });
const A2A_DESTINATION = JSON.stringify({ v: 1, sessionKey: "agent:main:x", setId: "s" });
const request = (headers: Record<string, string> = {}) => ({ headers }) as unknown as IncomingMessage;
const init = { method: "GET" as const, signal: new AbortController().signal, redirect: "error" as const };
const reservation = { release: () => {}, revalidate: async () => ({ ok: true as const }) };

function event(purpose: TransferPurpose): TransferEvent {
  return {
    type: "arrived",
    setId: "1".repeat(64),
    direction: "outbound",
    purpose,
    state: "arrived",
    retryAt: null,
    filesDone: 1,
    filesFailed: 0,
    filesTotal: 1,
    bytesDone: 1,
    bytesTotal: 1,
    files: [],
    receipt: "confirmed",
  };
}

function primaryPorts() {
  const response = new Response("primary");
  return {
    response,
    ports: {
      localPeerId: vi.fn(() => "self-peer"),
      publicBaseUrl: vi.fn(() => "https://self.example.test"),
      verifyRequest: vi.fn(async () => ({ ok: true as const, peerId: A2A_PEER })),
      signedFetch: vi.fn(async () => response),
      mayServe: vi.fn(async () => true),
      openSource: vi.fn(async () => ({ ok: false as const, reason: "content_missing" as const })),
      admitStorage: vi.fn(async () => reservation),
      publish: vi.fn(async () => ({ publishedRef: "primary-ref" })),
      findExisting: vi.fn(async () => ({ publishedRef: "primary-existing" })),
      onEvent: vi.fn(),
      now: () => 42,
    } satisfies InstanceTransferPorts,
  };
}

function moveConsumer(overrides: Partial<InstanceTransferConsumer["ports"]> = {}) {
  const response = new Response("move");
  const ports = {
    verifyRequest: vi.fn(async () => ({ ok: true as const, peerId: "code:abc" })),
    signedFetch: vi.fn(async () => response),
    mayServe: vi.fn(async () => true),
    openSource: vi.fn(async () => ({ ok: false as const, reason: "unauthorized" as const })),
    admitStorage: vi.fn(async () => reservation),
    publish: vi.fn(async () => ({ publishedRef: "move-ref" })),
    onEvent: vi.fn(),
    ...overrides,
  };
  const consumer: InstanceTransferConsumer = {
    id: "backup-move",
    purposeKind: "backup-move",
    peerIdPrefixes: ["code:", "move:"],
    handlePrefix: "backup-move:",
    claimsRequest: (req) => typeof req.headers[MOVE_AUTH_HEADER] === "string",
    ports,
  };
  return { consumer, ports, response };
}

afterEach(() => {
  resetInstanceTransferConsumersForTests();
});

describe("with no consumer registered", () => {
  it("is A2A's own ports, call for call", async () => {
    const { ports, response } = primaryPorts();
    const composed = composeInstanceTransferPorts(ports, () => []);
    const req = request({ signature: "x" });
    const body = Buffer.from("receipt");

    expect(composed.localPeerId()).toBe("self-peer");
    expect(composed.publicBaseUrl()).toBe("https://self.example.test");
    expect(composed.now?.()).toBe(42);
    expect(await composed.verifyRequest(req, body)).toEqual({ ok: true, peerId: A2A_PEER });
    expect(ports.verifyRequest).toHaveBeenCalledWith(req, body);
    expect(await composed.signedFetch(A2A_PEER, "https://peer.example.test/x", init)).toBe(response);
    expect(ports.signedFetch).toHaveBeenCalledWith(A2A_PEER, "https://peer.example.test/x", init);
    expect(await composed.mayServe({ peerId: A2A_PEER, setId: "s", purpose: A2A_PURPOSE })).toBe(true);
    expect(ports.mayServe).toHaveBeenCalledWith({ peerId: A2A_PEER, setId: "s", purpose: A2A_PURPOSE });
    expect(await composed.openSource(A2A_SOURCE)).toEqual({ ok: false, reason: "content_missing" });
    expect(ports.openSource).toHaveBeenCalledWith(A2A_SOURCE);
    expect(await composed.admitStorage(9, A2A_DESTINATION)).toBe(reservation);
    expect(ports.admitStorage).toHaveBeenCalledWith(9, A2A_DESTINATION);
    const publish = { tempPath: "/t", relativePath: "a.txt", destination: A2A_DESTINATION };
    expect(await composed.publish(publish)).toEqual({ publishedRef: "primary-ref" });
    expect(ports.publish).toHaveBeenCalledWith(publish);
    // A2A keeps no partials folder of its own: the component's temp root, as before.
    expect(composed.tempRootFor?.(A2A_DESTINATION)).toBeUndefined();
    const find = { destination: A2A_DESTINATION, relativePath: "a.txt", sha256: "0".repeat(64), length: 1 };
    expect(await composed.findExisting?.(find)).toEqual({ publishedRef: "primary-existing" });
    expect(ports.findExisting).toHaveBeenCalledWith(find);
    const arrived = event(A2A_PURPOSE);
    void composed.onEvent(arrived);
    expect(ports.onEvent).toHaveBeenCalledWith(arrived);
  });

  it("keeps optional ports absent when A2A has none", () => {
    const { ports } = primaryPorts();
    const { findExisting: _find, now: _now, ...bare } = ports;
    const composed = composeInstanceTransferPorts(bare, () => []);
    expect("findExisting" in composed).toBe(false);
    expect("now" in composed).toBe(false);
  });
});

describe("with the move registered beside A2A", () => {
  it("routes the move's calls to the move and leaves every A2A call with A2A", async () => {
    const { ports: primary } = primaryPorts();
    const { consumer, ports: move, response: moveResponse } = moveConsumer();
    registerInstanceTransferConsumer(consumer);
    const composed = composeInstanceTransferPorts(primary);

    // Requests: the move's own authentication header decides.
    expect(await composed.verifyRequest(request({ [MOVE_AUTH_HEADER]: "v=1" }), null)).toEqual({
      ok: true,
      peerId: "code:abc",
    });
    expect(await composed.verifyRequest(request({ signature: "x" }), null)).toEqual({ ok: true, peerId: A2A_PEER });
    expect(move.verifyRequest).toHaveBeenCalledTimes(1);
    expect(primary.verifyRequest).toHaveBeenCalledTimes(1);

    // Outbound: the peer's namespace decides.
    expect(await composed.signedFetch("move:old-peer", "https://old.example.test/x", init)).toBe(moveResponse);
    await composed.signedFetch(A2A_PEER, "https://peer.example.test/x", init);
    expect(primary.signedFetch).toHaveBeenCalledTimes(1);

    // Handles: the prefix the consumer wrote decides.
    await composed.openSource("backup-move:part:exp1:1");
    await composed.openSource(A2A_SOURCE);
    expect(move.openSource).toHaveBeenCalledTimes(1);
    expect(primary.openSource).toHaveBeenCalledTimes(1);
    await composed.admitStorage(5, "backup-move:import:imp1");
    await composed.admitStorage(5, A2A_DESTINATION);
    expect(move.admitStorage).toHaveBeenCalledWith(5, "backup-move:import:imp1");
    expect(primary.admitStorage).toHaveBeenCalledWith(5, A2A_DESTINATION);
    expect(
      await composed.publish({ tempPath: "/t", relativePath: "p.zip", destination: "backup-move:import:imp1" }),
    ).toEqual({ publishedRef: "move-ref" });
    // The move has no digest lookup: its destinations never skip, A2A's still do.
    expect(
      await composed.findExisting?.({
        destination: "backup-move:import:imp1",
        relativePath: "p.zip",
        sha256: "0".repeat(64),
        length: 1,
      }),
    ).toBeNull();
    expect(primary.findExisting).not.toHaveBeenCalled();
    // Where partials go: the move's destinations in the move's own folder, A2A's in the component's temp root.
    const moveWithRoot = moveConsumer({ tempRootFor: vi.fn(() => "/move/partials") });
    resetInstanceTransferConsumersForTests();
    registerInstanceTransferConsumer(moveWithRoot.consumer);
    expect(composed.tempRootFor?.("backup-move:import:imp1")).toBe("/move/partials");
    expect(composed.tempRootFor?.(A2A_DESTINATION)).toBeUndefined();
    expect(moveWithRoot.ports.tempRootFor).toHaveBeenCalledTimes(1);
    resetInstanceTransferConsumersForTests();
    registerInstanceTransferConsumer(consumer);

    // Events: the purpose decides.
    void composed.onEvent(event(MOVE_PURPOSE));
    void composed.onEvent(event(A2A_PURPOSE));
    expect(move.onEvent).toHaveBeenCalledTimes(1);
    expect(primary.onEvent).toHaveBeenCalledTimes(1);
    expect(primary.onEvent.mock.calls[0]?.[0].purpose).toEqual(A2A_PURPOSE);
  });

  it("never serves one side's set to the other side's peer", async () => {
    const { ports: primary } = primaryPorts();
    const { consumer, ports: move } = moveConsumer();
    registerInstanceTransferConsumer(consumer);
    const composed = composeInstanceTransferPorts(primary);

    // A valid move code asking for an A2A conversation's set.
    expect(await composed.mayServe({ peerId: "code:abc", setId: "s", purpose: A2A_PURPOSE })).toBe(false);
    // A paired A2A peer asking for a backup part.
    expect(await composed.mayServe({ peerId: A2A_PEER, setId: "s", purpose: MOVE_PURPOSE })).toBe(false);
    expect(primary.mayServe).not.toHaveBeenCalled();
    expect(move.mayServe).not.toHaveBeenCalled();
    // Each on its own side is asked of its own owner.
    expect(await composed.mayServe({ peerId: "code:abc", setId: "s", purpose: MOVE_PURPOSE })).toBe(true);
    expect(await composed.mayServe({ peerId: A2A_PEER, setId: "s", purpose: A2A_PURPOSE })).toBe(true);
    expect(move.mayServe).toHaveBeenCalledTimes(1);
    expect(primary.mayServe).toHaveBeenCalledTimes(1);
  });

  it("refuses an authentication answer that names a peer outside its owner's namespace", async () => {
    const { ports: primary } = primaryPorts();
    primary.verifyRequest.mockResolvedValueOnce({ ok: true, peerId: "code:forged" });
    const { consumer } = moveConsumer({ verifyRequest: vi.fn(async () => ({ ok: true as const, peerId: A2A_PEER })) });
    registerInstanceTransferConsumer(consumer);
    const composed = composeInstanceTransferPorts(primary);

    expect(await composed.verifyRequest(request({ signature: "x" }), null)).toEqual({ ok: false });
    expect(await composed.verifyRequest(request({ [MOVE_AUTH_HEADER]: "v=1" }), null)).toEqual({ ok: false });
  });
});

describe("the consumer registry", () => {
  it("keeps one registration per consumer and refuses one that would share a namespace", () => {
    const { consumer } = moveConsumer();
    registerInstanceTransferConsumer(consumer);
    registerInstanceTransferConsumer({ ...consumer });
    expect(instanceTransferConsumers()).toHaveLength(1);
    expect(() => registerInstanceTransferConsumer({ ...consumer, id: "other", purposeKind: "other" })).toThrow(
      "instance_transfer_consumer_overlaps",
    );
    expect(() =>
      registerInstanceTransferConsumer({
        ...consumer,
        id: "bad",
        purposeKind: "bad",
        handlePrefix: "bad:",
        peerIdPrefixes: ["nocolon"],
      }),
    ).toThrow("instance_transfer_consumer_invalid");
  });

  it("binds each consumer once to the shared component, whenever it registers", () => {
    const component = {} as InstanceTransferComponent;
    const early = moveConsumer().consumer;
    const bindEarly = vi.fn();
    registerInstanceTransferConsumer({ ...early, bind: bindEarly });
    expect(bindEarly).not.toHaveBeenCalled();

    const shared = { component, localPeerId: "self-peer", publicBaseUrl: () => null, allowLoopbackHttp: false };
    publishSharedInstanceTransfer(shared);
    expect(bindEarly).toHaveBeenCalledWith(shared);

    const bindLate = vi.fn();
    registerInstanceTransferConsumer({
      ...early,
      id: "late",
      purposeKind: "late",
      handlePrefix: "late:",
      peerIdPrefixes: ["late:"],
      bind: bindLate,
    });
    expect(bindLate).toHaveBeenCalledTimes(1);
    expect(sharedInstanceTransfer()?.component).toBe(component);

    publishSharedInstanceTransfer(null);
    expect(sharedInstanceTransfer()).toBeNull();
    expect(bindEarly).toHaveBeenCalledTimes(1);
  });
});
