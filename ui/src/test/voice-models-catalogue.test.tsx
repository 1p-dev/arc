import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { VoiceConfigurationForm } from "@/components/voice/VoiceConfigurationForm";
import { VoiceSettingsProvider, useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import { setVoiceModelsForTest, type VoiceModelCatalogue } from "@/gateway/voiceGatewayApi";
import { fixtureVoiceModels } from "@/test/helpers/models";

/**
 * The Voice settings page names no model of its own: it lists, and fills in,
 * the runtime model catalogue's voice models from `voice.models`. The voice
 * providers are real names, so each carries the kind-block fixture's rows.
 */

const gateway = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

const voice = fixtureVoiceModels();
const catalogue: VoiceModelCatalogue = { revision: 1, providers: { elevenlabs: voice, openai: voice } };
const liveTranscription = voice.transcription.find((row) => row.id === voice.defaults["realtime-transcription"])!;
const fileTranscription = voice.transcription.find((row) => row.realtime === false)!;
const reply = voice.speech.find((row) => row.id === voice.defaults.speech)!;
const realtime = voice.realtime.find((row) => row.id === voice.defaults["realtime-voice"])!;

function SettingsProbe({ form = false }: { form?: boolean }) {
  const { settings, update } = useVoiceSettings();
  return (
    <>
      <output aria-label="Saved voice settings">{JSON.stringify(settings)}</output>
      {form ? <VoiceConfigurationForm value={settings} onChange={update} /> : null}
    </>
  );
}

function saved(): Record<string, unknown> {
  return JSON.parse(screen.getByLabelText("Saved voice settings").textContent ?? "{}");
}

function stored(): Record<string, unknown> {
  return JSON.parse(localStorage.getItem("aa:voice-settings") ?? "{}");
}

// Radix Select scrolls its options into view and measures its trigger, which jsdom lacks.
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  localStorage.clear();
  setVoiceModelsForTest(null);
  gateway.request.mockReset().mockImplementation(async (method: string) =>
    method === "voice.models" ? { ok: true, payload: catalogue } : { ok: false },
  );
});

afterEach(() => {
  cleanup();
  setVoiceModelsForTest(null);
  localStorage.clear();
  vi.unstubAllGlobals();
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
});

describe("the Voice settings page's models", () => {
  it("fetches voice.models and fills in each provider's default models", async () => {
    render(
      <VoiceSettingsProvider>
        <SettingsProbe form />
      </VoiceSettingsProvider>,
    );

    expect(gateway.request).toHaveBeenCalledWith("voice.models", {});
    await waitFor(() => expect(saved()).toMatchObject({ sttModel: liveTranscription.id, ttsModel: reply.id }));
    expect(stored()).toMatchObject({ sttModel: liveTranscription.id, ttsModel: reply.id });
    expect(screen.getByText(liveTranscription.name)).toBeInTheDocument();
    expect(screen.getByText(reply.name)).toBeInTheDocument();
  });

  it("lists only the provider's live transcription models, and every speech model, the defaults marked", async () => {
    render(
      <VoiceSettingsProvider>
        <SettingsProbe form />
      </VoiceSettingsProvider>,
    );
    await waitFor(() => expect(saved()).toMatchObject({ sttModel: liveTranscription.id }));

    fireEvent.keyDown(document.getElementById("stt-model")!, { key: "ArrowDown" });
    const sttList = await screen.findByRole("listbox");
    const sttOptions = within(sttList).getAllByRole("option").map((option) => option.textContent ?? "");
    expect(sttOptions).toHaveLength(voice.transcription.filter((row) => row.realtime).length);
    expect(sttOptions.join("\n")).toContain(liveTranscription.name);
    expect(sttOptions.join("\n")).not.toContain(fileTranscription.name);
    expect(sttOptions.find((text) => text.includes(liveTranscription.name))).toContain("Default");
    fireEvent.keyDown(sttList, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());

    fireEvent.keyDown(document.getElementById("tts-model")!, { key: "ArrowDown" });
    const ttsList = await screen.findByRole("listbox");
    const ttsOptions = within(ttsList).getAllByRole("option").map((option) => option.textContent ?? "");
    expect(ttsOptions).toHaveLength(voice.speech.length);
    expect(ttsOptions.find((text) => text.includes(reply.name))).toContain("Default");
    expect(ttsOptions.find((text) => text.includes(reply.name))).toContain(reply.tagline ?? "");
  });

  it("moves a stored transcription model a live call cannot stream to the provider's default", async () => {
    localStorage.setItem(
      "aa:voice-settings",
      JSON.stringify({ sttProvider: "openai", sttModel: fileTranscription.id, ttsProvider: "openai", ttsModel: reply.id }),
    );
    render(
      <VoiceSettingsProvider>
        <SettingsProbe />
      </VoiceSettingsProvider>,
    );
    // Untouched until the runtime's voice models are in hand.
    expect(saved()).toMatchObject({ sttModel: fileTranscription.id });

    act(() => setVoiceModelsForTest(catalogue));
    expect(saved()).toMatchObject({ sttModel: liveTranscription.id, ttsModel: reply.id });
    expect(stored()).toMatchObject({ sttModel: liveTranscription.id });
  });

  it("moves a model the catalogue has no row for to the provider's default, and keeps one it has", () => {
    const other = voice.speech.find((row) => row.id !== reply.id)!;
    setVoiceModelsForTest(catalogue);
    localStorage.setItem(
      "aa:voice-settings",
      JSON.stringify({ sttModel: "not-a-voice-model", ttsModel: other.id }),
    );
    render(
      <VoiceSettingsProvider>
        <SettingsProbe />
      </VoiceSettingsProvider>,
    );
    expect(saved()).toMatchObject({ sttModel: liveTranscription.id, ttsModel: other.id });
  });

  it("resets an OpenAI voice the Realtime model does not speak, once its voices are in hand", () => {
    localStorage.setItem("aa:voice-settings", JSON.stringify({ ttsProvider: "openai", ttsVoiceId: "not-a-voice" }));
    render(
      <VoiceSettingsProvider>
        <SettingsProbe />
      </VoiceSettingsProvider>,
    );
    expect(saved()).toMatchObject({ ttsVoiceId: "not-a-voice" });

    act(() => setVoiceModelsForTest(catalogue));
    expect(saved().ttsVoiceId).not.toBe("not-a-voice");
    expect(realtime.voices).not.toContain(saved().ttsVoiceId);
  });

  it("keeps an OpenAI voice the Realtime model speaks", () => {
    const own = realtime.voices?.at(-1) ?? "";
    expect(own).not.toBe("");
    setVoiceModelsForTest(catalogue);
    localStorage.setItem("aa:voice-settings", JSON.stringify({ ttsProvider: "openai", ttsVoiceId: own.toUpperCase() }));
    render(
      <VoiceSettingsProvider>
        <SettingsProbe />
      </VoiceSettingsProvider>,
    );
    expect(saved()).toMatchObject({ ttsVoiceId: own });
  });

  it("keeps the stored models when the runtime cannot answer", async () => {
    gateway.request.mockResolvedValue({ ok: false, error: { message: "unknown method" } });
    localStorage.setItem("aa:voice-settings", JSON.stringify({ sttModel: "stored-stt", ttsModel: "stored-tts" }));
    render(
      <VoiceSettingsProvider>
        <SettingsProbe form />
      </VoiceSettingsProvider>,
    );
    await waitFor(() => expect(gateway.request).toHaveBeenCalledWith("voice.models", {}));
    expect(saved()).toMatchObject({ sttModel: "stored-stt", ttsModel: "stored-tts" });
  });
});
