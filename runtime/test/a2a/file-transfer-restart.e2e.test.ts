/**
 * A set of files survives either instance dying in the middle of it, between
 * two real instances, and finished files are not fetched again.
 *
 * Author: lane `{dfr-files}`, rebuilding `{xferw6}`'s step 3. The two cases
 * this replaces froze the other side with a signal nobody verified took
 * effect, and a graceful shutdown then finished the download in the old
 * process, so they could not prove their own name. Here NOTHING IS FROZEN:
 *
 *  1. THE RECEIVER DIES. A person sends a folder (three small files and one
 *     large one) to the hosted agent. The moment the host's own rows say the
 *     small files have arrived and the large file's partial is on disk and
 *     growing, the HOST is killed with SIGKILL: no shutdown hook, nothing
 *     flushed. Its database is then read while it is DEAD, and the
 *     PRECONDITION is asserted there: the set is not finished and its bytes
 *     are short of the total. A precondition that does not hold fails the
 *     case by name; it never passes vacuously. Then the host boots again on
 *     the same home, says `recovered` exactly once, and the set completes on
 *     both sides with truthful entries in both chats.
 *  2. THE SENDER DIES. The same shape with the importer killed instead,
 *     the precondition read from the LIVING receiver. The receiver's own
 *     timer tries again once the sender is back; nothing says `failed`, and
 *     nothing says `recovered`, because neither chat was told a failure and
 *     the receiving process never stopped.
 *
 * FINISHED FILES ARE NOT FETCHED AGAIN, COUNTED ON THE WIRE. The importer sits
 * behind a recording proxy (`requesterBehindProxy`): it is told the proxy is
 * its public address, so the origin the host pairs with, signs for and fetches
 * from is the proxy's, and every file request the host makes crosses it. After
 * the kill, a file whose row had arrived gets NO request at all, and the large
 * file's first request asks for a range that starts where its partial ended.
 *
 * Every step writes a timestamped line (`[restart-journey ...]`), the kill and
 * the boot included, so a red run can be dated against the product's own log
 * lines rather than guessed at.
 *
 * THE COST. Two full boots, a pairing, two restarts and about a gigabyte on
 * disk per case.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { a2aTransferSetTag } from "../../src/a2a/files/transfer-destination.js";
import { resolveManagedPlayerOneTmpDir } from "../../src/infra/managed-temp.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";
import { appendAttachmentManifestToText } from "../../src/sessions/chat-attachment-manifest-codec.js";
import type { PlayerOneInstance } from "./player-one-instance.js";
import {
  Settled,
  TEST_MODE_ENV,
  type Attached,
  type Workspace,
  agentWorkspace,
  defaultAgentId,
  playerOneDb,
  entriesFor,
  history,
  personRpcWhenConnected,
  readRows,
  sha256OfFile,
  until,
  upload,
  writeLarge,
} from "./file-transfer-steps.js";
import { putHarnessScenario } from "./harness-provider.js";
import { killGateway, newestBootSummary, recordRunLine } from "./instance-process.js";
import { startPairedConversation, type PairedConversation } from "./paired-conversation.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";
import { stopPersonClient } from "./person-client.js";
import type { RecordedRequest } from "./recording-proxy.js";

const SUITE_TIMEOUT_MS = 50 * 60 * 1000;
const CASE_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * The large file. Big enough that its partial is seen on disk seconds before
 * it can finish (the component's 1 MiB pieces are verified on both sides and
 * cross a proxy in the test process), small enough that a case's peak on disk
 * (source, partial and published copy) stays near two gigabytes, and under the
 * component's per-file ceiling.
 */
const LARGE_BYTES = 768 * 1024 * 1024;
/** How far the large file's partial must have got before the kill: the fetch is under way, not about to start. */
const KILL_AFTER_BYTES = 16 * 1024 * 1024;
const LARGE_NAME = "handbook.bin";
const SMALL_NAMES = ["intro.md", "policies/leave.md", "policies/travel.md"];

