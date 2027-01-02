/**
 * The attach path, against the REAL instance transfer component and the real access layer.
 *
 * Production ports, the instance's own database, real workspaces owned by two
 * different local agents, and the adapter booted the way a gateway boots it.
 * Nothing is fetched here: what is under test is what gets OFFERED, under whose
 * authority, what the crossing text says, and that one assistant row is one set.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  invalidateAgentLocalResourcePrincipalCache,
  readAgentJailStatus,
} from "../../agents/policy/local-resource-principal.js";
import { A2A_INCOMING_GRANT_DIRECTION } from "../../canon/a2a-grant-state.js";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import { TransferStore } from "../../instance-transfer/store.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureA2aImportedChat, ensureA2aLocalChat } from "../conversation/local-chat.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../conversation/return-route.js";
import { ensureSelfA2aPeer } from "../service.js";
import { openA2aContext } from "../store/contexts.js";
import { createA2aGrant } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aContext } from "../store/types.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../two-instance-test-mode.js";
import {
  a2aFilesNamedInText,
  a2aHostedReplyMayOfferFiles,
  a2aOfferedFilesFor,
  prepareA2aOutgoingFiles,
  resetA2aConversationFileOffersForTests,
  resolveA2aTransferSendingActor,
  rewriteA2aWorkspaceLinksForCrossing,
} from "./conversation-files-offer.js";
import { getA2aInstanceTransfer, resetA2aInstanceTransferForTests } from "./instance-transfer-adapter.js";
import { a2aTransferPurpose } from "./transfer-authority.js";
import { a2aTransferTag } from "./transfer-contract.js";
import { readA2aTransferNotices } from "./transfer-notice.test-helpers.js";

const HOST_AGENT = "files-offer-host";
const JAILED_AGENT = "files-offer-jailed";
const OTHER_AGENT = "files-offer-other";
/** An agent whose turns run on a peer, so it holds nothing on this instance. */
const PEER_RUN_AGENT = "files-offer-peer-run";
const PEER = createA2aTestKeys();
const ENV_NAMES = [
  "PLAYER_ONE_GATEWAY_PUBLIC_URL",
  A2A_TWO_INSTANCE_TEST_ENV,
  "PLAYER_ONE_TEST_HARNESS_PROVIDER",
] as const;

let env: A2aTestEnvironment;
let chatNumber = 0;
/** Every journal record, read off the logger's own transport seam (`open/log.route.test.ts` says why not the console). */
const records: string[] = [];
let logDirectory: string;
let unregisterLog: () => void;
const workspaceOf = new Map<string, { id: string; slug: string; localPath: string }>();
const previousEnv = new Map<string, string | undefined>();

beforeAll(() => {
  // Before the first line any module here writes: a sub-logger takes its transports when it is built.
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-files-offer-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
  unregisterLog = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregisterLog();
  resetLogger();
  fs.rmSync(logDirectory, { recursive: true, force: true });
});

