/**
 * One instance's side of a share, for the files-and-wake flow tests: a real
 * 1p.db, a real agent workspace with real files, a share with a roster and a
 * document, and doubles for exactly three seams: the transfer component (a
 * recorder that answers like the real one), the other instance (core's share
 * transport seam) and the session-input effects (`setShareFilesDepsForTests`).
 * Everything else is the production code.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { loadA2aInstanceIdentity } from "../../a2a/identity.js";
import { resetStorageAdmissionForTests } from "../../infra/storage-admission.js";
import type { SharedInstanceTransfer } from "../../instance-transfer-host/consumers.js";
import type { TransferOffer, TransferPurpose, TransferStatus } from "../../instance-transfer/index.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { setShareTransportForTests } from "../client.js";
import { resetShareFilesHooksForTests } from "../files-hooks.js";
import { recordJoinAskInTransaction } from "../operator-join.js";
import { memberTag, sendTag, shareTag } from "../paths.js";
import { ownerShareRow, rosterRow } from "../sharing.test-helpers.js";
import { insertShareDocumentInTransaction } from "../store-documents.js";
import type { ShareRecord } from "../store-rows.js";
import { getShareByLocalId, insertShare, runShareTransaction } from "../store.js";
import { reserveShareInjectionRow } from "./budget-store.js";
import { setShareFilesConsumer } from "./consumer-instance.js";
import { setShareFilesDepsForTests, type ShareFilesDeps } from "./deps.js";
import { createShareFilesConsumer } from "./transfer-consumer.js";
import { armShareJoinWakeRow } from "./wake-cards.js";

export const SHARE_AGENT = "share-files-agent";
export const JAILED_AGENT = "share-files-jailed";
export const MEMBER_ID = "22222222-2222-4222-8222-222222222222";
export const MEMBER_KEY = "member-key-0001";
export const T0 = 1_800_000_000_000;

export const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

type Recorded = {
  sets: Map<string, TransferStatus & { peerId: string; destination?: string }>;
  calls: string[];
  /** Called as an inbound set is accepted, where the real component starts its fetch. */
  onAccept?: (setId: string) => void;
};

