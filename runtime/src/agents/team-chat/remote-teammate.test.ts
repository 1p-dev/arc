/**
 * A teammate call whose target runs on another instance.
 *
 * THE CASE THAT BITES is `sends into the requester's OWN chat, so the answer
 * comes back as input`. Everything the teammate arm is for turns on one
 * argument: the conversation row names the SENDING agent, so the ingress reads
 * the peer's answer as input and wakes it, rather than projecting it into a
 * chat nobody is watching. A remote arm that passed the imported agent there
 * would send the message perfectly well and silently lose every answer.
 *
 * ITS INVERSION IS BESIDE IT: an ordinary local agent must reach none of this,
 * because `kind: "local"` is every teammate call that exists today.
 *
 * The store, the roster and the execution resolver are real; only the send
 * itself is injected, because what this module decides is WHICH send to make
 * and with what, and `conversation/outbound.test.ts` is where the send's own
 * behaviour is pinned through the real collaborator.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nameAgentsForTests } from "../../../test/helpers/agent-cards.js";
import { createA2aTestEnvironment, createA2aTestKeys, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { resolveA2aOutboundAuthor } from "../../a2a/conversation/outbound.js";
import { getA2aInstanceTransfer, resetA2aInstanceTransferForTests } from "../../a2a/files/instance-transfer-adapter.js";
import { ensureSelfA2aPeer } from "../../a2a/service.js";
import { openA2aContext } from "../../a2a/store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent, revokeA2aGrant } from "../../a2a/store/grants.js";
import { upsertA2aPeer } from "../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../a2a/store/publications.js";
import type { A2aContext } from "../../a2a/store/types.js";
import { setA2aTransport, type A2aOutboundMessage, type A2aTransport } from "../../a2a/transport/types.js";
import { A2A_TWO_INSTANCE_TEST_ENV } from "../../a2a/two-instance-test-mode.js";
import { resolvePlayerOneWorkspacesDir } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../../sessions/team-chat.js";
import { workspaceCreate } from "../../workspaces/manager.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { answerRemoteTeammateAction, namesARemoteTeammate } from "./remote-teammate.js";
import { resolveAgentChatToolContext } from "./target.js";

/** What the `teammate` tool needs to be built at all; the arm reads none of it. */
const TOOL_CONFIG = {
  tools: {
    sessions: { visibility: "all" },
    agentToAgent: { enabled: true, allow: ["main"] },
  },
} as PlayerOneConfig;

const REMOTE_KEYS = createA2aTestKeys();
const IMPORTED = "acme-researcher";
const COORDINATOR = "wanda";
const COORDINATOR_CHAT = `agent:${COORDINATOR}:main`;

/**
 * A bound transport, because `resolveA2aExecution` answers `remote` only when
 * this process can actually reach the peer -- with none bound it answers
 * `no_transport`, which is a refusal and is the right answer for a runtime that
 * cannot call anybody. The send itself is injected, so nothing here is ever
 * called; what it proves is that the roster row is reachable.
 */
const BOUND_TRANSPORT = { carriesFiles: true } as unknown as A2aTransport;

let env: A2aTestEnvironment;
/** Every argument bag the send was handed, so "with what" is assertable. */
let sends: Array<Record<string, unknown>>;
let grantId: string;

/** A conversation row the way the store would answer one, for the chain read-back. */
function contextRow(hop: number): A2aContext {
  return {
    contextKey: `${grantId}:ctx-teammate`,
    grantId,
    role: "client",
    peerContextId: "ctx-teammate",
    localSessionKey: COORDINATOR_CHAT,
    localAgentId: COORDINATOR,
    chain: { id: "chain-1", hop },
    returnRoute: { delivery: { deliver: false } },
    state: "active",
    createdAtMs: 1,
    updatedAtMs: 1,
  };
}

function deps(hopOnRow = 3) {
  return {
    send: async (params: Record<string, unknown>) => {
      sends.push(params);
      return { status: "started" as const, context: contextRow(1) };
    },
    // The row as the STORE holds it, which is a hop further on than the object
    // the send returned: that is the whole point of reading it back.
    readContext: () => contextRow(hopOnRow),
  } as unknown as Parameters<typeof answerRemoteTeammateAction>[0]["deps"];
}

function context() {
  return resolveAgentChatToolContext({ agentSessionKey: COORDINATOR_CHAT });
}

