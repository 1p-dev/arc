import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TimeoutError } from "../../infra/timeout.js";
import { setShareTransportForTests } from "../client.js";
import { resolveShareOutboxRoot } from "../outbox.js";
import { sharePeerId, shareCopyPath } from "../paths.js";
import { listShareSendRows } from "../sends.js";
import { findShareDocumentByName, setShareDocumentBase } from "../store-documents.js";
import { getShareRosterMember, listShareRoster } from "../store-roster.js";
import { settleInboundShareSet } from "./arrival-settle.js";
import { receiveShareSend } from "./arrival.js";
import { setShareFilesDepsForTests, shareFilesDeps } from "./deps.js";
import { offerCurrentDocuments, sendShareFile } from "./send.js";
import {
  landAcceptedSet,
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

function send(overrides: Partial<Parameters<typeof sendShareFile>[0]> = {}) {
  return sendShareFile({
    authority: operator,
    sessionKey: world.sessionKey,
    shareId: world.share().shareId,
    filename: "agreement.md",
    note: "tightened clause 4",
    to: "all",
    ...overrides,
  });
}

function outboxFolders(): string[] {
  const root = resolveShareOutboxRoot();
  return fs.existsSync(root) ? fs.readdirSync(root).filter((name) => name !== ".staging") : [];
}

describe("a send", () => {
  it("snapshots the copy, offers it to each other member under the share's local id, announces it and moves the base", async () => {
    world = await setupShareFilesWorld();
    const result = await send();
    expect(result).toMatchObject({ ok: true, send: { sha256: sha256("clause one\n"), builtOnSha256: null } });
    const share = world.share();
    expect(world.recorded.calls).toEqual([`offer ${sharePeerId(share.shareId, MEMBER_ID)}`]);
    const [offered] = [...world.recorded.sets.values()];
    expect(offered?.purpose).toEqual({ kind: "share-files", ref: share.localId });
    expect(world.wire).toHaveLength(1);
    expect(world.wire[0]?.url).toBe(`https://member.example/__a2a__/shares/${share.shareId}/announce`);
    expect(world.wire[0]?.body).toMatchObject({
      v: 1,
      kind: "send",
      filename: "agreement.md",
      sha256: sha256("clause one\n"),
      builtOnSha256: null,
      note: "tightened clause 4",
      reason: "send",
      newDocument: false,
      rosterNumber: share.rosterNumber,
      details: { kind: "unmeasured", why: "no_base" },
    });
    expect(findShareDocumentByName(share.localId, "agreement.md")?.baseSha256).toBe(sha256("clause one\n"));
    expect(world.effects.entries.map((entry) => (entry.data as { event: string }).event)).toEqual(["sent"]);
    // The live offer keeps the snapshot.
    expect(outboxFolders()).toHaveLength(1);
  });

  it("writes its own sent entry into its running turn, never through the lane the tool's turn holds (the share end hang)", async () => {
    world = await setupShareFilesWorld();
    world.runActive.value = true;
    const fakes = shareFilesDeps();
    const asked: boolean[] = [];
    setShareFilesDepsForTests({
      ...fakes,
      deliverPassive: async (params, mayInject) => {
        asked.push(await mayInject());
        return await fakes.deliverPassive(params, mayInject);
      },
    });
    await expect(send()).resolves.toMatchObject({ ok: true });
    expect(asked).toEqual([true]);
    expect(world.effects.entries.map((entry) => (entry.data as { event: string }).event)).toEqual(["sent"]);
  });

  it("the next send is built on the last one and ships the diff from the snapshot it still holds (L14)", async () => {
    world = await setupShareFilesWorld();
    await send();
    world.writeFile("docs/agreement.md", "clause one\nclause two\n");
    const second = await send({ note: "added clause two" });
    expect(second).toMatchObject({ ok: true, send: { builtOnSha256: sha256("clause one\n") } });
    expect(world.wire[1]?.body.details).toMatchObject({ kind: "text", added: 1, removed: 0, computedBy: "sender" });
  });

  it("an incoming base edited in place yields details unmeasured no_base_bytes, never a patch against the edited bytes (code review FB-A4)", async () => {
    world = await setupShareFilesWorld();
    const sender = getShareRosterMember(world.share().localId, MEMBER_ID);
    if (!sender) {
      throw new Error("no member");
    }
    const base = "clause one\nfrom jake\n";
    const announced = memberAnnouncement(world, { content: base });
    expect((await receiveShareSend({ share: world.share(), sender, body: announced.body })).ok).toBe(true);
    const landed = landAcceptedSet(world, announced.setId, announced.content);
    await settleInboundShareSet(announced.setId);
    // The agent took Jake's send in, then edited the landed file in place.
    world.writeFile(landed, "EDITED BASE\n");
    await setShareDocumentBase(world.share().localId, "agreement.md", sha256(base), T0);
    world.writeFile("docs/agreement.md", `${base}and mine\n`);
    expect(await send()).toMatchObject({ ok: true, send: { builtOnSha256: sha256(base) } });
    expect(world.wire.at(-1)?.body.details).toMatchObject({ kind: "unmeasured", why: "no_base_bytes" });
  });

  it("reads the copy through the safe open, never through a symlink, and nothing crosses", async () => {
    world = await setupShareFilesWorld();
    const outside = path.join(world.env.directory, "outside.md");
    fs.writeFileSync(outside, "private\n");
    const copy = path.join(world.root, "docs/agreement.md");
    fs.rmSync(copy);
    fs.symlinkSync(outside, copy);
    const result = await send();
    expect(result.ok).toBe(false);
    expect(world.recorded.calls).toEqual([]);
    expect(world.wire).toEqual([]);
    expect(outboxFolders()).toEqual([]);
  });

  it("an unreachable recipient's set is cancelled and the snapshot goes with it", async () => {
    world = await setupShareFilesWorld();
    setShareTransportForTests(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });
    const result = await send();
    expect(result).toMatchObject({
      ok: true,
      recipients: [{ participantId: MEMBER_ID, outcome: "unreachable", reason: "unreachable" }],
    });
    expect(world.recorded.calls.some((call) => call.startsWith("cancel "))).toBe(true);
    expect(outboxFolders()).toEqual([]);
  });

  it("an unconfirmed recipient keeps its offer and snapshot so the peer can still fetch if the announce arrived", async () => {
    world = await setupShareFilesWorld();
    setShareTransportForTests(async () => {
      throw new TimeoutError("fetch member.example", 30_000);
    });
    const result = await send();
    expect(result).toMatchObject({
      ok: true,
      recipients: [{ participantId: MEMBER_ID, outcome: "unconfirmed", reason: "unconfirmed" }],
    });
    expect(world.recorded.calls.some((call) => call.startsWith("cancel "))).toBe(false);
    expect(outboxFolders()).toHaveLength(1);
  });

  it("sends only to members on the roster", async () => {
    world = await setupShareFilesWorld();
    expect(await send({ to: ["99999999-9999-4999-8999-999999999999"] })).toMatchObject({
      ok: false,
      code: "member_not_found",
    });
    expect(world.wire).toEqual([]);
  });

  it("refuses a chat the share is not bound to and an agent of another chat", async () => {
    world = await setupShareFilesWorld();
    expect(await send({ sessionKey: "agent:share-files-agent:dashboard:elsewhere" })).toMatchObject({
      ok: false,
      code: "share_not_found",
    });
    expect(
      await send({ authority: { kind: "agent", agentId: "share-files-agent", sessionKey: "agent:x:dashboard:y" } }),
    ).toMatchObject({ ok: false, code: "authority_refused" });
  });

  it("the owner cannot send a document the share does not hold; it adds it first", async () => {
    world = await setupShareFilesWorld();
    world.writeFile("docs/other.md", "x");
    expect(await send({ filename: "other.md" })).toMatchObject({ ok: false, code: "document_unknown" });
  });

  it("a member's new document from shared/<shareTag>/ is added with no card and announced as new (L8)", async () => {
    world = await setupShareFilesWorld({ role: "member" });
    const share = world.share();
    world.writeFile(shareCopyPath(share.ownerKeyId, share.shareId, "schedule.md"), "schedule\n");
    const result = await send({ filename: "schedule.md", note: "" });
    expect(result).toMatchObject({ ok: true });
    expect(findShareDocumentByName(share.localId, "schedule.md")).toMatchObject({
      addedByParticipantId: share.selfParticipantId,
      state: "on",
    });
    expect(world.wire[0]?.body).toMatchObject({ newDocument: true, filename: "schedule.md" });
  });

  it("approval offers each On document the owner holds to the new member alone, with reason join (L15)", async () => {
    world = await setupShareFilesWorld({ memberCount: 3 });
    const offered = await offerCurrentDocuments({ shareLocalId: world.share().localId, participantId: MEMBER_ID });
    expect(offered).toBe(1);
    expect(world.recorded.calls).toEqual([`offer ${sharePeerId(world.share().shareId, MEMBER_ID)}`]);
    expect(world.wire[0]?.body).toMatchObject({ reason: "join", note: "", builtOnSha256: null });
    expect(listShareSendRows(world.share().localId)[0]).toMatchObject({ reason: "join", direction: "sent" });
  });

  it("a join run again offers each document once per member: what it sent before is not sent again (the Opus review of the live fixes, R6)", async () => {
    world = await setupShareFilesWorld({ memberCount: 2 });
    expect(await offerCurrentDocuments({ shareLocalId: world.share().localId, participantId: MEMBER_ID })).toBe(1);
    expect(await offerCurrentDocuments({ shareLocalId: world.share().localId, participantId: MEMBER_ID })).toBe(0);
    expect(world.recorded.calls).toEqual([`offer ${sharePeerId(world.share().shareId, MEMBER_ID)}`]);
    expect(listShareSendRows(world.share().localId).filter((row) => row.reason === "join")).toHaveLength(1);
    // Another member's join is its own.
    const other = listShareRoster(world.share().localId).find((row) => !row.isSelf && row.participantId !== MEMBER_ID);
    expect(
      await offerCurrentDocuments({ shareLocalId: world.share().localId, participantId: other?.participantId ?? "" }),
    ).toBe(1);
  });

  it("a join send moves the document's base, so the owner's next send is built on the bytes the member holds (L7)", async () => {
    world = await setupShareFilesWorld();
    await offerCurrentDocuments({ shareLocalId: world.share().localId, participantId: MEMBER_ID });
    expect(findShareDocumentByName(world.share().localId, "agreement.md")?.baseSha256).toBe(sha256("clause one\n"));
    world.writeFile("docs/agreement.md", "clause one, tightened\n");
    const result = await send();
    expect(result).toMatchObject({ ok: true, send: { builtOnSha256: sha256("clause one\n") } });
  });
});

describe("this lane subscribes to no workspace event", () => {
  it("no module under sharing/files imports the panels service or a workspace event stream", () => {
    const folder = path.dirname(new URL(import.meta.url).pathname);
    for (const name of fs.readdirSync(folder)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name.endsWith(".test-helpers.ts")) {
        continue;
      }
      const source = fs.readFileSync(path.join(folder, name), "utf8");
      expect(source, name).not.toMatch(/panels\/service|panels\/events|onWorkspace|workspace-events/);
    }
  });
});
