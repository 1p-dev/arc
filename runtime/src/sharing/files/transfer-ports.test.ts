import fs from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { db } from "../../a2a/store/rows.js";
import { composeInstanceTransferPorts } from "../../instance-transfer-host/dispatch.js";
import type { InstanceTransferPorts } from "../../instance-transfer/index.js";
import { runPlayerOneDbWrite } from "../../player-one-db/database.js";
import { sharePeerId } from "../paths.js";
import { getShareRosterMember } from "../store-roster.js";
import { updateShare } from "../store.js";
import { receiveShareSend } from "./arrival.js";
import { shareFilesConsumer } from "./consumer-instance.js";
import { sendShareFile } from "./send.js";
import {
  MEMBER_ID,
  memberAnnouncement,
  setupShareFilesWorld,
  sha256,
  T0,
  type ShareFilesWorld,
} from "./share-files.test-helpers.js";

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

const operator = { kind: "operator" as const, connection: { personDriven: true } };

function ports() {
  const consumer = shareFilesConsumer();
  if (!consumer) {
    throw new Error("no consumer");
  }
  return consumer.consumer;
}

async function outboundSet(): Promise<string> {
  await sendShareFile({
    authority: operator,
    sessionKey: world.sessionKey,
    shareId: world.share().shareId,
    filename: "agreement.md",
    note: "",
    to: "all",
  });
  const [set] = [...world.recorded.sets.values()].filter((entry) => entry.direction === "outbound");
  if (!set) {
    throw new Error("no outbound set");
  }
  return set.setId;
}

async function inboundSet(content = "clause one\nclause two\n"): Promise<{ setId: string; destination: string }> {
  const sender = getShareRosterMember(world.share().localId, MEMBER_ID);
  if (!sender) {
    throw new Error("no member");
  }
  const announced = memberAnnouncement(world, { content });
  const answer = await receiveShareSend({ share: world.share(), sender, body: announced.body });
  const set = world.recorded.sets.get(announced.setId);
  if (!answer.ok || !set?.destination) {
    throw new Error("not accepted");
  }
  return { setId: announced.setId, destination: set.destination };
}

const request = (url: string) => ({ url, method: "GET", headers: {} }) as unknown as IncomingMessage;

describe("the share-files consumer claims and serves only its own sets", () => {
  it("claims a request for a set it offered, and nothing else", async () => {
    world = await setupShareFilesWorld();
    const setId = await outboundSet();
    const { setId: inbound } = await inboundSet();
    expect(ports().claimsRequest(request(`/__files__/xfer_${setId}/manifest`))).toBe(true);
    expect(ports().claimsRequest(request(`/__files__/xfer_${inbound}/manifest`))).toBe(false);
    expect(ports().claimsRequest(request(`/__files__/xfer_${"0".repeat(64)}/manifest`))).toBe(false);
    expect(ports().claimsRequest(request(`/__a2a__/shares/x/announce`))).toBe(false);
  });

  it("serves a member on the roster, and stops at once when it is removed, the share ends or the document goes Off", async () => {
    world = await setupShareFilesWorld();
    const setId = await outboundSet();
    const share = world.share();
    const purpose = { kind: "share-files", ref: share.localId };
    const peerId = sharePeerId(share.shareId, MEMBER_ID);
    expect(await ports().ports.mayServe({ peerId, setId, purpose })).toBe(true);
    // A peer of another share, an A2A peer and this instance itself are never served.
    expect(
      await ports().ports.mayServe({
        peerId: sharePeerId("11111111-1111-4111-8111-111111111111", MEMBER_ID),
        setId,
        purpose,
      }),
    ).toBe(false);
    expect(await ports().ports.mayServe({ peerId: "9b1f3c3e-1111-4111-8111-111111111111", setId, purpose })).toBe(
      false,
    );
    expect(
      await ports().ports.mayServe({
        peerId: sharePeerId(share.shareId, share.selfParticipantId ?? ""),
        setId,
        purpose,
      }),
    ).toBe(false);
    await runPlayerOneDbWrite(() =>
      db().prepare("UPDATE share_documents SET state = 'off' WHERE share_local_id = ?").run(share.localId),
    );
    expect(await ports().ports.mayServe({ peerId, setId, purpose })).toBe(false);
    await runPlayerOneDbWrite(() =>
      db().prepare("UPDATE share_documents SET state = 'on' WHERE share_local_id = ?").run(share.localId),
    );
    await runPlayerOneDbWrite(() =>
      db()
        .prepare("DELETE FROM share_roster WHERE share_local_id = ? AND participant_id = ?")
        .run(share.localId, MEMBER_ID),
    );
    expect(await ports().ports.mayServe({ peerId, setId, purpose })).toBe(false);
  });

  it("an ended share is served to nobody", async () => {
    world = await setupShareFilesWorld();
    const setId = await outboundSet();
    const share = world.share();
    await updateShare(share.localId, { state: "ended" }, T0 + 1);
    expect(
      await ports().ports.mayServe({
        peerId: sharePeerId(share.shareId, MEMBER_ID),
        setId,
        purpose: { kind: "share-files", ref: share.localId },
      }),
    ).toBe(false);
  });
});

