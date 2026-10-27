/**
 * What leaves this instance when a person types into a chat with somebody
 * else's agent, and what does not.
 *
 * THE CASE THAT BITES is `refuses at the causal bound instead of sending`. The
 * bound is the only thing standing between two instances and an unbounded
 * exchange, each hop costing a model call on both machines, and an outbound
 * path that took the hop but sent anyway would pass every other test in this
 * file. Its inversion is beside it: a PERSON's send is never refused for the
 * bound, because the reset lands first.
 *
 * REAL STORES, REAL PROJECTION, A STUB TRANSPORT. The grant, the publication,
 * the peer, the conversation row and its durable chain are the production ones;
 * only the network is replaced, by a transport that records what it was handed.
 * The paired e2e is the test that puts the real transport between two real
 * instances; this one is here for the refusals that are expensive to reach
 * there and the shapes that are cheap to pin here.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveAgentAvatarFile } from "../../agents/identity-avatar.js";
import { setAgentCardPicture } from "../../flowdown/runtime/agent-card-picture.js";
import { contactAvatarKey, setOperatorContactAvatarRef, updateContact } from "../../flowdown/runtime/contacts.js";
import { ensureOperatorCard } from "../../flowdown/runtime/operator-card.js";
import { resolveTranscriptPath } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { A2A_SHARED_AVATAR_TYPES, writeA2aSharedAvatar } from "../profile/avatar-store.js";
import { a2aPictureVersionOfBytes } from "../profile/picture-version.js";
import { ensureSelfA2aPeer, resolveImportedA2aTarget, type A2aImportedTarget } from "../service.js";
import { getA2aContext, listA2aContextsForSession, recordA2aContextChain } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aOutboundMessage, A2aSendResult, A2aTransport } from "../transport/types.js";
import { A2A_MAX_CAUSAL_HOPS } from "./hop-guard.js";
import { A2A_LOCAL_HUMAN_FALLBACK_NAME, sendA2aConversationMessage, type A2aOutboundDeps } from "./outbound.js";

const REMOTE = createA2aTestKeys();
const LOCAL_AGENT = "acme-researcher";
const CHAT = `agent:${LOCAL_AGENT}:main`;

/** Put a real picture of `colour` on the agent's card, through the one writer. */
async function giveCardPicture(agentId: string, colour: string): Promise<void> {
  const sharp = (await import("sharp")).default;
  const bytes = await sharp({ create: { width: 8, height: 8, channels: 3, background: colour } })
    .png()
    .toBuffer();
  const placed = await setAgentCardPicture({ agentId, bytes, source: "operator" });
  if (!placed.ok) {
    throw new Error(`fixture picture refused: ${placed.error}`);
  }
}

/** The version of the picture on the agent's card: its stored, re-encoded bytes. */
function cardPictureVersion(agentId: string): string {
  return a2aPictureVersionOfBytes(fs.readFileSync(resolveAgentAvatarFile(agentId) ?? ""));
}

let env: A2aTestEnvironment;
let sent: A2aOutboundMessage[];
let fetched: number;
let resubscribed: number;

/**
 * A transport that records and accepts, so the assertions are about the caller.
 *
 * Its default answer carries a TERMINAL task state, because that is what a
 * healthy stream reports: the host's reply stream ends with a `completed`
 * frame, and an exchange that did not end with one is the case the outbound
 * path now chases. A double that left the state out would put every ordinary
 * case through reconciliation and hide the one that needs it.
 */
function recordingTransport(result?: A2aSendResult): A2aTransport {
  const answer = result ?? { status: "accepted" as const, peerTaskId: "peer-task-1", taskState: "completed" as const };
  return {
    send: async (message) => {
      sent.push(message);
      return answer;
    },
    stream: async (message) => {
      sent.push(message);
      return answer;
    },
    resubscribe: async () => {
      resubscribed += 1;
      return { status: "accepted", peerTaskId: "peer-task-1", taskState: "completed" };
    },
    cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
    fetchTask: async () => {
      fetched += 1;
      return { status: "absent" as const };
    },
  };
}

/**
 * The typed delivery notices this chat holds, oldest first.
 *
 * Read off the transcript the real appender wrote, not off a spy: the claim is
 * that the person sees something in their chat, and a spy would prove only that
 * a function was called.
 */
