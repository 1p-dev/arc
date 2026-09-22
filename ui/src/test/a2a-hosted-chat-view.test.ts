import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { A2aPeerListResult } from "@/lib/a2a-connections";
import type { RawChatMessage } from "@/lib/message-converter";

/**
 * What a shared chat calls the other side, when the other side sent no name.
 *
 * The asking instance no longer sends a label: the one it sent was its
 * person's word for THIS instance, and stored as its own name it left the two
 * test instances calling each other "Test" (2026-09-22). So a connection that
 * asked us has no label until our person gives it one, and the chat names it by
 * the host its grant calls back, the rule the Connections page already uses.
 */

const peerList = vi.hoisted(() => ({ result: { peers: [], grants: [] } as A2aPeerListResult }));

vi.mock("@/gateway/hooks", () => {
  const gateway = { status: "connected", onStatus: () => () => {} };
  return { useGateway: () => gateway };
});

vi.mock("@/gateway/a2aApi", () => ({
  a2aPeerList: async () => peerList.result,
}));

import { useHostedChatView } from "@/hooks/useHostedChatView";

const PEER = "peer_asker";

/** A row from the other side, which is how the chat knows which connection it is. */
const THEIR_ROW = { role: "user", remotePeer: { author: { peerId: PEER } } } as unknown as RawChatMessage;

/** The grant this instance approved for the asker, with or without the address it asked to be called back at. */
function grant(withAddress = true): A2aPeerListResult["grants"][number] {
  return {
    grantId: "grant_1",
    direction: "export",
    granteePeerId: PEER,
    granteeKind: "peer",
    publicationId: "pub_1",
    state: "active",
    createdAtMs: 0,
    ...(withAddress ? { returnOrigin: "https://asker.example" } : {}),
  };
}

function view() {
  return renderHook(() =>
    useHostedChatView({
      hostedChat: true,
      messages: [THEIR_ROW],
      agentName: "wanda",
      agentSandboxed: false,
      ownerRefusal: null,
    }),
  );
}

beforeEach(() => {
  peerList.result = { peers: [], grants: [] };
});

describe("the other side of a shared chat, by name", () => {
  it("is the host its grant calls back when nobody here has named it", async () => {
    peerList.result = {
      peers: [{ peerId: PEER, keyId: "k".repeat(40), isSelf: false, createdAtMs: 0 }],
      grants: [grant()],
    };

    const { result } = view();

    await waitFor(() => expect(result.current?.otherSideName).toBe("asker.example"));
    expect(result.current?.connectionLabels.get(PEER)).toBe("asker.example");
  });

  it("is our person's own word for it once they have given one", async () => {
    peerList.result = {
      peers: [{ peerId: PEER, keyId: "k".repeat(40), label: "Acme Ltd", isSelf: false, createdAtMs: 0 }],
      grants: [grant()],
    };

    const { result } = view();

    await waitFor(() => expect(result.current?.otherSideName).toBe("Acme Ltd"));
  });

  it("falls back to the start of its key when it gave no address", async () => {
    peerList.result = {
      peers: [{ peerId: PEER, keyId: "abcdef0123456789", isSelf: false, createdAtMs: 0 }],
      grants: [grant(false)],
    };

    const { result } = view();

    await waitFor(() => expect(result.current?.otherSideName).toBe("Installation abcdef01"));
  });
});