beforeEach(async () => {
  sends = [];
  env = createA2aTestEnvironment("a2a-remote-teammate-");
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE_KEYS.publicKey, label: "acme" });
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
  grantId = grant.grantId;
  await registerA2aImportedAgent({ localAgentId: IMPORTED, grantId: grant.grantId });
  env.writeAgentsConfig([{ id: COORDINATOR }, { id: IMPORTED, runtime: { type: "a2a" } }]);
  setA2aTransport(BOUND_TRANSPORT);
});

afterEach(() => {
  setA2aTransport(null);
  env.dispose();
});

describe("who the other side is told is speaking", () => {
  it("hands the sending agent's name down, so the message does not cross under a person's role word", async () => {
    // The config the turn was built with, handed over as the tool hands it:
    // the loaded config is cached across a file write within one process.
    // Its name is its contact card's, in this test's own state directory.
    nameAgentsForTests({ [COORDINATOR]: "Wanda" });
    const named = { agents: { list: [{ id: COORDINATOR }] } } as PlayerOneConfig;

    await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, message: "please look this up" },
      context: resolveAgentChatToolContext({ agentSessionKey: COORDINATOR_CHAT, config: named }),
      deps: deps(),
    });

    expect(sends[0]?.agentDisplayName).toBe("Wanda");
    // And the wire's author is built from it: an agent, by its name.
    expect(
      resolveA2aOutboundAuthor({
        provenance: { kind: "inter_session", sourceSessionKey: COORDINATOR_CHAT, sourceTool: "teammate" },
        agentDisplayName: "Wanda",
      }),
    ).toEqual({ kind: "agent", displayName: "Wanda" });
  });

  it("sends no name rather than the agent's id, which is this instance's own", async () => {
    await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, message: "please look this up" },
      context: context(),
      deps: deps(),
    });

    expect(sends[0]).not.toHaveProperty("agentDisplayName");
  });
});

