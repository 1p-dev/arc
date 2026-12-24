import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentTurnUseScope } from "../../agents/turn-use-scope.js";
import type { TurnUseContext } from "../../sessions/turn-use-context.js";
import type { MsgContext } from "../templating.js";
import { registerGetReplyCommonMocks } from "./get-reply.test-mocks.js";

// T-1207: what runs for a message before its run (its media, Auto's ask, its commands) is judged by the message's own
// turn, read by the run's own reader, and never as an unknown turn.
const mocks = vi.hoisted(() => ({
  seen: {} as Record<string, TurnUseContext | null>,
  read: vi.fn(),
  link: vi.fn(async () => undefined),
  initSessionState: vi.fn(),
  resolveReplyDirectives: vi.fn(),
}));

registerGetReplyCommonMocks();

vi.mock("../../globals.js", () => ({ logVerbose: vi.fn() }));
vi.mock("../../agents/turn-use-context-of-run.js", () => ({ readTurnUseContextOfRun: mocks.read }));
vi.mock("../../link-understanding/apply.js", () => ({ applyLinkUnderstanding: mocks.link }));
vi.mock("../../link-understanding/apply.runtime.js", () => ({ applyLinkUnderstanding: mocks.link }));
const media = async () => {
  mocks.seen.media = currentTurnUseScope() ?? null;
};
vi.mock("../../media-understanding/apply.js", () => ({ applyMediaUnderstanding: media }));
vi.mock("../../media-understanding/apply.runtime.js", () => ({ applyMediaUnderstanding: media }));
vi.mock("./inbound-voice-notes.js", () => ({
  transcribeInboundVoiceNotes: async () => {
    mocks.seen.voiceNotes = currentTurnUseScope() ?? null;
    return [];
  },
}));
vi.mock("./channel-auto.js", () => ({
  askAutoForChannelTurn: async () => {
    mocks.seen.auto = currentTurnUseScope() ?? null;
  },
}));
vi.mock("./get-reply-directives.js", () => ({ resolveReplyDirectives: mocks.resolveReplyDirectives }));
vi.mock("./get-reply-inline-actions.js", () => ({
  handleInlineActions: async () => {
    mocks.seen.commands = currentTurnUseScope() ?? null;
    return { kind: "reply", reply: { text: "ok" } };
  },
}));
vi.mock("./session.js", () => ({
  initSessionState: mocks.initSessionState,
  resolveSessionStateKey: () => "agent:main:telegram:direct:42",
}));

const { getReplyFromConfig } = await import("./get-reply.js");

const OUTSIDE: TurnUseContext = { unattended: false, outside: true };

function contactMessage(): MsgContext {
  return {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "telegram:42",
    ChatType: "direct",
    Body: "<media:image>",
    BodyForAgent: "<media:image>",
    RawBody: "<media:image>",
    CommandBody: "<media:image>",
    SessionKey: "agent:main:telegram:direct:42",
    From: "telegram:user:42",
    To: "telegram:bot",
    Timestamp: 1710000000000,
    MediaPath: "/tmp/picture.png",
    MediaType: "image/png",
  };
}

describe("getReplyFromConfig judges what runs before the run by the message's own turn (T-1207)", () => {
  beforeEach(() => {
    delete process.env.PLAYER_ONE_TEST_FAST;
    mocks.seen = {};
    mocks.link.mockClear();
    mocks.read.mockReset();
    mocks.read.mockReturnValue(OUTSIDE);
    mocks.initSessionState.mockResolvedValue({
      sessionCtx: {},
      sessionEntry: {},
      previousSessionEntry: {},
      sessionStore: {},
      sessionKey: "agent:main:telegram:direct:42",
      sessionId: "session-1",
      isNewSession: false,
      systemSent: false,
      abortedLastRun: false,
      storePath: "/tmp/sessions.json",
      sessionScope: "per-chat",
      groupResolution: undefined,
      isGroup: false,
      triggerBodyNormalized: "",
    });
    mocks.resolveReplyDirectives.mockImplementation(async () => {
      mocks.seen.directives = currentTurnUseScope() ?? null;
      return { kind: "reply", reply: { text: "ok" } };
    });
  });

  it("reads the message's media and voice notes in the turn the run will read: a contact's is outside", async () => {
    await getReplyFromConfig(contactMessage(), undefined, {});

    expect(mocks.seen.media).toEqual(OUTSIDE);
    expect(mocks.seen.voiceNotes).toEqual(OUTSIDE);
    // By the run's reader, over the facts the run is given for the same message.
    expect(mocks.read).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:telegram:direct:42",
        messageProvider: "telegram",
        trigger: "user",
      }),
    );
  });

  it("asks Auto in that turn, so its decision account is judged by it", async () => {
    await getReplyFromConfig(contactMessage(), undefined, {});

    expect(mocks.seen.auto).toEqual(OUTSIDE);
  });

  it("runs none of them for a message only the chat's coding harness may answer", async () => {
    const link = "https://example.com/plan";
    const message = { ...contactMessage(), Body: link, RawBody: link, CommandBody: link };
    await getReplyFromConfig(message, { onHandToHarness: () => {} }, {});

    expect(mocks.seen.media).toBeUndefined();
    expect(mocks.link).not.toHaveBeenCalled();
    expect(mocks.seen.voiceNotes).toBeUndefined();
    expect(mocks.seen.auto).toBeUndefined();
    // Its commands are still read.
    expect(mocks.seen.directives).toEqual(OUTSIDE);
  });

  it("hands a reply with no run (a command's, a directive's) the same turn to be spoken by, and reads its directives in it", async () => {
    const INSIDE: TurnUseContext = { unattended: false, outside: false };
    for (const turn of [OUTSIDE, INSIDE]) {
      mocks.read.mockReturnValue(turn);
      const told: TurnUseContext[] = [];
      await getReplyFromConfig(contactMessage(), { onTurnUseContext: (context) => told.push(context) }, {});
      // The contact's message is outside, the operator's inside: the dispatch speaks a reply that has no run by it.
      expect(told).toEqual([turn]);
      expect(mocks.seen.directives).toEqual(turn);
    }
  });
});
