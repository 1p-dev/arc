import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../a2a/a2a.test-helpers.js";
import { getPlayerOneDb } from "../player-one-db/database.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { insertMemberShareDocument, listShareDocuments } from "./store-documents.js";
import { countPendingShareRequests, insertPendingShareRequestInTransaction } from "./store-requests.js";
import { bumpRosterNumberInTransaction, listShareRoster } from "./store-roster.js";
import {
  getShare,
  getShareByLocalId,
  insertShare,
  listSharesForSession,
  resolveShareForSigner,
  runShareTransaction,
  updateShare,
} from "./store.js";

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("sharing-store-");
});

afterEach(() => {
  env.dispose();
});

describe("the share store fails closed", () => {
  it("reads a row with a kind, role or state this build does not know as no share", async () => {
    const row = ownerShareRow();
    await insertShare(row);
    const db = getPlayerOneDb();
    // The CHECK refuses an unknown value, so simulate an older or newer build's row by lifting it.
    db.exec("PRAGMA ignore_check_constraints = ON");
    db.prepare("UPDATE shares SET state = 'paused' WHERE local_id = ?").run(row.localId);
    db.exec("PRAGMA ignore_check_constraints = OFF");
    expect(getShareByLocalId(row.localId)).toBeNull();
    expect(getShare(row.shareId)).toMatchObject({ ok: false, code: "share_not_found" });
  });
});

describe("a share id alone names nothing", () => {
  it("lets two member rows with one share id from different owner keys coexist, and getShare refuses them", async () => {
    const wire = shareUuid();
    await insertShare(memberShareRow({ shareId: wire, ownerKeyId: "owner-a" }));
    await insertShare(memberShareRow({ shareId: wire, ownerKeyId: "owner-b" }));
    expect(getShare(wire)).toMatchObject({ ok: false, code: "share_conflict" });
  });

  it("resolves a signed request to the row whose roster holds the signer", async () => {
    const wire = shareUuid();
    const rowA = memberShareRow({ shareId: wire, ownerKeyId: "owner-a", state: "active" });
    const rowB = memberShareRow({ shareId: wire, ownerKeyId: "owner-b", state: "active" });
    await insertShare(rowA, [rosterRow({ keyId: "jake-key" })]);
    await insertShare(rowB, [rosterRow({ keyId: "sam-key" })]);
    expect(resolveShareForSigner({ shareId: wire, signerKeyId: "jake-key", verb: "message" })?.share.localId).toBe(
      rowA.localId,
    );
    expect(resolveShareForSigner({ shareId: wire, signerKeyId: "owner-b", verb: "roster" })?.share.localId).toBe(
      rowB.localId,
    );
    // The owner key of A is not a roster member of B, and a stranger is on neither.
    expect(resolveShareForSigner({ shareId: wire, signerKeyId: "owner-a", verb: "message" })).toBeNull();
    expect(resolveShareForSigner({ shareId: wire, signerKeyId: "stranger", verb: "roster" })).toBeNull();
  });

  it("refuses a signer that is on two rows", async () => {
    const wire = shareUuid();
    await insertShare(memberShareRow({ shareId: wire, ownerKeyId: "owner-a" }), [rosterRow({ keyId: "both" })]);
    await insertShare(memberShareRow({ shareId: wire, ownerKeyId: "owner-b" }), [rosterRow({ keyId: "both" })]);
    expect(resolveShareForSigner({ shareId: wire, signerKeyId: "both", verb: "message" })).toBeNull();
  });
});

describe("share rows", () => {
  it("lists only files shares bound to or asked from a chat", async () => {
    const owner = ownerShareRow({ localSessionKey: "chat-a" });
    const asked = memberShareRow({ askedFromSessionKey: "chat-a" });
    const agentKind = ownerShareRow({ kind: "agent", localSessionKey: "chat-a" });
    await insertShare(owner);
    await insertShare(asked);
    await insertShare(agentKind);
    expect(
      listSharesForSession("chat-a")
        .map((share) => share.localId)
        .toSorted(),
    ).toEqual([owner.localId, asked.localId].toSorted());
  });

  it("moves the roster number only with a roster change, never through a patch", async () => {
    const row = ownerShareRow();
    await insertShare(row);
    await updateShare(row.localId, { name: "Renamed", showPresence: false }, 2_000);
    expect(getShareByLocalId(row.localId)).toMatchObject({ name: "Renamed", showPresence: false, rosterNumber: 0 });
    const number = await runShareTransaction((database) => bumpRosterNumberInTransaction(database, row.localId, 3_000));
    expect(number).toBe(1);
    expect(getShareByLocalId(row.localId)?.rosterNumber).toBe(1);
  });

  it("keeps the roster with its owner first", async () => {
    const row = ownerShareRow();
    await insertShare(row, [rosterRow({ joinedAt: 1 }), rosterRow({ isOwner: true, isSelf: true, joinedAt: 5 })]);
    const roster = listShareRoster(row.localId);
    expect(roster).toHaveLength(2);
    expect(roster[0]?.isOwner).toBe(true);
  });
});

describe("join requests", () => {
  it("holds one pending request per key and share", async () => {
    const row = ownerShareRow();
    await insertShare(row);
    const ask = {
      shareLocalId: row.localId,
      linkGeneration: 0,
      askerKeyId: "asker",
      askerPublicKey: "pk",
      askerAddress: "https://asker.example",
      clientAddress: "203.0.113.5",
      profile: { displayName: "Jake", installation: "Horizon" },
      agent: { name: "Mai" },
      claimedSender: null,
      now: 1_000,
    };
    const first = await runShareTransaction((db) =>
      insertPendingShareRequestInTransaction(db, { ...ask, requestId: shareUuid() }),
    );
    const second = await runShareTransaction((db) =>
      insertPendingShareRequestInTransaction(db, { ...ask, requestId: shareUuid() }),
    );
    expect(first.created).toBe(true);
    expect(second).toEqual({ requestId: first.requestId, created: false });
    expect(countPendingShareRequests(row.localId)).toBe(1);
    expect(countPendingShareRequests(row.localId, "203.0.113.5")).toBe(1);
  });
});

describe("documents", () => {
  it("refuses a member's new document whose name is taken, compared folded", async () => {
    const row = ownerShareRow();
    await insertShare(row);
    const doc = { state: "on" as const, workspaceId: "ws", path: "a.md", addedByParticipantId: "p-1" };
    expect(await insertMemberShareDocument(row.localId, { ...doc, filename: "Agreement.md" }, 1)).toEqual({ ok: true });
    expect(await insertMemberShareDocument(row.localId, { ...doc, filename: "agreement.md" }, 2)).toEqual({
      ok: false,
      code: "name_taken",
    });
    expect(listShareDocuments(row.localId).map((d) => d.filename)).toEqual(["Agreement.md"]);
  });
});
