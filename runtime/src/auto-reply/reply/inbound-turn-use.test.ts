/**
 * What runs for a message before its run (its media, Auto's ask, its commands) is judged by the turn the run will
 * read (T-1207): the REAL origin reader over a stated session store, never a mocked reader (review P2-1 of #1045; the
 * div-example-trust checklist: a mocked origin reader hid #205's P1). The run's own facts are built here as
 * `get-reply-run.ts` builds them: `buildCommandContext` for the sender's owner authority, `messageOriginFacts` for the
 * channel and provenance.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MsgContext } from "../templating.js";

const store = vi.hoisted(() => new Map<string, Record<string, unknown>>());

vi.mock("../../config/sessions/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/sessions/store.js")>()),
  resolveSessionEntryByKey: (_storePath: string, sessionKey: string) => {
    const entry = store.get(sessionKey);
    return entry ? { key: sessionKey, entry } : undefined;
  },
}));
vi.mock("../../sessions/transcript-tail-text.js", () => ({ readTranscriptTailText: () => undefined }));
vi.mock("../../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => ({}),
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../../sessions/root-session-key.js", () => ({ resolveRootSessionKey: (sessionKey: string) => sessionKey }));
vi.mock("../../agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));

const { installDiscordRegistryHooks } = await import("../test-helpers/command-auth-registry-fixture.js");
const { readTurnUseContextOfRun } = await import("../../agents/turn-use-context-of-run.js");
const { resetSessionLastTurnsForTests } = await import("../../agents/pi-embedded-runner/run/session-last-turn.js");
const { buildCommandContext } = await import("./commands-context.js");
const { inboundTurnUseContext, messageOriginFacts } = await import("./inbound-turn-use.js");
const { registerChannelChatOwnerCheck } = await import("../../agents/tools/policy/inside-session.js");

installDiscordRegistryHooks();

const OWNER_ID = "1000001";
// As the gateway registers it at start (`gateway/server.impl.ts`): the operator's own direct chat, by the owner list.
registerChannelChatOwnerCheck((chat) => chat.channel === "discord" && chat.peerId === OWNER_ID);
const CONTACT_ID = "2000002";
const CFG = {
  channels: { discord: { token: "d", allowFrom: [OWNER_ID, CONTACT_ID] } },
  commands: { ownerAllowFrom: [`discord:${OWNER_ID}`] },
} as unknown as PlayerOneConfig;

const dm = (id: string): MsgContext => ({
  Provider: "discord",
  Surface: "discord",
  OriginatingChannel: "discord",
  From: `discord:${id}`,
  SenderId: id,
  ChatType: "direct",
  SessionKey: `agent:main:discord:direct:${id}`,
  CommandAuthorized: true,
  Body: "hello",
});

/** The run's turn context for the same message, from the facts `get-reply-run.ts` gives the run. */
function runsContext(ctx: MsgContext, sessionKey: string, trigger: string) {
  const sessionCtx = { ...ctx };
  const command = buildCommandContext({
    ctx,
    cfg: CFG,
    agentId: "main",
    sessionKey,
    isGroup: ctx.ChatType === "group",
    triggerBodyNormalized: "hello",
    commandAuthorized: ctx.CommandAuthorized === true,
  });
  return readTurnUseContextOfRun({
    sessionKey,
    ...messageOriginFacts(ctx, sessionCtx),
    senderIsOwner: command.senderIsOwner,
    ownerAuthoritySource: command.ownerAuthoritySource,
    trigger,
  });
}

beforeEach(() => {
  store.clear();
  resetSessionLastTurnsForTests();
});

afterEach(() => {
  resetSessionLastTurnsForTests();
});

describe("the turn an inbound message starts, read before its run (T-1207)", () => {
  it("a contact's direct message whose session has no row yet is outside", () => {
    // The media step runs before `initSessionState`, so the session the key names has no row.
    expect(inboundTurnUseContext({ ctx: dm(CONTACT_ID), cfg: CFG })).toMatchObject({
      unattended: false,
      outside: true,
    });
  });

  it("the owner's direct message is inside", () => {
    expect(inboundTurnUseContext({ ctx: dm(OWNER_ID), cfg: CFG })).toMatchObject({ unattended: false, outside: false });
  });

  const cases: Array<[string, MsgContext, string, string]> = [
    ["a contact's direct message", dm(CONTACT_ID), `agent:main:discord:direct:${CONTACT_ID}`, "user"],
    ["the owner's direct message", dm(OWNER_ID), `agent:main:discord:direct:${OWNER_ID}`, "user"],
    [
      "a group message",
      { ...dm(CONTACT_ID), ChatType: "group", SessionKey: "agent:main:discord:group:ops" },
      "agent:main:discord:group:ops",
      "user",
    ],
    [
      "an API client's message",
      { Provider: "webchat", Body: "hi", InputProvenance: { kind: "external_user", origin: "api" } } as MsgContext,
      "agent:main:main",
      "user",
    ],
    [
      "a heartbeat",
      { Provider: "heartbeat", Body: "tick", InputProvenance: { kind: "internal_system" } } as MsgContext,
      "agent:main:main",
      "heartbeat",
    ],
    [
      "a message that names only its surface",
      { ...dm(OWNER_ID), Provider: undefined, OriginatingChannel: undefined },
      `agent:main:discord:direct:${OWNER_ID}`,
      "user",
    ],
  ];

  for (const [what, ctx, sessionKey, trigger] of cases) {
    it(`reads ${what} as its run will, before and after its session is made`, () => {
      store.set("agent:main:main", { sessionId: "s1", messageOrigin: "operator" });
      const run = runsContext(ctx, sessionKey, trigger);
      expect(inboundTurnUseContext({ ctx, cfg: CFG, sessionKey, trigger })).toEqual(run);
      expect(inboundTurnUseContext({ ctx, cfg: CFG, sessionKey, sessionCtx: { ...ctx }, trigger })).toEqual(run);
    });
  }
});