/** A transfer component that records what the consumer asked and answers as the real one does. */
export function fakeTransferComponent(): { shared: SharedInstanceTransfer; recorded: Recorded } {
  const recorded: Recorded = { sets: new Map(), calls: [] };
  const statusOf = (setId: string) => recorded.sets.get(setId) ?? null;
  const component = {
    async offer(p: {
      toPeerId: string;
      purpose: TransferPurpose;
      files: Array<{ relativePath: string }>;
      ref?: string;
    }) {
      recorded.calls.push(`offer ${p.toPeerId}`);
      const setId = randomBytes(32).toString("hex");
      const offer: TransferOffer = {
        v: 1,
        setId,
        manifestUrl: `https://owner.example/__files__/xfer_${setId}/manifest`,
        manifestSha256: "d".repeat(64),
        fileCount: p.files.length,
        totalBytes: 1,
      };
      recorded.sets.set(setId, {
        setId,
        direction: "outbound",
        purpose: p.purpose,
        state: "offered",
        retryAt: null,
        filesDone: 0,
        filesFailed: 0,
        filesTotal: 1,
        bytesDone: 0,
        bytesTotal: 1,
        files: [],
        receipt: "none",
        offer,
        ...(p.ref ? { ref: p.ref } : {}),
        peerId: p.toPeerId,
      });
      return { ok: true as const, offer };
    },
    async accept(p: { fromPeerId: string; offer: TransferOffer; purpose: TransferPurpose; destination: string }) {
      recorded.calls.push(`accept ${p.fromPeerId}`);
      // As the real component does (`instance-transfer/component.ts`): a set it already holds is
      // accepted again only as the same set, from the same peer to the same destination.
      const held = recorded.sets.get(p.offer.setId);
      if (
        held &&
        (held.direction !== "inbound" || held.peerId !== p.fromPeerId || held.destination !== p.destination)
      ) {
        return { ok: false as const, reason: "invalid_offer" as const };
      }
      recorded.sets.set(p.offer.setId, {
        setId: p.offer.setId,
        direction: "inbound",
        purpose: p.purpose,
        state: "fetching",
        retryAt: null,
        filesDone: 0,
        filesFailed: 0,
        filesTotal: 1,
        bytesDone: 0,
        bytesTotal: p.offer.totalBytes,
        files: [],
        receipt: "none",
        peerId: p.fromPeerId,
        destination: p.destination,
      });
      recorded.onAccept?.(p.offer.setId);
      return { ok: true as const, setId: p.offer.setId };
    },
    status: (setId: string) => statusOf(setId),
    list(q: { direction?: string; active?: boolean; peerId?: string; purpose?: TransferPurpose } = {}) {
      return [...recorded.sets.values()].filter(
        (set) =>
          (!q.direction || set.direction === q.direction) &&
          (!q.peerId || set.peerId === q.peerId) &&
          (!q.purpose || (set.purpose.kind === q.purpose.kind && set.purpose.ref === q.purpose.ref)) &&
          (!q.active || set.state === "offered" || set.state === "fetching"),
      );
    },
    async cancel(setId: string) {
      recorded.calls.push(`cancel ${setId.slice(0, 8)}`);
      const set = recorded.sets.get(setId);
      if (set) {
        set.state = "cancelled";
      }
    },
    async revoke(q: { peerId: string } | { purpose: TransferPurpose }) {
      recorded.calls.push("peerId" in q ? `revoke ${q.peerId}` : `revoke purpose ${q.purpose.ref}`);
      for (const set of recorded.sets.values()) {
        const hit =
          "peerId" in q
            ? set.peerId === q.peerId
            : set.purpose.kind === q.purpose.kind && set.purpose.ref === q.purpose.ref;
        if (hit && set.direction === "outbound" && (set.state === "offered" || set.state === "fetching")) {
          set.state = "revoked";
        }
      }
    },
    async touch() {},
  };
  const shared = {
    component: component as unknown as SharedInstanceTransfer["component"],
    localPeerId: "self-peer",
    publicBaseUrl: () => "https://owner.example",
    allowLoopbackHttp: false,
  };
  return { shared, recorded };
}

export type WireCall = { url: string; body: Record<string, unknown> };

export type ShareFilesWorld = {
  env: A2aTestEnvironment;
  root: string;
  workspaceId: string;
  sessionKey: string;
  share: () => ShareRecord;
  recorded: Recorded;
  wire: WireCall[];
  /** What the other instance answers to the next posts; the default is `{ ok: true, verdict: "waiting" }`. */
  answer: { status: number; body: Record<string, unknown> };
  effects: {
    entries: Array<Record<string, unknown>>;
    turns: Array<Record<string, unknown>>;
    doors: Array<Record<string, unknown>>;
    bells: Array<Record<string, unknown>>;
    /** The bells taken down, by dedupe key and reason. */
    cancelled: Array<{ dedupeKey: string; reason: string }>;
  };
  runActive: { value: boolean };
  paused: { value: boolean };
  /** The chat runs on a coding harness. */
  harnessChat: { value: boolean };
  now: { value: number };
  writeFile: (relative: string, text: string) => void;
  dispose: () => void;
};

let caseNumber = 0;