function deliveryNotices(): Array<{ state: string; text: string }> {
  const { entry, storePath } = loadSessionEntry(CHAT);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return [];
  }
  const transcriptPath = resolveTranscriptPath({ sessionId, storePath, sessionFile: entry?.sessionFile });
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }
  const notices: Array<{ state: string; text: string }> = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const message = (
      parsed as {
        message?: { playerOneSystem?: { type?: string; data?: { a2aDelivery?: string } }; content?: unknown };
      }
    )?.message;
    const system = message?.playerOneSystem;
    if (system?.type !== "a2a-delivery-failed") {
      continue;
    }
    const content = message?.content;
    const text = Array.isArray(content)
      ? content.map((part) => (part as { text?: string })?.text ?? "").join("")
      : typeof content === "string"
        ? content
        : "";
    notices.push({ state: system.data?.a2aDelivery ?? "", text });
  }
  return notices;
}

async function setUpImport(): Promise<A2aImportedTarget> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: "researcher",
    displayName: "Acme researcher",
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await registerA2aImportedAgent({ localAgentId: LOCAL_AGENT, grantId: grant.grantId });
  env.writeAgentsConfig([{ id: "wanda" }, { id: LOCAL_AGENT, runtime: { type: "a2a" } }]);
  const resolved = resolveImportedA2aTarget(LOCAL_AGENT);
  if (!resolved.ok) {
    throw new Error(`fixture could not resolve the import: ${resolved.reason}`);
  }
  return resolved.target;
}

async function send(params: {
  target: A2aImportedTarget;
  text: string;
  transport?: A2aTransport;
  human?: boolean;
  idempotencyKey?: string;
  /** Replace the ingress, for a case about a frame that cannot be recorded. */
  receiveMessage?: A2aOutboundDeps["receiveMessage"];
  /**
   * Wait for everything the send starts in the background.
   *
   * The send returns as soon as the exchange has STARTED -- the caller is an
   * RPC that must not hold a socket open for a turn -- so a case about what
   * lands in the chat afterwards has to wait for it. `onSettled` fires after
   * the outcome has been reported, which is the point the notices exist.
   */
  settled?: boolean;
}) {
  let resolveSettled: (() => void) | undefined;
  const waited = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const result = await sendA2aConversationMessage({
    sessionKey: CHAT,
    target: params.target,
    transport: params.transport ?? recordingTransport(),
    text: params.text,
    idempotencyKey: params.idempotencyKey ?? `key-${params.text}`,
    provenance:
      params.human === false
        ? { kind: "inter_session", sourceChannel: "webchat" }
        : { kind: "external_user", sourceChannel: "webchat" },
    ...(params.settled || params.receiveMessage
      ? {
          deps: {
            ...(params.settled ? { onSettled: () => resolveSettled?.() } : {}),
            ...(params.receiveMessage ? { receiveMessage: params.receiveMessage } : {}),
          },
        }
      : {}),
  });
  if (params.settled && result.status === "started") {
    await waited;
  }
  return result;
}

/** Every journal record, off the logger's own transport seam (`open/log.route.test.ts` says why not the console). */
const records: string[] = [];
let logDirectory: string;
let unregisterLog: () => void;

beforeAll(() => {
  logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "a2a-outbound-log-"));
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

beforeEach(() => {
  records.length = 0;
  sent = [];
  fetched = 0;
  resubscribed = 0;
  env = createA2aTestEnvironment("a2a-outbound-");
});

afterEach(() => {
  env.dispose();
});