type SetOnDisk = { set_id: string; state: string; receipt_state: string; total_bytes: number; file_count: number };
type FileOnDisk = { file_index: number; relative_path: string; state: string; bytes_done: number; length: number };

function timeline(line: string): void {
  recordRunLine(`[restart-journey] ${line}`);
}

function setsOn(instance: PlayerOneInstance, direction: "inbound" | "outbound"): SetOnDisk[] {
  return readRows<SetOnDisk>(
    playerOneDb(instance),
    "SELECT set_id, state, receipt_state, total_bytes, file_count FROM instance_transfer_sets WHERE direction = ? ORDER BY rowid",
    direction,
  );
}

const FILES_SQL =
  "SELECT file_index, relative_path, state, bytes_done, length FROM instance_transfer_files WHERE set_id = ? ORDER BY file_index";

/**
 * A DEAD instance's database, read with an ordinary connection: nobody is
 * writing it, and a read-only connection cannot recover the write-ahead log a
 * SIGKILL leaves behind. Reading changes nothing a boot would see.
 */
function readDead<T>(instance: PlayerOneInstance, sql: string, ...params: unknown[]): T[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(playerOneDb(instance));
  try {
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

/**
 * The large file's partial, where the receiving instance stages it: its
 * managed temp root, which the runtime resolves to the same place for every
 * process of this user (`/tmp/player-one/managed`), or its own temp directory when
 * that is not usable. The name ends in `-<setId>-<index>.part`.
 */
function partialSize(receiver: PlayerOneInstance, setId: string, index: number): number {
  const suffix = `-${setId}-${index}.part`;
  const roots = [path.join(receiver.homeDir, "tmp")];
  try {
    roots.unshift(resolveManagedPlayerOneTmpDir());
  } catch {
    // This process may not be able to use the shared root; the instance's own temp dir is still searched.
  }
  const stack = roots.map((root) => ({ dir: root, depth: 0 }));
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(suffix)) {
        return fs.statSync(full).size;
      }
      if (entry.isDirectory() && depth < 3) {
        stack.push({ dir: full, depth: depth + 1 });
      }
    }
  }
  return 0;
}

/** File GETs for one set's entry that crossed the proxy after `sinceMs`, oldest first. */
function fileGets(requests: readonly RecordedRequest[], setId: string, index: number, sinceMs: number) {
  const route = `/__files__/xfer_${setId}/f/${index}`;
  return requests.filter(
    (request) => request.method === "GET" && request.atMs > sinceMs && request.path.split("?")[0] === route,
  );
}

function rangeStart(request: RecordedRequest): number | null {
  const range = request.headers.range;
  const match = typeof range === "string" ? /^bytes=(\d+)-/.exec(range) : null;
  return match ? Number(match[1]) : null;
}

