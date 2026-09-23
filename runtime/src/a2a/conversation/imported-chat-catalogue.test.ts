/**
 * A chat with an agent another installation shares is in the sidebar, counted,
 * previewed, titled and marked unread exactly as a local agent's chat is.
 *
 * THE CASE THAT BITES is the first one. Before 2026-09-23 the operator's words
 * and the remote agent's answer were both in the transcript and neither reached
 * the chat catalogue: no local run writes them, so the `before_message_write`
 * hook that counts a local chat's rows never fired. Every chat with an imported
 * agent sat at `messageCount 0` with no preview and no title, and the sidebar,
 * which lists nothing below one message, never showed a single one.
 *
 * REAL STORES, THE REAL INGRESS, A STUB TRANSPORT. The grant, the conversation
 * row, the session store, the transcript, `easy.db` and the sidebar query are
 * the production ones; the network is replaced by a transport whose stream
 * answers with one reply frame, which the real ingress projects into the chat.
 * The auto-titler is the one double: it would otherwise make a model call, and
 * the claim here is that the chat asks for its title where a local chat does.
 *
 * THE HOSTING SIDE is the last block. There a shared chat's rows ARE written by
 * a local run, so they reach the catalogue through the hook itself; the block
 * drives that hook with the rows a hosted turn writes and reads the sidebar,
 * for a shared chat and for a team room. The paired e2e
 * (`test/a2a/conversation-round-trip.e2e.test.ts`) reads both sidebars across
 * two real instances.
 */

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const doubles = vi.hoisted(() => ({ scheduleAutoTitle: vi.fn() }));

vi.mock("../../gateway/auto-title/titler.js", () => ({ scheduleAutoTitle: doubles.scheduleAutoTitle }));

import {
  sessionIndexGet,
  sessionIndexSetParticipantCountAsync,
  type SessionIndexRow,
} from "../../chat-catalog/session-index.js";
import { recordExternalUserActivity } from "../../chat-catalog/store.js";
import {
  appendAssistantTranscriptMessage,
  appendUserTranscriptMessage,
} from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { installSessionIndexHooks } from "../../sessions/session-index-hooks.js";
import { listSidebarChats } from "../../sidebar/store.js";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../a2a.test-helpers.js";
import { ensureSelfA2aPeer, resolveImportedA2aTarget, type A2aImportedTarget } from "../service.js";
import { listA2aContextsForSession } from "../store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent } from "../store/grants.js";
import { upsertA2aPeer } from "../store/peers.js";
import { upsertA2aPublishedAgent } from "../store/publications.js";
import type { A2aTransport } from "../transport/types.js";
import { ensureA2aImportedChat } from "./local-chat.js";
import { sendA2aConversationMessage } from "./outbound.js";
import { appendA2aProjectedReply } from "./projection-append.js";

const REMOTE = createA2aTestKeys();
const IMPORTED_AGENT = "peer-acme-researcher";
const HOST_AGENT = "wanda";

let env: A2aTestEnvironment;
let chat: string;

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
  await registerA2aImportedAgent({ localAgentId: IMPORTED_AGENT, grantId: grant.grantId });
  env.writeAgentsConfig([{ id: HOST_AGENT }, { id: IMPORTED_AGENT, runtime: { type: "a2a" } }]);
  const resolved = resolveImportedA2aTarget(IMPORTED_AGENT);
  if (!resolved.ok) {
    throw new Error(`fixture could not resolve the import: ${resolved.reason}`);
  }
  return resolved.target;
}

/** A peer that answers every message with one reply frame and a finished task, each with its own ids. */
function answeringTransport(reply: string): A2aTransport {
  const turn = randomUUID();
  const finished = { status: "accepted" as const, peerTaskId: "peer-task-1", taskState: "completed" as const };
  return {
    send: async () => finished,
    stream: async (message, onEvent) => {
      onEvent({
        kind: "message",
        peerMessageId: `peer-message-${turn}`,
        peerContextId: message.correlation.peerContextId,
        peerTaskId: `peer-task-${turn}`,
        text: reply,
        envelope: { ok: false, reason: "absent" },
      });
      return { ...finished, peerTaskId: `peer-task-${turn}` };
    },
    resubscribe: async () => finished,
    cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
    fetchTask: async () => ({ status: "absent" as const }),
  };
}

