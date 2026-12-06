/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DictationMicButton, DictationVuPill } from "@/components/chat/DictationControls";
import { VoiceOptionsBody } from "@/components/chat/VoiceOptionsBody";
import { useLiveDictation } from "@/hooks/useLiveDictation";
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
});

describe("DictationMicButton & DictationVuPill", () => {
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
      vi.advanceTimersByTime(1_600);
      // Resolve stop flush immediately via closed event
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await Promise.resolve();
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
});
