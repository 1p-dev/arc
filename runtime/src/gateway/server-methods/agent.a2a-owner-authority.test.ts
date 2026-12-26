import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTER_SESSION_NOT_STATED } from "../../sessions/input-provenance.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * A peer's turn through the `agent` RPC, and what it is allowed to be.
 *
 * TWO THINGS THAT WERE TRUE TOGETHER. `resolveSessionOwnerAuthority` suppressed
 * the session-stamp arm only for a DECLARED `external_user`, and `remote_peer`
 * is deliberately a fourth kind rather than a reuse of that one -- so a peer's
 * turn into a stamped session resolved `isOwner: true, source: "session-stamp"`
 * and the run was registered with the owner-only tools. And this method, unlike
 * `chat.send`, had no hosted-conversation guard at all, so one admin-scoped
 * local turn into `agent:<published>:a2a:<digest>` stamped that session for
 * good -- which is what made the first defect reachable rather than theoretical.
 *
 * Both are pinned here through the REAL owner-authority resolver and the REAL
 * conversation store: the only thing stubbed is the run itself
 * (`agentCommandFromIngress`), which is what lets the case read the
 * `senderIsOwner` the method resolved.
 *
 * AND A PEER'S TEXT IS NEVER A COMMAND (#773). `/model x` anywhere in a peer's
 * message reached the run with inline directives on, which switches the host
 * chat's model, and `/reset` matched the reset command, which the queue's
 * write-scoped dispatch then refused, so the peer's message was dropped rather
 * than read. The reset service is stubbed too, so a reset that would have
 * happened is seen rather than performed.
 */

const commandSpy = vi.hoisted(() => vi.fn());
const resetSpy = vi.hoisted(() => vi.fn());
const participationSpy = vi.hoisted(() => vi.fn(async () => null));
const sessionEntry = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
const principal = vi.hoisted(() => ({ jailed: false }));

vi.mock("../../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: participationSpy,
}));

// Whether the hosted agent is jailed, with whose grant is behind the chat,
// decides its crossing: a jailed agent's reply on a public link crosses by
// itself (`capture`); everywhere else only an explicit send crosses (`send`).
// See `a2a/conversation/hosted-turn.ts`.
vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  isAgentJailed: () => principal.jailed,
}));

vi.mock("../../commands/agent.js", () => ({
  agentCommand: commandSpy,
  agentCommandFromIngress: commandSpy,
}));

vi.mock("../session-reset-service.js", () => ({
  performGatewaySessionReset: resetSpy,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: "/tmp/a2a-owner-authority/sessions.json",
      entry: {
        sessionId: "session-a2a-owner-authority",
        sessionFile: "/tmp/a2a-owner-authority/session.jsonl",
        ...sessionEntry.value,
      },
      canonicalKey: rawKey,
    }),
  };
});

const { agentHandlers } = await import("./agent.js");
const { createA2aTestEnvironment, createA2aTestKeys } = await import("../../a2a/a2a.test-helpers.js");
const { ensureSelfA2aPeer } = await import("../../a2a/service.js");
const { createA2aGrant } = await import("../../a2a/store/grants.js");
const { openA2aContext } = await import("../../a2a/store/contexts.js");
const { A2A_LOCAL_ONLY_RETURN_ROUTE } = await import("../../a2a/conversation/return-route.js");
const { upsertA2aPeer } = await import("../../a2a/store/peers.js");
const { upsertA2aPublishedAgent } = await import("../../a2a/store/publications.js");
const { A2A_OPEN_GRANTEE_PEER_ID } = await import("../../a2a/open/types.js");
const { buildMcpHarnessRemoteAuthor, buildNoticeRemoteAuthor, buildVisitorRemoteAuthor } =
  await import("../../sessions/remote-author.js");

type A2aTestEnvironment = ReturnType<typeof createA2aTestEnvironment>;

const REMOTE = createA2aTestKeys();

/** The hosted chat's key shape, which is what the guard reads before the store. */
const HOSTED_SESSION_KEY = "agent:general:a2a:0123456789abcdef";