/** The journal lines with this event name, as written. */
function journal(event: string): string[] {
  return records
    .filter((record) => record.includes(`evt=${event} `))
    .map((record) => {
      const line = /evt=[^"\\]*/.exec(record)?.[0];
      return line ?? record;
    });
}

beforeEach(async () => {
  records.length = 0;
  env = createA2aTestEnvironment("a2a-files-offer-");
  env.writeAgentsConfig([
    { id: "main", default: true },
    { id: HOST_AGENT },
    { id: JAILED_AGENT, sandbox: { mode: "all" } },
    { id: OTHER_AGENT },
    { id: PEER_RUN_AGENT, runtime: { type: "a2a" } },
  ]);
  getPlayerOneDb();
  const workspaces = path.resolve(resolvePlayerOneWorkspacesDir());
  const tempRoots = [path.resolve(os.tmpdir()), fs.realpathSync.native(os.tmpdir())];
  if (!tempRoots.some((temp) => workspaces.startsWith(`${temp}${path.sep}`))) {
    throw new Error("the workspaces root is not under the temp directory; refusing to provision anything here");
  }
  for (const agentId of [HOST_AGENT, JAILED_AGENT, OTHER_AGENT]) {
    const made = await workspaceCreate({
      name: `${agentId} workspace`,
      localPath: path.join(env.directory, "workspaces", agentId),
      agentId,
      projectLinkMode: "owner-managed",
    });
    workspaceOf.set(agentId, { id: made.id, slug: made.slug, localPath: made.localPath });
  }
  for (const name of ENV_NAMES) {
    previousEnv.set(name, process.env[name]);
  }
  // Nothing is fetched, so nothing listens here: an offer only needs an address to name.
  process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "http://127.0.0.1:9";
  process.env[A2A_TWO_INSTANCE_TEST_ENV] = "1000";
  process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
});

afterEach(async () => {
  resetA2aConversationFileOffersForTests();
  await (await getA2aInstanceTransfer())?.notices.idle();
  await resetA2aInstanceTransferForTests();
  for (const [name, value] of previousEnv) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  env.dispose();
});

function write(agentId: string, relativePath: string, bytes: string): { id: string; slug: string; link: string } {
  const workspace = workspaceOf.get(agentId)!;
  const absolute = path.join(workspace.localPath, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, bytes);
  return { id: workspace.id, slug: workspace.slug, link: `workspace://${workspace.id}/${relativePath}` };
}

async function recordArrivedInboundFile(params: {
  contextKey: string;
  setHexChar: string;
  workspaceId: string;
  relativePath: string;
  bytes: string;
}): Promise<void> {
  await getA2aInstanceTransfer();
  const setId = params.setHexChar.repeat(64);
  const sha = createHash("sha256").update(params.bytes).digest("hex");
  const store = new TransferStore();
  await store.insert(
    {
      setId,
      direction: "inbound",
      peerId: "peer-importer",
      purpose: a2aTransferPurpose(params.contextKey),
      state: "arrived",
      offer: {
        v: 1,
        setId,
        manifestUrl: `http://127.0.0.1:9/__files__/xfer_${setId}/manifest`,
        manifestSha256: sha,
        fileCount: 1,
        totalBytes: params.bytes.length,
      },
      expiresAt: Date.now() + 60_000,
      attempts: 1,
      nextAttemptAt: Date.now(),
      receiptState: "confirmed",
      receiptAttempts: 1,
      receiptNextAt: Date.now(),
      revision: 0,
    },
    [
      {
        index: 0,
        relativePath: path.posix.basename(params.relativePath),
        length: params.bytes.length,
        sha256: sha,
        mediaType: "application/octet-stream",
        state: "arrived",
        bytesDone: params.bytes.length,
        publishedRef: JSON.stringify({ workspaceId: params.workspaceId, path: params.relativePath }),
        outcome: "received",
      },
    ],
  );
}

async function hostedConversation(agentId = HOST_AGENT): Promise<A2aContext> {
  chatNumber += 1;
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error(`self peer unavailable: ${self.reason}`);
  }
  const peer = await upsertA2aPeer({ publicKey: PEER.publicKey, label: "importer" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: agentId });
  const grant = await createA2aGrant({
    direction: A2A_INCOMING_GRANT_DIRECTION,
    granteePeerId: peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
    returnOrigin: "http://127.0.0.1:9",
  });
  const sessionKey = `agent:${agentId}:a2a:files-offer-${chatNumber}`;
  // A chat for an agent that runs on a peer is made the way an imported agent's is.
  const create = agentId === PEER_RUN_AGENT ? ensureA2aImportedChat : ensureA2aLocalChat;
  await create({ sessionKey, agentId });
  return await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: `their-context-${chatNumber}`,
    localSessionKey: sessionKey,
    localAgentId: agentId,
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

async function setsOf(contextKey: string) {
  const adapter = await getA2aInstanceTransfer();
  return adapter?.component.list({ purpose: { kind: "a2a-conversation", ref: contextKey } }) ?? [];
}

describe("a link that only works here", () => {
  const sent = () => true;
  const notSent = () => false;

  it("becomes the file's plain name in the crossing text, in every form an agent writes one", () => {
    const text =
      "Here: workspace://ws-1/kb/report.pdf. Also [the notes](workspace://ws-1/kb/notes%20v2.md), " +
      "![](workspace://ws-1/img/chart.png), ![the shop](workspace://ws-1/img/shop.png) " +
      "and [chart.png](workspace://ws-1/img/chart.png)!";
    expect(rewriteA2aWorkspaceLinksForCrossing(text, sent)).toBe(
      "Here: report.pdf. Also the notes (notes v2.md), chart.png, the shop (shop.png) and chart.png!",
    );
    // ONE parenthesis for a link that has a label, never two; a label that is empty or only repeats the
    // name reads as a bare link.
    expect(rewriteA2aWorkspaceLinksForCrossing(text, notSent)).toBe(
      "Here: report.pdf (not sent). Also the notes (notes v2.md, not sent), chart.png (not sent), " +
        "the shop (shop.png, not sent) and chart.png (not sent)!",
    );
  });

  it("leaves alone what the grammar's owner does not read, and every other word", () => {
    for (const text of [
      "no links at all",
      "workspace://",
      "see workspace://ws-1/../../etc/passwd",
      "https://example.com/a.pdf",
    ]) {
      expect(rewriteA2aWorkspaceLinksForCrossing(text, sent)).toBe(text);
    }
    expect(
      a2aFilesNamedInText("a workspace://ws-1/a.txt b workspace://ws-1/a.txt, c workspace://ws-2/b/c.txt"),
    ).toEqual([
      { workspaceId: "ws-1", path: "a.txt" },
      { workspaceId: "ws-2", path: "b/c.txt" },
    ]);
  });
});

describe("a hosted agent's reply", () => {
  it("offers what it names under the AGENT's own authority, once per row, and crosses without its local links", async () => {
    const conversation = await hostedConversation();
    const mine = write(HOST_AGENT, "out/report.pdf", "the report");
    const theirs = write(OTHER_AGENT, "private/secret.txt", "not the hosted agent's to share");
    const reply = {
      entryId: "row-1",
      parts: [{ kind: "text" as const, text: `Done: ${mine.link} and also ${theirs.link}` }],
      turnOrigin: "operator" as const,
    };
    const first = await a2aOfferedFilesFor(conversation, reply);
    expect(first.crossing).toEqual([{ kind: "text", text: "Done: report.pdf and also secret.txt (not sent)" }]);
    expect(first.sets).toHaveLength(1);
    expect(await setsOf(conversation.contextKey)).toMatchObject([
      { direction: "outbound", state: "offered", filesTotal: 1 },
    ]);

    // THE SAME ROW AGAIN, as a reconnect and the late pull read it: the same set, the same words, no second set.
    const again = await a2aOfferedFilesFor(conversation, reply);
    expect(again).toEqual(first);
    expect(await setsOf(conversation.contextKey)).toHaveLength(1);

    // The sending chat is told once, with a count of what was left out and no name in the words.
    await (await getA2aInstanceTransfer())?.notices.idle();
    const [said] = readA2aTransferNotices(conversation.localSessionKey);
    expect(said.data).toMatchObject({
      state: "offered",
      side: "sender",
      filesTotal: 1,
      skipped: 1,
      names: ["report.pdf"],
    });
    expect(said.text).toContain("1 more file that was named could not be read here and was not offered.");
    expect(said.text).not.toContain("report");
    expect(said.text).not.toContain("secret");
  });

  it("offers the same row as the same set after a restart: the component holds the row's reference", async () => {
    const conversation = await hostedConversation();
    const mine = write(HOST_AGENT, "out/report.pdf", "the report");
    const reply = {
      entryId: "row-restart",
      parts: [{ kind: "text" as const, text: `Done: ${mine.link}` }],
      turnOrigin: "operator" as const,
    };
    const first = await a2aOfferedFilesFor(conversation, reply);
    expect(first.sets).toHaveLength(1);
    // A RESTART forgets this module's memory of the row; only the component's record is left.
    resetA2aConversationFileOffersForTests();
    const again = await a2aOfferedFilesFor(conversation, reply);
    expect(again).toEqual(first);
    expect(await setsOf(conversation.contextKey)).toMatchObject([{ ref: "row-restart#0", state: "offered" }]);
  });

  it("still crosses when nothing it names is its own to share, and offers nothing", async () => {
    const conversation = await hostedConversation();
    const theirs = write(OTHER_AGENT, "private/secret.txt", "not the hosted agent's to share");
    const files = await a2aOfferedFilesFor(conversation, {
      entryId: "row-2",
      parts: [{ kind: "text", text: `Take ${theirs.link}` }],
      turnOrigin: "operator",
    });
    expect(files).toEqual({ sets: [], crossing: [{ kind: "text", text: "Take secret.txt (not sent)" }] });
    expect(await setsOf(conversation.contextKey)).toEqual([]);
  });

  it("never offers under the default agent's authority for a hosted agent that holds nothing here", async () => {
    // THE HOSTED AGENT'S OWN AUTHORITY, NEVER THE DEFAULT AGENT'S. The chat's sending actor stands the default
    // agent in for an agent with no local principal, which is right for a person's chat with an imported agent
    // and wrong for a reply. Publishing refuses such an agent, so the row is written straight to the store (as
    // the resolver's own test forges a public link's peer row): an agent re-registered to run on a peer after it
    // was shared must still share nothing.
    const conversation = await hostedConversation(PEER_RUN_AGENT);
    const defaults = await workspaceCreate({
      name: "main workspace",
      localPath: path.join(env.directory, "workspaces", "main"),
      agentId: "main",
      projectLinkMode: "owner-managed",
    });
    fs.mkdirSync(path.join(defaults.localPath, "out"), { recursive: true });
    fs.writeFileSync(path.join(defaults.localPath, "out", "default.pdf"), "the default agent's");
    // THE CONTROL: for this chat, the sending actor IS the default agent, whose file this is.
    expect(resolveA2aTransferSendingActor(conversation.localSessionKey)).toBe("main");
    const files = await a2aOfferedFilesFor(conversation, {
      entryId: "row-peer-run",
      parts: [{ kind: "text", text: `Take workspace://${defaults.id}/out/default.pdf` }],
      turnOrigin: "operator",
    });
    expect(files).toEqual({ sets: [], crossing: [{ kind: "text", text: "Take default.pdf (not sent)" }] });
    expect(await setsOf(conversation.contextKey)).toEqual([]);
  });

  it("is never read on a conversation this instance did not host, and a reply with no links is handed back as it was", async () => {
    const conversation = await hostedConversation();
    const mine = write(HOST_AGENT, "out/report.pdf", "the report");
    const asClient = await a2aOfferedFilesFor(
      { ...conversation, role: "client" },
      { entryId: "row-3", parts: [{ kind: "text", text: mine.link }] },
    );
    expect(asClient).toEqual({ sets: [] });
    const plain = await a2aOfferedFilesFor(conversation, {
      entryId: "row-4",
      parts: [{ kind: "text", text: "No files." }],
    });
    expect(plain).toEqual({ sets: [], crossing: [{ kind: "text", text: "No files." }] });
    expect(await setsOf(conversation.contextKey)).toEqual([]);
  });

  it("offers host files only for the owner's turn or a sandboxed agent, and keeps unknown and remote rows unsent", async () => {
    const conversation = await hostedConversation();
    const mine = write(HOST_AGENT, "out/report.pdf", "the report");

    const fromRemote = await a2aOfferedFilesFor(conversation, {
      entryId: "row-remote",
      parts: [{ kind: "text", text: `See ${mine.link}` }],
      turnOrigin: "remote",
    });
    expect(fromRemote).toEqual({ sets: [], crossing: [{ kind: "text", text: "See report.pdf (not sent)" }] });

    const withoutOrigin = await a2aOfferedFilesFor(conversation, {
      entryId: "row-legacy",
      parts: [{ kind: "text", text: `See ${mine.link}` }],
    });
    expect(withoutOrigin).toEqual({ sets: [], crossing: [{ kind: "text", text: "See report.pdf (not sent)" }] });
    expect(await setsOf(conversation.contextKey)).toEqual([]);

    const jailedConversation = await hostedConversation(JAILED_AGENT);
    const jailedFile = write(JAILED_AGENT, "out/summary.txt", "jailed output");
    const fromJailed = await a2aOfferedFilesFor(jailedConversation, {
      entryId: "row-jailed",
      parts: [{ kind: "text", text: `See ${jailedFile.link}` }],
      turnOrigin: "remote",
    });
    expect(fromJailed.crossing).toEqual([{ kind: "text", text: "See summary.txt" }]);
    expect(fromJailed.sets).toHaveLength(1);

    // The shared rule agrees with every case above, including scheduled jobs.
    expect(a2aHostedReplyMayOfferFiles(conversation, { turnOrigin: "operator" })).toBe(true);
    expect(a2aHostedReplyMayOfferFiles(conversation, { turnOrigin: "operator", scheduledJobs: ["job-1"] })).toBe(false);
    expect(a2aHostedReplyMayOfferFiles(conversation, { turnOrigin: "remote" })).toBe(false);
    expect(a2aHostedReplyMayOfferFiles(conversation, {})).toBe(false);
    expect(a2aHostedReplyMayOfferFiles(jailedConversation, { turnOrigin: "remote" })).toBe(true);
  });

  it("does not offer a file that arrived in this conversation on a turn that is not the owner's", async () => {
    const conversation = await hostedConversation();
    const arrivedPath = "inbox/abcd1234/upload.txt";
    const arrived = write(HOST_AGENT, arrivedPath, "from peer");

    await recordArrivedInboundFile({
      contextKey: conversation.contextKey,
      setHexChar: "1",
      workspaceId: arrived.id,
      relativePath: arrivedPath,
      bytes: "from peer",
    });

    const slugLink = `workspace://${arrived.slug}/${arrivedPath}`;
    const reply = {
      entryId: "row-arrived-remote",
      parts: [{ kind: "text" as const, text: `Back: ${arrived.link} and ${slugLink}` }],
      turnOrigin: "remote" as const,
    };
    const first = await a2aOfferedFilesFor(conversation, reply);
    expect(first).toEqual({
      sets: [],
      crossing: [{ kind: "text", text: "Back: upload.txt (not sent) and upload.txt (not sent)" }],
    });

    // Same row after a restart gives the same answer and makes no outbound offer.
    resetA2aConversationFileOffersForTests();
    const afterRestart = await a2aOfferedFilesFor(conversation, reply);
    expect(afterRestart).toEqual(first);
    expect((await setsOf(conversation.contextKey)).filter((set) => set.direction === "outbound")).toEqual([]);
  });

  it("keeps unreadable jail status fail-closed, ignores outbound sets as arrived, and preserves open owner offers", async () => {
    const conversation = await hostedConversation();
    const mine = write(HOST_AGENT, "out/report.pdf", "owner report");
    const second = write(HOST_AGENT, "out/other.pdf", "second file");

    // An earlier owner turn offers `mine`; that outbound set stays open and does not count as an inbound arrived file.
    const ownerOffer = await a2aOfferedFilesFor(conversation, {
      entryId: "row-owner-first",
      parts: [{ kind: "text", text: `Owner: ${mine.link}` }],
      turnOrigin: "operator",
    });
    expect(ownerOffer.sets).toHaveLength(1);

    const remoteAfterOwner = await a2aOfferedFilesFor(conversation, {
      entryId: "row-remote-after-owner",
      parts: [{ kind: "text", text: `Repeat: ${mine.link} and ${second.link}` }],
      turnOrigin: "remote",
    });
    expect(remoteAfterOwner.crossing).toEqual([
      { kind: "text", text: "Repeat: report.pdf (not sent) and other.pdf (not sent)" },
    ]);
    // The earlier owner offer stays open in `sets`, and no second set is created.
    expect(remoteAfterOwner.sets).toEqual(ownerOffer.sets);
    expect(await setsOf(conversation.contextKey)).toHaveLength(1);

    // Unreadable config yields `unknown` jail status and fails closed on a remote turn.
    const configPath = process.env.PLAYER_ONE_CONFIG_PATH!;
    const savedConfig = fs.readFileSync(configPath, "utf8");
    try {
      fs.writeFileSync(configPath, "{ not valid json\n");
      invalidateAgentLocalResourcePrincipalCache();
      expect(readAgentJailStatus(HOST_AGENT, { sessionKey: conversation.localSessionKey })).toBe("unknown");

      const unknownJail = await a2aOfferedFilesFor(conversation, {
        entryId: "row-unknown-jail",
        parts: [{ kind: "text", text: `See ${second.link}` }],
        turnOrigin: "remote",
      });
      expect(unknownJail.crossing).toEqual([{ kind: "text", text: "See other.pdf (not sent)" }]);
      expect(unknownJail.sets).toEqual(ownerOffer.sets);
    } finally {
      fs.writeFileSync(configPath, savedConfig);
      invalidateAgentLocalResourcePrincipalCache();
    }
  });
});

describe("a local person's message", () => {
  it("offers its attachments and the files it links as ONE set, under the chat's local actor", async () => {
    const conversation = await hostedConversation();
    expect(resolveA2aTransferSendingActor(conversation.localSessionKey)).toBe(HOST_AGENT);
    const attached = write(HOST_AGENT, "attachments/2026/sep/21/photo (2).jpg", "jpeg bytes");
    const linked = write(HOST_AGENT, "kb/notes.md", "# notes");
    const prepared = await prepareA2aOutgoingFiles({
      contextKey: conversation.contextKey,
      sessionKey: conversation.localSessionKey,
      text: `Have a look, and at ${linked.link} too`,
      attachments: [
        {
          workspaceId: attached.id,
          path: "attachments/2026/sep/21/photo (2).jpg",
          fileName: "photo.jpg",
          mimeType: "image/jpeg",
        },
      ],
    });
    if (!prepared.ok) {
      throw new Error(`refused: ${prepared.reason}`);
    }
    expect(prepared.text).toBe("Have a look, and at notes.md too");
    expect(prepared.offer).toMatchObject({ fileCount: 2, totalBytes: 17 });
    await (await getA2aInstanceTransfer())?.notices.idle();
    expect(readA2aTransferNotices(conversation.localSessionKey)[0].data).toMatchObject({
      side: "sender",
      names: ["photo.jpg", "kb/notes.md"],
    });
  });

  it("is NOT sent when an attachment cannot be offered, and makes no set", async () => {
    const conversation = await hostedConversation();
    const theirs = write(OTHER_AGENT, "private/secret.txt", "another agent's");
    const prepared = await prepareA2aOutgoingFiles({
      contextKey: conversation.contextKey,
      sessionKey: conversation.localSessionKey,
      text: "with an attachment",
      attachments: [
        { workspaceId: theirs.id, path: "private/secret.txt", fileName: "secret.txt", mimeType: "text/plain" },
      ],
    });
    expect(prepared).toEqual({ ok: false, reason: "unauthorized" });
    expect(await setsOf(conversation.contextKey)).toEqual([]);
  });

  it("crosses unchanged, and asks the component nothing, when it carries no files", async () => {
    const conversation = await hostedConversation();
    expect(
      await prepareA2aOutgoingFiles({
        contextKey: conversation.contextKey,
        sessionKey: conversation.localSessionKey,
        text: "just words",
        attachments: [],
      }),
    ).toEqual({ ok: true, text: "just words" });
  });
});

describe("the journal, on the sending side", () => {
  it("leaves one line per file: offered in which set, or not sent and why, and never a path or a name", async () => {
    const conversation = await hostedConversation();
    const mine = write(HOST_AGENT, "out/report.pdf", "the report");
    const theirs = write(OTHER_AGENT, "private/secret.txt", "not the hosted agent's to share");
    const files = await a2aOfferedFilesFor(conversation, {
      entryId: "row-journal",
      parts: [{ kind: "text", text: `Done: ${mine.link} and ${theirs.link}` }],
      turnOrigin: "operator",
    });
    const set = a2aTransferTag(files.sets[0]?.artifactId ?? "none");
    const lines = journal("a2a_conversation_file");
    expect(lines).toEqual([
      `evt=a2a_conversation_file context=${conversation.contextKey} set=${set} file=1/2 as=link outcome=offered`,
      `evt=a2a_conversation_file context=${conversation.contextKey} set=${set} file=2/2 as=link outcome=not_sent reason=unauthorized`,
    ]);
    const all = records.join("\n");
    expect(all).not.toContain("secret");
    expect(all).not.toContain("report.pdf");
    expect(all).not.toContain(mine.id);
  });

  it("says not sent, and why, for a message whose every link could not be read", async () => {
    const conversation = await hostedConversation();
    const theirs = write(OTHER_AGENT, "private/secret.txt", "another agent's");
    const prepared = await prepareA2aOutgoingFiles({
      contextKey: conversation.contextKey,
      sessionKey: conversation.localSessionKey,
      text: `Here: ${theirs.link} and workspace://${theirs.id}/nowhere/gone.txt`,
      attachments: [],
    });
    expect(prepared).toEqual({ ok: true, text: "Here: secret.txt (not sent) and gone.txt (not sent)" });
    expect(journal("a2a_conversation_file")).toEqual([
      `evt=a2a_conversation_file context=${conversation.contextKey} set=none file=1/2 as=link outcome=not_sent reason=unauthorized`,
      `evt=a2a_conversation_file context=${conversation.contextKey} set=none file=2/2 as=link outcome=not_sent reason=unauthorized`,
    ]);
  });

  it("writes nothing for a message that names no file", async () => {
    const conversation = await hostedConversation();
    await prepareA2aOutgoingFiles({
      contextKey: conversation.contextKey,
      sessionKey: conversation.localSessionKey,
      text: "just words",
      attachments: [],
    });
    expect(journal("a2a_conversation_file")).toEqual([]);
  });
});