describe("a teammate message to an agent on another instance", () => {
  it("sends into the requester's OWN chat, so the answer comes back as input", async () => {
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, message: "please look this up" },
      context: context(),
      deps: deps(),
    });

    expect(answer.kind, JSON.stringify(answer)).toBe("answered");
    expect(sends).toHaveLength(1);
    // The two that decide whether any answer ever reaches the sender.
    expect(sends[0]?.sessionKey).toBe(COORDINATOR_CHAT);
    expect(sends[0]?.chat).toEqual({ kind: "local_agent", localAgentId: COORDINATOR });
    expect(sends[0]?.text).toBe("please look this up");
    // HOW THE MODEL IS TOLD TO CONTINUE IT. The local arm's `sessionKey` is the
    // TARGET's, the one to pass back to `send`; this arm once answered the
    // requester's own key there, and a model following the contract would have
    // addressed itself. A remote teammate is named by `agentId` and has no
    // session key on this instance to give.
    if (answer.kind !== "answered") {
      return;
    }
    expect(answer.payload).not.toHaveProperty("sessionKey");
    expect(answer.payload).toMatchObject({ remote: true, agentId: IMPORTED });
  });

  it("answers the hop accounting from the conversation's own durable chain", async () => {
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, message: "hello" },
      context: context(),
      deps: deps(7),
    });

    if (answer.kind !== "answered") {
      throw new Error(`expected a send, got ${JSON.stringify(answer)}`);
    }
    // READ BACK FROM THE STORE, not taken from the object the send returned:
    // the send advances the chain after the row was resolved, so answering from
    // the stale object would tell the model it has a hop it has just spent.
    expect(answer.payload.hopsRemaining).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS - 7);
    expect(answer.payload.maxHops).toBe(TEAM_CHAT_MAX_CAUSAL_HOPS);
    expect(answer.payload.status).toBe("accepted");
  });

  it("leaves an ordinary local agent completely alone, which is every call today", async () => {
    // The inversion. Without it the cases above pass against a branch that
    // swallowed every teammate call in the product.
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: COORDINATOR, message: "hello" },
      context: context(),
      deps: deps(),
    });

    expect(answer.kind).toBe("local");
    expect(sends, "a local teammate call was sent over A2A").toEqual([]);
  });

  it("leaves a call that names no agentId alone, because no other form can reach a remote agent", async () => {
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { sessionKey: "agent:wanda:subagent:x", message: "hello" },
      context: context(),
      deps: deps(),
    });

    expect(answer.kind).toBe("local");
  });

  // Once `send` may name a remote agent by `agentId`, a call carrying a local
  // address as well names two targets, and this arm runs above every local
  // lookup. Resolving that in the remote one's favour would send words meant
  // for a session on this instance to another one.
  for (const localAddress of ["sessionKey", "label", "threadId"]) {
    it(`refuses a remote agentId that arrives with a ${localAddress}, and nothing leaves`, async () => {
      const answer = await answerRemoteTeammateAction({
        action: "send",
        args: { agentId: IMPORTED, [localAddress]: "agent:wanda:subagent:x", message: "for the local one" },
        context: context(),
        deps: deps(),
      });

      expect(answer.kind, JSON.stringify(answer)).toBe("refused");
      if (answer.kind !== "refused") {
        return;
      }
      expect(answer.error).toContain(localAddress);
      expect(answer.error).toContain("runs on another instance");
      expect(sends, "an ambiguous call crossed to the other instance").toEqual([]);
    });
  }

  // Arc: on start, label names the session start creates here. For an agent on
  // another instance there is none, and the refusal says so rather than calling
  // the label an address.
  it("refuses a remote start that names a label, saying there is no session here to give it", async () => {
    const answer = await answerRemoteTeammateAction({
      action: "start",
      args: { agentId: IMPORTED, label: "release-notes-writer", message: "take this on" },
      context: context(),
      deps: deps(),
    });

    expect(answer.kind, JSON.stringify(answer)).toBe("refused");
    if (answer.kind !== "refused") {
      return;
    }
    expect(answer.error).toContain("label names a session started on this one");
    expect(answer.error).not.toContain("addresses a session");
    expect(sends).toEqual([]);
  });

  // Arc: pinned files and texts, kept skills and loaded tools are read and
  // loaded on this instance, and compaction settings are written on a row
  // here. Handed to an agent on another one they would be dropped in silence.
  for (const handOver of ["pinnedFiles", "pinnedText", "skills", "tools", "compaction", "project"]) {
    it(`refuses a remote start that hands over ${handOver}, and nothing leaves`, async () => {
      const answer = await answerRemoteTeammateAction({
        action: "start",
        args: { agentId: IMPORTED, [handOver]: ["arc/DIRECTIVE.md"], message: "take this on" },
        context: context(),
        deps: deps(),
      });

      expect(answer.kind, JSON.stringify(answer)).toBe("refused");
      if (answer.kind !== "refused") {
        return;
      }
      expect(answer.error).toContain(handOver);
      expect(answer.error).toContain("runs on another instance");
      expect(sends, "a hand-over crossed to the other instance and was dropped").toEqual([]);
    });
  }

  // A-1125-54: `project` files a chat on THIS instance; to an agent on another it would be dropped in silence too.
  it("refuses a remote send that names a project, and nothing leaves", async () => {
    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, project: "Harness Testing", message: "hello" },
      context: context(),
      deps: deps(),
    });

    expect(answer.kind, JSON.stringify(answer)).toBe("refused");
    expect(sends).toEqual([]);
  });

  it("gives the connection's own reason when the grant is revoked, not a thread sentence", async () => {
    await revokeA2aGrant(grantId);

    const answer = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, message: "hello" },
      context: context(),
      deps: deps(),
    });

    expect(answer.kind).toBe("refused");
    if (answer.kind !== "refused") {
      return;
    }
    expect(answer.error).toContain("revoked");
    expect(sends, "a revoked grant still reached the transport").toEqual([]);
  });
});