describe("a message leaving for an imported agent", () => {
  it("opens one conversation for the chat and carries the operator's words and a first hop", async () => {
    const target = await setUpImport();
    const result = await send({ target, text: "what is the capital of Peru" });

    expect(result.status).toBe("started");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toBe("what is the capital of Peru");
    expect(sent[0]?.correlation.kind).toBe("initiating_request");
    expect(sent[0]?.author.kind).toBe("human");
    expect(sent[0]?.chain?.hop).toBe(1);

    const contexts = listA2aContextsForSession(CHAT);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.role).toBe("client");
    expect(contexts[0]?.localAgentId).toBe(LOCAL_AGENT);
  });

  it("keeps a follow-up in the same conversation", async () => {
    const target = await setUpImport();
    await send({ target, text: "first" });
    await send({ target, text: "second" });

    expect(listA2aContextsForSession(CHAT)).toHaveLength(1);
    expect(sent.map((message) => message.correlation.peerContextId)).toEqual([
      sent[0]?.correlation.peerContextId,
      sent[0]?.correlation.peerContextId,
    ]);
    // Two different messages, so a peer can tell them apart and deduplicate.
    expect(sent[0]?.correlation.messageId).not.toBe(sent[1]?.correlation.messageId);
  });

  it("refuses an agent's send at the causal bound rather than sending it", async () => {
    // THE ONE THAT BITES. An agent's send advances the chain and never resets
    // it, so a conversation parked at the limit must refuse.
    const target = await setUpImport();
    await send({ target, text: "open it" });
    const contextKey = listA2aContextsForSession(CHAT)[0]?.contextKey ?? "";
    await recordA2aContextChain(contextKey, { id: "chain-1", hop: A2A_MAX_CAUSAL_HOPS });
    sent = [];

    const result = await send({ target, text: "one hop too far", human: false });

    expect(result).toMatchObject({ status: "refused", reason: "hop_limit_exceeded" });
    expect(sent, "a refused send still left this instance").toHaveLength(0);
  });

  it("never refuses a PERSON for the bound, because their message breaks the chain", async () => {
    // The inversion, and the reason `takeA2aOutboundHop` is one function: a
    // caller that forgot the reset would work perfectly for twenty-seven
    // exchanges and then break a long-running chat for ever.
    const target = await setUpImport();
    await send({ target, text: "open it" });
    const contextKey = listA2aContextsForSession(CHAT)[0]?.contextKey ?? "";
    await recordA2aContextChain(contextKey, { id: "chain-1", hop: A2A_MAX_CAUSAL_HOPS });
    sent = [];

    const result = await send({ target, text: "the operator types again" });

    expect(result.status).toBe("started");
    expect(sent[0]?.chain?.hop).toBe(1);
    expect(getA2aContext(contextKey)?.chain?.hop).toBe(1);
  });

  it("sends nothing when the projection leaves nothing of the message", async () => {
    const target = await setUpImport();
    // Inline directive markup is local framing -- `[[audio_as_voice]]` tells
    // THIS instance how to deliver, and means nothing on another one -- so a
    // message that is only framing has nothing a peer may be shown.
    const result = await send({ target, text: "[[audio_as_voice]]" });

    expect(result).toMatchObject({ status: "refused", reason: "nothing_to_send" });
    expect(sent).toHaveLength(0);
  });

  it("says an agent said it when a local agent is the sender", async () => {
    const target = await setUpImport();
    await send({ target, text: "from an agent", human: false });
    expect(sent[0]?.author.kind).toBe("agent");
  });
});

/**
 * F5: none of these may end as the person's message and nothing else.
 *
 * THE CASE THAT BITES is `a stream that ends without a terminal state is not a
 * finished exchange`. Its inversion is the first one below: an ordinary
 * exchange must stay silent, because a chat that remarks on every successful
 * answer teaches a person to ignore it.
 */
