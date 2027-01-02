import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../templating.js";
import { registerGetReplyCommonMocks } from "./get-reply.test-mocks.js";

// Whether the chat's model sees pictures is read from the model catalogue before the run, and the catalogue holds a
// live-list provider's models only once its list is read. A message with a picture waits for that list first;
// otherwise another model may be asked, and paid, to describe a picture the chat's own model can see.
const mocks = vi.hoisted(() => ({
  order: [] as string[],
  listThere: false,
  initSessionState: vi.fn(),
  resolveReplyDirectives: vi.fn(),
}));

registerGetReplyCommonMocks();

vi.mock("../../globals.js", () => ({ logVerbose: vi.fn() }));
const media = async () => {
  mocks.order.push(mocks.listThere ? "media:model-listed" : "media:model-not-listed");
};
vi.mock("../../media-understanding/apply.js", () => ({ applyMediaUnderstanding: media }));
vi.mock("../../media-understanding/apply.runtime.js", () => ({ applyMediaUnderstanding: media }));
vi.mock("../../link-understanding/apply.js", () => ({ applyLinkUnderstanding: vi.fn(async () => undefined) }));
vi.mock("../../link-understanding/apply.runtime.js", () => ({ applyLinkUnderstanding: vi.fn(async () => undefined) }));
vi.mock("./inbound-voice-notes.js", () => ({ transcribeInboundVoiceNotes: async () => [] }));
vi.mock("./channel-auto.js", () => ({ askAutoForChannelTurn: async () => undefined }));
vi.mock("./get-reply-directives.js", () => ({ resolveReplyDirectives: mocks.resolveReplyDirectives }));
vi.mock("./get-reply-inline-actions.js", () => ({
  handleInlineActions: async () => ({ kind: "reply", reply: { text: "ok" } }),
}));
vi.mock("./session.js", () => ({
  initSessionState: mocks.initSessionState,
  resolveSessionStateKey: () => "agent:main:telegram:direct:42",
}));

const { getReplyFromConfig } = await import("./get-reply.js");
// The common mocks stand in for this module; it is taken after them.
const { waitForProviderList } = await import("../../agents/providers/discovery-cache.js");

function message(over: Partial<MsgContext> = {}): MsgContext {
  return {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    OriginatingTo: "telegram:42",
    ChatType: "direct",
    Body: "what is in this?",
    BodyForAgent: "what is in this?",
    RawBody: "what is in this?",
    CommandBody: "what is in this?",
    SessionKey: "agent:main:telegram:direct:42",
    From: "telegram:user:42",
    To: "telegram:bot",
    Timestamp: 1710000000000,
    ...over,
  };
}

describe("a message with a picture, on a provider whose list may not be read yet", () => {
  beforeEach(() => {
    delete process.env.PLAYER_ONE_TEST_FAST;
    mocks.order = [];
    mocks.listThere = false;
    vi.mocked(waitForProviderList).mockImplementation(async (provider: string) => {
      mocks.order.push(`wait:${provider}`);
      mocks.listThere = true;
    });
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
    mocks.resolveReplyDirectives.mockResolvedValue({ kind: "reply", reply: { text: "ok" } });
  });

  it("waits for the active model's provider before image understanding looks at the catalogue", async () => {
    await getReplyFromConfig(message({ MediaPath: "/tmp/picture.png", MediaType: "image/png" }), undefined, {});

    // The route's provider here is the stubbed default's. Understanding runs only once the model is listed, so it
    // finds that the chat's own model sees the picture and describes nothing.
    expect(mocks.order).toEqual(["wait:openai", "media:model-listed"]);
  });

  it("waits for nothing when the message carries no picture or other media", async () => {
    await getReplyFromConfig(message(), undefined, {});

    expect(mocks.order).toEqual([]);
  });
});