describe("waiting for an agent on another instance", () => {
  // `wait` never blocks here: there is no local run to wait on. It says for how
  // long a late answer is still welcome in this chat, and returns at once.
  let windows: Array<{ sessionKey: string; forMs: number }>;
  const HOUR_MS = 60 * 60 * 1000;

  function waitDeps(until: number | null = 1_800_000_000_000) {
    return {
      ...deps(),
      setReplyWindow: async (params: { sessionKey: string; forMs: number }) => {
        windows.push(params);
        return params.forMs === 0 ? 0 : until;
      },
    } as unknown as Parameters<typeof answerRemoteTeammateAction>[0]["deps"];
  }

  /** The conversation a real send would have opened from the coordinator's chat. */
  async function conversing(): Promise<void> {
    await openA2aContext({
      grantId,
      role: "client",
      peerContextId: "ctx-teammate",
      localSessionKey: COORDINATOR_CHAT,
      localAgentId: COORDINATOR,
      returnRoute: { delivery: { deliver: false } },
    });
  }

  beforeEach(() => {
    windows = [];
  });

  it("sets the requester's own chat's window for the hours asked, and answers at once", async () => {
    await conversing();
    const answer = await answerRemoteTeammateAction({
      action: "wait",
      args: { agentId: IMPORTED, hours: 48 },
      context: context(),
      deps: waitDeps(),
    });

    expect(windows).toEqual([{ sessionKey: COORDINATOR_CHAT, forMs: 48 * HOUR_MS }]);
    expect(answer).toEqual({
      kind: "answered",
      payload: {
        status: "waiting",
        agentId: IMPORTED,
        remote: true,
        repliesAllowedUntil: new Date(1_800_000_000_000).toISOString(),
        maxHours: 168,
      },
    });
    expect(sends, "a wait sent something").toEqual([]);
  });

  it("asks for a day when no hours are named, and closes on zero", async () => {
    await conversing();
    await answerRemoteTeammateAction({
      action: "wait",
      args: { agentId: IMPORTED },
      context: context(),
      deps: waitDeps(),
    });
    const closed = await answerRemoteTeammateAction({
      action: "wait",
      args: { agentId: IMPORTED, hours: 0 },
      context: context(),
      deps: waitDeps(),
    });

    expect(windows.map((window) => window.forMs)).toEqual([24 * HOUR_MS, 0]);
    expect(closed).toMatchObject({ kind: "answered", payload: { status: "closed", repliesAllowedUntil: null } });
  });

  it("refuses in words when this chat has not messaged that agent, and sets nothing", async () => {
    const answer = await answerRemoteTeammateAction({
      action: "wait",
      args: { agentId: IMPORTED, hours: 4 },
      context: context(),
      deps: waitDeps(),
    });

    expect(answer.kind).toBe("refused");
    expect(answer.kind === "refused" ? answer.error : "").toContain("has not messaged");
    expect(windows).toEqual([]);
  });

  it("is not offered for a local teammate by the tool, whose reply wakes the sender anyway", async () => {
    const tool = createTeammateTool({ agentSessionKey: COORDINATOR_CHAT, config: TOOL_CONFIG });

    await expect(tool.execute("wait-local", { action: "wait", agentId: COORDINATOR, hours: 1 })).resolves.toMatchObject(
      {
        details: { status: "error", error: expect.stringContaining("connected instance") },
      },
    );
  });

  it("is let through by the tool for a remote agent", async () => {
    await conversing();
    const tool = createTeammateTool({ agentSessionKey: COORDINATOR_CHAT, config: TOOL_CONFIG });

    const result = await tool.execute("wait-remote", { action: "wait", agentId: IMPORTED, hours: 2 });

    // The tool's own sentence is ABSENT from the field the case above proves
    // carries it. What the runtime then answers in this fixture is not the
    // point: the arm's behaviour is pinned above, through the arm.
    const details = (result.details ?? {}) as { error?: unknown };
    expect(typeof details.error === "string" ? details.error : "").not.toContain("connected instance");
  });
});

