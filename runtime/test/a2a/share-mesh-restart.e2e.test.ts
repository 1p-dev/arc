/**
 * A share's set survives either instance dying in the middle of it, and is
 * served from the send's snapshot, never the live copy (private-repo/1p/shared-
 * documents/lanes/e2e.md, "The restart proof"; D2, D15).
 *
 * Two instances: `keep-owner` owns the share and `keep-member` joins it, the
 * member behind a recording proxy. The member sends its copy to the owner, so
 * the OWNER fetches every file request through the member's proxy (the owner
 * is never behind one: README.md, "a proxy in front of a pairing owner"). A
 * share document is capped at 64 MiB (D16), too small to catch a set in its
 * middle by size, so the proxy HOLDS the set's file requests: the manifest has
 * crossed, a file request is parked, and the set is provably mid-fetch when
 * the kill is taken.
 *
 *  1. THE RECEIVER DIES. The owner is SIGKILLed with a file request held. Its
 *     database is read while it is DEAD and the precondition is asserted
 *     there: the set has not arrived, nothing has landed. The member edits its
 *     copy straight after sending, and its snapshot still holds the announced
 *     bytes. Then the owner boots again and the set lands once, with the
 *     announced hash, silently, and the snapshot goes.
 *  2. THE SENDER DIES. The member is SIGKILLed with a request held; the
 *     precondition is read from the LIVING owner and the member's DEAD
 *     database. The member boots again, the owner's own timer finishes the
 *     set, and the member offered it once.
 *
 * Every step writes a `[share-restart]` timeline line. CI only (D21, Q26).
 * THE COST. Two full boots, a formed share, two restarts.
 */

import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SHARES_RPC_METHODS } from "../../src/sharing/types.js";
import { type Workspace, agentWorkspace, readStoppedInstanceRows, sha256, until } from "./file-transfer-steps.js";
import { waitForResponsiveInstance } from "./harness-provider.js";
import { killGateway, newestBootSummary, recordRunLine } from "./instance-process.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";
import { stopPersonClient } from "./person-client.js";
import type { RecordedRequest, RecordingProxyHold } from "./recording-proxy.js";
import {
  type FormedShare,
  type MeshMember,
  type ShareMesh,
  capturesOf,
  chatRows,
  chatShares,
  entriesOfType,
  expectedIncoming,
  fileShaAt,
  formShare,
  outboxSnapshotPath,
  sendRows,
  sendRowsOfStopped,
  shareLogTail,
  shareSets,
  shareSetsOfStopped,
  shareViewOn,
  startShareMesh,
  transferFilesOfStopped,
  workspaceFileSha,
  writeAsPerson,
} from "./share-mesh.js";

const SUITE_TIMEOUT_MS = 35 * 60 * 1000;
const CASE_TIMEOUT_MS = 15 * 60 * 1000;
const WIRE_MS = 4 * 60 * 1000;
/** The receiver's share consumer touches its sets about once a minute (D2); ten covers several ticks and a slow boot. */
const RESUME_MS = 10 * 60 * 1000;

const OWNER = "keep-owner";
const MEMBER = "keep-member";
const FILENAME = "handbook.md";
const RUN = randomUUID().slice(0, 8);
/** A file request of any share set: `/__files__/xfer_<set>/f/<index>`. */
const FILE_REQUEST = /^\/__files__\/xfer_([a-f0-9]{64})\/f\/(\d+)$/;

/** About 2 MiB of text, under the 4 MiB diff bound so a send's details are measured. */
function documentOf(label: string): string {
  const line = `${label}: ${"the parties agree to keep this handbook current ".repeat(3)}`;
  const lines: string[] = [`# Handbook ${label}`];
  for (let index = 0; index < 13_000; index += 1) {
    lines.push(`${index} ${line}`);
  }
  return `${lines.join("\n")}\n`;
}

let mesh: ShareMesh;
let owner: MeshMember;
let member: MeshMember;
let formed: FormedShare;
let memberWorkspace: Workspace;
let ownerWorkspace: Workspace;
let copyPath: string;
let hold: RecordingProxyHold | undefined;
let anyCaseFailed = false;