/** One exchange as a person has it: the message leaves, the answer is projected, the send settles. */
async function exchange(target: A2aImportedTarget, text: string, reply: string): Promise<void> {
  let settle: (() => void) | undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const result = await sendA2aConversationMessage({
    sessionKey: chat,
    target,
    transport: answeringTransport(reply),
    text,
    idempotencyKey: `key-${randomUUID()}`,
    provenance: { kind: "external_user", sourceChannel: "webchat" },
    deps: { onSettled: () => settle?.() },
  });
  expect(result.status).toBe("started");
  await settled;
}

function row(sessionKey = chat): SessionIndexRow {
  const indexed = sessionIndexGet(sessionKey);
  if (!indexed) {
    throw new Error(`no session_index row for ${sessionKey}`);
  }
  return indexed;
}

/** The sidebar's own query, with the defaults it sends: every project, no folder. */
function sidebarKeys(): string[] {
  return listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folder: null, allProjects: true }).sessions.map(
    (entry) => entry.sessionKey,
  );
}

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-imported-catalogue-");
  // The key the chat UI mints for a new chat with an agent.
  chat = `agent:${IMPORTED_AGENT}:aa:${randomUUID()}`;
  doubles.scheduleAutoTitle.mockClear();
});

afterEach(() => {
  env.dispose();
});

describe("a chat with an imported agent", () => {
  it("is counted, previewed, titled and listed once the operator has asked and the agent has answered", async () => {
    const target = await setUpImport();
    await exchange(target, "What is the capital of Peru, please?", "The capital of Peru is Lima.");

    const indexed = row();
    expect(indexed.messageCount).toBe(2);
    expect(indexed.firstText).toBe("What is the capital of Peru, please?");
    expect(indexed.lastText).toBe("The capital of Peru is Lima.");
    expect(indexed.lastTextAt).not.toBeNull();
    expect(indexed.agentId).toBe(IMPORTED_AGENT);
    // Nobody had the chat open, so the answer is unread, as a local one would be.
    expect(indexed.unreadAgentCount).toBe(1);
    // The first title comes from the operator's words, as a local chat's does,
    // and is written through the title authority, so it lands asynchronously.
    await vi.waitFor(() => expect(row().title).toBe("What is the capital of Peru, please?"));
    // And the chat asks for its proper name where a local chat does at run end.
    expect(doubles.scheduleAutoTitle).toHaveBeenCalledWith({ sessionKey: chat });

    expect(sidebarKeys()).toContain(chat);
  });

  it("counts a follow-up and moves the preview on", async () => {
    const target = await setUpImport();
    await exchange(target, "What is the capital of Peru?", "Lima.");
    await exchange(target, "And of Chile?", "Santiago.");

    expect(listA2aContextsForSession(chat)).toHaveLength(1);
    expect(row().messageCount).toBe(4);
    expect(row().lastText).toBe("Santiago.");
    expect(row().unreadAgentCount).toBe(2);
  });

  it("counts a retried reply once, because it is written once", async () => {
    const target = await setUpImport();
    await exchange(target, "What is the capital of Peru?", "Lima.");
    const context = listA2aContextsForSession(chat)[0];
    if (!context) {
      throw new Error("no conversation for the chat");
    }
    const before = row().messageCount;

    const first = appendA2aProjectedReply({ context, text: "A late addendum.", correlationKey: "retry-1" });
    const retry = appendA2aProjectedReply({ context, text: "A late addendum.", correlationKey: "retry-1" });

    expect(first.status).toBe("appended");
    expect(retry.status).toBe("duplicate");
    expect(row().messageCount).toBe(before + 1);
    expect(row().lastText).toBe("A late addendum.");
  });

  it("heals a row left stale by the old writers on its next message, with no scan", async () => {
    const target = await setUpImport();
    // WHAT A LIVE INSTANCE HOLDS: a chat whose rows were written by the two
    // writers alone, as they were before the fix, so the transcript has the
    // exchange and the catalogue has nothing.
    await ensureA2aImportedChat({ sessionKey: chat, agentId: IMPORTED_AGENT });
    const { entry, storePath } = loadSessionEntry(chat);
    const sessionId = entry?.sessionId ?? "";
    const written = [
      appendUserTranscriptMessage({
        message: "An old question",
        savedImages: [],
        sessionKey: chat,
        sessionId,
        storePath,
        agentId: IMPORTED_AGENT,
        timestamp: Date.now(),
        createIfMissing: true,
      }),
      appendAssistantTranscriptMessage({ message: "An old answer", sessionId, storePath, agentId: IMPORTED_AGENT }),
    ];
    expect(written.every((result) => result.ok && result.messageId)).toBe(true);
    expect(row().messageCount).toBe(0);
    expect(row().lastText).toBeNull();
    expect(sidebarKeys(), "the fixture is not the stale row it claims to be").not.toContain(chat);

    await exchange(target, "Is anyone there?", "Yes, I am here.");

    // Counted from where it stood: the rows before the fix are not recounted,
    // which is what "no backfill scan" costs, and one is all the list needs.
    expect(row().messageCount).toBe(2);
    expect(row().lastText).toBe("Yes, I am here.");
    expect(row().lastTextAt).not.toBeNull();
    await vi.waitFor(() => expect(row().title).toBe("Is anyone there?"));
    expect(sidebarKeys()).toContain(chat);
  });
});

