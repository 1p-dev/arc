/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DictationMicButton, DictationNotice, DictationVuPill } from "@/components/chat/DictationControls";
import { VoiceOptionsBody } from "@/components/chat/VoiceOptionsBody";
import { REARM_IDLE_STOP_MS, useLiveDictation } from "@/hooks/useLiveDictation";
import {
  decideHandsFreeRearm,
  isAgentAudioPlaybackActive,
  MAX_HANDS_FREE_ROUNDS,
} from "@/lib/dictation-loop";
import type { GatewayClient } from "@/gateway/client";
import type { DictationServerEvent } from "@/gateway/voiceDictationApi";

const micMockState = vi.hoisted(() => ({
  stop: vi.fn().mockResolvedValue(undefined),
  setInputDevice: vi.fn(),
  rms: 0,
  startCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/lib/dictation-mic", () => ({
  startDictationMic: vi.fn(async (opts: Record<string, unknown>) => {
    micMockState.startCalls.push(opts);
    return {
      sampleLevels: (bars: Float32Array) => {
        bars.fill(micMockState.rms);
        return micMockState.rms;
      },
      setInputDevice: micMockState.setInputDevice,
      stop: micMockState.stop,
    };
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

function createFakeGateway() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const gateway = {
    request: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      requests.push({ method, params });
      if (method === "voice.dictation.start") {
        return {
          ok: true,
          payload: {
            dictationId: "dict-1",
            mode: "live",
            provider: "xai",
            providerName: "xAI",
            model: "grok-voice-transcribe-2.0",
            language: "en",
            maxDurationMs: 300_000,
          },
        };
      }
      return { ok: true, payload: { ok: true } };
    }),
    on: vi.fn((event: string, fn: (payload: unknown) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(fn);
      return () => {
        set?.delete(fn);
      };
    }),
  };

  return {
    gateway: gateway as unknown as GatewayClient,
    requests,
    emitDictation: (event: DictationServerEvent) => {
      const set = listeners.get("voice.dictation.event");
      if (!set) return;
      for (const fn of set) fn(event);
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  micMockState.rms = 0;
  micMockState.startCalls = [];
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

describe("Unified Voice options panel (Row 1 mode switch)", () => {
  it("renders When you tap the mic as Row 1 and switches between Dictate and Send as a voice note", () => {
    const onModeChange = vi.fn();
    render(
      <VoiceOptionsBody
        composerMicMode="dictate"
        onComposerMicModeChange={onModeChange}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled={false}
        onContinueListeningChange={vi.fn()}
        autoSubmitEnabled
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
        inputDevices={[]}
        inputDeviceId=""
        onInputDeviceChange={vi.fn()}
      />,
    );

    const dictateRadio = screen.getByTestId("voice-mic-mode-dictate");
    const voiceNoteRadio = screen.getByTestId("voice-mic-mode-voice-note");
    expect(dictateRadio).toHaveAttribute("aria-checked", "true");
    expect(voiceNoteRadio).toHaveAttribute("aria-checked", "false");

    fireEvent.click(voiceNoteRadio);
    expect(onModeChange).toHaveBeenCalledWith("voice-note");
    expect(screen.getByText("Speak back")).toBeInTheDocument();
    expect(screen.getByText("Continue listening")).toBeInTheDocument();
    expect(screen.getByText("Auto send")).toBeInTheDocument();
    expect(screen.getByText("Pause before sending")).toBeInTheDocument();
  });

  it("renders optional 'Pause after a few hands-free turns' under Continue listening, off by default", () => {
    const onPauseAfterTurnsChange = vi.fn();
    render(
      <VoiceOptionsBody
        composerMicMode="dictate"
        onComposerMicModeChange={vi.fn()}
        speakBackEnabled={false}
        speakBackPending={false}
        onSpeakBackChange={vi.fn()}
        continueListeningEnabled
        onContinueListeningChange={vi.fn()}
        pauseAfterHandsFreeTurns={false}
        onPauseAfterHandsFreeTurnsChange={onPauseAfterTurnsChange}
        autoSubmitEnabled={false}
        onAutoSubmitChange={vi.fn()}
        autoSubmitSensitivity="balanced"
        onAutoSubmitSensitivityChange={vi.fn()}
        inputDevices={[]}
        inputDeviceId=""
        onInputDeviceChange={vi.fn()}
      />,
    );

    const checkbox = screen.getByRole("checkbox", { name: /Pause after a few hands-free turns/i });
    expect(checkbox).not.toBeChecked();
    fireEvent.click(checkbox);
    expect(onPauseAfterTurnsChange).toHaveBeenCalledWith(true);
  });
});

describe("DictationMicButton & DictationVuPill", () => {
  it("distinguishes all three Continue listening states: off at rest, on at rest (accent + loop mark + tooltip), and red while listening", () => {
    // 1) Continue listening OFF at rest (desktop)
    const { rerender } = render(
      <DictationMicButton
        mode="dictate"
        phone={false}
        continueListeningEnabled={false}
        optionsOpen={false}
        onStart={vi.fn()}
        onOpenOptions={vi.fn()}
      />,
    );
    expect(screen.getByTestId("composer-mic-button")).toHaveAttribute("data-continue-listening", "off");
    expect(screen.getByTestId("composer-mic-button")).toHaveAttribute("title", "Dictate");
    expect(screen.queryByTestId("composer-mic-loop-mark")).not.toBeInTheDocument();

    // Load Tailwind Preflight's exact border reset so jsdom's default 2px UA <button> border
    // does not mask whether our components add a border, outline, or ring shadow.
    const preflight = document.createElement("style");
    preflight.textContent = "*, ::before, ::after { border: 0 solid transparent; }";
    document.head.appendChild(preflight);
    try {
      const expectBorderless = (el: HTMLElement) => {
        expect(el.className).not.toMatch(/\bborder\b|\bborder-|\bring-/);
        const cs = window.getComputedStyle(el);
        expect(cs.borderTopWidth).toBe("0px");
        expect(cs.borderRightWidth).toBe("0px");
        expect(cs.borderBottomWidth).toBe("0px");
        expect(cs.borderLeftWidth).toBe("0px");
        expect(["", "none"]).toContain(cs.outlineStyle);
        expect(["", "none"]).toContain(cs.boxShadow);
      };

      // 2) Continue listening ON at rest (desktop & phone) -> borderless shaded active chip + loop mark
      rerender(
        <DictationMicButton
          mode="dictate"
          phone={false}
          continueListeningEnabled
          optionsOpen={false}
          onStart={vi.fn()}
          onOpenOptions={vi.fn()}
        />,
      );
      const desktopSplit = screen.getByTestId("composer-mic-split");
      expect(desktopSplit.className).toContain("bg-sidebar-primary");
      expectBorderless(desktopSplit);
      expectBorderless(screen.getByTestId("composer-mic-button"));
      expect(screen.getByTestId("composer-mic-button")).toHaveAttribute("data-continue-listening", "on");
      expect(screen.getByTestId("composer-mic-button")).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("composer-mic-button")).toHaveAttribute("title", "Continue listening is on");
      expect(screen.getByTestId("composer-mic-loop-mark")).toBeInTheDocument();

      rerender(
        <DictationMicButton
          mode="dictate"
          phone
          continueListeningEnabled
          optionsOpen={false}
          onStart={vi.fn()}
          onOpenOptions={vi.fn()}
        />,
      );
      const phoneMic = screen.getByTestId("composer-mic-button");
      expect(phoneMic.className).toContain("bg-sidebar-primary");
      expectBorderless(phoneMic);
      expect(phoneMic).toHaveAttribute("data-continue-listening", "on");
      expect(phoneMic).toHaveAttribute("title", "Continue listening is on");
      expect(screen.getByTestId("composer-mic-loop-mark")).toBeInTheDocument();

      // 3) While actually listening with Continue listening ON -> borderless shaded pill; red on live dot, waveform, and stop
      rerender(
        <DictationVuPill
          phase="listening"
          session={{
            dictationId: "dict-1",
            mode: "live",
            provider: "xai",
            providerName: "xAI",
            model: "grok-voice-transcribe-2.0",
          }}
          phone={false}
          continueListeningActive
          sampleLevels={() => 0.3}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      const pill = screen.getByTestId("dictation-vu-pill");
      expect(pill.className).toContain("bg-muted");
      expectBorderless(pill);
      expect(screen.getByTestId("dictation-live-dot").className).toContain("bg-destructive");
      expect(screen.getByTestId("dictation-vu-canvas").className).toContain("text-destructive");
      expect(screen.getByRole("button", { name: "Stop dictating" }).className).toContain("text-destructive");
      expect(screen.getByTestId("dictation-loop-indicator")).toBeInTheDocument();
      expect(screen.getByTestId("dictation-listening-label")).toHaveTextContent("Listening");
    } finally {
      preflight.remove();
    }
  });
  it("opens unified Voice options from desktop chevron and right-click, and starts on mic click", () => {
    const onStart = vi.fn();
    const onOpenOptions = vi.fn();
    render(
      <DictationMicButton
        mode="dictate"
        phone={false}
        optionsOpen={false}
        onStart={onStart}
        onOpenOptions={onOpenOptions}
      />,
    );

    fireEvent.click(screen.getByTestId("composer-mic-button"));
    expect(onStart).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("composer-mic-options-trigger"));
    expect(onOpenOptions).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(screen.getByTestId("composer-mic-button"));
    expect(onOpenOptions).toHaveBeenCalledTimes(2);
  });

  it("opens unified Voice options on phone long-press without triggering start", () => {
    vi.useFakeTimers();
    const onStart = vi.fn();
    const onOpenOptions = vi.fn();
    render(
      <DictationMicButton
        mode="dictate"
        phone
        optionsOpen={false}
        onStart={onStart}
        onOpenOptions={onOpenOptions}
      />,
    );

    const btn = screen.getByTestId("composer-mic-button");
    fireEvent.pointerDown(btn, { button: 0 });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.pointerUp(btn);
    fireEvent.click(btn);

    expect(onOpenOptions).toHaveBeenCalledTimes(1);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("shows active transcriber and Continue listening loop state inside DictationVuPill", () => {
    const onCancel = vi.fn();
    const onStop = vi.fn();
    const { rerender } = render(
      <DictationVuPill
        phase="listening"
        session={{
          dictationId: "dict-1",
          mode: "live",
          provider: "xai",
          providerName: "xAI",
          model: "grok-voice-transcribe-2.0",
        }}
        phone={false}
        continueListeningActive
        sampleLevels={() => 0.2}
        onCancel={onCancel}
        onStop={onStop}
      />,
    );

    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-label")).toContain("Listening via xAI · grok-voice-transcribe-2.0");
    expect(status.getAttribute("aria-label")).toContain("Continue listening");
    expect(screen.getByTestId("dictation-loop-indicator")).toBeInTheDocument();
    expect(screen.getByTestId("dictation-listening-label")).toHaveTextContent("Listening");

    fireEvent.click(screen.getByRole("button", { name: "Cancel dictation" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop dictating" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);

    rerender(
      <DictationVuPill
        phase="listening"
        session={{
          dictationId: "dict-1",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Included Whisper",
          model: "whisper-large-v3-turbo",
        }}
        phone
        continueListeningActive={false}
        sampleLevels={() => 0.1}
        onCancel={onCancel}
        onStop={onStop}
      />,
    );
    expect(screen.queryByTestId("dictation-loop-indicator")).toBeNull();
    expect(screen.getByRole("status").getAttribute("aria-label")).toContain("Listening via Included Whisper (chunked)");
  });

  it("draws the mic, its arrow, the listening pill and the notices as squircles like the composer's other buttons; only dots and the loop badge stay round (Frank, 7 Dec 2026)", () => {
    // The global `corner-shape: squircle` (index.css) applies unless an element opts out with [corner-shape:round].
    const opted = (el: Element) => el.getAttribute("class")?.includes("[corner-shape:round]") ?? false;
    const roundOnly = (root: HTMLElement) =>
      [root, ...root.querySelectorAll("*")].filter(opted).map((el) => el.getAttribute("data-testid") ?? el.tagName.toLowerCase());
    const mic = (phone: boolean, continueListeningEnabled: boolean) => (
      <DictationMicButton
        mode="dictate"
        phone={phone}
        continueListeningEnabled={continueListeningEnabled}
        optionsOpen={false}
        onStart={vi.fn()}
        onOpenOptions={vi.fn()}
      />
    );
    const { container, rerender } = render(mic(false, false));
    expect(screen.getByTestId("composer-mic-split")).toBeInTheDocument();
    expect(roundOnly(container)).toEqual([]);
    rerender(mic(false, true));
    expect(roundOnly(container)).toEqual([]);
    rerender(mic(true, false));
    expect(screen.getByTestId("composer-mic-button").className).toContain("rounded-full");
    expect(roundOnly(container)).toEqual([]);
    rerender(mic(true, true));
    expect(roundOnly(container)).toEqual(["composer-mic-loop-mark"]);

    const pill = (autoSendCountdownActive: boolean) => (
      <DictationVuPill
        phase="listening"
        session={null}
        phone={false}
        continueListeningActive={false}
        autoSendCountdownActive={autoSendCountdownActive}
        sampleLevels={() => 0}
        onCancel={vi.fn()}
        onStop={vi.fn()}
      />
    );
    rerender(pill(false));
    expect(roundOnly(container)).toEqual(["dictation-live-dot"]);
    rerender(pill(true));
    expect(roundOnly(container)).toEqual(["span"]);
    expect(screen.getByTestId("dictation-sending-countdown").className).not.toContain("[corner-shape:round]");

    // The notices in the mic's place: squircles too, and a tap listens again.
    const onClick = vi.fn();
    rerender(<DictationNotice kind="paused" onClick={onClick} />);
    expect(screen.getByTestId("dictation-loop-paused")).toHaveTextContent("Paused · tap the mic to keep listening");
    expect(roundOnly(container)).toEqual([]);
    fireEvent.click(screen.getByTestId("dictation-loop-paused"));
    expect(onClick).toHaveBeenCalledTimes(1);
    rerender(<DictationNotice kind="max-duration" onClick={onClick} />);
    expect(screen.getByTestId("dictation-max-duration-notice")).toHaveTextContent("Stopped at 5-min limit · text kept");
    expect(roundOnly(container)).toEqual([]);
  });
});

describe("useLiveDictation lifecycle, Auto send editing pause & spend safety", () => {
  it("streams interim/final into the box and pauses Auto send the moment the user edits", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let text = "";
    let selection = { start: 0, end: 0 };
    const onSubmitText = vi.fn();

    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
        autoSubmitSensitivity: "quick", // 1100 ms
        speakBackPending: false,
        getTextAndSelection: () => ({ text, selection }),
        setTextAndSelection: (next, sel) => {
          text = next;
          selection = sel;
        },
        onSubmitText,
      }),
    );

    await act(async () => {
      await result.current.start();
    });
    expect(result.current.state.phase).toBe("listening");

    // Interim arrives, then refines, then settles
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "interim", text: "check the bild" });
    });
    expect(text).toBe("check the bild");
    expect(result.current.state.interimRange).toEqual({ start: 0, end: 14 });

    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "check the build" });
    });
    expect(text).toBe("check the build");
    expect(result.current.state.interimRange).toBeNull();

    // User clicks / edits in the box -> Auto send pauses for this message!
    act(() => {
      result.current.markUserEditing();
    });
    expect(result.current.state.autoSendPausedWhileEditing).toBe(true);

    // Silence lasts well past 1100 ms -> Auto send must NOT submit
    const bars = new Float32Array(16);
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("listening");
  });

  it("names the new transcriber when the server moves a take after an account failure (T-1207)", async () => {
    const fake = createFakeGateway();
    let text = "";
    let selection = { start: 0, end: 0 };
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: false,
        autoSubmitSensitivity: "quick",
        speakBackPending: false,
        getTextAndSelection: () => ({ text, selection }),
        setTextAndSelection: (next, sel) => {
          text = next;
          selection = sel;
        },
        onSubmitText: vi.fn(),
      }),
    );
    await act(async () => {
      await result.current.start();
    });
    expect(result.current.state.session?.providerName).toBe("xAI");
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "interim", text: "draft from xai" });
    });
    expect(text).toBe("draft from xai");

    act(() => {
      fake.emitDictation({
        dictationId: "dict-1",
        kind: "provider_changed",
        provider: "elevenlabs",
        providerName: "ElevenLabs",
        model: "scribe_v2_realtime",
        message: "xAI is out of credit or quota. Now listening via ElevenLabs.",
      });
    });
    expect(result.current.state.phase).toBe("listening");
    // The failed transcriber's draft leaves the box; the replayed audio brings the words back.
    expect(text).toBe("");
    expect(result.current.state.interimRange).toBeNull();
    expect(result.current.state.session).toMatchObject({
      dictationId: "dict-1",
      provider: "elevenlabs",
      providerName: "ElevenLabs",
      model: "scribe_v2_realtime",
    });
    expect(toast.info).toHaveBeenCalledWith("xAI is out of credit or quota. Now listening via ElevenLabs.");

    render(
      <DictationVuPill
        phase="listening"
        session={result.current.state.session}
        phone={false}
        continueListeningActive={false}
        sampleLevels={() => 0}
        onCancel={() => {}}
        onStop={() => {}}
      />,
    );
    expect(screen.getByRole("status").getAttribute("aria-label")).toContain(
      "Listening via ElevenLabs · scribe_v2_realtime",
    );
  });

  it("auto-sends after sustained silence when Auto send is on and user did not edit", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let text = "";
    let selection = { start: 0, end: 0 };
    const onSubmitText = vi.fn();

    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
        autoSubmitSensitivity: "quick", // 1100 ms
        speakBackPending: false,
        getTextAndSelection: () => ({ text, selection }),
        setTextAndSelection: (next, sel) => {
          text = next;
          selection = sel;
        },
        onSubmitText,
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    const bars = new Float32Array(16);
    // Simulate voiced frame + transcript
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "deploy to staging" });
    });

    // Now silence for > 1100 ms
    micMockState.rms = 0.002;
    result.current.sampleLevels(bars);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_600);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(onSubmitText).toHaveBeenCalledTimes(1);
    expect(text).toBe("deploy to staging");
  });

  it("stops dictation, keeps text, and disarms Continue listening loop when tab hides", async () => {
    const fake = createFakeGateway();
    let text = "";
    let selection = { start: 0, end: 0 };
    const onTabHiddenStop = vi.fn();

    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
        autoSubmitSensitivity: "balanced",
        speakBackPending: false,
        getTextAndSelection: () => ({ text, selection }),
        setTextAndSelection: (next, sel) => {
          text = next;
          selection = sel;
        },
        onSubmitText: vi.fn(),
        onTabHiddenStop,
      }),
    );

    await act(async () => {
      await result.current.start();
    });
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "interim", text: "keep this text" });
    });

    // Tab hides!
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
    });

    await waitFor(() => expect(result.current.state.phase).toBe("idle"));
    expect(onTabHiddenStop).toHaveBeenCalledTimes(1);
    expect(text).toBe("keep this text");
    expect(micMockState.stop).toHaveBeenCalled();
  });

  it("stops and keeps text cleanly when the server hits the 5-minute max_duration cap", async () => {
    const fake = createFakeGateway();
    let text = "";
    let selection = { start: 0, end: 0 };

    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: false,
        autoSubmitSensitivity: "balanced",
        speakBackPending: false,
        getTextAndSelection: () => ({ text, selection }),
        setTextAndSelection: (next, sel) => {
          text = next;
          selection = sel;
        },
        onSubmitText: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.start();
    });
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "interim", text: "five minute take" });
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "max_duration" });
    });

    await waitFor(() => expect(result.current.state.phase).toBe("idle"));
    expect(text).toBe("five minute take");
    expect(micMockState.stop).toHaveBeenCalled();
  });

  it("replays all 3 live takes (4514455b, fc330882, 77363078) and guarantees sent text equals box text byte for byte (Auto send & Send button)", async () => {
    vi.useFakeTimers();

    const takes: Array<{
      name: string;
      events: Array<{ kind: "interim" | "final"; text: string }>;
      expected: string;
      submitVia: "auto" | "manual";
    }> = [
      {
        name: "4514455b (Auto send)",
        events: [
          { kind: "interim", text: "Hey, okay well, I'm just trying this out." },
          { kind: "interim", text: "Hey, okay well, I'm just trying this out. And seeing how the voice works." },
          { kind: "interim", text: "Hey, okay well, I'm just trying this out. And seeing how the voice works. Let's check if it will keep up fast," },
          { kind: "interim", text: "Hey, okay well, I'm just trying this out. And seeing how the voice works. Let's check if it will keep up fast, auto-send when ready." },
          { kind: "final", text: "Hey, okay well, I'm just trying this out. And seeing how the voice works. Let's check if it will keep up fast, auto-send when ready." },
        ],
        expected:
          "Hey, okay well, I'm just trying this out. And seeing how the voice works. Let's check if it will keep up fast, auto-send when ready.",
        submitVia: "auto",
      },
      {
        name: "77363078 (Manual Send)",
        events: [
          { kind: "interim", text: "I mean, actually showed the text, the last sentence twice." },
          { kind: "interim", text: "I mean, actually showed the text, the last sentence twice. Once." },
          { kind: "final", text: "I mean, actually showed the text, the last sentence twice. Once." },
        ],
        expected: "I mean, actually showed the text, the last sentence twice. Once.",
        submitVia: "manual",
      },
      {
        name: "fc330882 (Auto send with multi-utterance take)",
        events: [
          { kind: "interim", text: "Testing the longer take" },
          { kind: "interim", text: "Testing the longer take with multiple pauses" },
          {
            kind: "final",
            text: "Testing the longer take with multiple pauses and checking whether the whole utterance arrives cleanly without repeating chunks across the boundary right at the end of turn",
          },
          { kind: "final", text: "Now starting a brand new sentence right here ok" },
          { kind: "final", text: "yes" },
          { kind: "final", text: "making sure every single subsequent phrase lands in order with no repetition" },
          { kind: "final", text: "even short pauses" },
          { kind: "final", text: "and medium phrases" },
          { kind: "final", text: "should keep appending cleanly as expected until we end" },
          { kind: "final", text: "and when we finish the whole transcript in the composer matches what was spoken word for ok" },
        ],
        expected:
          "Testing the longer take with multiple pauses and checking whether the whole utterance arrives cleanly without repeating chunks across the boundary right at the end of turn Now starting a brand new sentence right here ok yes making sure every single subsequent phrase lands in order with no repetition even short pauses and medium phrases should keep appending cleanly as expected until we end and when we finish the whole transcript in the composer matches what was spoken word for ok",
        submitVia: "auto",
      },
    ];

    for (const take of takes) {
      const fake = createFakeGateway();
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const sentMessages: string[] = [];

      const { result, unmount } = renderHook(() =>
        useLiveDictation({
          gateway: fake.gateway,
          gatewayConnected: true,
          inputDeviceId: "",
          autoSubmitEnabled: take.submitVia === "auto",
          autoSubmitSensitivity: "quick",
          speakBackPending: false,
          getTextAndSelection: () => ({ text: boxText, selection }),
          setTextAndSelection: (next, sel) => {
            boxText = next;
            selection = sel;
          },
          onSubmitText: () => {
            sentMessages.push(boxText);
          },
        }),
      );

      await act(async () => {
        await result.current.start();
      });

      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);

      act(() => {
        for (const evt of take.events) {
          fake.emitDictation({ dictationId: "dict-1", kind: evt.kind, text: evt.text });
        }
      });

      const visibleBoxBeforeSend = boxText;
      expect(visibleBoxBeforeSend, take.name).toBe(take.expected);

      if (take.submitVia === "auto") {
        micMockState.rms = 0.001;
        result.current.sampleLevels(bars);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_600);
          fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
          await vi.advanceTimersByTimeAsync(50);
        });
        expect(sentMessages, take.name).toHaveLength(1);
        expect(sentMessages[0], take.name).toBe(visibleBoxBeforeSend);
      } else {
        const sent = result.current.commitAndStopForSend();
        expect(sent, take.name).toBe(visibleBoxBeforeSend);
        expect(boxText, take.name).toBe(visibleBoxBeforeSend);
      }

      unmount();
    }
  });

  it("does not auto-send filler or non-speech takes ('Oh god. Oh.', 'Sound music.'), keeping text in box", async () => {
    vi.useFakeTimers();
    for (const phrase of ["Oh god. Oh.", "Sound music.", "[Music]", "Hello there"]) {
      const fake = createFakeGateway();
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();

      const { result, unmount } = renderHook(() =>
        useLiveDictation({
          gateway: fake.gateway,
          gatewayConnected: true,
          inputDeviceId: "",
          autoSubmitEnabled: true,
          autoSubmitSensitivity: "quick",
          speakBackPending: false,
          getTextAndSelection: () => ({ text: boxText, selection }),
          setTextAndSelection: (next, sel) => {
            boxText = next;
            selection = sel;
          },
          onSubmitText,
        }),
      );

      await act(async () => {
        await result.current.start();
      });

      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-1", kind: "final", text: phrase });
      });

      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_600);
        fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(onSubmitText, phrase).not.toHaveBeenCalled();
      expect(boxText, phrase).toBe(phrase);
      expect(result.current.state.phase, phrase).toBe("idle");
      unmount();
    }
  });

  it("stops a rearmed hands-free take after 8 s of silence (Rule 1: idle stop)", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const onRearmIdleStop = vi.fn();
    const onSubmitText = vi.fn();

    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
        autoSubmitSensitivity: "balanced",
        speakBackPending: false,
        getTextAndSelection: () => ({ text: boxText, selection }),
        setTextAndSelection: (next, sel) => {
          boxText = next;
          selection = sel;
        },
        onSubmitText,
        onRearmIdleStop,
      }),
    );

    await act(async () => {
      await result.current.start({ rearmed: true });
    });
    expect(result.current.state.phase).toBe("listening");
    expect(result.current.state.rearmed).toBe(true);

    // 7 s without speech -> still listening
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REARM_IDLE_STOP_MS - 1_000);
    });
    expect(result.current.state.phase).toBe("listening");

    // 8 s without speech -> stops loop cleanly
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_200);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(onRearmIdleStop).toHaveBeenCalledTimes(1);
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("idle");
  });

  it("shows visible 'Sending…' countdown on a rearmed take and lets tap cancel keeping text (Rule 3)", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const onSubmitText = vi.fn();

    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
        autoSubmitSensitivity: "balanced", // 2000 ms countdown
        speakBackPending: false,
        getTextAndSelection: () => ({ text: boxText, selection }),
        setTextAndSelection: (next, sel) => {
          boxText = next;
          selection = sel;
        },
        onSubmitText,
      }),
    );

    await act(async () => {
      await result.current.start({ rearmed: true });
    });

    const bars = new Float32Array(16);
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
    });

    // Brief pause triggers the visible "Sending…" countdown (not an immediate send!)
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);
    expect(onSubmitText).not.toHaveBeenCalled();

    // User taps "Sending…" to cancel -> stops listening, does NOT send, keeps text in box!
    await act(async () => {
      result.current.cancelAutoSendCountdown();
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(boxText).toBe("Check the deploy logs now");
    expect(result.current.state.phase).toBe("idle");
  });

  it("blocks rearm while spoken reply playback is active and caps hands-free loop at 3 rounds (Rules 1 & 2)", () => {
    // Active <audio> playback blocks rearm
    const audio = document.createElement("audio");
    Object.defineProperty(audio, "paused", { value: false, configurable: true });
    Object.defineProperty(audio, "ended", { value: false, configurable: true });
    document.body.appendChild(audio);
    try {
      expect(isAgentAudioPlaybackActive(false)).toBe(true);
      expect(
        decideHandsFreeRearm({
          enabled: true,
          sessionActive: true,
          documentHidden: false,
          playbackActive: isAgentAudioPlaybackActive(false),
          dictationIdle: true,
          recorderIdle: true,
          handsFreeRoundsCompleted: 0,
        }),
      ).toBe("block-playback");

      // Once audio finishes playing, rearm is allowed for rounds 0, 1, 2
      Object.defineProperty(audio, "ended", { value: true, configurable: true });
      expect(isAgentAudioPlaybackActive(false)).toBe(false);
      expect(
        decideHandsFreeRearm({
          enabled: true,
          sessionActive: true,
          documentHidden: false,
          playbackActive: false,
          dictationIdle: true,
          recorderIdle: true,
          handsFreeRoundsCompleted: MAX_HANDS_FREE_ROUNDS - 1,
        }),
      ).toBe("rearm");

      // Default (roundCapEnabled=false): loop continues past 3 hands-free rounds
      expect(
        decideHandsFreeRearm({
          enabled: true,
          sessionActive: true,
          documentHidden: false,
          playbackActive: false,
          dictationIdle: true,
          recorderIdle: true,
          handsFreeRoundsCompleted: MAX_HANDS_FREE_ROUNDS,
          roundCapEnabled: false,
        }),
      ).toBe("rearm");
      expect(
        decideHandsFreeRearm({
          enabled: true,
          sessionActive: true,
          documentHidden: false,
          playbackActive: false,
          dictationIdle: true,
          recorderIdle: true,
          handsFreeRoundsCompleted: MAX_HANDS_FREE_ROUNDS + 5,
        }),
      ).toBe("rearm");

      // With optional "Pause after a few hands-free turns" enabled, loop pauses at 3
      expect(
        decideHandsFreeRearm({
          enabled: true,
          sessionActive: true,
          documentHidden: false,
          playbackActive: false,
          dictationIdle: true,
          recorderIdle: true,
          handsFreeRoundsCompleted: MAX_HANDS_FREE_ROUNDS,
          roundCapEnabled: true,
        }),
      ).toBe("pause-cap");

      // Voice call orb active also blocks rearm
      expect(isAgentAudioPlaybackActive(true)).toBe(true);
    } finally {
      audio.remove();
    }
  });
});
