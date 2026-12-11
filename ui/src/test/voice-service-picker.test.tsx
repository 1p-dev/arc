/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PurposeListRow } from "@/gateway/modelPurposesApi";
import { kindLists, listRow } from "@/test/helpers/model-purposes";

/**
 * Admin > Voice > Transcription, "Service for voice notes and dictation" (T-1207): one choice that puts a provider's
 * rows first on Transcription models and on Listening on calls and live dictation, through the lists' own order write,
 * and never a switch. Rows and lists are built here in the runtime's own shape.
 */

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: toastError } }));

import { VoiceServicePicker } from "@/components/settings/VoiceServicePicker";
import { changedKinds, orderWithFirst, serviceChoices, serviceNow } from "@/components/settings/voice-service";

const row = (provider: string, model: string, over: Partial<PurposeListRow> = {}) =>
  listRow({ key: `${provider}/${model}`, provider, name: model, label: provider, ...over });

/** mai's lists on 8 Dec: voice notes lead with ElevenLabs, dictation with OpenAI. */
function mixed() {
  return {
    transcription: kindLists([
      row("elevenlabs", "scribe_v2"),
      row("player-one-voice", "whisper"),
      row("openai", "gpt-transcribe"),
    ]),
    "call-listening": kindLists([row("openai", "gpt-transcribe"), row("elevenlabs", "scribe_v2_realtime")]),
  };
}

beforeEach(() => {
  toastError.mockReset();
  state.gateway.request.mockReset().mockResolvedValue({ ok: true, payload: { ok: true } });
});
afterEach(() => cleanup());

describe("which services are offered", () => {
  it("offers a provider only when it can serve on both lists, and names the others with why", () => {
    const choices = serviceChoices(mixed());
    expect(choices.filter((c) => c.offered).map((c) => c.provider)).toEqual(["elevenlabs", "openai"]);
    const free = choices.find((c) => c.provider === "player-one-voice")!;
    expect(free.offered).toBe(false);
    expect(free.why).toBe("It has no model for live dictation and calls.");
  });

  it("does not offer a provider whose row is only used when picked, or turned off, or cannot serve", () => {
    const lists = {
      transcription: kindLists(
        [row("elevenlabs", "scribe_v2"), row("openai", "gpt-transcribe", { usable: false, reason: "switched-off" })],
        [row("xai", "grok")],
        false,
        [row("gemini", "flash")],
      ),
      "call-listening": kindLists([row("elevenlabs", "scribe_v2_realtime"), row("openai", "gpt-transcribe")], [], false, [
        row("xai", "grok-live"),
      ]),
    };
    const by = Object.fromEntries(serviceChoices(lists).map((c) => [c.provider, c]));
    expect(by.elevenlabs.offered).toBe(true);
    expect(by.openai.why).toBe("For voice notes: switched off.");
    expect(by.xai.why).toBe("It is only used when you pick it for voice notes; it is turned off for live dictation and calls.");
    expect(by.gemini.why).toBe("It is turned off for voice notes; it has no model for live dictation and calls.");
  });

  it("names nothing for a provider that was never connected", () => {
    const lists = {
      transcription: kindLists([row("elevenlabs", "scribe_v2"), row("xai", "grok", { reason: "not-connected", usable: false })]),
      "call-listening": kindLists([row("elevenlabs", "scribe_v2_realtime")]),
    };
    expect(serviceChoices(lists).map((c) => c.provider)).toEqual(["elevenlabs"]);
  });
});

describe("what serves now", () => {
  it("says one service when both lists lead with it, and which each uses when they differ", () => {
    expect(serviceNow(mixed())).toMatchObject({ state: "mixed" });
    const same = {
      transcription: kindLists([row("elevenlabs", "scribe_v2")]),
      "call-listening": kindLists([row("elevenlabs", "scribe_v2_realtime")]),
    };
    expect(serviceNow(same)).toMatchObject({ state: "same", provider: "elevenlabs" });
  });

  it("reads the first row that can serve, not the first row", () => {
    const lists = {
      transcription: kindLists([row("openai", "gpt-transcribe", { usable: false }), row("elevenlabs", "scribe_v2")]),
      "call-listening": kindLists([row("elevenlabs", "scribe_v2_realtime")]),
    };
    expect(serviceNow(lists)).toMatchObject({ state: "same", provider: "elevenlabs" });
  });
});