describe("the hosting side", () => {
  /** The before_message_write handler a local run fires for every row it writes. */
  function runHook(): (event: unknown, ctx: unknown) => void {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    installSessionIndexHooks({
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
      logger: { warn: () => undefined, info: () => undefined, error: () => undefined, debug: () => undefined },
    } as unknown as Parameters<typeof installSessionIndexHooks>[0]);
    const hook = handlers.get("before_message_write");
    if (!hook) {
      throw new Error("the index hooks registered no before_message_write handler");
    }
    return (event, ctx) => void hook(event, ctx);
  }

  /** What admission writes, then the two rows a hosted turn writes: the peer's words and the agent's answer. */
  async function hostedTurn(sessionKey: string, words: string, answer: string): Promise<void> {
    await recordExternalUserActivity({ sessionKey, agentId: HOST_AGENT });
    const hook = runHook();
    const ctx = { sessionKey, agentId: HOST_AGENT };
    hook(
      {
        message: {
          role: "user",
          content: words,
          provenance: { kind: "remote_peer", sourceChannel: "a2a", continuationId: "grant-1:ctx-1" },
        },
      },
      ctx,
    );
    hook({ message: { role: "assistant", content: [{ type: "text", text: answer }] } }, ctx);
  }

  it("lists a shared chat with its counts", async () => {
    const hosted = `agent:${HOST_AGENT}:a2a:0123456789abcdef`;
    await hostedTurn(hosted, "Could you check the forecast?", "It will rain tomorrow.");

    expect(row(hosted).messageCount).toBe(2);
    expect(row(hosted).lastText).toBe("It will rain tomorrow.");
    expect(row(hosted).chatKind).toBe("chat");
    expect(sidebarKeys()).toContain(hosted);
  });

  it("lists a team room with its counts and its room marker", async () => {
    const room = `agent:${HOST_AGENT}:a2a:fedcba9876543210`;
    await hostedTurn(room, "Morning, everyone.", "Good morning to you both.");
    await sessionIndexSetParticipantCountAsync(room, 2);

    const listed = listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folder: null, allProjects: true }).sessions.find(
      (entry) => entry.sessionKey === room,
    );
    expect(listed).toMatchObject({ room: "team", participantCount: 2 });
    expect(row(room).messageCount).toBe(2);
  });
});