/** A fresh world: an owner share of `docs/agreement.md` in this chat, with one member. */
export async function setupShareFilesWorld(
  options: {
    role?: "owner" | "member";
    documentPath?: string;
    memberCount?: number;
    /** On a member's row, the owner's real keys, for a test that signs the owner's rosters. */
    ownerKeys?: { keyId: string; publicKey: string };
  } = {},
): Promise<ShareFilesWorld> {
  caseNumber += 1;
  const env = createA2aTestEnvironment("share-files-");
  const identity = loadA2aInstanceIdentity();
  if (!identity.ok) {
    throw new Error("no instance identity");
  }
  env.writeAgentsConfig([
    { id: "main", default: true },
    { id: SHARE_AGENT },
    { id: JAILED_AGENT, sandbox: { mode: "all" } },
  ]);
  const root = path.join(env.directory, "workspaces", SHARE_AGENT);
  const workspace = await workspaceCreate({
    name: "share agent workspace",
    localPath: root,
    agentId: SHARE_AGENT,
    projectLinkMode: "owner-managed",
  });
  const sessionKey = `agent:${SHARE_AGENT}:dashboard:share-chat-${caseNumber}`;
  const documentPath = options.documentPath ?? "docs/agreement.md";
  const writeFile = (relative: string, text: string) => {
    const absolute = path.join(root, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text);
  };
  writeFile(documentPath, "clause one\n");
  const role = options.role ?? "owner";
  const selfId = "00000000-0000-4000-8000-00000000000a";
  const remoteOwner = role === "member" ? options.ownerKeys : undefined;
  const ownerKeyId = role === "owner" ? identity.identity.keyId : (remoteOwner?.keyId ?? "remote-owner-key");
  const row = ownerShareRow({
    role,
    state: "active",
    localSessionKey: sessionKey,
    agentId: SHARE_AGENT,
    selfParticipantId: selfId,
    ownerParticipantId: role === "owner" ? selfId : MEMBER_ID,
    ownerKeyId,
    ...(remoteOwner ? { ownerPublicKey: remoteOwner.publicKey } : {}),
  });
  const members = [
    rosterRow({ participantId: selfId, keyId: identity.identity.keyId, isSelf: true, isOwner: role === "owner" }),
    rosterRow({
      participantId: MEMBER_ID,
      keyId: remoteOwner?.keyId ?? MEMBER_KEY,
      ...(remoteOwner ? { publicKey: remoteOwner.publicKey } : {}),
      address: "https://member.example",
      isOwner: role === "member",
      profile: { displayName: "Jake", installation: "Legal" },
      agent: { name: "Counsel" },
    }),
  ];
  for (let index = 1; index < (options.memberCount ?? 1); index += 1) {
    members.push(rosterRow({ participantId: randomUUID(), keyId: `member-key-${index}` }));
  }
  await insertShare(row, members);
  await runShareTransaction((database) =>
    insertShareDocumentInTransaction(
      database,
      row.localId,
      {
        filename: path.posix.basename(documentPath),
        state: "on",
        workspaceId: workspace.id,
        path: documentPath,
        addedByParticipantId: role === "owner" ? selfId : MEMBER_ID,
      },
      T0,
    ),
  );
  const { shared, recorded } = fakeTransferComponent();
  setShareFilesConsumer(createShareFilesConsumer({ shared: () => shared, tickMs: 3_600_000 }));
  const wire: WireCall[] = [];
  const world: ShareFilesWorld = {
    env,
    root,
    workspaceId: workspace.id,
    sessionKey,
    share: () => getShareByLocalId(row.localId) as ShareRecord,
    recorded,
    wire,
    answer: { status: 200, body: { v: 1, ok: true, verdict: "waiting" } },
    effects: { entries: [], turns: [], doors: [], bells: [], cancelled: [] },
    runActive: { value: false },
    paused: { value: false },
    harnessChat: { value: false },
    now: { value: T0 },
    writeFile,
    dispose: () => {
      setShareTransportForTests(undefined);
      setShareFilesDepsForTests(null);
      setShareFilesConsumer(null);
      resetShareFilesHooksForTests();
      resetStorageAdmissionForTests();
      env.dispose();
    },
  };
  setShareTransportForTests(async ({ url, body }) => {
    wire.push({ url, body: body as Record<string, unknown> });
    return new Response(JSON.stringify(world.answer.body), {
      status: world.answer.status,
      headers: { "content-type": "application/json" },
    });
  });
  const deps: Partial<ShareFilesDeps> = {
    deliverPassive: async (params, mayInject, stamp) => {
      world.effects.entries.push(params as unknown as Record<string, unknown>);
      const joined = world.runActive.value && (await mayInject());
      stamp?.onSettled?.(joined ? "read" : "written");
      return joined ? "steered" : "appended";
    },
    deliverSystemTurn: async (params) => {
      world.effects.turns.push(params as unknown as Record<string, unknown>);
      return { status: "queued", deliveryId: "d" } as never;
    },
    deliverShareDoor: async (params) => {
      world.effects.doors.push(params as unknown as Record<string, unknown>);
      return { status: "queued", deliveryId: "d" } as never;
    },
    ask: (async (params: Record<string, unknown>) => {
      world.effects.bells.push(params);
      return { ok: true } as never;
    }) as never,
    cancelBell: (async (params: { dedupeKey: string; reason: string }) => {
      world.effects.cancelled.push({ dedupeKey: params.dedupeKey, reason: params.reason });
      return { ok: true } as never;
    }) as never,
    emitChanged: () => {},
    isRunActive: () => world.runActive.value,
    joinsRunningTurn: () => world.runActive.value,
    reserveJoin: (sessionKey, senderKey) => reserveShareInjectionRow({ sessionKey, senderKey, now: world.now.value }),
    isChatPaused: () => world.paused.value,
    isHarnessChat: () => world.harnessChat.value,
    now: () => world.now.value,
  };
  setShareFilesDepsForTests(deps);
  return world;
}