function timeline(line: string): void {
  recordRunLine(`[share-restart] ${line}`);
}

function fileRequests(sinceMs: number, setId?: string): RecordedRequest[] {
  return (member.proxy?.requests ?? []).filter((request) => {
    const match = FILE_REQUEST.exec(request.path);
    return request.method === "GET" && match !== null && request.atMs > sinceMs && (!setId || match[1] === setId);
  });
}

function holdFileRequests(): RecordingProxyHold {
  const proxy = member.proxy;
  if (!proxy) {
    throw new Error("the member has no proxy");
  }
  hold = proxy.hold((request) => request.method === "GET" && FILE_REQUEST.test(request.path));
  return hold;
}

/** The member's person edits its copy and sends it to the owner (Send changes, D19). */
async function memberSends(label: string): Promise<{ sendId: string; sha256: string }> {
  const text = documentOf(label);
  await writeAsPerson(member, memberWorkspace, copyPath, text);
  const answer = await member.instance.rpc<{
    ok?: boolean;
    code?: string;
    send?: { sendId?: string; sha256?: string };
  }>(SHARES_RPC_METHODS.send, {
    sessionKey: formed.chat[MEMBER],
    shareId: formed.shareId,
    filename: FILENAME,
    note: `send ${label}`,
    to: "all",
  });
  if (answer.ok !== true || !answer.send?.sendId || !answer.send.sha256) {
    throw new Error(`the member's send "${label}" was refused: ${answer.code ?? JSON.stringify(answer)}`);
  }
  expect.soft(answer.send.sha256).toBe(sha256(Buffer.from(text)));
  return { sendId: answer.send.sendId, sha256: answer.send.sha256 };
}

/** The owner's received row for a send, and its inbound set, once the set exists. */
function ownerInbound(sendId: string) {
  const row = sendRows(owner.instance, formed.shareId).find(
    (send) => send.send_id === sendId && send.direction === "received",
  );
  const set = row?.set_id ? shareSets(owner.instance).find((entry) => entry.set_id === row.set_id) : undefined;
  return row && set ? { row, set } : undefined;
}

/** The owner's end state for a send that must have landed exactly once, silently, from its snapshot. */
async function expectLandedOnce(label: string, sent: { sendId: string; sha256: string }, setId: string): Promise<void> {
  const rows = sendRows(owner.instance, formed.shareId).filter((send) => send.send_id === sent.sendId);
  expect.soft(rows, `${label}: one received row`).toHaveLength(1);
  const incoming = expectedIncoming(formed, formed.participant[MEMBER] ?? "", sent.sendId);
  expect.soft(rows[0]?.incoming_path).toBe(incoming);
  expect
    .soft(workspaceFileSha(ownerWorkspace, incoming), `${label}: the announced bytes, never the later edit`)
    .toBe(sent.sha256);
  const entries = entriesOfType(await chatRows(owner, formed.ownerChat), "share-announcement").filter(
    (entry) => entry.data.sendId === sent.sendId,
  );
  expect
    .soft(
      entries.map((entry) => entry.data.event),
      `${label}: one arrival, no failure`,
    )
    .toEqual(["arrived"]);
  await until({
    what: `${label}: the owner confirmed the receipt and the member's set reads arrived`,
    deadlineMs: WIRE_MS,
    read: () =>
      shareSets(owner.instance).find((set) => set.set_id === setId)?.receipt_state === "confirmed" &&
      shareSets(member.instance).find((set) => set.ref === sent.sendId)?.state === "arrived",
  });
  await until({
    what: `${label}: the member's outbox let go of the snapshot once its set arrived (D15)`,
    deadlineMs: WIRE_MS,
    read: () =>
      fileShaAt(outboxSnapshotPath(member.instance, formed, formed.participant[MEMBER] ?? "", sent.sendId)) === null,
  });
}

