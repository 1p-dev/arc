/**
 * A chained call's two lists (voice routing phase 3): Listening on calls, whose rows are each call provider's streaming
 * transcribers with its pick first, and the speaking order, Speech's order on the rows that serve a call with a call's
 * own switches. A provider turned off for live calls is off for both.
 */
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import {
  callListeningKindOrder,
  callListeningRows,
  chooseCallListening,
  withCallSwitches,
} from "./call-listening-kind.js";
import { callSpeakingKindOrder } from "./call-speaking-order.js";
import { chooseLiveVoiceProvider } from "./live-voice-kind.js";

const none: KindStoredLists = { routable: [], notRoutable: [] };
const sources = (stored: KindStoredLists = none, providerOrder: string[] = []): KindSources => ({
  stored: () => stored,
  providerOrder: () => providerOrder,
  ignored: () => new Set(),
});
const authStore = { version: 1, profiles: {} } as never;
const notOff = sources();

describe("Listening on calls", () => {
  const openaiPick = realCatalogue.kindDefault("transcription", "openai", "realtime-transcription").id;

  it("uses each provider's streaming pick by itself and offers its other streaming models below the line", () => {
    const rows = callListeningRows({});
    const openai = rows.filter((row) => row.provider === "openai");
    expect(openai[0]).toMatchObject({ key: `openai/${openaiPick}`, tier: 0 });
    expect(openai[0]?.offeredOnly).toBeUndefined();
    expect(openai.slice(1).every((row) => row.offeredOnly === true)).toBe(true);
    // xAI starts below the line, as it did on Live calls.
    expect(rows.filter((row) => row.provider === "xai").every((row) => row.offeredOnly === true)).toBe(true);
  });

  it("chooses the first connected row, with its model", () => {
    const order = callListeningKindOrder({
      cfg: {},
      connected: ["openai"],
      sources: sources(),
      authStore,
      callSources: notOff,
    });
    expect(chooseCallListening(order)).toEqual({ provider: "openai", model: openaiPick, allowed: false });
  });

  it("follows a hand-placed order", () => {
    const elevenlabs = callListeningRows({}).find((row) => row.provider === "elevenlabs" && row.tier === 0);
    expect(elevenlabs).toBeDefined();
    const order = callListeningKindOrder({
      cfg: {},
      connected: ["openai", "elevenlabs"],
      sources: sources({ routable: [elevenlabs?.key ?? "", `openai/${openaiPick}`], notRoutable: [] }),
      authStore,
      callSources: notOff,
    });
    expect(chooseCallListening(order)?.provider).toBe("elevenlabs");
  });

  it("turns a provider's rows off when the operator turned it off for live calls", () => {
    const order = callListeningKindOrder({
      cfg: {},
      connected: ["openai", "elevenlabs"],
      sources: sources(),
      authStore,
      callSources: sources({ routable: [], notRoutable: [], off: ["openai"] }),
    });
    expect(order.candidates.some((row) => row.provider === "openai")).toBe(false);
    expect(chooseCallListening(order)?.provider).toBe("elevenlabs");
  });

  it("carries never and always from Live calls by provider, always to the pick row only, under a row's own switch", () => {
    const rows = callListeningRows({});
    const elevenlabsPick = rows.find((row) => row.provider === "elevenlabs" && row.tier === 0)?.key ?? "";
    const blocked = withCallSwitches(
      { routable: [], notRoutable: [] },
      { routable: [], notRoutable: ["openai"], allowed: ["elevenlabs"] },
      rows,
    );
    expect(blocked.notRoutable).toEqual(rows.filter((row) => row.provider === "openai").map((row) => row.key));
    expect(blocked.allowed).toEqual([elevenlabsPick]);
    // A row with a switch of its own here keeps it.
    const own = withCallSwitches(
      { routable: [], notRoutable: [], allowed: [`openai/${openaiPick}`] },
      { routable: [], notRoutable: ["openai"] },
      rows,
    );
    expect(own.notRoutable).not.toContain(`openai/${openaiPick}`);
  });
});

describe("a chained call's speaking order", () => {
  it("takes Speech's order, on the call providers only", () => {
    const order = callSpeakingKindOrder({
      connected: ["openai", "elevenlabs"],
      speechSources: sources({ routable: ["microsoft", "elevenlabs", "openai"], notRoutable: [] }),
      callSources: sources(),
      authStore,
    });
    expect(order.routable.map((state) => state.row.key)).not.toContain("microsoft");
    expect(chooseLiveVoiceProvider(order)).toBe("elevenlabs");
  });

  it("keeps a call's own switches, whatever Speech's say for replies", () => {
    const order = callSpeakingKindOrder({
      connected: ["openai", "elevenlabs"],
      // Turned off for spoken replies only: calls still speak on it.
      speechSources: sources({ routable: ["elevenlabs", "openai"], notRoutable: [], off: ["openai"] }),
      // Turned off for live calls: no call speaks on it by itself.
      callSources: sources({ routable: [], notRoutable: [], off: ["elevenlabs"] }),
      authStore,
    });
    expect(chooseLiveVoiceProvider(order)).toBe("openai");
  });

  it("never starts a call on xAI by itself until the operator moves it up", () => {
    const order = callSpeakingKindOrder({
      connected: ["xai", "openai"],
      speechSources: sources(none, ["xai", "openai"]),
      callSources: sources(),
      authStore,
    });
    expect(chooseLiveVoiceProvider(order)).toBe("openai");
  });
});
