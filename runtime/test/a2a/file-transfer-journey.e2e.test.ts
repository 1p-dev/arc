/**
 * Files cross between two real instances, both ways, and both chats say so.
 *
 * Author: lane `{xferw5}` (section 03, files). The two-instance fixture, the
 * pairing helper and the model harness are other lanes'; the fixture gained one
 * additive option here (`requesterEnv`) and nothing else.
 *
 * ## What it proves, between two real instances
 *
 *  1. A person attaches a FOLDER in their chat with an imported agent. The
 *     message crosses at once with the person's own words and nothing else; the
 *     files follow as one set, land in the hosted agent's own workspace inbox
 *     with their relative paths kept and their bytes identical, and the hosted
 *     agent is woken by this instance's own `notice`, with tools. Each chat
 *     carries the typed `a2a-transfer` entry for its end, BENEATH the message
 *     that carried the files: count and size in the sentence, the person's own
 *     names in `data` on the SENDING side only.
 *  2. Files with NO words deliver no user turn on the host. The entry says what
 *     is arriving and the arrival is what wakes the agent.
 *  3. A file comes BACK: the hosted agent names it as a `workspace://` link in
 *     the message it SENDS, which is the only thing of its that crosses since a
 *     shared chat became a team chat (operator, 2026-09-21). The crossing text
 *     carries the plain name, the host's own transcript keeps the link, and the
 *     file lands in the importer's DEFAULT agent's inbox, because a person's
 *     chat with an imported agent has no local agent. Nobody is woken there.
 *     And a file the agent names only in PROSE goes nowhere: the prose stays
 *     with its operator, and so does the file.
 *  4. A PUBLIC LINK carries no files either way: an offer on a stranger's
 *     message makes no set and no entry, and a hosted reply naming a
 *     `workspace://` file makes no set and no artifact frame, and reaches the
 *     stranger as the plain name said as not sent, with no workspace id.
 *
 * ## The one test-only switch
 *
 * Two instances on one machine have no address but `http://127.0.0.1:<port>`,
 * which the transfer component refuses and the outbound guard refuses for an
 * address a peer supplied. `a2a/two-instance-test-mode.ts` is the one owner of
 * what opens for that, and it takes BOTH the harness provider AND its own
 * test-only variable, so the variable is set on BOTH instances here: the
 * importer offers and accepts on loopback exactly as the host does.
 *
 * ## What it does NOT prove
 *
 * A restart in the middle of a set. That is proved BELOW e2e: the transfer
 * component's own SIGKILL test (`src/instance-transfer/restart.test.ts`) and our
 * boot assembly tests (`instance-transfer-adapter.test.ts` for the boot
 * `touch()`, `transfer-notice.set.test.ts` for the `recovered` entry). It is NOT
 * proved between two real instances: the two cases that tried froze the other
 * side with a signal nobody verified, and a graceful shutdown finished the
 * download in the old process, so they could not prove their own name and were
 * removed.
 *
 * THE COST. Three full boots and a pairing.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SendMessageRequest, type StreamResponse } from "@a2a-js/sdk";
import {
  ClientFactory,
  ClientFactoryOptions,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
} from "@a2a-js/sdk/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../../src/a2a/two-instance-test-mode.js";
import { a2aTransferOfferPartJson } from "../../src/a2a/wire/transfer-offer.js";
import type { TransferOffer } from "../../src/instance-transfer/index.js";
import { requireNodeSqlite } from "../../src/memory/sqlite.js";
import {
  appendAttachmentManifestToText,
  type ChatAttachmentManifestRef,
} from "../../src/sessions/chat-attachment-manifest-codec.js";
import { type EasyInstance, startEasyInstance, waitForProvisionedAgent } from "./easy-instance.js";
import {
  HARNESS_RESPONSES_MODEL,
  type HarnessProvider,
  putHarnessScenario,
  readHarnessRequests,
  reserveHarnessProvider,
  waitForResponsiveInstance,
} from "./harness-provider.js";
import {
  scriptHostReply,
  sessionKeysOf,
  startPairedConversation,
  type PairedConversation,
} from "./paired-conversation.js";
import { PROVISIONED_AGENT_ID } from "./pairing-steps.js";
import { personRpc } from "./person-client.js";

const SUITE_TIMEOUT_MS = 45 * 60 * 1000;
const CASE_TIMEOUT_MS = 20 * 60 * 1000;

/** The host's reply watch deadline. Well above the thirty second start grace; see `late-reply-poke`. */
const HOST_WATCH_DEADLINE_MS = 120_000;
const TEST_MODE_ENV = { [A2A_TWO_INSTANCE_TEST_ENV]: String(HOST_WATCH_DEADLINE_MS) };