beforeAll(async () => {
  mesh = await startShareMesh({ names: [OWNER, MEMBER], suiteTimeoutMs: SUITE_TIMEOUT_MS, behindProxy: [MEMBER] });
  owner = mesh.member(OWNER);
  member = mesh.member(MEMBER);
  formed = await formShare(mesh, {
    owner: OWNER,
    joiners: [MEMBER],
    folder: `keep-${RUN}`,
    filename: FILENAME,
    text: documentOf("v1"),
  });
  ownerWorkspace = formed.ownerWorkspace;
  memberWorkspace = await agentWorkspace(member.instance, PROVISIONED_AGENT_ID);
  const local = (await shareViewOn(member, formed.shareId))?.documents.find((doc) => doc.filename === FILENAME)?.local;
  if (!local) {
    throw new Error("share restart setup: the member holds no copy location");
  }
  copyPath = local.path;
  await writeAsPerson(member, memberWorkspace, copyPath, documentOf("v1"));
  timeline(`formed ${formed.shareId}; the member answers at ${member.publicUrl}`);
}, SUITE_TIMEOUT_MS);

afterEach((ctx) => {
  hold?.release();
  hold = undefined;
  if (ctx.task.result?.state === "fail") {
    anyCaseFailed = true;
    for (const one of mesh?.members ?? []) {
      timeline(`--- ${one.name} after a failed case ---\n${shareLogTail(one.instance, 30)}`);
    }
  }
});

afterAll(async () => {
  await mesh?.stop({ keepHome: anyCaseFailed });
}, SUITE_TIMEOUT_MS);