describe("the actions a conversation with no local thread cannot answer", () => {
  // A remote teammate exchange deliberately has no `threadId`: a thread row is
  // keyed on a local target session key, and minting one would be a second
  // owner of the conversation's identity. So these refuse, and each sentence
  // says what is true and what to do instead rather than "not supported".
  for (const action of ["status", "open", "set-label", "post"]) {
    it(`refuses ${action} in words, and says why`, async () => {
      const answer = await answerRemoteTeammateAction({
        action,
        args: { agentId: IMPORTED, message: "hello", newLabel: "x" },
        context: context(),
        deps: deps(),
      });

      expect(answer.kind, JSON.stringify(answer)).toBe("refused");
      if (answer.kind !== "refused") {
        return;
      }
      expect(answer.error).toContain("runs on another instance");
      // NOT the `direct_chat_only` sentence. That one says this way in is not
      // available yet, which stops being true the moment the send above works.
      expect(answer.error, "the stale refusal sentence came back").not.toContain("This way in is not available yet");
      expect(sends, `${action} reached the transport`).toEqual([]);
    });
  }

  /**
   * THE DOOR THE SENTENCES ABOVE SEND AN AGENT THROUGH, and it was shut.
   *
   * `open` and `post` tell an agent to use `action=send` with this `agentId`.
   * The `teammate` TOOL validates its arguments above the runtime, and its two
   * rules for `send` -- a `sessionKey` or a `label` is required, and `agentId`
   * is not accepted -- are about addressing an existing LOCAL session. A remote
   * teammate has none of the three by design, so every continuation of a remote
   * conversation was refused with "sessionKey or label is required for send."
   * before `answerRemoteTeammateAction` ever ran.
   *
   * Found by the paired journey (`test/a2a/teammate-journey.e2e.test.ts`),
   * which is the only place the two halves meet: the arm's own suite injects
   * the tool's arguments and the tool's own suite has no imported agent.
   */
  describe("the teammate tool's own argument rules", () => {
    it("lets action=send name a remote agent, which is the only way to continue one", async () => {
      expect(namesARemoteTeammate(IMPORTED), "the fixture registered no remote agent").toBe(true);
      const tool = createTeammateTool({ agentSessionKey: COORDINATOR_CHAT, config: TOOL_CONFIG });

      const result = await tool.execute("send-remote", { action: "send", agentId: IMPORTED, message: "hello" });

      // It reached the arm rather than the argument rules. The arm answers on
      // the real send here, which has no peer to reach in this process, so what
      // is asserted is that the answer is never the local rules' words.
      //
      // READ FROM `details.error`, THE FIELD THE CASE BELOW PROVES CARRIES THEM.
      // The first version read the rendered content and asserted the sentences
      // ABSENT from it; the rendered content never holds them, so it passed
      // whatever the tool did, and the mutation that put the local rules back
      // stayed green. An absence is only evidence beside a presence in the same
      // place, and the local case is that presence.
      const details = (result.details ?? {}) as { error?: unknown };
      const refusal = typeof details.error === "string" ? details.error : "";
      expect(refusal, "the tool refused before the remote arm was asked").not.toContain(
        "sessionKey or label is required for send.",
      );
      expect(refusal, "the tool refused before the remote arm was asked").not.toContain(
        "send does not accept agentId.",
      );
    });

    it("still holds both rules for an ordinary local agent, which is every call today", async () => {
      expect(namesARemoteTeammate(COORDINATOR)).toBe(false);
      const tool = createTeammateTool({ agentSessionKey: COORDINATOR_CHAT, config: TOOL_CONFIG });

      await expect(tool.execute("send-local-1", { action: "send", message: "hello" })).resolves.toMatchObject({
        details: { status: "error", error: "sessionKey or label is required for send." },
      });
      await expect(
        tool.execute("send-local-2", {
          action: "send",
          agentId: COORDINATOR,
          sessionKey: `agent:${COORDINATOR}:other`,
          message: "hello",
        }),
      ).resolves.toMatchObject({
        details: { status: "error", error: expect.stringContaining("send does not accept agentId.") },
      });
    });
  });
});

/**
 * What a remote send leaves in the sender's own chat: the outgoing row a local
 * send leaves, written by the same tool-result guard from the same descriptor,
 * so the teammate card draws "<sender> → <imported agent>". Live on 2026-09-22
 * the chat showed the other side's answers and never what was asked.
 *
 * THE REAL SEND, through the tool the model calls. The tool builds its own
 * runtime and takes no deps, so what stands in is the transport: a peer that
 * took the message and is still working on it, which is every send's state
 * when the tool answers. Nothing is module-mocked, so this file passes alone.
 */