describe("what the chat is told when the answer does not simply arrive", () => {
  it("says nothing at all when the exchange finished", async () => {
    const target = await setUpImport();
    await send({ target, text: "an ordinary question", settled: true });
    expect(deliveryNotices(), JSON.stringify(deliveryNotices())).toHaveLength(0);
    expect(fetched, "an exchange that finished was reconciled anyway").toBe(0);
  });

  it("asks the other instance and says what became of it, when the peer's answer was lost", async () => {
    const target = await setUpImport();
    const transport = recordingTransport({ status: "uncertain", detail: "socket hang up", peerTaskId: "peer-task-1" });
    await send({ target, text: "did this arrive", transport, settled: true });

    // Nothing is said while the other instance is asked; then the answer from
    // the only party that can give one. `absent` from the peer is a FACT about
    // delivery, and the only thing it means: this double's `fetchTask` says the
    // peer has no such task.
    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["failed"]);
    expect(deliveryNotices()[0]?.text).toContain("did not reach the other instance");
    expect(fetched).toBe(1);
    expect(sent, "reconciliation resent the message").toHaveLength(1);
  });

  it("treats a stream that ended with no terminal state as unfinished, not as done", async () => {
    // THE HOST'S DEADLINE, AND A DROPPED STREAM, ARE THIS SHAPE. The host ends
    // a stream it gave up on with nothing terminal, on purpose; the importer
    // read that as `accepted` and stopped. `working` is not terminal.
    const target = await setUpImport();
    const transport = recordingTransport({ status: "accepted", peerTaskId: "peer-task-1", taskState: "working" });
    await send({ target, text: "a long answer", transport, settled: true });

    // Unfinished is not done, so the other instance is ASKED, and this double
    // answers that it has no such task.
    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["failed"]);
    expect(fetched).toBe(1);
  });

  it("reads the answer back and says nothing, when the other instance still has it", async () => {
    const target = await setUpImport();
    const transport: A2aTransport = {
      ...recordingTransport({ status: "accepted", peerTaskId: "peer-task-1", taskState: "working" }),
      fetchTask: async () => {
        fetched += 1;
        return {
          status: "found",
          task: { peerTaskId: "peer-task-1", peerContextId: "ctx-1", state: "completed" },
        };
      },
    };
    await send({ target, text: "it did finish", transport, settled: true });

    // The answer is what the person was waiting for, and it is in the chat. A
    // notice on either side of it would be two lines about nothing.
    expect(deliveryNotices()).toEqual([]);
    // EXACTLY ONCE. The answer is read back by re-attaching to a task the peer
    // already has, never by sending the message again.
    expect(resubscribed).toBe(1);
    expect(sent, "the message was sent a second time to recover the answer").toHaveLength(1);
  });

  it("says unknown rather than guessing, when the other instance cannot be asked", async () => {
    const target = await setUpImport();
    const transport: A2aTransport = {
      ...recordingTransport({ status: "uncertain", detail: "socket hang up", peerTaskId: "peer-task-1" }),
      fetchTask: async () => {
        fetched += 1;
        return { status: "unavailable", reason: "peer_unreachable", detail: "ECONNREFUSED" };
      },
    };
    await send({ target, text: "nobody home", transport, settled: true });

    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["unknown"]);
    expect(deliveryNotices()[0]?.text).toContain("ECONNREFUSED");
    expect(resubscribed, "a task that could not be read was resubscribed to anyway").toBe(0);
  });

  it("says unknown when the peer never named a task, because nothing can be asked after", async () => {
    // The uncertain send that lost its response before a task id came back.
    // There is no handle: `listTasks` is refused by design on that surface.
    const target = await setUpImport();
    const transport = recordingTransport({ status: "uncertain", detail: "no response" });
    await send({ target, text: "no handle", transport, settled: true });

    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["unknown"]);
    expect(fetched, "a task with no id was asked after").toBe(0);
  });

  it("says unknown rather than failed when ASKING the other instance throws", async () => {
    // The inversion of the case above, and the one the send's own `catch` gets
    // wrong for free: a transport that throws instead of answering must not be
    // reported as "did not reach the other instance", which is a fact nobody
    // established.
    const target = await setUpImport();
    const transport: A2aTransport = {
      ...recordingTransport({ status: "uncertain", detail: "socket hang up", peerTaskId: "peer-task-1" }),
      fetchTask: async () => {
        fetched += 1;
        throw new Error("the card cache exploded");
      },
    };
    await send({ target, text: "ask and fail", transport, settled: true });

    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["unknown"]);
    expect(deliveryNotices()[0]?.text).toContain("the card cache exploded");
    expect(fetched).toBe(1);
  });

  it("says so when the other instance settled the exchange FAILED", async () => {
    // TERMINAL IS NOT SUCCESSFUL. The host settles `failed` for two reasons of
    // its own -- its chat gone, and its reply hitting the causal bound -- and
    // reading the whole terminal set as "finished" put F5's own sentence back
    // inside the branch the F5 fix created. Found by the independent review
    // (K3).
    const target = await setUpImport();
    const transport = recordingTransport({ status: "accepted", peerTaskId: "peer-task-1", taskState: "failed" });
    await send({ target, text: "it broke over there", transport, settled: true });

    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["failed"]);
    expect(deliveryNotices()[0]?.text).toContain("failed");
    // Nothing to reconcile: the other instance has said how it ended.
    expect(fetched, "a state the host reported was reconciled anyway").toBe(0);
  });

  it("says nothing when the exchange was CANCELED, because that is what was asked for", async () => {
    // The carve-out, named rather than inferred from the terminal set: a person
    // who stopped their own turn does not need telling that it stopped.
    const target = await setUpImport();
    const transport = recordingTransport({ status: "accepted", peerTaskId: "peer-task-1", taskState: "canceled" });
    await send({ target, text: "never mind", transport, settled: true });

    expect(deliveryNotices()).toHaveLength(0);
  });

  it("does not say the message failed when a frame could not be recorded HERE", async () => {
    // The sibling of the throw `bd0d95706` closed, owed to the function next
    // door: a frame that could not be written on this side says nothing about
    // whether the message reached the other instance, and "did not reach" is
    // the most alarming of the four states. Found by the independent review
    // (K4).
    const target = await setUpImport();
    const base = recordingTransport({ status: "accepted", peerTaskId: "peer-task-1", taskState: "completed" });
    const transport: A2aTransport = {
      ...base,
      // The other instance still HAS it, which is the point: the frame this
      // side could not record says nothing about whether the message arrived.
      fetchTask: async () => {
        fetched += 1;
        return { status: "found", task: { peerTaskId: "peer-task-1", peerContextId: "ctx-1", state: "completed" } };
      },
      stream: async (message, onEvent) => {
        sent.push(message);
        onEvent({
          kind: "message",
          peerMessageId: "peer-m-1",
          peerContextId: "ctx-1",
          peerTaskId: "peer-task-1",
          text: "the answer",
          envelope: { ok: false, reason: "absent" },
        });
        return { status: "accepted", peerTaskId: "peer-task-1", taskState: "completed" };
      },
    };
    await send({
      target,
      text: "answer me",
      transport,
      settled: true,
      receiveMessage: async () => {
        throw new Error("the store was busy");
      },
    });

    // Never "did not reach", which is what the send's own catch used to say.
    // The other instance is asked, it finished, and the pull is what reads the
    // answer back, so there is nothing left that the chat needs telling.
    expect(deliveryNotices()).toEqual([]);
    expect(fetched).toBe(1);
  });

  it("says unknown, never failed, while the other instance is being redeployed", async () => {
    // WHAT A REDEPLOY LOOKS LIKE FROM HERE. The peer's reverse proxy answers
    // every path with its single-page app's index under a 200, so the send
    // reports `uncertain` and the reconciliation's own `getTask` cannot be
    // answered either. The window is one container restart wide, which is
    // exactly why the chat must not be told the message failed: that sentence
    // is written once, is wrong within seconds, and nothing ever corrects it.
    // `redeploy-html-answer.test.ts` proves the transport really produces this
    // pair of answers against a real socket; this is what the person sees.
    const target = await setUpImport();
    const wrongAnswer = "the other instance answered text/html where application/json was expected";
    // The stream had started and the peer went down mid-turn, so a task id IS
    // known and the reconciliation has something to ask about. Asking meets the
    // same proxy.
    const transport: A2aTransport = {
      ...recordingTransport({ status: "accepted", peerTaskId: "peer-task-1", taskState: "working" }),
      fetchTask: async () => {
        fetched += 1;
        return { status: "unavailable", reason: "uncertain", detail: wrongAnswer };
      },
    };
    await send({ target, text: "mid-redeploy", transport, settled: true });

    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["unknown"]);
    expect(deliveryNotices()[0]?.text).toContain("could not be asked");
    expect(fetched, "the exchange was not chased at all").toBe(1);
    expect(sent, "reconciliation resent the message").toHaveLength(1);
  });

  it("still says failed when the send was refused outright", async () => {
    const target = await setUpImport();
    const transport = recordingTransport({ status: "refused", reason: "peer_unreachable", detail: "ENOTFOUND" });
    await send({ target, text: "no such host", transport, settled: true });

    expect(deliveryNotices().map((notice) => notice.state)).toEqual(["failed"]);
    expect(deliveryNotices()[0]?.text).toContain("ENOTFOUND");
    expect(fetched, "a refused send was reconciled").toBe(0);
  });
});