/** More than one of the component's 1 MiB pieces, so a range is asked for more than once. */
const SEVERAL_PIECES_BYTES = 3 * 1024 * 1024 + 17;
type HistoryRow = {
  role?: string;
  content?: string | Array<{ type?: string; text?: string }>;
  provenance?: { kind?: string; remoteAuthor?: { kind?: string } };
  openclawSystem?: { type?: string; severity?: string; data?: { a2aTransfer?: TransferNotice } };
};

/** `data.a2aTransfer`, as `a2a/files/transfer-notice.ts` freezes it. */
type TransferNotice = {
  set: string;
  state: string;
  side: string;
  filesTotal: number;
  filesDone: number;
  filesFailed: number;
  bytesTotal: number;
  bytesDone: number;
  reason?: string;
  folder?: string;
  names?: string[];
  skipped?: number;
};

type Workspace = { id: string; localPath: string; agentId?: string; kind?: string };

function textOf(rows: HistoryRow[]): string {
  return rows
    .flatMap((row) => {
      const content = row.content;
      if (typeof content === "string") {
        return [content];
      }
      return Array.isArray(content) ? content.map((part) => part?.text ?? "") : [];
    })
    .join("\n");
}

/** Thrown inside `until` to say the answer is in and it is NO: waiting longer cannot change it. */
class Settled extends Error {}

async function until<T>(params: {
  what: string;
  deadlineMs: number;
  read: () => Promise<T | undefined | null | false> | T | undefined | null | false;
  pollMs?: number;
}): Promise<T> {
  const deadline = Date.now() + params.deadlineMs;
  let lastFailure = "nothing has been read yet";
  while (Date.now() < deadline) {
    try {
      const value = await params.read();
      if (value !== undefined && value !== null && value !== false) {
        return value;
      }
      lastFailure = "the condition has not held yet";
    } catch (error) {
      if (error instanceof Settled) {
        throw error;
      }
      // A busy full-boot instance drops sockets. That is a retry, not an answer.
      lastFailure = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, params.pollMs ?? 2_000));
  }
  throw new Error(`${params.what} did not happen within ${params.deadlineMs}ms; last: ${lastFailure}`);
}