describe("the row a teammate message to another instance leaves", () => {
  /** A peer that has the message and has not answered yet. */
  const THINKING_PEER = {
    carriesFiles: true,
    stream: () => new Promise(() => {}),
  } as unknown as A2aTransport;

  /** The tool's answer as the session writes it, and the rows that land. */
  async function rowsAfter(args: Record<string, unknown>): Promise<AgentMessage[]> {
    // The sender has to be a registered agent to use the tool at all.
    const config = {
      ...TOOL_CONFIG,
      agents: { list: [{ id: COORDINATOR }, { id: IMPORTED, runtime: { type: "a2a" } }] },
    } as PlayerOneConfig;
    const tool = createTeammateTool({ agentSessionKey: COORDINATOR_CHAT, config });
    const result = await tool.execute("call-remote", args);
    const sm = guardSessionManager(SessionManager.inMemory());
    const append = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    append({
      role: "assistant",
      content: [{ type: "toolCall", id: "call-remote", name: "teammate", arguments: args }],
    } as AgentMessage);
    append({
      role: "toolResult",
      toolCallId: "call-remote",
      toolName: "teammate",
      content: result.content,
      details: result.details,
    } as AgentMessage);
    return sm
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: AgentMessage }).message);
  }

  function outgoingRows(rows: AgentMessage[]) {
    return rows.filter(
      (row) =>
        row.role === "user" &&
        (row as unknown as { teamChat?: { direction?: string } }).teamChat?.direction === "outgoing",
    );
  }

  for (const [action, extra] of [
    ["start", { title: "Looking something up" }],
    ["send", {}],
  ] as const) {
    it(`leaves exactly one outgoing row naming the imported agent on ${action}`, async () => {
      setA2aTransport(THINKING_PEER);

      const rows = await rowsAfter({ action, agentId: IMPORTED, message: "please look this up", ...extra });

      const sent = outgoingRows(rows);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        content: "please look this up",
        teamChat: {
          fromAgentId: COORDINATOR,
          fromSessionKey: COORDINATOR_CHAT,
          toAgentId: IMPORTED,
          direction: "outgoing",
        },
        provenance: { kind: "inter_session", sourceSessionKey: COORDINATOR_CHAT, sourceTool: "teammate" },
      });
      // No session here for the imported agent, so none is named: a card never
      // links into a chat that does not exist.
      expect((sent[0] as unknown as { teamChat: Record<string, unknown> }).teamChat.toSessionKey).toBeUndefined();
    });
  }

  /**
   * ITS FILES, THE WAY A DIRECT CHAT SENDS THEM. Live on 2026-09-23 this arm
   * handed the raw text to the send, and the host read a `workspace://` link it
   * could not open. The REAL preparation, the real transfer component and the
   * agent's real workspace; only the peer is a double, which records what it
   * was handed and has not answered yet.
   */
  describe("a message that names a file", () => {
    const ENV_NAMES = [
      "PLAYER_ONE_GATEWAY_PUBLIC_URL",
      A2A_TWO_INSTANCE_TEST_ENV,
      "PLAYER_ONE_TEST_HARNESS_PROVIDER",
    ] as const;
    const previousEnv = new Map<string, string | undefined>();
    let crossed: A2aOutboundMessage[];
    let workspace: { id: string; localPath: string };

    beforeEach(async () => {
      crossed = [];
      getPlayerOneDb();
      const root = path.resolve(resolvePlayerOneWorkspacesDir());
      const temps = [path.resolve(os.tmpdir()), fs.realpathSync.native(os.tmpdir())];
      if (!temps.some((temp) => root.startsWith(`${temp}${path.sep}`))) {
        throw new Error("the workspaces root is not under the temp directory; refusing to provision anything here");
      }
      workspace = await workspaceCreate({
        name: "coordinator workspace",
        localPath: path.join(env.directory, "workspaces", COORDINATOR),
        agentId: COORDINATOR,
        projectLinkMode: "owner-managed",
      });
      for (const name of ENV_NAMES) {
        previousEnv.set(name, process.env[name]);
      }
      // Nothing is fetched, so nothing listens here: an offer only needs an address to name.
      process.env.PLAYER_ONE_GATEWAY_PUBLIC_URL = "http://127.0.0.1:9";
      process.env[A2A_TWO_INSTANCE_TEST_ENV] = "1000";
      process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
      setA2aTransport({
        carriesFiles: true,
        stream: (message: A2aOutboundMessage) => {
          crossed.push(message);
          return new Promise(() => {});
        },
      } as unknown as A2aTransport);
    });

    afterEach(async () => {
      await (await getA2aInstanceTransfer())?.notices.idle();
      await resetA2aInstanceTransferForTests();
      for (const [name, value] of previousEnv) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });

    function writeFile(relativePath: string, bytes: string): string {
      const absolute = path.join(workspace.localPath, relativePath);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, bytes);
      return `workspace://${workspace.id}/${relativePath}`;
    }

    /** The one message the peer was handed. The send hands it over before the tool answers. */
    function whatCrossed(): A2aOutboundMessage {
      expect(crossed).toHaveLength(1);
      return crossed[0];
    }

    it("offers the file with the message and sends its name, and the outgoing row keeps the link", async () => {
      const link = writeFile("out/mai-random-test.txt", "random bytes");
      const message = `Here's the random test file: [mai-random-test.txt](${link})`;

      const rows = await rowsAfter({ action: "send", agentId: IMPORTED, message });

      const sent = whatCrossed();
      expect(sent.text).toBe("Here's the random test file: mai-random-test.txt");
      expect(sent.files).toHaveLength(1);
      const part = sent.files?.[0];
      // A set is offered whole: the part is the transfer offer, not a per-file part.
      expect(part && "offer" in part ? part.offer : undefined).toMatchObject({
        fileCount: 1,
        totalBytes: "random bytes".length,
      });
      // What the agent wrote, link and all, in its own chat.
      expect(outgoingRows(rows)).toMatchObject([{ content: message }]);
    });

    it("says a file that cannot be offered is not sent, sends no set, and keeps the words", async () => {
      const message = `See workspace://${workspace.id}/out/never-written.txt please`;

      const rows = await rowsAfter({ action: "send", agentId: IMPORTED, message });

      const sent = whatCrossed();
      expect(sent.text).toBe("See never-written.txt (not sent) please");
      expect(sent.files).toBeUndefined();
      expect(outgoingRows(rows)).toMatchObject([{ content: message }]);
    });

    it("sends a message that names no file exactly as written, with no set", async () => {
      await rowsAfter({ action: "start", agentId: IMPORTED, message: "no files here", title: "Asking" });

      const sent = whatCrossed();
      expect(sent.text).toBe("no files here");
      expect(sent.files).toBeUndefined();
    });
  });

  it("leaves no row for a send the connection refused", async () => {
    setA2aTransport(THINKING_PEER);
    await revokeA2aGrant(grantId);

    const rows = await rowsAfter({ action: "send", agentId: IMPORTED, message: "please look this up" });

    expect(rows.map((row) => row.role)).toEqual(["assistant", "toolResult"]);
    expect(outgoingRows(rows)).toHaveLength(0);
  });

  it("leaves no row for a send that failed: the tool answers no result to write one from", async () => {
    setA2aTransport({
      carriesFiles: true,
      stream: () => {
        throw new Error("the transport fell over");
      },
    } as unknown as A2aTransport);

    await expect(rowsAfter({ action: "send", agentId: IMPORTED, message: "please look this up" })).rejects.toThrow(
      "the transport fell over",
    );
  });

  it("refuses a send to another Arc once the turn chain reaches 500 hops, as before", async () => {
    let crossed = 0;
    setA2aTransport({
      carriesFiles: true,
      stream: () => {
        crossed += 1;
        return new Promise(() => {});
      },
    } as unknown as A2aTransport);
    // Register the sender as `rowsAfter` does so requester-access passes and the remote hop-limit guard answers.
    const config = {
      ...TOOL_CONFIG,
      agents: { list: [{ id: COORDINATOR }, { id: IMPORTED, runtime: { type: "a2a" } }] },
    } as PlayerOneConfig;
    const parentChain = { id: "chain-remote", hop: TEAM_CHAT_MAX_CAUSAL_HOPS };
    const direct = await answerRemoteTeammateAction({
      action: "send",
      args: { agentId: IMPORTED, message: "Still bounded across Arcs" },
      context: resolveAgentChatToolContext({ agentSessionKey: COORDINATOR_CHAT, config }),
      parentChain,
      deps: deps(),
    });
    expect(direct).toMatchObject({
      kind: "refused",
      hopLimit: true,
      error: expect.stringContaining("500-hop loop limit"),
    });

    const tool = createTeammateTool({
      agentSessionKey: COORDINATOR_CHAT,
      config,
      teamChatChain: parentChain,
    });

    const result = await tool.execute("remote-at-limit", {
      action: "send",
      agentId: IMPORTED,
      message: "Still bounded across Arcs",
    });

    expect(result.details).toMatchObject({
      status: "error",
      hopsRemaining: 0,
      error: expect.stringContaining("500-hop loop limit"),
    });
    expect(sends).toHaveLength(0);
    expect(crossed).toBe(0);
  });
});