/** One chat's whole transcript, or "" when it has none yet. */
describe("a message that carries files", () => {
  const OFFER = {
    v: 1,
    setId: "f".repeat(64),
    manifestUrl: "https://here.example/__files__/xfer_x/manifest",
    fileCount: 2,
  };
  const carrying = (): A2aTransport => ({ ...recordingTransport(), carriesFiles: true });

  async function sendWithFiles(params: {
    target: A2aImportedTarget;
    text: string;
    localText: string;
    transport?: A2aTransport;
    prepared: { ok: true; text: string; offer?: typeof OFFER } | { ok: false; reason: string };
  }) {
    const asked: Array<{ contextKey: string; crossingText: string }> = [];
    const result = await sendA2aConversationMessage({
      sessionKey: CHAT,
      target: params.target,
      transport: params.transport ?? carrying(),
      text: params.text,
      localText: params.localText,
      idempotencyKey: `key-files-${params.localText.length}`,
      provenance: { kind: "external_user", sourceChannel: "webchat" },
      prepareFiles: async (context, crossingText) => {
        asked.push({ contextKey: context.contextKey, crossingText });
        return params.prepared;
      },
    });
    return { result, asked };
  }

  it("sends the offer as ONE part beside the words as they may cross, and keeps the whole message in the person's own chat", async () => {
    const target = await setUpImport();
    const { result, asked } = await sendWithFiles({
      target,
      text: "see workspace://ws/kb/a.md",
      localText: 'see workspace://ws/kb/a.md\n\n<chat-attachments>[{"fileName":"b.png"}]</chat-attachments>',
      prepared: { ok: true, text: "see a.md", offer: OFFER },
    });
    expect(result.status).toBe("started");
    const [context] = listA2aContextsForSession(CHAT);
    // Asked once the conversation exists, with the PROJECTED text and never the manifest.
    expect(asked).toEqual([{ contextKey: context?.contextKey, crossingText: "see workspace://ws/kb/a.md" }]);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("see a.md");
    expect(sent[0].files).toEqual([{ offer: OFFER }]);
    // The local row is the message as the person sent it, which is what draws their attachments.
    expect(transcriptOf(CHAT)).toContain("<chat-attachments>");
    expect(transcriptOf(CHAT)).toContain("workspace://ws/kb/a.md");
  });

  it("crosses with files and no words at all", async () => {
    const target = await setUpImport();
    const { result } = await sendWithFiles({
      target,
      text: "",
      localText: "<chat-attachments>[]</chat-attachments>",
      prepared: { ok: true, text: "", offer: OFFER },
    });
    expect(result.status).toBe("started");
    expect(sent[0]).toMatchObject({ text: "", files: [{ offer: OFFER }] });
  });

  it("sends NOTHING when the files could not be offered, and says why", async () => {
    const target = await setUpImport();
    const { result } = await sendWithFiles({
      target,
      text: "with a file",
      localText: "with a file",
      prepared: { ok: false, reason: "unauthorized" },
    });
    expect(result).toEqual({ status: "refused", reason: "files_not_offered", detail: "unauthorized" });
    expect(sent).toHaveLength(0);
    // They said it, so their chat still shows it, as it does for every refusal.
    expect(transcriptOf(CHAT)).toContain("with a file");
  });

  it("refuses rather than dropping the files, on a transport that never said it carries them", async () => {
    const target = await setUpImport();
    const { result } = await sendWithFiles({
      target,
      text: "with a file",
      localText: "with a file",
      transport: recordingTransport(),
      prepared: { ok: true, text: "with a file", offer: OFFER },
    });
    expect(result).toMatchObject({ status: "refused", reason: "files_not_offered" });
    expect(sent).toHaveLength(0);
  });

  it("still sends nothing when neither a word nor a file is left", async () => {
    const target = await setUpImport();
    const { result } = await sendWithFiles({ target, text: "", localText: "", prepared: { ok: true, text: "" } });
    expect(result).toMatchObject({ status: "refused", reason: "nothing_to_send" });
    expect(sent).toHaveLength(0);
  });
});