/** One instance's database file, read straight off disk. WAL lets a reader in. */
function readRows<T>(file: string, sql: string, ...params: unknown[]): T[] {
  const { DatabaseSync } = requireNodeSqlite();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

const easyDb = (instance: EasyInstance): string => path.join(instance.stateDir, "easy.db");

type SetRow = { set_id: string; direction: string; state: string; receipt_state: string; file_count: number };
/** The component's own rows for every set one instance holds, oldest first. */
function transferSets(instance: EasyInstance): SetRow[] {
  return readRows<SetRow>(
    easyDb(instance),
    "SELECT set_id, direction, state, receipt_state, file_count FROM instance_transfer_sets ORDER BY rowid",
  );
}

async function history(instance: EasyInstance, sessionKey: string): Promise<HistoryRow[]> {
  const reply = await instance.rpc<{ messages?: HistoryRow[] }>("chat.history", { sessionKey, limit: 400 });
  return reply.messages ?? [];
}

/** Every `a2a-transfer` entry a chat holds for one set, oldest first. */
function entriesFor(rows: HistoryRow[], set: string): Array<{ notice: TransferNotice; text: string; row: HistoryRow }> {
  return rows.flatMap((row) => {
    const notice = row.openclawSystem?.type === "a2a-transfer" ? row.openclawSystem.data?.a2aTransfer : undefined;
    return notice?.set === set ? [{ notice, text: textOf([row]), row }] : [];
  });
}

/** The newest set tag a chat has an entry for that is not in `known`. */
function freshSetTag(rows: HistoryRow[], known: ReadonlySet<string>): string | undefined {
  for (const row of rows.toReversed()) {
    const set = row.openclawSystem?.type === "a2a-transfer" ? row.openclawSystem.data?.a2aTransfer?.set : undefined;
    if (set && !known.has(set)) {
      return set;
    }
  }
  return undefined;
}

function setTagsIn(rows: HistoryRow[]): Set<string> {
  const tags = new Set<string>();
  for (const row of rows) {
    const set = row.openclawSystem?.type === "a2a-transfer" ? row.openclawSystem.data?.a2aTransfer?.set : undefined;
    if (set) {
      tags.add(set);
    }
  }
  return tags;
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function sha256OfFile(file: string): string {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let read = fs.readSync(fd, buffer); read > 0; read = fs.readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/** An agent's own workspace, ASKED of the instance: its id and where it is on disk. Never a guessed path. */
async function agentWorkspace(instance: EasyInstance, agentId: string): Promise<Workspace> {
  const list = await instance.rpc<Workspace[]>("workspace.list", {});
  const found = list.find((workspace) => workspace.agentId === agentId && workspace.kind === "agent");
  if (!found?.localPath) {
    throw new Error(`"${instance.name}" has no workspace of its own for agent "${agentId}": ${JSON.stringify(list)}`);
  }
  return found;
}

async function defaultAgentId(instance: EasyInstance): Promise<string> {
  const roster = await instance.rpc<{ defaultId?: string }>("agents.list", {});
  if (!roster.defaultId) {
    throw new Error(`"${instance.name}" names no default agent: ${JSON.stringify(roster)}`);
  }
  return roster.defaultId;
}

type Attached = { ref: ChatAttachmentManifestRef; sha256: string };

/** A small file, put where the browser puts a chat's attachment: through the workspace upload RPC. */
async function upload(
  instance: EasyInstance,
  workspace: Workspace,
  relPath: string,
  bytes: Buffer,
  mimeType: string,
): Promise<Attached> {
  await personRpcWhenConnected(instance, "workspace.files.upload", {
    workspaceId: workspace.id,
    path: relPath,
    contentBase64: bytes.toString("base64"),
  });
  return {
    ref: {
      workspaceId: workspace.id,
      path: relPath,
      fileName: path.posix.basename(relPath),
      mimeType,
      size: bytes.length,
    },
    sha256: sha256(bytes),
  };
}

/** A large file, written where the workspace ROW says the workspace is: far too large for one RPC frame. */
function writeLarge(workspace: Workspace, relPath: string, size: number): Attached {
  const file = path.join(workspace.localPath, relPath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const block = randomBytes(1024 * 1024);
  const fd = fs.openSync(file, "w");
  try {
    for (let written = 0; written < size; ) {
      // Each piece differs, so a range served from the wrong offset cannot hash right.
      block.writeUInt32LE(written >>> 0, 0);
      const take = Math.min(block.length, size - written);
      fs.writeSync(fd, block, 0, take);
      written += take;
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    ref: {
      workspaceId: workspace.id,
      path: relPath,
      fileName: path.posix.basename(relPath),
      mimeType: "application/octet-stream",
      size,
    },
    sha256: sha256OfFile(file),
  };
}

/**
 * One RPC as the person, tried again ONLY when the socket was down.
 *
 * A busy full-boot instance drops the person's client now and then and the
 * client reconnects by itself; a call made in that gap throws before anything
 * is sent. Every call made through here carries its own idempotency key or is a
 * plain write of fixed bytes, so asking again is safe.
 */
async function personRpcWhenConnected<T>(
  instance: EasyInstance,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  return await until<{ reply: T }>({
    what: `the person's client on "${instance.name}" was connected for ${method}`,
    deadlineMs: 120_000,
    read: async () => {
      try {
        return { reply: await personRpc<T>(instance, method, params) };
      } catch (error) {
        if (error instanceof Error && error.message.includes("gateway not connected")) {
          return undefined;
        }
        throw new Settled(`${method} was refused: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  }).then((taken) => taken.reply);
}

describe("files between two paired instances", () => {
  let paired: PairedConversation;
  let requesterDefaultAgent: string;
  /** Where the browser uploads a remote chat's attachments: the importer's DEFAULT agent's workspace. */
  let requesterWorkspace: Workspace;
  /** The published agent's own workspace on the host: where its inbox is, and where its own files are. */
  let ownerWorkspace: Workspace;
  let anyCaseFailed = false;

  beforeAll(async () => {
    paired = await startPairedConversation({
      timeoutMs: SUITE_TIMEOUT_MS,
      ownerEnv: TEST_MODE_ENV,
      requesterEnv: TEST_MODE_ENV,
    });
    requesterDefaultAgent = await defaultAgentId(paired.requester);
    requesterWorkspace = await agentWorkspace(paired.requester, requesterDefaultAgent);
    ownerWorkspace = await agentWorkspace(paired.owner, PROVISIONED_AGENT_ID);
  }, SUITE_TIMEOUT_MS);

  afterEach((ctx) => {
    if (ctx.task.result?.state === "fail") {
      anyCaseFailed = true;
    }
  });

  afterAll(async () => {
    await paired?.stop({ keepHome: anyCaseFailed });
  }, 300_000);

  /**
   * What the HOST's agent says next in the hosted chat, IN PROSE, one step per
   * provider request. Prose stays in that chat, which is where the cases that
   * use this look for it; the case that needs something to cross scripts a send.
   */
  async function scriptHost(texts: string[]): Promise<void> {
    await putHarnessScenario({
      origin: paired.ownerHarness.origin,
      key: paired.hostedChatKey,
      steps: texts.map((text) => ({ type: "text", text })),
    });
  }

  /** The person at the importer sends a message with attachments, exactly as the browser composes it. */
  async function sendWithFiles(words: string, files: Attached[], label: string): Promise<void> {
    const ack = await personRpcWhenConnected<{ status?: string }>(paired.requester, "chat.send", {
      sessionKey: paired.directChatKey,
      message: appendAttachmentManifestToText(
        words,
        files.map((file) => file.ref),
      ),
      idempotencyKey: `${label}-${randomUUID().slice(0, 8)}`,
    });
    expect(ack.status, `the importer would not take the message: ${JSON.stringify(ack)}`).toBe("started");
  }

  /** The files of one inbound set, read off the HOST's disk where its entry says they are. */
  function landed(workspace: Workspace, folder: string, relativePath: string): string {
    return path.join(workspace.localPath, folder, relativePath);
  }

  it(
    "carries a person's folder to the hosted agent's inbox, says so in both chats, and wakes the agent with a notice",
    async () => {
      const nonce = randomUUID().slice(0, 8);
      const words = `please read these ${nonce}`;
      const folder = `attachments/journey-${nonce}/kb`;
      const files = [
        await upload(
          paired.requester,
          requesterWorkspace,
          `${folder}/intro.md`,
          Buffer.from(`# Intro ${nonce}\n`),
          "text/markdown",
        ),
        await upload(
          paired.requester,
          requesterWorkspace,
          `${folder}/policies/leave.md`,
          Buffer.from(`# Leave ${nonce}\n`),
          "text/markdown",
        ),
        writeLarge(requesterWorkspace, `${folder}/handbook.bin`, SEVERAL_PIECES_BYTES),
      ];
      const relativePaths = ["intro.md", "policies/leave.md", "handbook.bin"];
      const totalBytes = files.reduce((sum, file) => sum + file.ref.size, 0);

      const hostedBefore = await history(paired.owner, paired.hostedChatKey);
      const knownOnHost = setTagsIn(hostedBefore);
      const knownOnImporter = setTagsIn(await history(paired.requester, paired.directChatKey));
      const woke = `woke-${nonce}`;
      // Two steps and a spare: the message's turn, the wake, and whichever of them a steer split in two.
      await scriptHost([`reading ${nonce}`, `${woke}: they are here`, `${woke}: still here`]);

      await sendWithFiles(words, files, "folder");

      // THE HOST TOOK THE SET, fetched it, and says where it is.
      const hostSet = await until({
        what: "the hosted chat was told a set is arriving",
        deadlineMs: 4 * 60 * 1000,
        read: async () => freshSetTag(await history(paired.owner, paired.hostedChatKey), knownOnHost),
      });
      const arrived = await until({
        what: "the set arrived on the host",
        deadlineMs: 6 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.owner, paired.hostedChatKey), hostSet).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      expect(arrived.notice).toMatchObject({
        side: "receiver",
        filesTotal: 3,
        filesDone: 3,
        filesFailed: 0,
        bytesTotal: totalBytes,
        folder: `inbox/${hostSet}`,
      });
      expect(hostSet).toMatch(/^[a-f0-9]{8}$/);

      // RELATIVE PATHS KEPT, BYTES IDENTICAL, in the PUBLISHED AGENT'S OWN workspace (destination rule 2).
      for (const [index, relativePath] of relativePaths.entries()) {
        const file = landed(ownerWorkspace, `inbox/${hostSet}`, relativePath);
        expect(fs.existsSync(file), `${relativePath} is not in the hosted agent's inbox`).toBe(true);
        expect(sha256OfFile(file), `${relativePath} arrived with other bytes`).toBe(files[index].sha256);
      }

      // THE PEER'S MESSAGE IS THE PEER'S OWN WORDS AND NOTHING ELSE: no manifest, nothing of ours.
      const hosted = (await history(paired.owner, paired.hostedChatKey)).slice(hostedBefore.length);
      const fromThePerson = hosted.filter(
        (row) =>
          row.role === "user" &&
          row.provenance?.kind === "remote_peer" &&
          row.provenance.remoteAuthor?.kind !== "notice",
      );
      // The rows' own words in the failure: a count alone cannot say whose the extra row is.
      expect(fromThePerson, JSON.stringify(fromThePerson.map((row) => textOf([row]).slice(0, 80)))).toHaveLength(1);
      expect(textOf(fromThePerson)).toBe(words);

      // THE ENTRY IS ITS OWN SYSTEM LINE: count and size, never a name, on the receiving side not even in `data`.
      const hostEntries = entriesFor(hosted, hostSet);
      expect(hostEntries.map((entry) => entry.notice.state).filter((state) => state !== "fetching")).toEqual([
        "offered",
        "arrived",
      ]);
      for (const entry of hostEntries) {
        // This instance's own line, never a peer's row and never inside one.
        expect(entry.row.provenance?.kind).toBe("internal_system");
        expect(fromThePerson).not.toContain(entry.row);
        expect(entry.notice.names).toBeUndefined();
        for (const name of ["intro.md", "leave.md", "handbook.bin", "policies"]) {
          expect(JSON.stringify(entry.row), `a file name reached the receiving chat's entry`).not.toContain(name);
        }
      }
      expect(arrived.text).toContain("3 files");
      // BENEATH THE BUBBLE: the set was offered, fetched and arrived before the message's turn had even
      // started, and every one of its lines still lands after the message they came with.
      const bubbleAt = hosted.indexOf(fromThePerson[0]);
      expect(
        hostEntries.map((entry) => hosted.indexOf(entry.row)).every((at) => at > bubbleAt),
        JSON.stringify(hosted.map((row) => textOf([row]).slice(0, 60))),
      ).toBe(true);

      // THE AGENT WAS WOKEN BY THIS INSTANCE'S OWN NOTICE, WITH TOOLS. Asserted on what its MODEL was handed,
      // because the notice has two honest shapes: a turn of its own, or, when the message's turn is still
      // running, a mid-turn message inside that turn (which `chat.history` does not list). Either way it is
      // read under the notice author, never as the peer's person or agent. The typed entry's own sentence
      // reaches the model as well, so the author marker is what tells the wake from the entry.
      await until({
        what: "the woken agent answered",
        deadlineMs: 6 * 60 * 1000,
        read: async () => textOf(await history(paired.owner, paired.hostedChatKey)).includes(woke),
      });
      const served = await readHarnessRequests({ origin: paired.ownerHarness.origin, key: paired.hostedChatKey });
      const wakeRequests = served.filter((capture) => {
        const body = JSON.stringify(capture.body ?? {});
        return body.includes("a notice from this instance's own runtime") && body.includes("arrived and were verified");
      });
      expect(wakeRequests.length, "the notice never reached the hosted agent's model").toBeGreaterThan(0);
      const tools = (wakeRequests.at(-1)?.body as { tools?: unknown[] } | undefined)?.tools ?? [];
      expect(tools.length, "the woken turn was offered no tools").toBeGreaterThan(0);

      // THE SENDING CHAT TELLS THE TRUTH TOO, and that needs the RECEIPT to have crossed.
      const importerSet = await until({
        what: "the person's chat was told their files were offered",
        deadlineMs: 60_000,
        read: async () => freshSetTag(await history(paired.requester, paired.directChatKey), knownOnImporter),
      });
      const confirmed = await until({
        what: "the person's chat was told their files reached the other instance",
        deadlineMs: 4 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.requester, paired.directChatKey), importerSet).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      expect(confirmed.notice).toMatchObject({ side: "sender", filesTotal: 3, filesDone: 3, filesFailed: 0 });
      const mine = await history(paired.requester, paired.directChatKey);
      const offered = entriesFor(mine, importerSet).find((entry) => entry.notice.state === "offered");
      // The person's OWN names, in `data` for a card, and never in the sentence a model reads.
      expect(offered?.notice.names).toEqual(["intro.md", "leave.md", "handbook.bin"]);
      expect(offered?.text).not.toContain("intro.md");
      // The person's own row keeps the whole message, manifest and all.
      const myRow = mine.find((row) => row.role === "user" && JSON.stringify(row).includes(words));
      expect(JSON.stringify(myRow ?? null)).toContain("<chat-attachments>");

      // THE COMPONENT'S OWN RECORD AGREES ON BOTH SIDES.
      expect(
        transferSets(paired.owner)
          .filter((set) => set.direction === "inbound")
          .at(-1),
      ).toMatchObject({
        state: "arrived",
        file_count: 3,
      });
      await until({
        what: "the sender's set was confirmed by the receipt",
        deadlineMs: 2 * 60 * 1000,
        read: () =>
          transferSets(paired.requester)
            .filter((set) => set.direction === "outbound")
            .at(-1)?.state === "arrived",
      });
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "delivers no user turn for files sent with no words, and the arrival is what wakes the agent",
    async () => {
      const nonce = randomUUID().slice(0, 8);
      const file = await upload(
        paired.requester,
        requesterWorkspace,
        `attachments/journey-${nonce}/wordless.txt`,
        Buffer.from(`no words ${nonce}\n`),
        "text/plain",
      );
      const hostedBefore = await history(paired.owner, paired.hostedChatKey);
      const knownOnHost = setTagsIn(hostedBefore);
      const woke = `wordless-${nonce}`;
      await scriptHost([`${woke}: one file, no message`, `${woke}: again`]);

      await sendWithFiles("", [file], "wordless");

      const hostSet = await until({
        what: "the hosted chat was told a set is arriving",
        deadlineMs: 4 * 60 * 1000,
        read: async () => freshSetTag(await history(paired.owner, paired.hostedChatKey), knownOnHost),
      });
      await until({
        what: "the woken agent answered",
        deadlineMs: 6 * 60 * 1000,
        read: async () => textOf(await history(paired.owner, paired.hostedChatKey)).includes(woke),
      });
      const hosted = (await history(paired.owner, paired.hostedChatKey)).slice(hostedBefore.length);
      // A typed entry is stored as a system-authored row; what is counted here is what somebody SAID to the agent.
      const userRows = hosted.filter((row) => row.role === "user" && !row.openclawSystem);
      // EVERY user row since the send is this instance's own notice. Nobody's words were invented.
      expect(userRows.length).toBeGreaterThan(0);
      for (const row of userRows) {
        expect(
          row.provenance?.remoteAuthor?.kind,
          `a user turn was delivered for a wordless message: ${JSON.stringify(row)}`,
        ).toBe("notice");
      }
      expect(entriesFor(hosted, hostSet).map((entry) => entry.notice.state)).toContain("arrived");
      expect(sha256OfFile(landed(ownerWorkspace, `inbox/${hostSet}`, "wordless.txt"))).toBe(file.sha256);
    },
    CASE_TIMEOUT_MS,
  );

  it(
    "brings a file back from the message the hosted agent sends: the plain name crosses, the link stays home, the file lands with the default agent, and a file named only in prose goes nowhere",
    async () => {
      const nonce = randomUUID().slice(0, 8);
      const report = Buffer.from(`%PDF-1.4 journey ${nonce}\n`);
      await personRpc(paired.owner, "workspace.files.upload", {
        workspaceId: ownerWorkspace.id,
        path: `out/${nonce}/report.pdf`,
        contentBase64: report.toString("base64"),
      });
      const link = `workspace://${ownerWorkspace.id}/out/${nonce}/report.pdf`;
      // A SECOND FILE, WHICH THE AGENT NAMES ONLY IN PROSE. It is what the
      // negative control at the end of this case is about.
      await personRpc(paired.owner, "workspace.files.upload", {
        workspaceId: ownerWorkspace.id,
        path: `out/${nonce}/private-note.txt`,
        contentBase64: Buffer.from(`between us ${nonce}\n`).toString("base64"),
      });
      const proseLink = `workspace://${ownerWorkspace.id}/out/${nonce}/private-note.txt`;
      const closing = `host-only-${nonce}`;
      const knownOnImporter = setTagsIn(await history(paired.requester, paired.directChatKey));
      const hostedBefore = await history(paired.owner, paired.hostedChatKey);
      const knownOnHost = setTagsIn(hostedBefore);
      const outboundBefore = transferSets(paired.owner).filter((set) => set.direction === "outbound").length;
      // THE FILE GOES BACK BECAUSE THE SEND'S TEXT CARRIES THE LINK. The agent
      // reaches the other side by `teammate(action="send")` to the hosted chat's
      // own key and by nothing else, so that message is where the link has to be.
      await scriptHostReply(paired, {
        text: `Here it is ${nonce}: ${link}`,
        closing: `I have sent the report. ${closing} My own note is ${proseLink}`,
      });

      const ack = await personRpc<{ status?: string }>(paired.requester, "chat.send", {
        sessionKey: paired.directChatKey,
        message: `send me the report ${nonce}`,
        idempotencyKey: `back-${nonce}`,
      });
      expect(ack.status).toBe("started");

      // THE CROSSING TEXT CARRIES THE PLAIN NAME, and no link that only works on the other machine.
      const reply = await until({
        what: "the hosted agent's reply reached the person's chat",
        deadlineMs: 8 * 60 * 1000,
        read: async () =>
          (await history(paired.requester, paired.directChatKey)).find(
            (row) => row.role === "assistant" && textOf([row]).includes(`Here it is ${nonce}`),
          ),
      });
      expect(textOf([reply])).toBe(`Here it is ${nonce}: report.pdf`);
      expect(JSON.stringify(reply)).not.toContain("workspace://");
      expect(JSON.stringify(reply)).not.toContain(ownerWorkspace.id);

      // THE HOST'S OWN TRANSCRIPT KEEPS THE LINK, in what the agent sent. Read
      // off the serialised rows and not off one role: a send is kept as the tool
      // call that made it and as a row of its own, and either is the host's copy.
      const hostedSend = (await history(paired.owner, paired.hostedChatKey))
        .slice(hostedBefore.length)
        .filter((row) => JSON.stringify(row).includes(`Here it is ${nonce}`));
      expect(hostedSend.length, "the host's chat does not hold what its agent sent").toBeGreaterThan(0);
      expect(JSON.stringify(hostedSend)).toContain(link);

      // IT LANDS IN THE DEFAULT AGENT'S INBOX (destination rule 3): the chat's agent runs elsewhere.
      const importerSet = await until({
        what: "the person's chat was told a file is arriving",
        deadlineMs: 4 * 60 * 1000,
        read: async () => freshSetTag(await history(paired.requester, paired.directChatKey), knownOnImporter),
      });
      const arrived = await until({
        what: "the file arrived on the importer",
        deadlineMs: 6 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.requester, paired.directChatKey), importerSet).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      expect(arrived.notice).toMatchObject({
        side: "receiver",
        filesTotal: 1,
        filesDone: 1,
        folder: `inbox/${importerSet}`,
      });
      expect(arrived.notice.names).toBeUndefined();
      expect(JSON.stringify(arrived.row)).not.toContain("report.pdf");
      expect(sha256OfFile(landed(requesterWorkspace, `inbox/${importerSet}`, "report.pdf"))).toBe(sha256(report));

      // NOBODY IS WOKEN THERE: an imported agent has no turn on this instance.
      const mine = await history(paired.requester, paired.directChatKey);
      expect(mine.filter((row) => row.provenance?.remoteAuthor?.kind === "notice")).toHaveLength(0);

      // AND THE HOST'S CHAT SAYS ITS FILE REACHED THE OTHER INSTANCE, with the agent's own name for it.
      const hostSet = await until({
        what: "the hosted chat was told its file was offered",
        deadlineMs: 60_000,
        read: async () => freshSetTag(await history(paired.owner, paired.hostedChatKey), knownOnHost),
      });
      const confirmed = await until({
        what: "the hosted chat was told its file reached the other instance",
        deadlineMs: 4 * 60 * 1000,
        read: async () =>
          entriesFor(await history(paired.owner, paired.hostedChatKey), hostSet).find(
            (entry) => entry.notice.state === "arrived",
          ),
      });
      expect(confirmed.notice).toMatchObject({ side: "sender", filesTotal: 1, filesDone: 1 });
      // A set that ARRIVED at the other end wakes nobody at this one.
      const hosted = (await history(paired.owner, paired.hostedChatKey)).slice(hostedBefore.length);
      expect(hosted.filter((row) => row.provenance?.remoteAuthor?.kind === "notice")).toHaveLength(0);

      // THE NEGATIVE CONTROL: PROSE DOES NOT CROSS, AND NEITHER DOES A FILE IT
      // NAMES. The control first: the agent's closing line, link and all, is in
      // the host's own chat. Read now, after the report's set was confirmed at
      // both ends, so the turn is long over and anything that was going to
      // follow it has had minutes to.
      expect(textOf(hosted), "the host's closing prose is not in its own chat").toContain(closing);
      expect(textOf(hosted)).toContain(proseLink);
      const importerRows = JSON.stringify(await history(paired.requester, paired.directChatKey));
      expect(importerRows, "the host's prose reached the importer").not.toContain(closing);
      expect(importerRows, "a file named only in prose was spoken of on the importer").not.toContain("private-note");
      // ONE set left the host in this case, the report's, and one file landed.
      expect(transferSets(paired.owner).filter((set) => set.direction === "outbound")).toHaveLength(outboundBefore + 1);
      expect(fs.existsSync(landed(requesterWorkspace, `inbox/${importerSet}`, "private-note.txt"))).toBe(false);
    },
    CASE_TIMEOUT_MS,
  );
});

describe("files and a public link", () => {
  const AGENT_ID = "shopbot";
  /**
   * A jailed agent that no machine has to exist for: `open-link-journey` explains the lazy `ssh` backend.
   *
   * WITH A `workspace`, as a real agent's config entry has: boot registers an agent's own workspace row only
   * for an entry that names one (`gateway/easy-boot.ts`), and the file this agent names has to be its OWN.
   */
  const jailedAgent = (workspacesDir: string) => ({
    id: AGENT_ID,
    name: "Shop assistant",
    model: HARNESS_RESPONSES_MODEL,
    workspace: path.join(workspacesDir, AGENT_ID),
    sandbox: { mode: "all", backend: "ssh", ssh: { target: "easy-jail@127.0.0.1:9" } },
  });
  let instance: EasyInstance;
  let harness: HarnessProvider;
  let address: string;

  beforeAll(async () => {
    harness = await reserveHarnessProvider();
    instance = await startEasyInstance({
      name: "public",
      boot: "full",
      startTimeoutMs: SUITE_TIMEOUT_MS,
      // In two-instance test mode ON PURPOSE: a refusal here must be the link's, never loopback's.
      env: ({ httpUrl }) => ({ ...TEST_MODE_ENV, EASY_GATEWAY_PUBLIC_URL: httpUrl, ...harness.env }),
      config: ({ workspacesDir }) => ({ agents: { list: [jailedAgent(workspacesDir)] } }),
    });
    await waitForProvisionedAgent(instance, { agentId: AGENT_ID });
    await waitForResponsiveInstance(instance);
    const published = await instance.rpc<{ publication?: { publicationId?: string } }>("a2a.publish", {
      agentId: AGENT_ID,
      displayName: "Shop assistant",
    });
    const opened = await instance.rpc<{ opened?: boolean; url?: string }>("a2a.open.create", {
      publicationId: published.publication?.publicationId,
    });
    if (!opened.opened || !opened.url) {
      throw new Error(`the link did not open: ${JSON.stringify(opened)}`);
    }
    address = opened.url;
  }, SUITE_TIMEOUT_MS);

  afterAll(async () => {
    await instance?.stop();
  }, 120_000);

  it(
    "makes no set and no entry for an offer on a stranger's message, and no set or artifact for a file the agent names",
    async () => {
      const nonce = randomUUID().slice(0, 8);
      // THE AGENT'S OWN workspace, and no fallback: if boot registered no row for it this throws with the whole
      // list, which is an answer somebody is waiting for and not something to work around here.
      const workspace = await agentWorkspace(instance, AGENT_ID);
      await instance.rpc("workspace.files.upload", {
        workspaceId: workspace.id,
        path: `out/${nonce}/price-list.pdf`,
        contentBase64: Buffer.from(`%PDF-1.4 ${nonce}\n`).toString("base64"),
      });
      const setId = sha256(Buffer.from(nonce));
      // A WELL-FORMED OFFER, naming this very instance, on the one standard part a paired peer would use.
      const offer: TransferOffer = {
        v: 1,
        setId,
        manifestUrl: `${instance.httpUrl}/__files__/xfer_${setId}/manifest`,
        manifestSha256: sha256(Buffer.from(`manifest ${nonce}`)),
        fileCount: 1,
        totalBytes: 12,
      };
      const offerPart = a2aTransferOfferPartJson(offer);

      const factory = new ClientFactory(
        ClientFactoryOptions.createFrom(ClientFactoryOptions.default, {
          transports: [new JsonRpcTransportFactory()],
          cardResolver: new DefaultAgentCardResolver(),
        }),
      );
      const client = await factory.createFromUrl(address, "");
      const drain = async (frames: AsyncGenerator<StreamResponse, void, undefined>): Promise<StreamResponse[]> => {
        const out: StreamResponse[] = [];
        for await (const frame of frames) {
          out.push(frame);
        }
        return out;
      };

      // The first message opens the hosted chat, which is what lets the next turn be scripted under its key.
      const opening = await drain(
        client.sendMessageStream(
          SendMessageRequest.fromJSON({
            message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ text: `hello ${nonce}` }] },
          }),
        ),
      );
      const contextId = /"contextId":"([^"]+)"/.exec(JSON.stringify(opening))?.[1];
      expect(contextId, "the link's first answer named no conversation").toBeTruthy();
      // Inside a wait like every other call here: a freshly booted full instance still drops sockets.
      const hostedChat = await until({
        what: "the stranger's message opened a hosted chat",
        deadlineMs: 180_000,
        read: async () =>
          sessionKeysOf(await instance.rpc<Parameters<typeof sessionKeysOf>[0]>("sessions.list", { limit: 200 })).find(
            (key) => key.startsWith(`agent:${AGENT_ID}:a2a:`),
          ),
      });
      await putHarnessScenario({
        origin: harness.origin,
        key: hostedChat,
        steps: [{ type: "text", text: `Our prices ${nonce}: workspace://${workspace.id}/out/${nonce}/price-list.pdf` }],
      });

      const frames = await drain(
        client.sendMessageStream(
          SendMessageRequest.fromJSON({
            message: {
              messageId: randomUUID(),
              role: "ROLE_USER",
              contextId,
              parts: [{ text: `what do you charge ${nonce}` }, offerPart],
            },
          }),
        ),
      );
      const crossed = JSON.stringify(frames);
      // THE CONTROL: the agent's turn ran and its words crossed.
      expect(crossed).toContain(`Our prices ${nonce}`);
      // NO ARTIFACT FRAME, and nothing of the transfer route, reached the stranger.
      expect(crossed).not.toContain("artifactUpdate");
      expect(crossed).not.toContain("/__files__/");
      // NOR A LINK THAT ONLY WORKS ON THE HOST: the plain name, said as not sent, and no workspace id.
      expect(crossed).toContain(`Our prices ${nonce}: price-list.pdf (not sent)`);
      expect(crossed).not.toContain("workspace://");
      expect(crossed).not.toContain(workspace.id);

      // NO SET ROW, either way: not for the offer that arrived, not for the file the agent named.
      expect(transferSets(instance)).toEqual([]);

      // AND NO ENTRY in the hosted chat.
      const hosted = await history(instance, hostedChat);
      expect(textOf(hosted)).toContain(`what do you charge ${nonce}`);
      expect(hosted.filter((row) => row.openclawSystem?.type === "a2a-transfer")).toEqual([]);
    },
    CASE_TIMEOUT_MS,
  );
});