describe("the order a pick writes", () => {
  it("puts the provider's rows first, a usable one leading, and keeps the rest as they were", () => {
    const lists = kindLists([
      row("openai", "a"),
      row("elevenlabs", "dead", { usable: false }),
      row("player-one-voice", "w"),
      row("elevenlabs", "live"),
    ]);
    expect(orderWithFirst(lists, "elevenlabs")).toEqual(["elevenlabs/live", "elevenlabs/dead", "openai/a", "player-one-voice/w"]);
  });

  it("keeps the provider's turned-off and only-when-picked rows out of the order it writes", () => {
    const lists = kindLists(
      [row("openai", "a"), row("elevenlabs", "live"), row("player-one-voice", "w")],
      [row("elevenlabs", "picked-only")],
      false,
      [row("elevenlabs", "off")],
    );
    expect(orderWithFirst(lists, "elevenlabs")).toEqual(["elevenlabs/live", "openai/a", "player-one-voice/w"]);
  });

  it("writes only the lists that change", () => {
    expect(changedKinds(mixed(), "elevenlabs")).toEqual(["call-listening"]);
    expect(changedKinds(mixed(), "openai")).toEqual(["transcription"]);
  });
});

function renderPicker(lists = mixed(), refresh = vi.fn().mockResolvedValue(undefined)) {
  render(
    <VoiceServicePicker
      transcription={lists.transcription}
      callListening={lists["call-listening"]}
      loading={false}
      refresh={refresh}
    />,
  );
  return refresh;
}

describe("the picker", () => {
  it("says which service each list uses when they differ, and has none chosen", () => {
    renderPicker();
    expect(screen.getByText(/Voice notes use elevenlabs, but live dictation and calls use openai\./)).toBeTruthy();
    for (const radio of screen.getAllByRole("radio")) expect(radio.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByLabelText("Services not offered").textContent).toContain("player-one-voice is not offered. It has no model for live dictation and calls.");
  });

  it("writes the order of both kinds through routing.kind.order.set, and no switch", async () => {
    const refresh = renderPicker();
    fireEvent.click(screen.getByRole("radio", { name: "elevenlabs" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const methods = state.gateway.request.mock.calls.map(([method]) => method);
    expect(methods).toEqual(["routing.kind.order.set"]);
    expect(state.gateway.request.mock.calls[0][1]).toEqual({
      kind: "call-listening",
      order: ["elevenlabs/scribe_v2_realtime", "openai/gpt-transcribe"],
    });
  });

  it("writes both lists when neither leads with the pick", async () => {
    const lists = {
      transcription: kindLists([row("openai", "gpt-transcribe"), row("elevenlabs", "scribe_v2")]),
      "call-listening": kindLists([row("openai", "gpt-transcribe"), row("elevenlabs", "scribe_v2_realtime")]),
    };
    const refresh = renderPicker(lists);
    expect(screen.getByRole("radio", { name: "openai" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "elevenlabs" }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(state.gateway.request.mock.calls).toEqual([
      ["routing.kind.order.set", { kind: "transcription", order: ["elevenlabs/scribe_v2", "openai/gpt-transcribe"] }],
      ["routing.kind.order.set", { kind: "call-listening", order: ["elevenlabs/scribe_v2_realtime", "openai/gpt-transcribe"] }],
    ]);
  });

  it("says so and reads the lists again when a write fails", async () => {
    state.gateway.request.mockResolvedValue({ ok: false, error: { message: "nope" } });
    const refresh = renderPicker();
    fireEvent.click(screen.getByRole("radio", { name: "elevenlabs" }));
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(String(toastError.mock.calls[0][0])).toContain("nope");
    expect(refresh).toHaveBeenCalled();
  });

  it("says dictation falls back to chunked voice notes when no live service can serve, and offers nothing to pick", () => {
    renderPicker({
      transcription: kindLists([row("player-one-voice", "w")]),
      "call-listening": kindLists([], [], false, [row("xai", "g")]),
    });
    const line = document.querySelector("[data-voice-service-now]")!;
    expect(line.getAttribute("data-voice-service-now")).toBe("chunked-only");
    expect(line.textContent).toBe(
      "Voice notes use player-one-voice. No live service can serve, so live dictation falls back to player-one-voice in short chunks, and calls have nothing to listen with.",
    );
    expect(line.textContent).not.toContain("Pick one");
    expect(line.textContent).not.toContain("nothing, ");
  });

  it("offers nothing and says so when no service can do both", () => {
    renderPicker({
      transcription: kindLists([row("player-one-voice", "w")]),
      "call-listening": kindLists([row("xai", "g", { usable: false, reason: "switched-off" })]),
    });
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(screen.getByText(/No connected service can do both/)).toBeTruthy();
  });
});