describe("the share-files consumer fetches only from the member that announced the set", () => {
  async function refusal(work: Promise<unknown>): Promise<string> {
    try {
      await work;
      return "no refusal";
    } catch (error) {
      return (error as { name?: string; reason?: string }).name === "TransferFetchRefusal"
        ? String((error as { reason: string }).reason)
        : `threw ${String(error)}`;
    }
  }

  it("a manifest on another origin than the sender's roster address is invalid_offer before any socket", async () => {
    world = await setupShareFilesWorld();
    const { setId } = await inboundSet();
    const peerId = sharePeerId(world.share().shareId, MEMBER_ID);
    expect(
      await refusal(
        ports().ports.signedFetch(peerId, `https://elsewhere.example/__files__/xfer_${setId}/manifest`, {
          method: "GET",
        } as never),
      ),
    ).toBe("invalid_offer");
    expect(
      await refusal(
        ports().ports.signedFetch(peerId, `http://member.example/__files__/xfer_${setId}/manifest`, {
          method: "GET",
        } as never),
      ),
    ).toBe("invalid_offer");
  });

  it("another member's key on this set, and a set of an ended share, are refused", async () => {
    world = await setupShareFilesWorld({ memberCount: 2 });
    const { setId } = await inboundSet();
    const other = sharePeerId(world.share().shareId, "33333333-3333-4333-8333-333333333333");
    expect(
      await refusal(
        ports().ports.signedFetch(other, `https://member.example/__files__/xfer_${setId}/manifest`, {
          method: "GET",
        } as never),
      ),
    ).toBe("unauthorized");
    await updateShare(world.share().localId, { state: "ended" }, T0 + 1);
    expect(
      await refusal(
        ports().ports.signedFetch(
          sharePeerId(world.share().shareId, MEMBER_ID),
          `https://member.example/__files__/xfer_${setId}/manifest`,
          { method: "GET" } as never,
        ),
      ),
    ).toBe("revoked");
  });
});

describe("landing binds the announced name and hash (finding 31)", () => {
  function partial(content: string): string {
    const file = path.join(world.env.directory, `partial-${Math.random().toString(16).slice(2)}`);
    fs.writeFileSync(file, content, { mode: 0o600 });
    return file;
  }

  it("a manifest naming another path than the announced filename is never short-circuited and its publish is refused", async () => {
    world = await setupShareFilesWorld();
    const content = "clause one\nclause two\n";
    const { destination } = await inboundSet(content);
    const p = ports().ports;
    expect(
      await p.findExisting?.({
        destination,
        relativePath: "docs/agreement.md",
        sha256: sha256("clause one\n"),
        length: 11,
      }),
    ).toBeNull();
    expect(
      await p.findExisting?.({ destination, relativePath: "agreement.md", sha256: sha256("other"), length: 5 }),
    ).toBeNull();
    expect(await p.publish({ tempPath: partial(content), relativePath: "other.md", destination })).toEqual({
      ok: false,
      reason: "unsafe_path",
    });
  });

  it("bytes whose hash differs from the announced hash are hash_mismatch and nothing lands", async () => {
    world = await setupShareFilesWorld();
    const { destination } = await inboundSet("clause one\nclause two\n");
    expect(
      await ports().ports.publish({ tempPath: partial("something else\n"), relativePath: "agreement.md", destination }),
    ).toEqual({
      ok: false,
      reason: "hash_mismatch",
    });
    expect(fs.existsSync(path.join(world.root, "shared"))).toBe(false);
  });

  it("the announced bytes land under this side's incoming folder, and a different file already there is never overwritten", async () => {
    world = await setupShareFilesWorld();
    const content = "clause one\nclause two\n";
    const { destination } = await inboundSet(content);
    const published = await ports().ports.publish({
      tempPath: partial(content),
      relativePath: "agreement.md",
      destination,
    });
    if (!("publishedRef" in published)) {
      throw new Error(`refused: ${published.reason}`);
    }
    const ref = JSON.parse(published.publishedRef) as { path: string };
    expect(ref.path).toMatch(/^shared\/[a-f0-9]{16}\/incoming\/[a-f0-9]{16}\/[a-f0-9]{16}\/agreement\.md$/);
    expect(fs.readFileSync(path.join(world.root, ref.path), "utf8")).toBe(content);
    fs.writeFileSync(path.join(world.root, ref.path), "planted\n");
    const again = await ports().ports.publish({
      tempPath: partial(content),
      relativePath: "agreement.md",
      destination,
    });
    expect("publishedRef" in again).toBe(false);
    expect(fs.readFileSync(path.join(world.root, ref.path), "utf8")).toBe("planted\n");
  });
});

describe("the dispatch walls", () => {
  it("never serves a share set to a paired peer, nor an A2A set to a share member", async () => {
    world = await setupShareFilesWorld();
    const setId = await outboundSet();
    const share = world.share();
    const primary = { mayServe: async () => true } as unknown as InstanceTransferPorts;
    const composed = composeInstanceTransferPorts(primary, () => [ports()]);
    expect(
      await composed.mayServe({
        peerId: "9b1f3c3e-1111-4111-8111-111111111111",
        setId,
        purpose: { kind: "share-files", ref: share.localId },
      }),
    ).toBe(false);
    expect(
      await composed.mayServe({
        peerId: sharePeerId(share.shareId, MEMBER_ID),
        setId,
        purpose: { kind: "conversation", ref: "c" },
      }),
    ).toBe(false);
    expect(
      await composed.mayServe({
        peerId: sharePeerId(share.shareId, MEMBER_ID),
        setId,
        purpose: { kind: "share-files", ref: share.localId },
      }),
    ).toBe(true);
  });
});