describe("the last line before the wire", () => {
  it("rewrites a `workspace://` link a caller forgot to prepare as not sent, and says so in the journal", async () => {
    const target = await setUpImport();
    // No `prepareFiles`: the send that skipped preparation, which is what the teammate arm was on 2026-09-23.
    const result = await send({
      target,
      text: "Here's the file: [notes](workspace://ws-1/kb/notes.md), and workspace://ws-1/a.txt",
    });
    expect(result.status).toBe("started");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe("Here's the file: notes (notes.md, not sent), and a.txt (not sent)");
    expect(sent[0].text).not.toContain("workspace://");
    const [context] = listA2aContextsForSession(CHAT);
    const caught = records.filter((record) => record.includes("evt=a2a_local_links_caught"));
    expect(caught).toHaveLength(1);
    expect(caught[0]).toContain(`evt=a2a_local_links_caught context=${context?.contextKey} count=2 side=send`);
    // The person's own chat keeps what they wrote.
    expect(transcriptOf(CHAT)).toContain("workspace://ws-1/kb/notes.md");
  });

  it("writes nothing and changes nothing for a text with no local link", async () => {
    const target = await setUpImport();
    await send({ target, text: "see https://example.com/a.md" });
    expect(sent[0].text).toBe("see https://example.com/a.md");
    expect(records.filter((record) => record.includes("evt=a2a_local_links_caught"))).toEqual([]);
  });
});

