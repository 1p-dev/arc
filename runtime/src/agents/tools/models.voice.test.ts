/**
 * The `models` tool's voice actions: `list kind=live-voice` reads the Live calls
 * order, `reorder` writes the Speech or Live calls order as a drag on the page
 * does (rows used automatically only, the main agent's alone), and `voice`
 * answers what an agent's voice uses and why, from the runtime's own route.
 * The loopback answers are faked; their own tests pin how they are built.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PurposeListRow } from "../../gateway/server-methods/model-purpose-lists.js";

const state = vi.hoisted(() => ({
  payload: {} as Record<string, unknown>,
  voice: {} as Record<string, unknown>,
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown> = {}) => {
        state.requests.push({ method, params });
        if (method === "models.purposes") {
          return state.payload;
        }
        if (method === "voice.config.get") {
          return state.voice;
        }
        return { ok: true };
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }, { id: "nova" }], defaults: {} } }),
}));

const { createModelsTool } = await import("./models.js");

function run(
  params: Record<string, unknown>,
  sessionKey = "agent:main:main",
  runId?: string,
): Promise<Record<string, unknown>> {
  return (
    createModelsTool({
      sessionKey,
      ...(runId ? { operatorDeviceTurn: { sessionKey, runId } } : {}),
    }).execute as (id: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>
  )("call", params);
}

const row = (key: string, billing: PurposeListRow["billing"] = "free", usable = true): PurposeListRow => ({
  key,
  provider: key,
  name: key,
  billing,
  usable,
  decidedBy: "nothing",
  placed: false,
});

beforeEach(() => {
  state.requests = [];
  const speechLists = {
    routable: [row("elevenlabs", "pay_per_use"), row("openai", "pay_per_use"), row("microsoft")],
    notRoutable: [row("acme")],
    off: [row("gone")],
    customised: false,
  };
  state.payload = {
    revision: 1,
    purposes: {
      speech: { providers: [], lists: speechLists },
      transcription: {
        providers: [],
        lists: {
          routable: [row("xai/grok-voice", "pay_per_use", false), row("openai/gpt-transcribe")],
          notRoutable: [],
          off: [],
          customised: true,
        },
      },
    },
    liveVoice: {
      lists: {
        routable: [
          { ...row("openai", "pay_per_use"), uses: ["calls-listening", "calls-speaking", "realtime-calls"] },
          row("elevenlabs", "pay_per_use"),
        ],
        notRoutable: [],
        off: [],
        customised: false,
      },
    },
  };
  state.voice = {
    route: {
      agentId: "main",
      ownVoice: true,
      call: {
        decidedBy: "agent",
        listensWith: { provider: "elevenlabs", model: "scribe_v2_realtime", decidedBy: "agent" },
        speaksWith: { provider: "elevenlabs", model: "eleven_v4", voice: "h8eW5xfRUGVJrZhAFxqK", decidedBy: "agent" },
      },
      speech: { decidedBy: "agent", provider: "elevenlabs", voice: "h8eW5xfRUGVJrZhAFxqK" },
    },
  };
});

const writes = () => state.requests.filter((entry) => entry.method === "routing.kind.order.set");

describe("models list kind=live-voice", () => {
  it("lists the Live calls order, how each row bills and the level that decided it", async () => {
    const result = await run({ action: "list", kind: "live-voice" });
    expect(result).toMatchObject({ status: "ok", kind: "live-voice", settable: false });
    expect(result.routable).toEqual([expect.stringMatching(/^openai · /), expect.stringMatching(/^elevenlabs · /)]);
    expect(String(result.note)).toContain("voice(action=explain, agent=<id>)");
  });

  it("ends a row with what it is used for, as the page's Used for line says it", async () => {
    const result = await run({ action: "list", kind: "live-voice" });
    expect((result.routable as string[])[0]).toMatch(/ · used for calls-listening, calls-speaking, realtime-calls$/);
    expect((result.routable as string[])[1]).not.toContain("used for");
  });
});

describe("models reorder", () => {
  it("puts the named rows first on Speech and keeps the other rows used automatically after them", async () => {
    const result = await run({ action: "reorder", kind: "spoken-replies", order: ["Microsoft"] });
    expect(result).toMatchObject({ status: "ok", order: ["microsoft", "elevenlabs", "openai"] });
    expect(writes()).toEqual([
      {
        method: "routing.kind.order.set",
        params: { kind: "spoken-replies", order: ["microsoft", "elevenlabs", "openai"] },
      },
    ]);
    expect(String(result.note)).not.toContain("can add to a bill");
  });

  it("says on Listening on calls that dictation and calls follow it, voice notes follow Transcription, and where one choice sets both", async () => {
    const payload = state.payload as { purposes: Record<string, unknown> };
    payload.purposes["realtime-transcription"] = {
      providers: [],
      lists: {
        routable: [row("openai/gpt-transcribe"), row("elevenlabs/scribe_v2_realtime")],
        notRoutable: [],
        off: [],
        customised: false,
      },
    };
    const result = await run({ action: "reorder", kind: "call-listening", order: ["elevenlabs/scribe_v2_realtime"] });
    expect(result).toMatchObject({ status: "ok", order: ["elevenlabs/scribe_v2_realtime", "openai/gpt-transcribe"] });
    const note = String(result.note);
    expect(note).toContain("Live dictation in the chat box listens with this list too");
    expect(note).toContain("voice notes and recordings follow the Transcription models list (kind=transcription)");
    expect(note).toContain('"Service for voice notes and dictation"');
    const speech = await run({ action: "reorder", kind: "spoken-replies", order: ["microsoft"] });
    expect(String(speech.note)).not.toContain("dictation");
  });

  it("puts the named rows first on Transcription, which voice notes follow, and names the list dictation follows", async () => {
    const result = await run({ action: "reorder", kind: "transcription", order: ["openai/gpt-transcribe"] });
    expect(result).toMatchObject({ status: "ok", order: ["openai/gpt-transcribe", "xai/grok-voice"] });
    expect(writes()).toEqual([
      {
        method: "routing.kind.order.set",
        params: { kind: "transcription", order: ["openai/gpt-transcribe", "xai/grok-voice"] },
      },
    ]);
    const note = String(result.note);
    expect(note).toContain("from the next voice note");
    expect(note).toContain("(kind=call-listening)");
    expect(note).not.toContain("can add to a bill");
  });

  it("offers the Transcription list in its own parameters", () => {
    const { properties } = createModelsTool({ sessionKey: "agent:main:main" }).parameters as {
      properties: Record<string, { description?: string }>;
    };
    expect(properties.kind?.description).toContain("reorder (spoken-replies, transcription, realtime, call-listening)");
    expect(properties.order?.description).toContain("kind=speech|transcription|realtime|call-listening");
  });

  it("says when the row put first on Transcription can add to a bill, and refuses a row below the line or turned off", async () => {
    const paid = await run({ action: "reorder", kind: "transcription", order: ["xai/grok-voice"] });
    expect(String(paid.note)).toContain("xai/grok-voice can add to a bill: tell the operator.");
    state.requests = [];
    (state.payload.purposes as Record<string, unknown>).transcription = {
      providers: [],
      lists: {
        routable: [row("openai/gpt-transcribe")],
        notRoutable: [row("acme/listen")],
        off: [row("gone/listen")],
        customised: true,
      },
    };
    expect(await run({ action: "reorder", kind: "transcription", order: ["acme/listen"] })).toMatchObject({
      error: "not_routable",
    });
    expect(await run({ action: "reorder", kind: "transcription", order: ["gone/listen"] })).toMatchObject({
      error: "turned_off",
    });
    expect(writes()).toEqual([]);
  });

  it("reorders no Live calls, whose order decides no call now, and says where a call's choices live", async () => {
    const result = await run({ action: "reorder", kind: "live-voice", order: "elevenlabs" });
    expect(result).toMatchObject({ error: "list_retired" });
    expect(String((result as { message?: string }).message)).toContain("Listening on calls");
    expect(writes()).toEqual([]);
  });

  it("refuses a row below the line, a row turned off and a row the list lacks, writing nothing", async () => {
    expect(await run({ action: "reorder", kind: "spoken-replies", order: ["acme"] })).toMatchObject({
      error: "not_routable",
    });
    expect(await run({ action: "reorder", kind: "spoken-replies", order: ["gone"] })).toMatchObject({
      error: "turned_off",
    });
    expect(await run({ action: "reorder", kind: "spoken-replies", order: ["nobody"] })).toMatchObject({
      error: "unknown_row",
    });
    expect(await run({ action: "reorder", kind: "narration", order: ["openai"] })).toMatchObject({
      error: "invalid_kind",
    });
    expect(writes()).toEqual([]);
  });

  it("is the main agent's alone", async () => {
    const result = await run({ action: "reorder", kind: "spoken-replies", order: ["microsoft"] }, "agent:nova:main");
    expect(JSON.stringify(result)).toContain("main_agent_only");
    expect(writes()).toEqual([]);
  });
});

describe("models voice", () => {
  it("answers what an agent's voice uses for voice notes, replies and calls, and the level that decided each", async () => {
    const result = await run({ action: "voice", agent: "main" });
    // The loopback names the calling session, from the runner's context: the handler judges the read by its turn.
    expect(state.requests).toContainEqual({
      method: "voice.config.get",
      params: { agentId: "main", route: true, callerSessionKey: "agent:main:main" },
    });
    expect(result).toMatchObject({
      status: "ok",
      agentId: "main",
      ownVoice: true,
      // The first row of Transcription that can serve: one that cannot is passed over.
      transcription: { decidedBy: "list", model: "openai/gpt-transcribe" },
      speech: { decidedBy: "agent", provider: "elevenlabs" },
      call: { decidedBy: "agent", speaksWith: { provider: "elevenlabs", voice: "h8eW5xfRUGVJrZhAFxqK" } },
    });
  });

  it("reads the caller's own voice when no agent is named, and any agent may ask", async () => {
    await run({ action: "voice" }, "agent:nova:main");
    expect(state.requests).toContainEqual({
      method: "voice.config.get",
      params: { agentId: "nova", route: true, callerSessionKey: "agent:nova:main" },
    });
  });

  it("sends callerRunId beside callerSessionKey when the tool runs inside a live run", async () => {
    await run({ action: "voice", agent: "main" }, "agent:main:main", "run-dashboard-op");
    expect(state.requests).toContainEqual({
      method: "voice.config.get",
      params: {
        agentId: "main",
        route: true,
        callerSessionKey: "agent:main:main",
        callerRunId: "run-dashboard-op",
      },
    });
  });

  it("uses the turn-judged transcription answer for the summary instead of contradicting refused rows", async () => {
    state.voice = {
      route: {
        ...(state.voice.route as Record<string, unknown>),
        answers: {
          transcription: {
            fn: "transcription",
            agentId: "main",
            steps: [
              {
                step: "listening",
                decidedBy: "list",
                fixed: false,
                candidates: [],
                passedBy: [{ key: "openai/gpt-transcribe", why: "not used for other people's chats" }],
              },
            ],
            refusal: { code: "no_transcriber", message: "No transcriber is ready for this turn." },
          },
        },
      },
    };
    const refused = await run({ action: "voice", agent: "main" });
    expect(refused.transcription).toEqual({ decidedBy: "list" });

    // When the first models.purposes row is refused for this turn and a later provider can serve, the summary names
    // the provider that actually serves this turn rather than the unjudged first row.
    (state.payload.purposes as Record<string, unknown>).transcription = {
      providers: [],
      lists: {
        routable: [
          { ...row("elevenlabs/scribe_v2", "pay_per_use"), provider: "elevenlabs" },
          { ...row("openai/gpt-transcribe", "pay_per_use"), provider: "openai" },
        ],
        notRoutable: [],
        off: [],
        customised: true,
      },
    };
    state.voice = {
      route: {
        ...(state.voice.route as Record<string, unknown>),
        answers: {
          transcription: {
            fn: "transcription",
            agentId: "main",
            steps: [
              {
                step: "listening",
                provider: "openai",
                decidedBy: "list",
                fixed: false,
                candidates: [{ provider: "openai", access: "automatic" }],
                passedBy: [{ key: "elevenlabs/scribe_v2", why: "not used for other people's chats" }],
              },
            ],
          },
        },
      },
    };
    const fallback = await run({ action: "voice", agent: "main" });
    expect(fallback.transcription).toEqual({ decidedBy: "list", model: "openai/gpt-transcribe" });
  });
});