/** The world's share as one the operator joined, whose first files start a turn. */
export async function armOperatorJoinWake(world: ShareFilesWorld): Promise<void> {
  const { localId } = world.share();
  await runShareTransaction((database) => recordJoinAskInTransaction(database, localId, true, T0));
  await armShareJoinWakeRow(world.sessionKey, localId, T0);
}

/** A member's announcement of a send, as its instance would sign and post it. */
export function memberAnnouncement(
  world: ShareFilesWorld,
  overrides: Record<string, unknown> & { content?: string } = {},
): { body: Record<string, unknown>; setId: string; content: string } {
  const { content = "clause one\nclause two\n", ...rest } = overrides;
  const setId = randomBytes(32).toString("hex");
  const size = Buffer.byteLength(content);
  return {
    setId,
    content,
    body: {
      v: 1,
      kind: "send",
      rosterNumber: world.share().rosterNumber,
      sendId: randomUUID(),
      filename: "agreement.md",
      newDocument: false,
      sha256: sha256(content),
      builtOnSha256: sha256("clause one\n"),
      size,
      note: "from Jake",
      details: { kind: "unmeasured", why: "no_base_bytes" },
      reason: "send",
      offer: {
        v: 1,
        setId,
        manifestUrl: `https://member.example/__files__/xfer_${setId}/manifest`,
        manifestSha256: "d".repeat(64),
        fileCount: 1,
        totalBytes: size,
      },
      chain: { id: "chain-1", hop: 0 },
      sentAt: T0,
      ...rest,
    },
  };
}

/** The component finishing an accepted set: the file lands where the destination says, then `arrived`. */
export function landAcceptedSet(world: ShareFilesWorld, setId: string, content: string): string {
  const set = world.recorded.sets.get(setId);
  if (!set?.destination) {
    throw new Error("no accepted set");
  }
  const destination = JSON.parse(set.destination.slice("share-files:".length)) as {
    filename: string;
    participantId: string;
    sendId: string;
  };
  const share = world.share();
  const folder = path.posix.join(
    "shared",
    shareTagFor(share),
    "incoming",
    memberTag(share.ownerKeyId, share.shareId, destination.participantId),
    sendTag(share.ownerKeyId, share.shareId, destination.participantId, destination.sendId),
  );
  const relative = `${folder}/${destination.filename}`;
  world.writeFile(relative, content);
  set.state = "arrived";
  set.files = [
    {
      index: 0,
      state: "arrived",
      bytesDone: Buffer.byteLength(content),
      publishedRef: JSON.stringify({ workspaceId: world.workspaceId, path: relative }),
    },
  ];
  return relative;
}

function shareTagFor(share: ShareRecord): string {
  return shareTag(share.ownerKeyId, share.shareId);
}