describe("a share's set survives an instance dying in the middle of it", () => {
  it(
    "a set survives the receiver being killed in the middle: it resumes on boot, lands once, and is served from the outbox snapshot",
    async () => {
      const label = "receiver-killed";
      const held = holdFileRequests();
      const sent = await memberSends("s1");
      // An edit straight after the send: the set must still carry what was announced (D15, L4).
      await writeAsPerson(member, memberWorkspace, copyPath, documentOf("s1-later"));
      const inbound = await until({
        what: `${label}: the owner is mid-fetch, its file request held at the member's proxy`,
        deadlineMs: WIRE_MS,
        read: () => {
          const found = ownerInbound(sent.sendId);
          return found && found.set.state !== "arrived" && held.held() >= 1 ? found : undefined;
        },
      });
      const setId = inbound.set.set_id;
      const snapshot = outboxSnapshotPath(member.instance, formed, formed.participant[MEMBER] ?? "", sent.sendId);
      expect.soft(fileShaAt(snapshot), `${label}: the member's snapshot is the announced bytes`).toBe(sent.sha256);

      await stopPersonClient(owner.instance);
      timeline(`${label}: SIGKILL the owner (pid ${String(owner.instance.child.pid)}), set ${setId} held`);
      await killGateway(owner.instance.child);
      timeline(`${label}: the owner is dead`);

      // THE PRECONDITION, read from the DEAD database: not arrived, nothing done, nothing landed.
      const deadSet = readStoppedInstanceRows<{ state: string }>(
        owner.instance,
        "SELECT state FROM instance_transfer_sets WHERE set_id = ?",
        setId,
      )[0];
      expect.soft(deadSet?.state, `${label}: the dead owner's set`).not.toBe("arrived");
      expect.soft(transferFilesOfStopped(owner.instance, setId).every((file) => file.bytes_done === 0)).toBe(true);
      const deadRow = readStoppedInstanceRows<{ state: string }>(
        owner.instance,
        "SELECT state FROM share_sends WHERE share_local_id = ? AND send_id = ?",
        formed.shareId,
        sent.sendId,
      )[0];
      expect.soft([undefined, "announced", "fetching"]).toContain(deadRow?.state);
      expect
        .soft(workspaceFileSha(ownerWorkspace, expectedIncoming(formed, formed.participant[MEMBER] ?? "", sent.sendId)))
        .toBeNull();
      expect
        .soft(fileShaAt(snapshot), `${label}: the living member still holds the announced snapshot`)
        .toBe(sent.sha256);

      const bootedAt = Date.now();
      held.release();
      hold = undefined;
      timeline(`${label}: booting the owner again on the same home`);
      await owner.instance.restart();
      await waitForResponsiveInstance(owner.instance);
      timeline(`${label}: the owner is ready again`);

      await until({
        what: `${label}: the set arrived on the owner after its restart`,
        deadlineMs: RESUME_MS,
        read: () => ownerInbound(sent.sendId)?.row.state === "arrived",
      });
      await expectLandedOnce(label, sent, setId);
      expect.soft(fileRequests(bootedAt, setId).some((request) => request.path.endsWith("/f/0"))).toBe(true);
      expect.soft(await capturesOf(owner, formed.ownerChat), `${label}: nothing ran on the owner`).toEqual([]);
      const card = (await chatShares(owner, formed.ownerChat)).wake?.cards.find(
        (entry) => entry.senderInstanceKey === formed.senderKey[MEMBER],
      );
      expect.soft(card?.sends).toEqual([expect.objectContaining({ filename: FILENAME, count: 1 })]);
      timeline(`${label}: the owner's boot after the kill:\n${newestBootSummary(owner.instance) || "(none written)"}`);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "a set survives the sender being killed in the middle: the receiver finishes once the sender is back, and the sender offers it once",
    async () => {
      const label = "sender-killed";
      const held = holdFileRequests();
      const sent = await memberSends("s2");
      await writeAsPerson(member, memberWorkspace, copyPath, documentOf("s2-later"));
      const inbound = await until({
        what: `${label}: the owner is mid-fetch, its file request held at the member's proxy`,
        deadlineMs: WIRE_MS,
        read: () => {
          const found = ownerInbound(sent.sendId);
          return found && found.set.state !== "arrived" && held.held() >= 1 ? found : undefined;
        },
      });
      const setId = inbound.set.set_id;
      const snapshot = outboxSnapshotPath(member.instance, formed, formed.participant[MEMBER] ?? "", sent.sendId);

      await stopPersonClient(member.instance);
      timeline(`${label}: SIGKILL the member (pid ${String(member.instance.child.pid)}), set ${setId} held`);
      await killGateway(member.instance.child);
      timeline(`${label}: the member is dead`);

      // THE PRECONDITION: the LIVING owner has not got it; the DEAD member made one send and one set.
      const living = ownerInbound(sent.sendId);
      expect.soft(living?.set.state, `${label}: the owner's set`).not.toBe("arrived");
      const memberLocalId = formed.localId[MEMBER] ?? "";
      expect
        .soft(sendRowsOfStopped(member.instance, memberLocalId).filter((send) => send.send_id === sent.sendId))
        .toHaveLength(1);
      expect.soft(shareSetsOfStopped(member.instance).filter((set) => set.ref === sent.sendId)).toHaveLength(1);
      expect.soft(fileShaAt(snapshot), `${label}: the dead member's snapshot is on its disk`).toBe(sent.sha256);

      // The held requests meet a dead upstream; the member comes back.
      held.release();
      hold = undefined;
      timeline(`${label}: booting the member again on the same home`);
      await member.instance.restart();
      await waitForResponsiveInstance(member.instance);
      timeline(`${label}: the member is ready again`);

      await until({
        what: `${label}: the owner's own timer finished the set once the member was back`,
        deadlineMs: RESUME_MS,
        read: () => ownerInbound(sent.sendId)?.row.state === "arrived",
      });
      await expectLandedOnce(label, sent, setId);
      // Offered once: one sent row and one outbound set after the member's boot (L3).
      expect
        .soft(sendRows(member.instance, memberLocalId).filter((send) => send.send_id === sent.sendId))
        .toHaveLength(1);
      expect.soft(shareSets(member.instance).filter((set) => set.ref === sent.sendId)).toHaveLength(1);
      timeline(
        `${label}: the member's boot after the kill:\n${newestBootSummary(member.instance) || "(none written)"}`,
      );
    },
    CASE_TIMEOUT_MS,
  );
});
