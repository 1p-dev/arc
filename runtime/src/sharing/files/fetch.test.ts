import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TimeoutError } from "../../infra/timeout.js";
import { setShareTransportForTests } from "../client.js";
import { resolveShareOutboxRoot } from "../outbox.js";
import { listShareSendRows } from "../sends.js";
import { setShareDocumentStateInTransaction } from "../store-documents.js";
import { getShareRosterMember } from "../store-roster.js";
import { runShareTransaction } from "../store.js";
import { answerShareFetch, requestShareFetch } from "./fetch.js";
import { sendShareFile } from "./send.js";
import { MEMBER_ID, setupShareFilesWorld, sha256, T0, type ShareFilesWorld } from "./share-files.test-helpers.js";

let world: ShareFilesWorld;

afterEach(() => {
  world?.dispose();
});

const operator = { kind: "operator" as const, connection: { personDriven: true } };

async function sendNow() {
  return await sendShareFile({
    authority: operator,
    sessionKey: world.sessionKey,
    shareId: world.share().shareId,
    filename: "agreement.md",
    note: "the agreed text",
    to: "all",
  });
}

function asked(filename = "agreement.md") {
  const share = world.share();
  const sender = getShareRosterMember(share.localId, MEMBER_ID);
  if (!sender) {
    throw new Error("no member");
  }
  return answerShareFetch({ share, sender, body: { requestId: "33333333-3333-4333-8333-333333333333", filename } });
}

function snapshots(): string[] {
  const root = resolveShareOutboxRoot();
  return fs.existsSync(root) ? fs.readdirSync(root).filter((name) => name !== ".staging") : [];
}

describe("fetch answers only the last sent bytes (finding 7)", () => {
  it("a fetch of an unchanged copy offers bytes whose hash is the last sent hash and writes one sends row naming the requester", async () => {
    world = await setupShareFilesWorld();
    await sendNow();
    world.wire.length = 0;
    world.recorded.calls.length = 0;
    const answer = await asked();
    expect(answer.ok).toBe(true);
    expect(world.recorded.calls).toHaveLength(1);
    expect(world.wire[0]?.body).toMatchObject({
      reason: "fetch",
      sha256: sha256("clause one\n"),
      note: "the agreed text",
    });
    const fetched = listShareSendRows(world.share().localId).filter((row) => row.reason === "fetch");
    expect(fetched).toHaveLength(1);
    expect(fetched[0]).toMatchObject({ state: "fetched", requesterParticipantId: MEMBER_ID, direction: "sent" });
  });

  it("a fetch while the copy's hash differs from the last sent hash answers no_sent_copy and nothing crosses", async () => {
    world = await setupShareFilesWorld();
    await sendNow();
    const kept = snapshots();
    world.wire.length = 0;
    world.recorded.calls.length = 0;
    world.writeFile("docs/agreement.md", "clause one\nan unsent draft\n");
    expect(await asked()).toEqual({ ok: false, reason: "no_sent_copy", lastSentSha256: sha256("clause one\n") });
    expect(world.recorded.calls).toEqual([]);
    expect(world.wire).toEqual([]);
    // The fetch's own snapshot went; only the first send's live one stays.
    expect(snapshots()).toEqual(kept);
  });

  it("a document never sent answers no_sent_copy with no hash", async () => {
    world = await setupShareFilesWorld();
    expect(await asked()).toEqual({ ok: false, reason: "no_sent_copy" });
  });

  it("an Off document refuses, and an unknown one too", async () => {
    world = await setupShareFilesWorld();
    await sendNow();
    await runShareTransaction((database) =>
      setShareDocumentStateInTransaction(database, world.share().localId, "agreement.md", "off", T0),
    );
    expect(await asked()).toEqual({ ok: false, reason: "document_off" });
    expect(await asked("nothing.md")).toEqual({ ok: false, reason: "document_unknown" });
  });

  it("asks a member through the signed fetch verb and reports what it answers", async () => {
    world = await setupShareFilesWorld();
    world.answer = { status: 400, body: { error: "no_sent_copy", lastSentSha256: "a".repeat(64) } };
    const result = await requestShareFetch({
      authority: operator,
      shareId: world.share().shareId,
      filename: "agreement.md",
      participantId: MEMBER_ID,
    });
    expect(world.wire[0]?.url).toContain("/fetch");
    expect(world.wire[0]?.body).toMatchObject({ v: 1, filename: "agreement.md" });
    expect(result).toEqual({ ok: true, delivered: false, reason: "no_sent_copy", lastSentSha256: "a".repeat(64) });
  });

  it("a timed-out fetch still reports unreachable", async () => {
    world = await setupShareFilesWorld();
    setShareTransportForTests(async () => {
      throw new TimeoutError("fetch member.example", 30_000);
    });
    const result = await requestShareFetch({
      authority: operator,
      shareId: world.share().shareId,
      filename: "agreement.md",
      participantId: MEMBER_ID,
    });
    expect(result).toEqual({ ok: true, delivered: false, reason: "unreachable" });
  });
});

describe("fetch, hostile", () => {
  it("a copy replaced by a symlink answers no_copy and nothing crosses", async () => {
    world = await setupShareFilesWorld();
    await sendNow();
    world.wire.length = 0;
    world.recorded.calls.length = 0;
    const outside = path.join(world.env.directory, "outside.md");
    fs.writeFileSync(outside, "clause one\n");
    const copy = path.join(world.root, "docs/agreement.md");
    fs.rmSync(copy);
    fs.symlinkSync(outside, copy);
    expect(await asked()).toEqual({ ok: false, reason: "no_copy" });
    expect(world.recorded.calls).toEqual([]);
    expect(world.wire).toEqual([]);
  });

  it("a filename that is not a plain name is refused before anything is read", async () => {
    world = await setupShareFilesWorld();
    expect(await asked("../agreement.md")).toEqual({ ok: false, reason: "unsafe_path" });
  });

  it("a flood of fetches is bounded by four open sets per member", async () => {
    world = await setupShareFilesWorld();
    await sendNow();
    const answers = [];
    for (let index = 0; index < 5; index += 1) {
      answers.push(await asked());
    }
    // The first send's set and three fetch answers are open; the next is busy.
    expect(answers.filter((answer) => answer.ok)).toHaveLength(3);
    expect(answers.at(-1)).toEqual({ ok: false, reason: "busy" });
  });
});