let env: A2aTestEnvironment;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    addChatRun: vi.fn(),
    getSessionEventSubscriberConnIds: () => new Set<string>(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function invokeAgent(params: Record<string, unknown>, client?: Record<string, unknown>) {
  const respond = vi.fn();
  await agentHandlers.agent({
    params: { idempotencyKey: `agent-${Math.random()}`, ...params } as never,
    respond: respond as never,
    req: { type: "req", id: `agent-${Math.random()}`, method: "agent" },
    client: (client ?? null) as never,
    isWebchatConnect: () => false,
    context: createContext(),
  });
  return respond;
}

function refusal(respond: ReturnType<typeof vi.fn>) {
  return respond.mock.calls[0]?.[2] as { message?: string; details?: { reason?: string } } | undefined;
}

type DispatchedRun = {
  senderIsOwner?: boolean;
  ownerAuthoritySource?: string;
  parseInlineDirectives?: boolean;
  message?: string;
};

/** What the run was registered with, which is the fact tool policy reads. */
function dispatchedRun(): DispatchedRun {
  const ingressOpts = commandSpy.mock.calls[0]?.[0] as DispatchedRun | undefined;
  if (!ingressOpts) {
    throw new Error("no run was dispatched");
  }
  return ingressOpts;
}

/**
 * A hosted conversation on this instance, as a peer's first message opens one.
 * `publicLink` puts the reserved `@open` grantee behind it, which is what a
 * visitor's chat on a public link is.
 */
async function openHostedConversation(options: { publicLink?: boolean } = {}): Promise<void> {
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  const peer = await upsertA2aPeer({ publicKey: REMOTE.publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({ hostPeerId: self.peer.peerId, hostAgentId: "general" });
  const grant = await createA2aGrant({
    direction: "export",
    granteePeerId: options.publicLink ? A2A_OPEN_GRANTEE_PEER_ID : peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await openA2aContext({
    grantId: grant.grantId,
    role: "server",
    peerContextId: "peer-context-1",
    localSessionKey: HOSTED_SESSION_KEY,
    localAgentId: "general",
    returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
  });
}

beforeEach(() => {
  commandSpy.mockReset();
  commandSpy.mockResolvedValue({ runId: "run-1" });
  resetSpy.mockReset();
  resetSpy.mockImplementation(async ({ key }: { key: string }) => ({
    ok: true,
    key,
    entry: { sessionId: "session-after-reset" },
  }));
  sessionEntry.value = {};
  principal.jailed = false;
  env = createA2aTestEnvironment("a2a-owner-authority-");
  env.writeAgentsConfig([{ id: "general", default: true }]);
});

afterEach(() => {
  env.dispose();
});

describe("owner authority on a peer's turn", () => {
  it("is false in a session that carries the sticky stamp", async () => {
    sessionEntry.value = { ownerAuthority: true };

    // Through the A2A door's own connection, which may state a peer's provenance (`allowRemoteAuthorAttribution`).
    await invokeAgent(
      {
        sessionKey: "agent:general:main",
        message: "what is the quarterly figure?",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
      { internal: { allowRemoteAuthorAttribution: true } },
    );

    expect(dispatchedRun().senderIsOwner).toBe(false);
    expect(dispatchedRun().ownerAuthoritySource).toBe("none");
  });

  it("is false even on an admin-scoped connection", async () => {
    sessionEntry.value = { ownerAuthority: true };

    await invokeAgent(
      {
        sessionKey: "agent:general:main",
        message: "what is the quarterly figure?",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
      { connect: { scopes: ["operator.admin"] }, internal: { allowRemoteAuthorAttribution: true } },
    );

    expect(dispatchedRun().senderIsOwner).toBe(false);
  });

  it("still inherits the stamp for the platform's own re-entry", async () => {
    // The control. The stamp exists so a job callback or a needs-input prompt
    // keeps the owner-only tools mid-conversation; a rule that stripped every
    // turn would pass the two cases above and break that.
    sessionEntry.value = { ownerAuthority: true };

    await invokeAgent({ sessionKey: "agent:general:main", message: "the job finished" });

    expect(dispatchedRun().senderIsOwner).toBe(true);
    expect(dispatchedRun().ownerAuthoritySource).toBe("session-stamp");
  });
});

describe("owner authority on a trusted contact's message", () => {
  const OPERATORS_CHAT = "agent:general:aa:operators-chat";
  const QUEUE = {
    connect: { role: "operator", scopes: ["operator.write"] },
    internal: { allowMessageOrigin: true, allowRemoteAuthorAttribution: true },
  };

  /** A team chat delivery into the operator's own chat, as the durable queue dispatches it. */
  function delivery(origin: "trusted" | "operator") {
    return {
      sessionKey: OPERATORS_CHAT,
      message: "/model other/model hello",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:general:telegram:bot:direct:4155550100",
        sourceTool: "teammate",
        origin,
      },
      teamChat: {
        record: {
          threadId: "thread-trusted",
          fromAgentId: "general",
          fromSessionKey: "agent:general:telegram:bot:direct:4155550100",
          toAgentId: "general",
          toSessionKey: OPERATORS_CHAT,
          deliveryMode: "wake",
          direction: "incoming",
          ...(origin === "trusted" ? { fromContact: { id: "contact_robin", name: "Robin Example" } } : {}),
        },
      },
    };
  }

  it("is false in the operator's own stamped chat, and the words are no command", async () => {
    sessionEntry.value = { ownerAuthority: true };

    await invokeAgent(delivery("trusted"), QUEUE);

    expect(dispatchedRun().senderIsOwner).toBe(false);
    expect(dispatchedRun().ownerAuthoritySource).toBe("none");
    expect(dispatchedRun().parseInlineDirectives).toBe(false);
  });

  it("leaves a teammate's message on the operator's work as it was", async () => {
    sessionEntry.value = { ownerAuthority: true };

    await invokeAgent(delivery("operator"), QUEUE);

    expect(dispatchedRun().senderIsOwner).toBe(true);
    expect(dispatchedRun().ownerAuthoritySource).toBe("session-stamp");
  });
});

describe("an Arc app's text on the agent RPC", () => {
  // An app on this installation is the operator (Frank, 24 Nov 2026, 23:02): its text is a command or an inline
  // directive as the person's own is. A queued row that does not carry the operator's origin (an app that does not act
  // as the owner) is still only words, though the queue dispatches it without the app's mark.
  const APP_CONNECTION = {
    connect: {
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: "player-one-app", mode: "app" },
    },
    internal: {
      app: {
        source: "arc",
        name: "arc-live",
        scopeProjectId: "00000000-0000-0000-0000-000000000000",
        credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
        mintedByOwner: true,
      },
    },
  };

  it("reads this installation's app's `/model` as a directive, as the person's own", async () => {
    await invokeAgent({ sessionKey: "agent:general:main", message: "/model other/model hello" }, APP_CONNECTION);

    expect(dispatchedRun().parseInlineDirectives).toBeUndefined();
    expect(dispatchedRun().message).toBe("/model other/model hello");
  });

  it("runs a row an app queued as words too, though the queue dispatches it without the app's mark", async () => {
    await invokeAgent({
      sessionKey: "agent:general:main",
      message: "/model other/model hello",
      inputProvenance: { kind: "external_user", sourceChannel: "arc-app" },
    });

    expect(dispatchedRun().parseInlineDirectives).toBe(false);
  });

  it("runs an inbox reply sent with a file as words, by its origin", async () => {
    await invokeAgent(
      {
        sessionKey: "agent:general:main",
        message: "/model other/model hello",
        inputProvenance: { kind: "external_user", sourceChannel: "in-app", origin: "api" },
      },
      // The queue's own dispatch, which may state the origin the row was stored with.
      {
        connect: { role: "operator", scopes: ["operator.write"] },
        internal: { allowRemoteAuthorAttribution: true },
      },
    );

    expect(dispatchedRun().parseInlineDirectives).toBe(false);
    expect(dispatchedRun().message).toBe("/model other/model hello");
  });

  it("still reads the person's own `/model` as a directive", async () => {
    // The control: the same text from the person's page keeps its directive.
    await invokeAgent(
      { sessionKey: "agent:general:main", message: "/model other/model hello" },
      { connect: { role: "operator", scopes: ["operator.read", "operator.write"] } },
    );

    expect(dispatchedRun().parseInlineDirectives).toBeUndefined();
  });
});

describe("a hosted conversation's chat", () => {
  it("refuses a local turn, so nothing local can stamp it or reach the peer's stream", async () => {
    await openHostedConversation();

    const respond = await invokeAgent(
      { sessionKey: HOSTED_SESSION_KEY, message: "are you there?" },
      { connect: { scopes: ["operator.admin"] } },
    );

    expect(refusal(respond)?.details?.reason).toBe("no_return_channel");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("takes the peer's own message", async () => {
    // Through the door it really arrives by: the A2A ingress writes a durable
    // session-input row and the queue dispatches it on a forced synthetic
    // client carrying `allowRemoteAuthorAttribution`
    // (`gateway/server-plugins.ts`). That permission, not the declared kind,
    // is what the guard reads.
    await openHostedConversation();

    await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "what is the quarterly figure?",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
      { internal: { allowRemoteAuthorAttribution: true } },
    );

    expect(commandSpy).toHaveBeenCalled();
    expect(dispatchedRun().senderIsOwner).toBe(false);
  });

  it("takes the owner's private message, from the queue's own dispatch, and mints no owner authority on it", async () => {
    // The owner of the agent talks to it privately in the chat another instance
    // opened. The row is written through `deliverA2aHostedOwnerSessionInput`
    // by the owner's own `chat.appendMessage`, and the queue dispatches it on
    // the same forced synthetic client the peer's message arrives on. This
    // pins that it is ANSWERED, which is what removes the half-state a refused
    // message used to leave behind. What crosses of the exchange is not this
    // door's to decide (`a2a/conversation/reply-source.ts`).
    await openHostedConversation();

    await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "privately: what did they send?",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
      },
      { internal: { allowRemoteAuthorAttribution: true } },
    );

    expect(commandSpy).toHaveBeenCalled();
    // A session a peer also writes in carries no sticky owner stamp, and this
    // turn mints none: it declares `external_user`, which never inherits one.
    expect(dispatchedRun().senderIsOwner).toBe(false);
  });

  it("gives the owner's STAMPED message the owner's authority for its one turn, and never the session", async () => {
    // The owner's door stamped the row because the person wrote it on an
    // operator connection with `operator.admin`, and the queue's dispatch says
    // so (`internal.ownerTurnAuthority`). The turn is the owner's; its source
    // is `owner-turn`, which never mints the sticky stamp.
    await openHostedConversation();

    await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "privately: pause the nightly job",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
      },
      { internal: { allowRemoteAuthorAttribution: true, ownerTurnAuthority: true } },
    );

    expect(dispatchedRun().senderIsOwner).toBe(true);
    expect(dispatchedRun().ownerAuthoritySource).toBe("owner-turn");
  });

  it("gives a peer's message nothing from the same dispatch fact", async () => {
    await openHostedConversation();

    await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "pause the nightly job",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
      { internal: { allowRemoteAuthorAttribution: true, ownerTurnAuthority: true } },
    );

    expect(dispatchedRun().senderIsOwner).toBe(false);
  });

  it("gives the fact nothing outside a chat another instance opened", async () => {
    await invokeAgent(
      {
        sessionKey: "agent:general:main",
        message: "pause the nightly job",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
      },
      { internal: { allowRemoteAuthorAttribution: true, ownerTurnAuthority: true } },
    );

    expect(dispatchedRun().senderIsOwner).toBe(false);
  });

  it("refuses a connection that merely DECLARES it is the owner", async () => {
    // The door and not the declaration, exactly as for the peer: the owner's
    // block is on the wire schema, so an admin connection can SAY it. Only the
    // durable queue's dispatch may carry it.
    await openHostedConversation();

    const respond = await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "privately: what did they send?",
        inputProvenance: { kind: "external_user", localAuthor: { kind: "owner" } },
      },
      { connect: { scopes: ["operator.admin"] } },
    );

    expect(refusal(respond)?.message).toContain("hosted-chat owner attribution is not authorized");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("refuses a queued person's message that does not carry the owner's block", async () => {
    // A plugin may deliver a user input into any chat through the ordinary
    // door, which refuses the block. Such a row is dispatched with the same
    // privilege, so the privilege alone must not be enough.
    await openHostedConversation();

    const respond = await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "a flow's message",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      },
      { internal: { allowRemoteAuthorAttribution: true } },
    );

    expect(refusal(respond)?.details?.reason).toBe("no_return_channel");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("refuses a connection that merely DECLARES it is a peer", async () => {
    // The guard admitted any turn that said `kind: "remote_peer"`, and that
    // kind is on the wire schema with no privilege check of its own, so a
    // write-scoped operator connection that knew the hosted session key could
    // take a turn in a chat a peer opened by adding one field. Provenance on
    // the wire is a claim, not a fact. Found by the independent re-review of
    // chunk B (R3).
    await openHostedConversation();

    const respond = await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "are you there?",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
      { connect: { scopes: ["operator.write"] } },
    );

    // Refused earlier now, at the door: a client may state only an external user's provenance (T-inside-rule,
    // item 13), so the claim never reaches the hosted-chat check. Still nothing runs.
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(refusal(respond)?.message).toContain("the runtime's to stamp");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("refuses an admin connection that declares it is a peer", async () => {
    // Admin is not the fact either: the permission comes from the durable row,
    // and a scope is not a row.
    await openHostedConversation();

    const respond = await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "are you there?",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      },
      { connect: { scopes: ["operator.admin"] } },
    );

    // Refused earlier now, at the door: a client may state only an external user's provenance (T-inside-rule,
    // item 13), so the claim never reaches the hosted-chat check. Still nothing runs.
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(refusal(respond)?.message).toContain("the runtime's to stamp");
    expect(commandSpy).not.toHaveBeenCalled();
  });

  it("takes the platform's own re-entry into a turn it started", async () => {
    // A job callback, a needs-input prompt or a typed notice the durable queue
    // dispatches for THIS agent's own work. The queue sets `inputSystemEntry`
    // and the forced synthetic client grants `allowInternalSystemEntry`
    // (`gateway/server-plugins.ts`), which is exactly the pair the guard reads.
    // Refusing these would strand the host agent's own work mid-conversation.
    await openHostedConversation();

    const reEntry = await invokeAgent(
      {
        sessionKey: HOSTED_SESSION_KEY,
        message: "[system] a delivery was dropped",
        inputSystemEntry: {
          type: "session-input-failed",
          text: "a delivery was dropped",
          idempotencyKey: "system-entry-1",
        },
      },
      { internal: { allowInternalSystemEntry: true } },
    );

    expect(refusal(reEntry)?.details?.reason).not.toBe("no_return_channel");
    expect(commandSpy).toHaveBeenCalled();
  });

  describe("a local teammate's message", () => {
    // What the durable queue dispatches when a teammate on this instance
    // answers the hosted agent (`agents/team-chat/runtime-thread.ts`): the
    // teammate's words, `inter_session` provenance and an incoming record.
    const teammateTurn = {
      sessionKey: HOSTED_SESSION_KEY,
      message: "the quarterly figure is 42",
      inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:main", sourceTool: "teammate" },
      teamChat: {
        record: {
          threadId: "thread-1",
          fromAgentId: "main",
          fromSessionKey: "agent:main:main",
          toAgentId: "general",
          toSessionKey: HOSTED_SESSION_KEY,
          deliveryMode: "wake",
          direction: "incoming",
        },
      },
    };

    it("is taken from the queue's own dispatch in a team chat, where nothing crosses unless the agent sends it", async () => {
      // Live on 2026-09-23: the hosted agent consulted a local teammate, the
      // teammate answered, and the answer was refused here three times and
      // dropped, so the agent never heard it.
      await openHostedConversation();

      await invokeAgent(teammateTurn, { internal: { allowRemoteAuthorAttribution: true } });

      expect(commandSpy).toHaveBeenCalled();
      expect(dispatchedRun().senderIsOwner).toBe(false);
    });

    it("is refused on a public link, where the jailed agent's answer to the teammate would cross", async () => {
      principal.jailed = true;
      await openHostedConversation({ publicLink: true });

      const respond = await invokeAgent(teammateTurn, { internal: { allowRemoteAuthorAttribution: true } });

      expect(refusal(respond)?.details?.reason).toBe("no_return_channel");
      expect(commandSpy).not.toHaveBeenCalled();
    });

    it("is taken in a jailed agent's CONNECTION chat, which is a team chat like any other agent's", async () => {
      // A jailed agent has no `teammate`, so no local teammate answers it in
      // practice; what is pinned is that the guard reads the one crossing, and
      // a connection chat's crossing is `send` since `remote_send` (2026-09-23).
      principal.jailed = true;
      await openHostedConversation();

      await invokeAgent(teammateTurn, { internal: { allowRemoteAuthorAttribution: true } });

      expect(commandSpy).toHaveBeenCalled();
      expect(dispatchedRun().senderIsOwner).toBe(false);
    });

    it("is refused from a connection that merely DECLARES the team-chat record", async () => {
      // The door and not the declaration: `teamChat` and `inter_session` are
      // both on the wire schema, so an admin connection can say them. It is
      // refused before the record is read: only the runtime sends a message
      // from another session (review of #192).
      await openHostedConversation();

      const respond = await invokeAgent(teammateTurn, { connect: { scopes: ["operator.admin"] } });

      expect(refusal(respond)?.message).toBe(INTER_SESSION_NOT_STATED);
      expect(commandSpy).not.toHaveBeenCalled();

      // And the record alone, declared with no `inter_session`, is refused before
      // the record is read when the caller cannot vouch for teamChat attribution.
      const recordOnly = await invokeAgent(
        { ...teammateTurn, inputProvenance: undefined },
        { connect: { scopes: ["operator.admin"] } },
      );
      expect(refusal(recordOnly)?.message).toBe("teamChat attribution is not authorized for this caller.");
      expect(commandSpy).not.toHaveBeenCalled();
    });
  });

  it("leaves the same agent's ordinary chat alone", async () => {
    await openHostedConversation();

    await invokeAgent(
      { sessionKey: "agent:general:main", message: "are you there?" },
      { connect: { scopes: ["operator.admin"] } },
    );

    expect(commandSpy).toHaveBeenCalled();
  });
});

