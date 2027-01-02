/**
 * `chat.mode` moved from the plugin's `rpc/conversation-mode.ts` into the core
 * handler table. The web UI reads this payload directly
 * (`ui/src/hooks/useSpeakBackMode.ts`), so both success shapes and both error
 * codes are contracts, and so is the method still being announced to clients
 * and still resolving to the scope it resolved to as a plugin method.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installFixtureCatalogue, realCatalogue } from "../../../test/helpers/models.js";
import { VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import { buildPublishedCatalogue } from "../../catalog/catalogue-format.js";
import {
  buildCatalogueSnapshot,
  catalogueSourceDir,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "../../catalog/catalogue-holder.js";
import { isWriteMethod, READ_SCOPE, resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../method-scopes.js";
import { listGatewayMethods } from "../server-methods-list.js";

const { getSpeakBackMode, setSpeakBackMode } = vi.hoisted(() => ({
  getSpeakBackMode: vi.fn((): { enabled: boolean; activationId?: string } => ({ enabled: false })),
  setSpeakBackMode: vi.fn(async () => ({ enabled: true, changed: true, activationId: "a1" })),
}));

vi.mock("../../voice/conversation-modes.js", () => ({
  getSpeakBackMode,
  setSpeakBackMode,
  SPEAK_BACK_MODE: "speak-back",
}));

const { voiceHandlers } = await import("./voice.js");
const { coreGatewayHandlers } = await import("../server-methods.js");

type Responded = { ok: boolean; payload?: unknown; error?: unknown };

async function invoke(params: Record<string, unknown>, client?: unknown): Promise<Responded> {
  let seen: Responded = { ok: false };
  const respond = (ok: boolean, payload?: unknown, error?: unknown) => {
    seen = { ok, payload, error };
  };
  await voiceHandlers["chat.mode"]({ params, ...(client ? { client } : {}), respond } as never);
  return seen;
}

describe("chat.mode as a core gateway method", () => {
  beforeEach(() => {
    getSpeakBackMode.mockClear().mockReturnValue({ enabled: false });
    setSpeakBackMode.mockClear().mockResolvedValue({ enabled: true, changed: true, activationId: "a1" });
  });

  it("is in the core handler table and still announced to clients", () => {
    // Both halves matter: the handler has to be reachable, and the announced
    // list has to be the same one clients saw while the plugin registered it,
    // or a UI capability check silently loses the mode control. Since
    // `c533bdf72` the list DERIVES from the handler table, so the second
    // assertion is now a consequence of the first rather than a separate
    // registration -- it is kept because it is the property that matters, not
    // the mechanism that provides it.
    expect(coreGatewayHandlers["chat.mode"]).toBe(voiceHandlers["chat.mode"]);
    expect(listGatewayMethods()).toContain("chat.mode");
  });

  it("resolves to the scope an unclassified plugin method resolved to", () => {
    expect(resolveRequiredOperatorScopeForMethod("chat.mode")).toBe(WRITE_SCOPE);
    expect(isWriteMethod("chat.mode")).toBe(true);
  });

  it("registers, classifies and advertises every voice.* method", () => {
    // The list is the contract the Voice settings page and the orb call; it was
    // thirteen plugin registrations and thirteen core handlers, and the three
    // `voice.bot.*` methods joined them for #903. `voice.connections` replaced the
    // three `voice.credential.*` methods with the voice key store (phase 6).
    const VOICE_METHODS = [
      "voice.session.start",
      "voice.session.prime",
      "voice.session.get",
      "voice.session.end",
      "voice.event",
      "voice.connections",
      "voice.provider.listVoices",
      "voice.config.get",
      "voice.config.set",
      "voice.tunnel.status",
      "voice.tunnel.ping",
      "voice.bot.start",
      "voice.bot.end",
      "voice.bot.call",
    ] as const;
    expect(Object.keys(voiceHandlers).toSorted()).toEqual(["chat.mode", "voice.models", ...VOICE_METHODS].toSorted());
    const announced = listGatewayMethods();
    for (const method of VOICE_METHODS) {
      expect(coreGatewayHandlers[method], method).toBe(voiceHandlers[method]);
      // WRITE for all of them, the reads included: the scope an unclassified
      // plugin method already resolved to. Loosening a read is a separate
      // decision, not a move.
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
      expect(announced, method).toContain(method);
    }
  });

  it("registers voice.models as a catalogue read, announced like the rest", () => {
    expect(coreGatewayHandlers["voice.models"]).toBe(voiceHandlers["voice.models"]);
    expect(resolveRequiredOperatorScopeForMethod("voice.models")).toBe(READ_SCOPE);
    expect(listGatewayMethods()).toContain("voice.models");
  });

  it("rejects a request missing a locator or naming another mode", async () => {
    const expected = {
      code: "chat_mode_invalid",
      message: "Provide sessionKey, agentId, and mode (speak-back).",
    };
    for (const params of [
      { agentId: "main", mode: "speak-back", action: "get" },
      { sessionKey: "agent:main:chat", mode: "speak-back", action: "get" },
      { sessionKey: "agent:main:chat", agentId: "main", mode: "listen-back", action: "get" },
      { sessionKey: "   ", agentId: "main", mode: "speak-back", action: "get" },
    ]) {
      const result = await invoke(params);
      expect(result.ok).toBe(false);
      expect(result.error).toEqual(expected);
    }
    expect(setSpeakBackMode).not.toHaveBeenCalled();
    expect(getSpeakBackMode).not.toHaveBeenCalled();
  });

  it("answers a get with the mode and the store's view", async () => {
    getSpeakBackMode.mockReturnValue({ enabled: true, activationId: "act-9" });
    const result = await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "get",
    });
    expect(result).toEqual({
      ok: true,
      payload: { mode: "speak-back", enabled: true, activationId: "act-9" },
      error: undefined,
    });
    expect(getSpeakBackMode).toHaveBeenCalledWith("main", "agent:main:chat");
  });

  it("rejects an action that is neither get nor a well-formed set", async () => {
    const expected = {
      code: "chat_mode_action_invalid",
      message: "Use action get, or action set with enabled true or false.",
    };
    for (const params of [{ action: "toggle" }, { action: "set" }, { action: "set", enabled: "yes" }]) {
      const result = await invoke({
        sessionKey: "agent:main:chat",
        agentId: "main",
        mode: "speak-back",
        ...params,
      });
      expect(result.ok).toBe(false);
      expect(result.error).toEqual(expected);
    }
    expect(setSpeakBackMode).not.toHaveBeenCalled();
  });

  it("passes a set through and returns the mode beside the store's result", async () => {
    const result = await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "set",
      enabled: true,
      activationId: "  act-1  ",
    });
    expect(setSpeakBackMode).toHaveBeenCalledWith({
      agentId: "main",
      sessionKey: "agent:main:chat",
      enabled: true,
      activationId: "act-1",
    });
    expect(result).toEqual({
      ok: true,
      payload: { mode: "speak-back", enabled: true, changed: true, activationId: "a1" },
      error: undefined,
    });
  });

  it("passes a non-string activation id through as undefined", async () => {
    await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "set",
      enabled: false,
      activationId: 7,
    });
    expect(setSpeakBackMode).toHaveBeenCalledWith(expect.objectContaining({ activationId: undefined, enabled: false }));
  });

  it("reports a store failure as chat_mode_error rather than throwing", async () => {
    setSpeakBackMode.mockRejectedValue(new Error("store unavailable"));
    const result = await invoke({
      sessionKey: "agent:main:chat",
      agentId: "main",
      mode: "speak-back",
      action: "set",
      enabled: true,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toEqual({ code: "chat_mode_error", message: "store unavailable" });
  });

  it("requires an owner connection for action set while keeping action get readable", async () => {
    const writeOnlyDevice = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        device: { id: "dev-write-only" },
        client: { id: "player-one-control-ui", mode: "ui" },
      },
    };
    const nonOwnerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: false },
      },
    };
    const ownerApp = {
      connect: {
        role: "operator",
        scopes: ["operator.read", "operator.write"],
        client: { id: "player-one-app", mode: "app" },
      },
      internal: {
        app: { source: "arc", name: "arc-live", title: "Live arc", mintedByOwner: true },
      },
    };

    for (const caller of [writeOnlyDevice, nonOwnerApp]) {
      const refused = await invoke(
        { sessionKey: "agent:main:chat", agentId: "main", mode: "speak-back", action: "set", enabled: true },
        caller,
      );
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatchObject({ code: "owner_only" });
    }
    expect(setSpeakBackMode).not.toHaveBeenCalled();

    const readRes = await invoke(
      { sessionKey: "agent:main:chat", agentId: "main", mode: "speak-back", action: "get" },
      writeOnlyDevice,
    );
    expect(readRes.ok).toBe(true);

    const ownerAppSet = await invoke(
      { sessionKey: "agent:main:chat", agentId: "main", mode: "speak-back", action: "set", enabled: true },
      ownerApp,
    );
    expect(ownerAppSet.ok).toBe(true);
    expect(setSpeakBackMode).toHaveBeenCalledTimes(1);
  });
});

describe("voice.models", () => {
  async function models(): Promise<Responded> {
    let seen: Responded = { ok: false };
    await voiceHandlers["voice.models"]({
      params: {},
      respond: (ok: boolean, payload?: unknown, error?: unknown) => {
        seen = { ok, payload, error };
      },
    } as never);
    return seen;
  }

  it("lists each voice provider's catalogue rows and its default for each voice purpose", async () => {
    const result = await models();
    expect(result.ok).toBe(true);
    const payload = result.payload as {
      revision: number;
      providers: Record<
        string,
        {
          speech: Array<{ id: string; voices?: string[]; instructions?: boolean }>;
          transcription: Array<{ id: string; realtime?: boolean }>;
          realtime: Array<{ id: string; voices?: string[] }>;
          defaults: Record<string, string>;
        }
      >;
    };
    expect(Object.keys(payload.providers).toSorted()).toEqual([...VOICE_CALL_PROVIDERS].toSorted());
    for (const provider of VOICE_CALL_PROVIDERS) {
      const entry = payload.providers[provider];
      expect(entry.speech.map((row) => row.id)).toEqual(
        realCatalogue.kindRows("speech", provider).map((row) => row.id),
      );
      expect(entry.transcription).toEqual(
        realCatalogue
          .kindRows("transcription", provider)
          .map((row) => expect.objectContaining({ id: row.id, realtime: row.row.realtime })),
      );
      expect(entry.realtime.map((row) => row.id)).toEqual(
        realCatalogue.kindRows("realtime", provider).map((row) => row.id),
      );
      expect(entry.defaults).toMatchObject({
        speech: realCatalogue.kindDefault("speech", provider, "speech").id,
        "realtime-transcription": realCatalogue.kindDefault("transcription", provider, "realtime-transcription").id,
      });
    }
    // The fields a page needs: a realtime model's voices, and whether a speech model takes instructions.
    const realtime = realCatalogue.kindDefault("realtime", "openai", "realtime-voice");
    expect(payload.providers.openai.defaults["realtime-voice"]).toBe(realtime.id);
    expect(payload.providers.openai.realtime.find((row) => row.id === realtime.id)?.voices).toEqual(
      realtime.row.voices,
    );
    const instructed = realCatalogue.kindRows("speech", "openai").find((row) => row.row.instructions);
    expect(payload.providers.openai.speech.find((row) => row.id === instructed?.id)?.instructions).toBe(true);
  });

  it("answers catalogue facts only: its keys are pinned, so per-agent or per-account state cannot join", async () => {
    // voice.models is a READ because it carries nothing but the model
    // catalogue's rows. A new key here is a new decision about that scope.
    const payload = (await models()).payload as {
      providers: Record<string, Record<string, Array<Record<string, unknown>> | Record<string, unknown>>>;
    };
    expect(Object.keys(payload).toSorted()).toEqual(["providers", "revision"]);
    expect(Object.keys(payload.providers).toSorted()).toEqual(["elevenlabs", "openai", "xai"]);
    const rowKeys = new Set<string>();
    for (const entry of Object.values(payload.providers)) {
      expect(Object.keys(entry).toSorted()).toEqual(["defaults", "realtime", "speech", "transcription"]);
      expect(
        Object.keys(entry.defaults).every((purpose) =>
          ["speech", "narration", "transcription", "realtime-transcription", "realtime-voice"].includes(purpose),
        ),
      ).toBe(true);
      for (const kind of ["speech", "transcription", "realtime"]) {
        for (const row of entry[kind] as Array<Record<string, unknown>>) {
          expect(Object.keys(row)).toEqual(expect.arrayContaining(["id", "name"]));
          for (const key of Object.keys(row)) {
            rowKeys.add(key);
          }
        }
      }
    }
    // `voiceDetails` joins a row only where the catalogue states facts about a
    // voice (pinned in the next case): of the shipped voice providers, xAI does.
    expect([...rowKeys].toSorted()).toEqual([
      "id",
      "instructions",
      "name",
      "realtime",
      "tagline",
      "voiceDetails",
      "voices",
    ]);
  });

  it("passes on what the provider states about a voice, as the catalogue row holds it", async () => {
    // A copy of the shipped catalogue whose OpenAI realtime default states two
    // facts about its first voice. The facts are made up; the shape is the row's.
    const live = realCatalogue.kindDefault("realtime", "openai", "realtime-voice");
    const voice = live.row.voices[0];
    const details = { [voice]: { accent: "Fixture", useCases: ["Support"] } };
    const { index, files } = readCatalogueSources(catalogueSourceDir());
    const openai = structuredClone(files.get("openai")) as {
      realtime: { models: Array<{ id: string; voiceDetails?: unknown }> };
    };
    const row = openai.realtime.models.find((candidate) => candidate.id === live.id);
    if (!row) {
      throw new Error("the openai realtime default is not in its source file");
    }
    row.voiceDetails = details;
    files.set("openai", openai);
    const published = buildPublishedCatalogue(index, files);
    const snapshot = buildCatalogueSnapshot({
      index: published.index,
      indexBytes: published.indexBytes,
      files: new Map(published.providers.map((provider) => [provider.id, provider.bytes])),
      origin: "bundled",
    });
    if (!snapshot.ok) {
      throw new Error(snapshot.errors.join("; "));
    }
    const previous = currentCatalogue();
    replaceCatalogue(snapshot.value);
    try {
      const payload = (await models()).payload as {
        providers: Record<string, { realtime: Array<{ id: string; voiceDetails?: unknown }> }>;
      };
      const answered = payload.providers.openai.realtime.find((candidate) => candidate.id === live.id);
      expect(answered?.voiceDetails).toEqual(details);
      expect(Object.keys(answered ?? {})).toContain("voiceDetails");
    } finally {
      replaceCatalogue(previous);
    }
  });

  it("answers empty lists and no defaults for a provider the catalogue has no voice rows for", async () => {
    const restore = installFixtureCatalogue();
    try {
      const payload = (await models()).payload as { providers: Record<string, unknown> };
      expect(payload.providers.elevenlabs).toEqual({ speech: [], transcription: [], realtime: [], defaults: {} });
    } finally {
      restore();
    }
  });
});
