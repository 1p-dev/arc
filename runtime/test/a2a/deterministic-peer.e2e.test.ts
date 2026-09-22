/**
 * The deterministic peer fixture, on its own.
 *
 * It costs no gateway boot, so it lives apart from the two-instance file: a
 * scenario that only needs a peer should not wait for two runtimes. What the
 * peer's protocol behaviour proves is settled by the SDK proof
 * (`planning/a2a-agent-sharing/sdk-proof/sdk.test.mjs`, which runs the same
 * `peer.mjs`); this file only proves the harness can start it, read what it was
 * sent, restart it and stop it.
 *
 * The restart test here is about the ADDRESS, not the conversation: asserting
 * what a restart does to a task or a context needs a real A2A client, and
 * `@a2a-js/sdk` is deliberately not resolvable from `runtime/`. That assertion
 * lives beside the SDK, in `sdk.test.mjs`, under the name
 * "a peer restarted at the same URL keeps its address and loses every task".
 */

import { afterEach, describe, expect, it } from "vitest";
import { type DeterministicPeer, startDeterministicPeer } from "./deterministic-peer.js";

describe("the deterministic A2A peer fixture", () => {
  let peer: DeterministicPeer | undefined;

  afterEach(async () => {
    await peer?.stop();
    peer = undefined;
  });

  it("starts on loopback at an ephemeral port and serves its agent card", async () => {
    peer = await startDeterministicPeer({
      script: [{ state: "input-required", text: "Which file?" }, { text: "Reply 2" }],
      name: "harness peer",
    });
    expect(peer.url.startsWith("http://127.0.0.1:")).toBe(true);

    const card = (await (await fetch(`${peer.url}/.well-known/agent-card.json`)).json()) as {
      name?: string;
      supportedInterfaces?: Array<{ url?: string }>;
      capabilities?: { streaming?: boolean };
    };
    expect(card.name).toBe("harness peer");
    expect(card.capabilities?.streaming).toBe(true);
    expect(card.supportedInterfaces?.[0]?.url).toBe(`${peer.url}/a2a`);

    expect(await peer.received()).toEqual([]);
  });

  it("comes back at the same URL as a new process, with nothing it was sent before", async () => {
    peer = await startDeterministicPeer({ script: [{ text: "before" }] });
    const url = peer.url;
    const { port } = peer;
    const pidBefore = peer.child.pid;

    await peer.restart({ script: [{ text: "after" }] });

    expect(peer.url).toBe(url);
    expect(peer.port).toBe(port);
    expect(peer.child.pid).toBeDefined();
    expect(peer.child.pid).not.toBe(pidBefore);
    expect(peer.child.exitCode).toBeNull();

    // Serving again at the same address, and remembering nothing: the task
    // store is in memory and went with the old process.
    await expect(fetch(`${peer.url}/.well-known/agent-card.json`).then((response) => response.status)).resolves.toBe(
      200,
    );
    expect(await peer.received()).toEqual([]);
  });

  it("gives two peers different ports, and stopping one leaves the other", async () => {
    peer = await startDeterministicPeer();
    const second = await startDeterministicPeer();
    try {
      expect(second.url).not.toBe(peer.url);
      await second.stop();
      // "Peer down" is exactly this, and the survivor must not notice.
      await expect(fetch(`${second.url}/.well-known/agent-card.json`)).rejects.toThrow();
      await expect(fetch(`${peer.url}/.well-known/agent-card.json`).then((response) => response.status)).resolves.toBe(
        200,
      );
    } finally {
      await second.stop();
    }
  });
});