describe("a remote peer's text is words, never a command (#773)", () => {
  /** The forced synthetic client the durable queue dispatches a row on (`gateway/server-plugins.ts`). */
  const QUEUE_DISPATCH = {
    connect: { role: "operator", scopes: ["operator.write"] },
    internal: { allowRemoteAuthorAttribution: true },
  };

  /** A peer's row as the A2A ingress writes it (`a2a/conversation/ingress.ts`). */
  function peerTurn(message: string, remoteAuthor: Record<string, unknown>, sessionKey = HOSTED_SESSION_KEY) {
    return {
      sessionKey,
      message,
      inputProvenance: { kind: "remote_peer", sourceChannel: "a2a", sourceTool: "a2a-adapter", remoteAuthor },
    };
  }

  // Every principal the attributed-peer door takes, each as its producer
  // builds it: a paired instance's agent, a public link's visitor, the file
  // transfer's own notice (`a2a/files/transfer-notice.ts`) and a coding harness
  // over MCP (`chat-send-harness.ts`), which lands in an ordinary chat.
  const SPEAKERS: Array<[string, () => Promise<Record<string, unknown>>]> = [
    [
      "a paired peer's agent",
      async () => {
        await openHostedConversation();
        return { kind: "agent", displayName: "Rae", peerId: "peer-acme" };
      },
    ],
    [
      "a public link's visitor",
      async () => {
        principal.jailed = true;
        await openHostedConversation({ publicLink: true });
        return buildVisitorRemoteAuthor({ peerId: A2A_OPEN_GRANTEE_PEER_ID });
      },
    ],
    [
      "a file transfer's notice",
      async () => {
        await openHostedConversation();
        return buildNoticeRemoteAuthor({ peerId: "peer-acme", peerLabel: "acme" });
      },
    ],
  ];

  it.each(SPEAKERS)("runs %s's `/model` with inline directives off, the text exactly as sent", async (_, speaker) => {
    const remoteAuthor = await speaker();

    await invokeAgent(peerTurn("/model other/model hello", remoteAuthor), QUEUE_DISPATCH);

    expect(dispatchedRun().parseInlineDirectives).toBe(false);
    expect(dispatchedRun().message).toBe("/model other/model hello");
  });

  it.each(SPEAKERS)("runs %s's `/reset` as words, and resets nothing", async (_, speaker) => {
    const remoteAuthor = await speaker();

    const respond = await invokeAgent(peerTurn("/reset", remoteAuthor), QUEUE_DISPATCH);

    expect(resetSpy).not.toHaveBeenCalled();
    expect(refusal(respond)).toBeUndefined();
    expect(dispatchedRun().message).toBe("/reset");
  });

  it.each(["/new", "/new let us start over", "/RESET please"])("runs a peer's %j as words", async (message) => {
    await openHostedConversation();

    await invokeAgent(peerTurn(message, { kind: "human", displayName: "Rae", peerId: "peer-acme" }), QUEUE_DISPATCH);

    expect(resetSpy).not.toHaveBeenCalled();
    expect(dispatchedRun().message).toBe(message);
  });

  it("decides on who spoke, never on the connection's scope", async () => {
    // An admin-scoped dispatch would pass the reset's own scope check, so this
    // is the case where the reset would really have happened.
    await openHostedConversation();

    await invokeAgent(peerTurn("/reset", { kind: "agent", displayName: "Rae", peerId: "peer-acme" }), {
      ...QUEUE_DISPATCH,
      connect: { role: "operator", scopes: ["operator.admin"] },
    });

    expect(resetSpy).not.toHaveBeenCalled();
    expect(dispatchedRun().message).toBe("/reset");
  });

  it("holds for a coding harness too, one rule for every principal the door takes", async () => {
    const remoteAuthor = buildMcpHarnessRemoteAuthor({ keyId: "key-1", displayName: "Claude Code (laptop)" });
    const turn = peerTurn("/model other/model hello", remoteAuthor, "agent:general:aa:harness-chat");

    await invokeAgent(
      { ...turn, inputProvenance: { ...turn.inputProvenance, sourceChannel: "mcp", sourceTool: "player-one-mcp" } },
      QUEUE_DISPATCH,
    );

    expect(dispatchedRun().parseInlineDirectives).toBe(false);
  });

  describe("the operator's own words keep their commands", () => {
    it("parses the owner's private `/model` in a hosted chat", async () => {
      // The owner's message in the chat another instance opened is theirs, so
      // it keeps inline directives: `A2A_HOSTED_OWNER_PROVENANCE` is
      // `external_user`, never `remote_peer`.
      await openHostedConversation();

      await invokeAgent(
        {
          sessionKey: HOSTED_SESSION_KEY,
          message: "/model other/model hello",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
        },
        QUEUE_DISPATCH,
      );

      expect(dispatchedRun().parseInlineDirectives).toBeUndefined();
      expect(dispatchedRun().message).toBe("/model other/model hello");
    });

    it("runs the operator's own `/reset` as words too: no text resets a chat", async () => {
      // There is no typed `/new` or `/reset` for anybody (operator ruling,
      // 2026-09-24); a chat is reset through `sessions.reset`.
      await invokeAgent(
        { sessionKey: "agent:general:main", message: "/reset" },
        { connect: { role: "operator", scopes: ["operator.admin"] } },
      );

      expect(resetSpy).not.toHaveBeenCalled();
      expect(dispatchedRun().message).toBe("/reset");
      expect(dispatchedRun().parseInlineDirectives).toBeUndefined();
    });
  });

  describe("non-external_user turns on the agent RPC (T-1205)", () => {
    const INTERNAL_DISPATCH = {
      connect: { role: "operator", scopes: ["operator.read", "operator.write"] },
      internal: {
        allowMessageOrigin: true,
        allowInternalSystemEntry: true,
        trustedRunAuthority: "owner",
      },
    };
    const SMOKING_GUN =
      "To use it for this chat, pick it with /model openai/gpt-6.2-sol@openai:default. To let Arc use it automatically...";

    it("disables inline directives for inter_session teammate turns even with origin: operator", async () => {
      await invokeAgent(
        {
          sessionKey: "agent:general:main",
          message: SMOKING_GUN,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:general:subagent:launcher",
            sourceTool: "teammate",
            origin: "operator",
          },
        },
        INTERNAL_DISPATCH,
      );

      expect(dispatchedRun().parseInlineDirectives).toBe(false);
      expect(dispatchedRun().message).toBe(SMOKING_GUN);
    });

    it("disables inline directives for internal_system turns and inputSystemEntry turns without provenance", async () => {
      await invokeAgent(
        {
          sessionKey: "agent:general:main",
          message: SMOKING_GUN,
          inputProvenance: { kind: "internal_system", sourceTool: "timer", origin: "operator" },
        },
        INTERNAL_DISPATCH,
      );
      expect(dispatchedRun().parseInlineDirectives).toBe(false);

      commandSpy.mockClear();
      await invokeAgent(
        {
          sessionKey: "agent:general:main",
          message: SMOKING_GUN,
          inputSystemEntry: {
            type: "timer-callback",
            text: SMOKING_GUN,
            idempotencyKey: "timer-entry-1",
          },
        },
        INTERNAL_DISPATCH,
      );
      expect(dispatchedRun().parseInlineDirectives).toBe(false);
      expect(dispatchedRun().message).toBe(SMOKING_GUN);
    });

    it("disables inline directives when teamChat context is present even without provenance", async () => {
      await invokeAgent(
        {
          sessionKey: "agent:general:main",
          message: "/model openai/gpt-6.2-sol@openai:default",
          teamChat: {
            record: {
              threadId: "thread-t1205",
              fromAgentId: "worker",
              fromSessionKey: "agent:general:subagent:worker",
              toAgentId: "general",
              toSessionKey: "agent:general:main",
              deliveryMode: "wake",
              direction: "incoming",
            },
          },
        },
        INTERNAL_DISPATCH,
      );

      expect(dispatchedRun().parseInlineDirectives).toBe(false);
    });

    it("wires agent operator participation strictly to owner-bearing connections (never write-only or queued owner-turn)", async () => {
      const adminClient = {
        connect: { role: "operator", scopes: ["operator.admin", "operator.write"] },
      };
      const writeOnlyClient = {
        connect: { role: "operator", scopes: ["operator.write"] },
      };

      // Direct owner-bearing connection on a normal chat -> recorded.
      participationSpy.mockClear();
      await invokeAgent({ sessionKey: "agent:general:aa:owner-direct", message: "hello" }, adminClient);
      expect(participationSpy).toHaveBeenCalledTimes(1);
      expect(participationSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: "agent:general:aa:owner-direct",
          agentId: "general",
          client: adminClient,
        }),
      );

      // Write-only non-owner connection -> NOT recorded (M8).
      participationSpy.mockClear();
      await invokeAgent({ sessionKey: "agent:general:aa:non-owner", message: "hello" }, writeOnlyClient);
      expect(participationSpy).not.toHaveBeenCalled();

      // Queued hosted-chat owner-turn dispatch -> NOT recorded here (P2-1: chat.appendMessage already recorded the writer).
      await openHostedConversation();
      participationSpy.mockClear();
      await invokeAgent(
        {
          sessionKey: HOSTED_SESSION_KEY,
          message: "privately: status?",
          inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
        },
        {
          connect: { role: "operator", scopes: ["operator.write"] },
          internal: { ownerTurnAuthority: true },
        },
      );
      expect(participationSpy).not.toHaveBeenCalled();
    });
  });
});