describe("a set of files survives an instance dying in the middle of it", () => {
  let paired: PairedConversation;
  /** Where the browser uploads a remote chat's attachments: the importer's DEFAULT agent's workspace. */
  let requesterWorkspace: Workspace;
  /** The published agent's own workspace on the host: where its inbox is. */
  let ownerWorkspace: Workspace;
  let anyCaseFailed = false;

  beforeAll(async () => {
    paired = await startPairedConversation({
      timeoutMs: SUITE_TIMEOUT_MS,
      ownerEnv: TEST_MODE_ENV,
      requesterEnv: TEST_MODE_ENV,
      requesterBehindProxy: true,
    });
    requesterWorkspace = await agentWorkspace(paired.requester, await defaultAgentId(paired.requester));
    ownerWorkspace = await agentWorkspace(paired.owner, PROVISIONED_AGENT_ID);
    timeline(`paired; the importer's public address is the proxy ${paired.requesterProxy.url}`);
  }, SUITE_TIMEOUT_MS);

  afterEach((ctx) => {
    if (ctx.task.result?.state === "fail") {
      anyCaseFailed = true;
    }
  });

  afterAll(async () => {
    await paired?.stop({ keepHome: anyCaseFailed });
  }, 300_000);

  type SentSet = {
    setId: string;
    tag: string;
    files: Array<Attached & { relativePath: string }>;
    totalBytes: number;
    largeIndex: number;
    smallIndexes: number[];
  };

  /**
   * The person sends a folder of three small files and one large one, exactly as
   * the browser composes it, and the HOST's own rows name the set it took.
   */
  async function sendAFolder(label: string): Promise<SentSet> {
    const nonce = randomUUID().slice(0, 8);
    const folder = `attachments/${label}-${nonce}`;
    const files: Array<Attached & { relativePath: string }> = [];
    for (const name of SMALL_NAMES) {
      const uploaded = await upload(
        paired.requester,
        requesterWorkspace,
        `${folder}/${name}`,
        Buffer.from(`# ${name} ${nonce}\n`),
        "text/markdown",
      );
      files.push({ ...uploaded, relativePath: name });
    }
    files.push({ ...writeLarge(requesterWorkspace, `${folder}/${LARGE_NAME}`, LARGE_BYTES), relativePath: LARGE_NAME });
    const totalBytes = files.reduce((sum, file) => sum + file.ref.size, 0);

    const known = new Set(setsOn(paired.owner, "inbound").map((set) => set.set_id));
    // The message's turn, the arrival's wake, and spares for a turn split by a restart.
    await putHarnessScenario({
      origin: paired.ownerHarness.origin,
      key: paired.hostedChatKey,
      steps: [`reading ${nonce}`, `woke ${nonce}`, `still here ${nonce}`, `again ${nonce}`].map((text) => ({
        type: "text" as const,
        text,
      })),
    });
    const ack = await personRpcWhenConnected<{ status?: string }>(paired.requester, "chat.send", {
      sessionKey: paired.directChatKey,
      message: appendAttachmentManifestToText(
        `please read these ${nonce}`,
        files.map((file) => file.ref),
      ),
      idempotencyKey: `${label}-${nonce}`,
    });
    expect(ack.status, `the importer would not take the message: ${JSON.stringify(ack)}`).toBe("started");
    timeline(`${label}: sent ${files.length} files, ${totalBytes} bytes`);

    const set = await until({
      what: `${label}: the host took the set`,
      deadlineMs: 4 * 60 * 1000,
      pollMs: 250,
      read: () =>
        setsOn(paired.owner, "inbound").find((row) => !known.has(row.set_id) && row.file_count === files.length),
    });
    const rows = await until({
      what: `${label}: the host has the set's manifest`,
      deadlineMs: 2 * 60 * 1000,
      pollMs: 100,
      read: () => {
        const found = readRows<FileOnDisk>(playerOneDb(paired.owner), FILES_SQL, set.set_id);
        return found.length === files.length ? found : undefined;
      },
    });
    const largeIndex = rows.find((row) => row.relative_path === LARGE_NAME)?.file_index;
    if (largeIndex === undefined) {
      throw new Error(`${label}: the host's manifest names no ${LARGE_NAME}: ${JSON.stringify(rows)}`);
    }
    timeline(`${label}: the host took set ${a2aTransferSetTag(set.set_id)} (${set.set_id})`);
    return {
      setId: set.set_id,
      tag: a2aTransferSetTag(set.set_id),
      files,
      totalBytes,
      largeIndex,
      smallIndexes: rows.filter((row) => row.file_index !== largeIndex).map((row) => row.file_index),
    };
  }

  /**
   * THE MIDDLE, read off the RECEIVER's own record while it runs: both chats
   * have been told the set was offered, every small file has arrived, and the
   * large file is pending with its partial on disk and past `KILL_AFTER_BYTES`.
   * The chats first, because a kill inside the short hold that puts a set's
   * first line beneath its message would take that line with it, and that is
   * not what this file is about. Then polled fast, because the kill must
   * follow it.
   */
  async function waitForTheMiddle(label: string, sent: SentSet): Promise<number> {
    await until({
      what: `${label}: both chats were told the set was offered`,
      deadlineMs: 60_000,
      pollMs: 200,
      read: async () =>
        entriesFor(await history(paired.owner, paired.hostedChatKey), sent.tag).some(
          (entry) => entry.notice.state === "offered",
        ) &&
        entriesFor(await history(paired.requester, paired.directChatKey), sent.tag).some(
          (entry) => entry.notice.state === "offered",
        ),
    });
    timeline(`${label}: both chats say offered`);
    return await until({
      what: `${label}: the set reached its middle on the host (small files arrived, large file partly on disk)`,
      deadlineMs: 5 * 60 * 1000,
      pollMs: 100,
      read: () => {
        const rows = readRows<FileOnDisk>(playerOneDb(paired.owner), FILES_SQL, sent.setId);
        const small = rows.filter((row) => sent.smallIndexes.includes(row.file_index));
        const large = rows.find((row) => row.file_index === sent.largeIndex);
        if (large?.state === "arrived") {
          throw new Settled(`${label}: precondition: the large file had finished before the kill could be taken`);
        }
        if (small.length !== sent.smallIndexes.length || small.some((row) => row.state !== "arrived")) {
          return undefined;
        }
        const partial = partialSize(paired.owner, sent.setId, sent.largeIndex);
        return partial >= KILL_AFTER_BYTES ? partial : undefined;
      },
    });
  }

  /** The precondition, asserted where the case says: a set not finished, its bytes short of the total. */
  function assertTheMiddle(label: string, sent: SentSet, rows: { set: SetOnDisk[]; files: FileOnDisk[] }): void {
    const set = rows.set.find((row) => row.set_id === sent.setId);
    if (!set) {
      throw new Error(`${label}: precondition: the host has no row for the set`);
    }
    if (set.state !== "offered" && set.state !== "fetching") {
      throw new Error(`${label}: precondition: the set had finished before the kill (state ${set.state})`);
    }
    const large = rows.files.find((row) => row.file_index === sent.largeIndex);
    if (!large || large.state !== "pending") {
      throw new Error(`${label}: precondition: the large file had finished before the kill (${JSON.stringify(large)})`);
    }
    const bytesDone = rows.files.reduce((sum, row) => sum + row.bytes_done, 0);
    if (bytesDone >= set.total_bytes) {
      throw new Error(`${label}: precondition: the set's bytes were all done before the kill (${bytesDone})`);
    }
    const unfinishedSmall = rows.files.filter(
      (row) => sent.smallIndexes.includes(row.file_index) && row.state !== "arrived",
    );
    if (unfinishedSmall.length > 0) {
      throw new Error(`${label}: precondition: a small file had not arrived before the kill`);
    }
    timeline(
      `${label}: precondition holds: set ${set.state}, ${bytesDone} of ${set.total_bytes} bytes recorded, ` +
        `small files arrived, large file pending`,
    );
  }

  /** Every file of the set, byte for byte, in the hosted agent's inbox. */
  function expectLanded(sent: SentSet): void {
    for (const file of sent.files) {
      const landed = path.join(ownerWorkspace.localPath, `inbox/${sent.tag}`, file.relativePath);
      expect(fs.existsSync(landed), `${file.relativePath} is not in the hosted agent's inbox`).toBe(true);
      expect(sha256OfFile(landed), `${file.relativePath} arrived with other bytes`).toBe(file.sha256);
    }
  }

  /** P2: after the kill, a finished file is never asked for again, and the large file resumes from its partial. */
  function expectNoRefetch(label: string, sent: SentSet, killedAt: number, partialAtKill: number): void {
    const requests = paired.requesterProxy.requests;
    for (const index of sent.smallIndexes) {
      const again = fileGets(requests, sent.setId, index, killedAt);
      expect(again, `${label}: finished file ${index} was fetched again after the kill`).toEqual([]);
      // Control: it did cross the proxy before the kill, so the proxy was in the path at all.
      expect(
        fileGets(requests, sent.setId, index, 0).length,
        `${label}: file ${index} never crossed the proxy`,
      ).toBeGreaterThan(0);
    }
    const resumed = fileGets(requests, sent.setId, sent.largeIndex, killedAt);
    expect(resumed.length, `${label}: the large file was not asked for after the kill`).toBeGreaterThan(0);
    const start = rangeStart(resumed[0]);
    timeline(
      `${label}: after the kill ${resumed.length} request(s) for the large file, the first from byte ${String(start)}; ` +
        `its partial had ${partialAtKill} bytes when the kill was taken`,
    );
    expect(start, `${label}: the large file was fetched from the start again`).not.toBeNull();
    expect(start!).toBeGreaterThanOrEqual(partialAtKill);
    expect(start!).toBeLessThan(LARGE_BYTES);
  }

  it(
    "resumes a set after the RECEIVER is killed in the middle, says recovered once, and fetches no finished file again",
    async () => {
      const label = "receiver-killed";
      const sent = await sendAFolder(label);
      const partialAtKill = await waitForTheMiddle(label, sent);

      // Its person-shaped client is closed first and waited for, so the kill's RST
      // lands on no socket that has already dropped its error handler.
      await stopPersonClient(paired.owner);
      const killedAt = Date.now();
      timeline(`${label}: SIGKILL the host (pid ${String(paired.owner.child.pid)}), partial at ${partialAtKill} bytes`);
      await killGateway(paired.owner.child);
      timeline(`${label}: the host is dead`);

      assertTheMiddle(label, sent, {
        set: readDead<SetOnDisk>(
          paired.owner,
          "SELECT set_id, state, receipt_state, total_bytes, file_count FROM instance_transfer_sets WHERE set_id = ?",
          sent.setId,
        ),
        files: readDead<FileOnDisk>(paired.owner, FILES_SQL, sent.setId),
      });
      const partialOnDisk = partialSize(paired.owner, sent.setId, sent.largeIndex);
      expect(partialOnDisk, "the dead host's partial is short of the file").toBeLessThan(LARGE_BYTES);
      expect(partialOnDisk).toBeGreaterThanOrEqual(partialAtKill);

      timeline(`${label}: booting the host again on the same home`);
      await paired.owner.restart();
      timeline(`${label}: the host is ready again`);

      const arrived = await until({
        what: `${label}: the set arrived on the host after its restart`,
        deadlineMs: 10 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.owner, paired.hostedChatKey), sent.tag).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      timeline(`${label}: the hosted chat says arrived`);
      expect(arrived.notice).toMatchObject({ side: "receiver", filesTotal: 4, filesDone: 4, filesFailed: 0 });
      expectLanded(sent);

      // THE HOSTED CHAT TELLS THE TRUTH: taken, picked up again ONCE, arrived. Never failed.
      const hostStates = entriesFor(await history(paired.owner, paired.hostedChatKey), sent.tag)
        .map((entry) => entry.notice.state)
        .filter((state) => state !== "fetching");
      expect(hostStates).toEqual(["offered", "recovered", "arrived"]);

      // THE SENDING CHAT: offered, then arrived once the receipt came. Nothing in between went wrong for it.
      const confirmed = await until({
        what: `${label}: the sending chat was told the set arrived`,
        deadlineMs: 5 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.requester, paired.directChatKey), sent.tag).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      expect(confirmed.notice.side).toBe("sender");
      const senderStates = entriesFor(await history(paired.requester, paired.directChatKey), sent.tag).map(
        (entry) => entry.notice.state,
      );
      expect(senderStates).not.toContain("failed");
      expect(senderStates).not.toContain("recovered");
      expect(senderStates.filter((state) => state === "arrived")).toHaveLength(1);

      // BOTH RECORDS AGREE: arrived on each side, and the receipt confirmed.
      await until({
        what: `${label}: both instances record the set as arrived and confirmed`,
        deadlineMs: 2 * 60 * 1000,
        read: () =>
          setsOn(paired.owner, "inbound").find((set) => set.set_id === sent.setId)?.receipt_state === "confirmed" &&
          setsOn(paired.requester, "outbound").find((set) => set.set_id === sent.setId)?.state === "arrived",
      });

      expectNoRefetch(label, sent, killedAt, partialAtKill);
      timeline(`${label}: the host's boot after the kill:\n${newestBootSummary(paired.owner) || "(none written)"}`);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "finishes a set after the SENDER is killed in the middle, says nothing failed, and fetches no finished file again",
    async () => {
      const label = "sender-killed";
      const sent = await sendAFolder(label);
      const partialAtKill = await waitForTheMiddle(label, sent);

      await stopPersonClient(paired.requester);
      const killedAt = Date.now();
      timeline(
        `${label}: SIGKILL the importer (pid ${String(paired.requester.child.pid)}), partial at ${partialAtKill} bytes`,
      );
      await killGateway(paired.requester.child);
      timeline(`${label}: the importer is dead`);

      // Read from the LIVING receiver, which may be writing: WAL lets a reader in.
      assertTheMiddle(label, sent, {
        set: setsOn(paired.owner, "inbound"),
        files: readRows<FileOnDisk>(playerOneDb(paired.owner), FILES_SQL, sent.setId),
      });

      timeline(`${label}: booting the importer again on the same home`);
      await paired.requester.restart();
      timeline(`${label}: the importer is ready again`);

      // The receiver's own timer tries again about once a minute while something is active.
      const arrived = await until({
        what: `${label}: the set arrived on the host once the importer was back`,
        deadlineMs: 10 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.owner, paired.hostedChatKey), sent.tag).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      timeline(`${label}: the hosted chat says arrived`);
      expect(arrived.notice).toMatchObject({ side: "receiver", filesTotal: 4, filesDone: 4, filesFailed: 0 });
      expectLanded(sent);

      const hostStates = entriesFor(await history(paired.owner, paired.hostedChatKey), sent.tag).map(
        (entry) => entry.notice.state,
      );
      expect(hostStates).not.toContain("failed");
      expect(hostStates).not.toContain("recovered");
      expect(hostStates.filter((state) => state === "arrived")).toHaveLength(1);

      const confirmed = await until({
        what: `${label}: the sending chat was told the set arrived, after its own restart`,
        deadlineMs: 5 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.requester, paired.directChatKey), sent.tag).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      expect(confirmed.notice.side).toBe("sender");
      const senderStates = entriesFor(await history(paired.requester, paired.directChatKey), sent.tag).map(
        (entry) => entry.notice.state,
      );
      expect(senderStates).not.toContain("failed");
      expect(senderStates).not.toContain("recovered");
      expect(senderStates.filter((state) => state === "arrived")).toHaveLength(1);

      await until({
        what: `${label}: both instances record the set as arrived and confirmed`,
        deadlineMs: 2 * 60 * 1000,
        read: () =>
          setsOn(paired.owner, "inbound").find((set) => set.set_id === sent.setId)?.receipt_state === "confirmed" &&
          setsOn(paired.requester, "outbound").find((set) => set.set_id === sent.setId)?.state === "arrived",
      });

      expectNoRefetch(label, sent, killedAt, partialAtKill);
      timeline(
        `${label}: the importer's boot after the kill:\n${newestBootSummary(paired.requester) || "(none written)"}`,
      );
    },
    CASE_TIMEOUT_MS,
  );
});
