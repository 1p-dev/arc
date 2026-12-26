/**
 * Owner workspace folder privacy across every member-visible and reader-visible
 * sharing surface (T-07ec10b85e4b; 08-security.md; D4 as amended).
 *
 * A shared document's key is its basename (`filename`), never its path in the
 * owner's workspace. Each test places the owner's document inside a deeply
 * nested sensitive folder (`confidential-clients/project-helios-acquisition/agreement.md`)
 * and proves those folder names never appear in:
 * - the signed roster, member rows, member views, member notices, member bells,
 *   or the member's `[Shared]` context block;
 * - transfer offers, outbox source refs, wire send announcements (join, send
 *   with diff, fetch), member `share-announcement` entries, `shares.sends.list`,
 *   wake cards, or wake turn text;
 * - forged rosters or announcements (refused at the wire boundary);
 * - read-only copy offered file lists and rendered HTML pages/previews.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, createA2aTestKeys } from "../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../a2a/identity.js";
import { buildShareContext } from "./context.js";
import { admitShareDocument } from "./documents.js";
import { resetShareFilesHooksForTests, setShareFilesHooks } from "./files-hooks.js";
import { parseShareSendAnnouncement } from "./files/announcement-wire.js";
import { settleInboundShareSet } from "./files/arrival-settle.js";
import { receiveShareSend } from "./files/arrival.js";
import { setShareFilesConsumer } from "./files/consumer-instance.js";
import { encodeShareFilesSourceRef } from "./files/destination.js";
import { answerShareFetch } from "./files/fetch.js";
import { offerCurrentDocuments, sendShareFile } from "./files/send.js";
import { describeShareSendsForContext, listShareSendsView } from "./files/sends-view.js";
import {
  fakeTransferComponent,
  landAcceptedSet,
  MEMBER_ID,
  setupShareFilesWorld,
  T0,
  type ShareFilesWorld,
} from "./files/share-files.test-helpers.js";
import { createShareFilesConsumer } from "./files/transfer-consumer.js";
import { readShareChatWakeState } from "./files/wake-state.js";
import { composeShareWakeText } from "./files/wake-text.js";
import { appendShareNotice, setShareNoticeDepsForTests } from "./notices.js";
import { shareCopyPath } from "./paths.js";
import { renderReadonlyPage, renderReadonlyPreview } from "./readonly/render.js";
import { readReadonlyFile, readReadonlySnapshot } from "./readonly/snapshot-store.js";
import { takeReadonlySnapshot } from "./readonly/take.js";
import { signCurrentRoster } from "./roster-push.js";
import { receiveRosterOnMember } from "./roster-receive.js";
import { buildRosterBody, checkRosterBody, signRoster } from "./roster.js";
import { memberShareRow, ownerShareRow, rosterRow, shareUuid } from "./sharing.test-helpers.js";
import { insertShareDocumentInTransaction, listShareDocuments } from "./store-documents.js";
import { getShareRosterMember } from "./store-roster.js";
import { getShareByLocalId, insertShare, runShareTransaction } from "./store.js";
import { shareView } from "./views.js";

vi.mock("../channels/operator/registry.js", () => ({
  askOperator: vi.fn(async () => ({
    requestId: "bell",
    token: "t",
    notifiedChannels: [],
    failedChannels: [],
    deduplicated: false,
  })),
  cancelOperatorRequestByDedupeKey: vi.fn(async () => ({ ok: true })),
}));

vi.mock("./chat.js", () => ({
  memberShareChatFor: vi.fn(async () => ({ sessionKey: "agent:general:dashboard:member-share-chat", created: true })),
}));

vi.mock("./agent.js", () => ({
  resolveShareAgent: vi.fn((agentId: string) => ({ ok: true, agentId, workspaceId: "ws-member" })),
}));

const SENTINEL_DIR = "confidential-clients";
const SENTINEL_SUBDIR = "project-helios-acquisition";
const FILENAME = "agreement.md";
const OWNER_RELATIVE_PATH = `${SENTINEL_DIR}/${SENTINEL_SUBDIR}/${FILENAME}`;

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`expected ${label}`);
  }
  return value;
}

function assertNoOwnerFolderLeak(value: unknown, label: string): void {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  expect(serialized, `${label} must not leak top owner folder`).not.toContain(SENTINEL_DIR);
  expect(serialized, `${label} must not leak nested owner folder`).not.toContain(SENTINEL_SUBDIR);
}

let activeWorld: ShareFilesWorld | null = null;
const envsToDispose: Array<ReturnType<typeof createA2aTestEnvironment>> = [];

afterEach(() => {
  activeWorld?.dispose();
  activeWorld = null;
  setShareNoticeDepsForTests(null);
  resetShareFilesHooksForTests();
  while (envsToDispose.length > 0) {
    envsToDispose.pop()?.dispose();
  }
});

describe("owner workspace folders never leak through shared document keys (T-07ec10b85e4b)", () => {
  it("keeps owner folders out of signed rosters, member rows, member views, notices, bells, and the member [Shared] block", async () => {
    const ownerEnv = createA2aTestEnvironment("owner-privacy-owner-");
    envsToDispose.push(ownerEnv);
    const ownerIdentity = loadA2aInstanceIdentity();
    if (!ownerIdentity.ok) {
      throw new Error("missing owner identity");
    }

    // 1. Admission on the owner's side keys by basename only, keeping the full path local.
    const workspaceRoot = path.join(ownerEnv.directory, "owner-workspace");
    const absFile = path.join(workspaceRoot, OWNER_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, "clause one\n", "utf8");

    const admitted = await admitShareDocument(
      { workspaceId: "ws-owner", path: OWNER_RELATIVE_PATH, caller: { agentId: "general", sessionKey: "s" } },
      {
        resolveWorkspace: async () => ({
          localPath: workspaceRoot,
          protection: { protectedPaths: [], protectedExact: [], immutablePaths: [] },
        }),
        assertReadable: async () => {},
      },
    );
    expect(admitted).toMatchObject({
      ok: true,
      document: { filename: FILENAME, path: OWNER_RELATIVE_PATH },
    });

    // 2. Owner stores the local nested path and signs a roster for members.
    const ownerPid = shareUuid();
    const memberPid = shareUuid();
    const memberKeys = createA2aTestKeys();
    const shareId = shareUuid();
    const ownerRow = ownerShareRow({
      localId: shareId,
      shareId,
      name: FILENAME,
      ownerParticipantId: ownerPid,
      selfParticipantId: ownerPid,
      ownerKeyId: ownerIdentity.identity.keyId,
      ownerPublicKey: ownerIdentity.identity.publicKey,
    });
    await insertShare(ownerRow, [
      rosterRow({
        participantId: ownerPid,
        keyId: ownerIdentity.identity.keyId,
        publicKey: ownerIdentity.identity.publicKey,
        address: "https://owner.example",
        isOwner: true,
        isSelf: true,
        profile: { displayName: "Felix", installation: "Legal" },
        agent: { name: "Assistant" },
      }),
      rosterRow({
        participantId: memberPid,
        keyId: memberKeys.keyId,
        publicKey: memberKeys.publicKey,
        address: "https://member.example",
        isOwner: false,
        isSelf: false,
        profile: { displayName: "Jake", installation: "Horizon" },
        agent: { name: "Counsel" },
      }),
    ]);
    await runShareTransaction((database) =>
      insertShareDocumentInTransaction(
        database,
        shareId,
        {
          filename: FILENAME,
          state: "on",
          workspaceId: "ws-owner",
          path: OWNER_RELATIVE_PATH,
          addedByParticipantId: ownerPid,
        },
        T0,
      ),
    );
    const signedRoster = must(
      await signCurrentRoster(must(getShareByLocalId(shareId), "owner share"), T0),
      "signed roster",
    );
    assertNoOwnerFolderLeak(signedRoster, "signed roster wire body");
    expect(signedRoster.body).toContain(`"filename":"${FILENAME}"`);

    // 3. Switch to the member's isolated instance and receive the owner's signed roster.
    const memberEnv = createA2aTestEnvironment("owner-privacy-member-");
    envsToDispose.push(memberEnv);
    const memberIdentity = loadA2aInstanceIdentity();
    if (!memberIdentity.ok) {
      throw new Error("missing member identity");
    }

    // Re-sign the roster naming this member environment's real instance key.
    const rosterForMember = signRoster(
      buildRosterBody({
        shareId,
        number: 1,
        state: "active",
        name: FILENAME,
        issuedAt: T0,
        expiresAt: null,
        ownerParticipantId: ownerPid,
        ownerKeyId: ownerIdentity.identity.keyId,
        members: [
          {
            participantId: ownerPid,
            keyId: ownerIdentity.identity.keyId,
            publicKey: ownerIdentity.identity.publicKey,
            address: "https://owner.example",
            profile: { displayName: "Felix", installation: "Legal" },
            agent: { name: "Assistant" },
            joinedAt: T0,
            isOwner: true,
          },
          {
            participantId: memberPid,
            keyId: memberIdentity.identity.keyId,
            publicKey: memberIdentity.identity.publicKey,
            address: "https://member.example",
            profile: { displayName: "Jake", installation: "Horizon" },
            agent: { name: "Counsel" },
            joinedAt: T0,
            isOwner: false,
          },
        ],
        documents: [{ filename: FILENAME, state: "on" }],
      }),
      ownerIdentity.identity.privateKeyPem,
    );
    assertNoOwnerFolderLeak(rosterForMember, "signed roster for member");

    const capturedNotices: Array<Record<string, unknown>> = [];
    setShareNoticeDepsForTests({
      resolveSessionId: (key) => ({ sessionId: "sess-member", canonicalKey: key }),
      steer: (_id, _input, opts) => {
        opts?.onRejected?.("no_active_run");
        return false;
      },
      append: async (params) => {
        capturedNotices.push(params as unknown as Record<string, unknown>);
        return { ok: true, id: "n1" } as never;
      },
    });
    setShareFilesHooks({
      onShareJoined: async () => {},
      describeShareSendsForContext: (localId, name) => describeShareSendsForContext(localId, name),
    });

    const asked = memberShareRow({
      shareId,
      ownerKeyId: ownerIdentity.identity.keyId,
      ownerPublicKey: ownerIdentity.identity.publicKey,
    });
    await insertShare(asked);

    const joined = await receiveRosterOnMember({
      share: must(getShareByLocalId(asked.localId), "asked share"),
      signed: rosterForMember,
      now: T0 + 1,
    });
    expect(joined).toEqual({ ok: true, accepted: 1 });

    const memberShare = must(getShareByLocalId(asked.localId), "member share");
    const memberDocs = listShareDocuments(memberShare.localId);
    expect(memberDocs).toMatchObject([
      {
        filename: FILENAME,
        path: shareCopyPath(ownerIdentity.identity.keyId, shareId, FILENAME),
      },
    ]);
    assertNoOwnerFolderLeak(memberDocs, "member share_documents rows");

    const memberView = shareView(memberShare, T0 + 2);
    assertNoOwnerFolderLeak(memberView, "member shareView");

    const memberContext = buildShareContext(memberShare.localSessionKey ?? undefined);
    expect(memberContext).toContain(FILENAME);
    assertNoOwnerFolderLeak(memberContext, "member [Shared] context block");

    await appendShareNotice({
      sessionKey: memberShare.localSessionKey,
      event: "document-added",
      shareId,
      shareName: memberShare.name,
      by: "owner",
      documents: [{ filename: FILENAME }],
      idempotencyKey: `privacy-notice:${shareId}`,
      now: T0 + 3,
    });
    await vi.waitFor(() => expect(capturedNotices.length).toBeGreaterThan(0));
    assertNoOwnerFolderLeak(capturedNotices, "member share-notice entries");
  });

  it("keeps owner folders out of transfer offers, send/join/fetch announcements, diffs, member arrivals, sends views, and wake cards", async () => {
    const ownerWorld = await setupShareFilesWorld({ role: "owner", documentPath: OWNER_RELATIVE_PATH });
    activeWorld = ownerWorld;

    // Intercept the exact offer payload passed to the instance-transfer component.
    const { shared, recorded } = fakeTransferComponent();
    const offerPayloads: unknown[] = [];
    const origOffer = shared.component.offer.bind(shared.component);
    shared.component.offer = (async (params: Parameters<typeof origOffer>[0]) => {
      offerPayloads.push(params);
      return await origOffer(params);
    }) as typeof shared.component.offer;
    setShareFilesConsumer(createShareFilesConsumer({ shared: () => shared, tickMs: 3_600_000 }));

    const operator = { kind: "operator" as const, connection: { personDriven: true } };

    // 1. Join offer for the deeply nested owner document.
    expect(await offerCurrentDocuments({ shareLocalId: ownerWorld.share().localId, participantId: MEMBER_ID })).toBe(1);

    // 2. Owner edits the nested file and sends a diffed update.
    ownerWorld.writeFile(OWNER_RELATIVE_PATH, "clause one\nclause two updated\n");
    const sent = await sendShareFile({
      authority: operator,
      sessionKey: ownerWorld.sessionKey,
      shareId: ownerWorld.share().shareId,
      filename: FILENAME,
      note: "updated clause two",
      to: "all",
    });
    expect(sent).toMatchObject({ ok: true });

    // 3. Member fetches the last sent copy from the owner.
    const member = must(getShareRosterMember(ownerWorld.share().localId, MEMBER_ID), "roster member");
    const fetched = await answerShareFetch({
      share: ownerWorld.share(),
      sender: member,
      body: { requestId: shareUuid(), filename: FILENAME },
    });
    expect(fetched).toMatchObject({ ok: true });

    // Verify EVERY outbound transfer offer (including sourceRef and relativePath) and wire announcement.
    expect(offerPayloads.length).toBe(3);
    assertNoOwnerFolderLeak(offerPayloads, "instance-transfer offer payloads");
    expect(recorded.sets.size).toBe(3);
    assertNoOwnerFolderLeak([...recorded.sets.values()], "recorded transfer sets");
    expect(ownerWorld.wire).toHaveLength(3);
    assertNoOwnerFolderLeak(ownerWorld.wire, "wire announcements (join, send, fetch)");

    // Confirm the diffed send actually carried a text patch and still had zero path headers.
    const diffAnnouncement = must(ownerWorld.wire[1], "diff wire call").body;
    expect(diffAnnouncement.details).toMatchObject({ kind: "text", added: 1, removed: 0, computedBy: "sender" });
    assertNoOwnerFolderLeak(diffAnnouncement.details, "wire diff details");
    expect(encodeShareFilesSourceRef("0123456789abcdef")).not.toContain(SENTINEL_DIR);

    // 4. Feed the owner's diffed announcement into a member instance and inspect every member-side output.
    ownerWorld.dispose();
    activeWorld = null;

    const memberWorld = await setupShareFilesWorld({ role: "member" });
    activeWorld = memberWorld;
    setShareFilesHooks({
      describeShareSendsForContext: (localId, name) => describeShareSendsForContext(localId, name),
    });
    // Ensure the member's local copy path is the standard shared/<shareTag>/<filename>, not docs/.
    const memberShare = memberWorld.share();
    const memberSender = must(getShareRosterMember(memberShare.localId, MEMBER_ID), "member sender");
    const wireOffer = diffAnnouncement.offer as {
      v: 1;
      setId: string;
      manifestUrl: string;
      manifestSha256: string;
      fileCount: number;
      totalBytes: number;
    };
    const inboundBody = {
      ...diffAnnouncement,
      rosterNumber: memberShare.rosterNumber,
      offer: {
        ...wireOffer,
        totalBytes: Number(diffAnnouncement.size),
        manifestUrl: wireOffer.manifestUrl.replace("https://owner.example", memberSender.address),
      },
    };
    const arrived = await receiveShareSend({ share: memberShare, sender: memberSender, body: inboundBody });
    expect(arrived).toMatchObject({ ok: true });
    const setId = (inboundBody.offer as { setId: string }).setId;
    landAcceptedSet(memberWorld, setId, "clause one\nclause two updated\n");
    await settleInboundShareSet(setId);

    // Inspect member announcement entry, sends view, wake card, wake text, and [Shared] block.
    expect(memberWorld.effects.entries.length).toBeGreaterThan(0);
    assertNoOwnerFolderLeak(memberWorld.effects.entries, "member share-announcement entry");

    const sendsView = await listShareSendsView({
      sessionKey: memberWorld.sessionKey,
      shareId: memberShare.shareId,
      filename: FILENAME,
    });
    expect(sendsView).toMatchObject({ ok: true });
    assertNoOwnerFolderLeak(sendsView, "member shares.sends.list view");

    const wakeState = readShareChatWakeState(memberWorld.sessionKey, T0 + 10);
    expect(wakeState?.cards.length).toBeGreaterThan(0);
    assertNoOwnerFolderLeak(wakeState, "member wake card state");

    const wakeText = composeShareWakeText({
      reason: "wake_now",
      cards: (wakeState?.cards ?? []).map((card) => ({
        shareId: memberShare.shareId,
        shareName: memberShare.name,
        sender: memberSender,
        sends: card.sends.map((entry) => ({ filename: entry.filename, count: entry.count })),
        messages: card.messages,
      })),
    });
    expect(wakeText).toContain(FILENAME);
    assertNoOwnerFolderLeak(wakeText, "member wake turn text");

    const memberContext = buildShareContext(memberWorld.sessionKey);
    expect(memberContext).toContain(FILENAME);
    assertNoOwnerFolderLeak(memberContext, "member [Shared] context block after arrival");
  });

  it("refuses forged wire rosters or send announcements that attempt to carry an owner folder path", () => {
    const ownerKeys = createA2aTestKeys();
    const ownerPid = shareUuid();
    const shareId = shareUuid();
    const forgedRoster = signRoster(
      buildRosterBody({
        shareId,
        number: 1,
        state: "active",
        name: "Agreement",
        issuedAt: T0,
        expiresAt: null,
        ownerParticipantId: ownerPid,
        ownerKeyId: ownerKeys.keyId,
        members: [
          {
            participantId: ownerPid,
            keyId: ownerKeys.keyId,
            publicKey: ownerKeys.publicKey,
            address: "https://owner.example",
            profile: { displayName: "Felix", installation: "Legal" },
            agent: { name: "Assistant" },
            joinedAt: T0,
            isOwner: true,
          },
        ],
        documents: [{ filename: OWNER_RELATIVE_PATH, state: "on" }],
      }),
      ownerKeys.privateKeyPem,
    );
    expect(
      checkRosterBody(forgedRoster, {
        shareId,
        ownerKeyId: ownerKeys.keyId,
        ownerPublicKey: ownerKeys.publicKey,
        held: [],
        heldNumber: 0,
        allowPlainHttp: false,
      }),
    ).toEqual({ ok: false, reason: "bad_roster", detail: "document_name" });

    const forgedAnnouncement = parseShareSendAnnouncement(
      {
        v: 1,
        kind: "send",
        rosterNumber: 1,
        sendId: shareUuid(),
        filename: OWNER_RELATIVE_PATH,
        newDocument: false,
        sha256: "a".repeat(64),
        builtOnSha256: null,
        size: 10,
        note: "",
        details: { kind: "unmeasured", why: "no_base" },
        reason: "send",
        offer: {
          v: 1,
          setId: "b".repeat(64),
          manifestUrl: `https://owner.example/__files__/xfer_${"b".repeat(64)}/manifest`,
          manifestSha256: "c".repeat(64),
          fileCount: 1,
          totalBytes: 10,
        },
        chain: { id: "chain-1", hop: 0 },
        sentAt: T0,
      },
      { allowLoopbackHttp: false },
    );
    expect(forgedAnnouncement.ok).toBe(false);
  });

  it("keeps owner folders out of read-only copy offered file lists and rendered HTML pages and previews", async () => {
    const env = createA2aTestEnvironment("owner-privacy-readonly-");
    envsToDispose.push(env);
    const workspaceRoot = path.join(env.directory, "readonly-ws");
    const absFile = path.join(workspaceRoot, OWNER_RELATIVE_PATH);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });
    fs.writeFileSync(absFile, "# Agreement\n\nClause one stands.\n", "utf8");

    const localId = shareUuid();
    const sessionKey = "agent:general:dashboard:readonly-privacy-chat";
    const workspaceId = "ws-owner-1";
    const messages = [
      { role: "user", content: "Please review the draft." },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Here is the [Board agreement](workspace://${workspaceId}/${OWNER_RELATIVE_PATH}) and an ![Exhibit](workspace://${workspaceId}/${OWNER_RELATIVE_PATH}).`,
          },
        ],
      },
    ];

    const taken = await takeReadonlySnapshot(
      {
        localId,
        sessionKey,
        agentId: "general",
        operatorLabel: "operator",
        title: "Draft review",
        now: T0,
      },
      {
        readMessages: async () => messages,
        secretValues: async () => [],
        agentMessages: () => "hide",
        operatorName: () => "Felix",
        agentName: () => "Assistant",
        chatTitle: () => "Draft review",
        workspaceRoot: async () => workspaceRoot,
        access: async () => {},
        panelFiles: () => [{ workspaceId, path: OWNER_RELATIVE_PATH }],
        admitFiles: async (picks) => [...picks],
      },
    );
    expect(taken).toMatchObject({ ok: true });
    if (!taken.ok) {
      throw new Error("expected readonly snapshot");
    }
    expect(taken.taken.offered).toHaveLength(1);
    expect(taken.taken.offered[0]?.name).toBe(FILENAME);
    assertNoOwnerFolderLeak(taken.taken.offered, "readonly offered files");

    const snapshot = must(await readReadonlySnapshot(localId), "readonly snapshot");
    assertNoOwnerFolderLeak(snapshot.files, "readonly snapshot file entries");

    const pageHtml = renderReadonlyPage(snapshot, "tok-privacy-test", {
      live: false,
      access: "anyone",
      localId,
      now: T0,
    });
    expect(pageHtml).toContain(FILENAME);
    expect(pageHtml).toContain("Board agreement");
    assertNoOwnerFolderLeak(pageHtml, "readonly rendered HTML page");

    const fileIndex = snapshot.shared?.[0] ?? 0;
    const fileBytes = must(await readReadonlyFile(localId, fileIndex, snapshot.filesDir), "readonly file bytes");
    const previewHtml = renderReadonlyPreview(snapshot, fileIndex, "tok-privacy-test", fileBytes, {
      live: false,
      access: "anyone",
      localId,
      now: T0,
    });
    expect(previewHtml).toContain(FILENAME);
    assertNoOwnerFolderLeak(previewHtml, "readonly rendered preview HTML");
  });
});