function transcriptOf(sessionKey: string): string {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return "";
  }
  const path = resolveTranscriptPath({ sessionId, storePath, sessionFile: entry?.sessionFile });
  return path && fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
}

describe("whose chat the conversation lives in", () => {
  /**
   * THE ONE FACT THE TEAMMATE ARM TURNS ON, pinned on BOTH sides of it.
   *
   * `resolveA2aInboundDisposition` reads `context.localAgentId` to decide
   * whether a peer's answer is that agent's own output (projected) or input
   * that wakes an agent running here. A direct chat names the IMPORTED agent,
   * so the answer is a projection; a teammate conversation names the LOCAL
   * agent that sent the message, so the answer wakes it -- which is what a
   * teammate reply does locally.
   *
   * A single-sided case would pass against code that always named one of them,
   * which is why the pair is here rather than one case about the new arm.
   */
  const COORDINATOR = "wanda";
  const COORDINATOR_CHAT = `agent:${COORDINATOR}:main`;

  it("names the IMPORTED agent for a direct chat, and writes the person's turn there", async () => {
    const target = await setUpImport();
    await send({ target, text: "a question in their own chat" });

    const [context] = listA2aContextsForSession(CHAT);
    expect(context?.localAgentId, "a direct chat did not name the imported agent").toBe(LOCAL_AGENT);
    expect(context?.role).toBe("client");
    // The person said it, so their chat shows it.
    expect(transcriptOf(CHAT)).toContain("a question in their own chat");
  });

  it("names the LOCAL sender for a teammate conversation, and writes no turn in its own chat", async () => {
    const target = await setUpImport();
    await sendA2aConversationMessage({
      sessionKey: COORDINATOR_CHAT,
      target,
      transport: recordingTransport(),
      text: "a question from one agent to another",
      idempotencyKey: "key-teammate",
      chat: { kind: "local_agent", localAgentId: COORDINATOR },
      provenance: { kind: "inter_session", sourceChannel: "webchat" },
    });

    const [context] = listA2aContextsForSession(COORDINATOR_CHAT);
    expect(context?.localAgentId, "a teammate conversation did not name the sending agent").toBe(COORDINATOR);
    expect(context?.role).toBe("client");
    // An agent's own transcript must not gain a USER row for words it SENT:
    // that reads as somebody having prompted it. No teamChat record stands in
    // for it either, and that is a consequence rather than an omission: that
    // record requires a `threadId` and a remote conversation deliberately has
    // none (`team-chat/remote-teammate.ts`).
    expect(transcriptOf(COORDINATOR_CHAT), "the sending agent was prompted with its own words").not.toContain(
      "a question from one agent to another",
    );
  });

  /**
   * THE ASKING SIDE NAMES ITS AGENT'S PICTURE, and only when there is one. A
   * path to an agent with no picture would send the other side to a route that
   * answers with somebody's fallback, and a person's send carries none at all.
   */
  it("tells the other side where the sending agent's picture is served, only when it has one", async () => {
    const target = await setUpImport();
    const workspace = path.join(env.directory, "wanda-workspace");
    fs.mkdirSync(workspace, { recursive: true });
    env.writeAgentsConfig([
      { id: COORDINATOR, workspace },
      { id: LOCAL_AGENT, runtime: { type: "a2a" } },
    ]);
    const teammateSend = (idempotencyKey: string) =>
      sendA2aConversationMessage({
        sessionKey: COORDINATOR_CHAT,
        target,
        transport: recordingTransport(),
        text: "please look this up",
        idempotencyKey,
        chat: { kind: "local_agent", localAgentId: COORDINATOR },
        provenance: { kind: "inter_session", sourceChannel: "webchat" },
      });

    await teammateSend("key-no-picture");
    expect(sent[0]?.author.kind).toBe("agent");
    expect(sent[0]?.author.avatarPath, "a path went out for an agent with no picture").toBeUndefined();

    // The agent's picture is its contact card's (operator ruling, 2026-10-27).
    await giveCardPicture(COORDINATOR, "#4f46e5");
    await teammateSend("key-picture");
    // Which picture it is travels beside the path, so the other side replaces
    // its copy when it changes and fetches nothing while it does not.
    expect(sent[1]?.author).toMatchObject({
      kind: "agent",
      avatarPath: `/__avatars__/${COORDINATOR}`,
      avatarVersion: cardPictureVersion(COORDINATOR),
    });

    // A person in a direct chat sends none, whatever pictures exist here.
    await send({ target, text: "a person asking" });
    expect(sent[2]?.author.kind).toBe("human");
    expect(sent[2]?.author.avatarPath).toBeUndefined();

    // A new picture is a new version under the same path.
    const before = cardPictureVersion(COORDINATOR);
    await giveCardPicture(COORDINATOR, "#16a34a");
    await teammateSend("key-new-picture");
    expect(sent[3]?.author).toMatchObject({
      avatarPath: `/__avatars__/${COORDINATOR}`,
      avatarVersion: cardPictureVersion(COORDINATOR),
    });
    expect(cardPictureVersion(COORDINATOR)).not.toBe(before);
  });

  /**
   * THE OPERATOR SPEAKS AS THEIR CARD SAYS (operator ruling, 2026-09-23): the
   * card's name rather than "Operator", and the path this instance serves the
   * card's picture on, without the `?v=` stamp, so the other side imports it
   * once through the peer-picture pipeline. A placeholder card sends neither.
   */
  it("names the operator from their contact card and says where their picture is served", async () => {
    const target = await setUpImport();
    await send({ target, text: "before a name" });
    expect(sent[0]?.author).toMatchObject({ kind: "human", displayName: A2A_LOCAL_HUMAN_FALLBACK_NAME });
    expect(sent[0]?.author.avatarPath).toBeUndefined();

    const card = ensureOperatorCard();
    updateContact(card.id, { displayName: "Ada Example" });
    const key = contactAvatarKey(card.id);
    setOperatorContactAvatarRef(card.id, `/__avatars__/shared/${key}?v=abc`);
    await send({ target, text: "with a name and a face" });
    expect(sent[1]?.author).toMatchObject({
      kind: "human",
      displayName: "Ada Example",
      avatarPath: `/__avatars__/shared/${key}`,
    });
    // No stored copy behind the card's picture here, so no version to name.
    expect(sent[1]?.author).not.toHaveProperty("avatarVersion");

    const picture = Buffer.from("operator face bytes");
    await writeA2aSharedAvatar({ key, bytes: picture, type: A2A_SHARED_AVATAR_TYPES[0] });
    await send({ target, text: "with the picture stored" });
    expect(sent[2]?.author).toMatchObject({
      avatarPath: `/__avatars__/shared/${key}`,
      avatarVersion: a2aPictureVersionOfBytes(picture),
    });
  });

  it("still crosses the wire for a teammate conversation, which is the control", async () => {
    // Without this the case above would pass against an arm that refused
    // everything before it reached the transport.
    const target = await setUpImport();
    await sendA2aConversationMessage({
      sessionKey: COORDINATOR_CHAT,
      target,
      transport: recordingTransport(),
      text: "please look this up",
      idempotencyKey: "key-teammate-control",
      chat: { kind: "local_agent", localAgentId: COORDINATOR },
      provenance: { kind: "inter_session", sourceChannel: "webchat" },
    });

    expect(sent.map((message) => message.text)).toEqual(["please look this up"]);
  });
});
