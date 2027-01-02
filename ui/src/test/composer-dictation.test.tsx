/** @vitest-environment jsdom */

import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DictationMicButton, DictationNotice, DictationVuPill } from "@/components/chat/DictationControls";
import { VoiceOptionsBody } from "@/components/chat/VoiceOptionsBody";
import * as LiveDictationMod from "@/hooks/useLiveDictation";
const { REARM_IDLE_STOP_MS, useLiveDictation } = LiveDictationMod;
const LIVE_FLUSH_PACE_MS = LiveDictationMod.LIVE_FLUSH_PACE_MS ?? 25;
const MAX_PRE_OPEN_PCM_FRAMES = LiveDictationMod.MAX_PRE_OPEN_PCM_FRAMES ?? 156;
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
  selectMode: vi.fn(),
  rms: 0,
  startCalls: [] as Array<Record<string, unknown>>,
  onStartMic: null as ((opts: Record<string, unknown>) => void) | null,
}));

vi.mock("@/lib/dictation-mic", () => ({
  startDictationMic: vi.fn(async (opts: Record<string, unknown>) => {
    micMockState.startCalls.push(opts);
    micMockState.onStartMic?.(opts);
    return {
      sampleLevels: (bars: Float32Array) => {
        bars.fill(micMockState.rms);
        return micMockState.rms;
      },
      setInputDevice: micMockState.setInputDevice,
      selectMode: micMockState.selectMode,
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

function createFakeGateway(opts?: { startPayload?: Record<string, unknown> }) {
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
            ...(opts?.startPayload ?? {}),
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
  micMockState.onStartMic = null;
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

  it("keeps sampling levels during the sign (including across phone breakpoint) and redraws the visible canvas when the sign hides", () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const drawsByCanvas = new Map<HTMLCanvasElement, number>();
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
      return {
        save: vi.fn(),
        restore: vi.fn(),
        scale: vi.fn(),
        clearRect: vi.fn(),
        beginPath: vi.fn(),
        roundRect: vi.fn(),
        rect: vi.fn(),
        fill: vi.fn(() => {
          drawsByCanvas.set(this, (drawsByCanvas.get(this) ?? 0) + 1);
        }),
        fillStyle: "",
        globalAlpha: 1,
      } as unknown as CanvasRenderingContext2D;
    });
    const flushFrame = (now: number) => {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const cb of batch) cb(now);
    };

    try {
      const sampleLevels = vi.fn((bars: Float32Array) => {
        bars.fill(0.5);
        return 0.05;
      });
      const { rerender } = render(
        <DictationVuPill
          phase="listening"
          session={null}
          phone={false}
          continueListeningActive={false}
          autoSendCountdownActive={false}
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );

      const firstCanvas = screen.getByTestId("dictation-vu-canvas") as HTMLCanvasElement;
      flushFrame(16);
      expect(sampleLevels).toHaveBeenCalled();
      expect(drawsByCanvas.get(firstCanvas) ?? 0).toBeGreaterThan(0);

      // Sign turns on: sampleLevels keeps running.
      rerender(
        <DictationVuPill
          phase="listening"
          session={null}
          phone={false}
          continueListeningActive={false}
          autoSendCountdownActive
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      sampleLevels.mockClear();
      flushFrame(32);
      expect(sampleLevels).toHaveBeenCalled();

      // Sign goes away at the same breakpoint: the visible canvas must still be drawn on.
      rerender(
        <DictationVuPill
          phase="listening"
          session={null}
          phone={false}
          continueListeningActive={false}
          autoSendCountdownActive={false}
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      const desktopCanvasAgain = screen.getByTestId("dictation-vu-canvas") as HTMLCanvasElement;
      drawsByCanvas.set(desktopCanvasAgain, 0);
      sampleLevels.mockClear();
      flushFrame(40);
      expect(sampleLevels).toHaveBeenCalled();
      expect(drawsByCanvas.get(desktopCanvasAgain) ?? 0).toBeGreaterThan(0);

      // Sign turns on again, then crosses the phone breakpoint: sampleLevels must keep running.
      rerender(
        <DictationVuPill
          phase="listening"
          session={null}
          phone={false}
          continueListeningActive={false}
          autoSendCountdownActive
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      rerender(
        <DictationVuPill
          phase="listening"
          session={null}
          phone
          continueListeningActive={false}
          autoSendCountdownActive
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      sampleLevels.mockClear();
      flushFrame(48);
      expect(sampleLevels).toHaveBeenCalled();

      // Sign goes away (user spoke again): visible canvas must keep being drawn on.
      rerender(
        <DictationVuPill
          phase="listening"
          session={null}
          phone
          continueListeningActive={false}
          autoSendCountdownActive={false}
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      const visibleCanvas = screen.getByTestId("dictation-vu-canvas") as HTMLCanvasElement;
      drawsByCanvas.set(visibleCanvas, 0);
      sampleLevels.mockClear();
      flushFrame(64);
      expect(sampleLevels).toHaveBeenCalled();
      expect(drawsByCanvas.get(visibleCanvas) ?? 0).toBeGreaterThan(0);

      // Sign announces politely and never wraps.
      rerender(
        <DictationVuPill
          phase="listening"
          session={null}
          phone={false}
          continueListeningActive={false}
          autoSendCountdownActive
          sampleLevels={sampleLevels}
          onCancel={vi.fn()}
          onStop={vi.fn()}
        />,
      );
      expect(screen.getByTestId("dictation-sending-countdown")).toHaveClass("whitespace-nowrap");
      const status = screen.getByRole("status");
      expect(status).toHaveAttribute("aria-live", "polite");
      expect(status).toHaveTextContent("Sending…");
    } finally {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      getCtxSpy.mockRestore();
    }
  });
});

describe("useLiveDictation lifecycle, Auto send editing pause & spend safety", () => {
  it("starts dictation with the pool picked for a new chat and the project it will be filed under", async () => {
    const fake = createFakeGateway();
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        sessionKey: "agent:main:aa:not-started",
        newChatPoolId: "g1",
        newChatProjectId: "project-1",
        inputDeviceId: "",
        autoSubmitEnabled: false,
        autoSubmitSensitivity: "quick",
        speakBackPending: false,
        getTextAndSelection: () => ({ text: "", selection: { start: 0, end: 0 } }),
        setTextAndSelection: vi.fn(),
        onSubmitText: vi.fn(),
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    const started = fake.requests.find((request) => request.method === "voice.dictation.start");
    expect(started?.params).toMatchObject({
      sessionKey: "agent:main:aa:not-started",
      poolId: "g1",
      projectId: "project-1",
    });
  });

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

  it.each([
    ["patient", 4_000],
    ["balanced", 2_000],
    ["quick", 1_100],
  ] as const)(
    "first take (%s): shows 'Sending…' sign after 650 ms and sends at %i ms of silence in all",
    async (sensitivity, requiredSilenceMs) => {
      vi.useFakeTimers();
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
          autoSubmitSensitivity: sensitivity,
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
        fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
      });

      // Silence begins; first poll at 120 ms records silenceSince = 120.
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);

      // Before 650 ms of silence (t = 720, silentFor = 600): no sign yet
      await act(async () => {
        await vi.advanceTimersByTimeAsync(720);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(onSubmitText).not.toHaveBeenCalled();

      // Past 650 ms of silence (t = 840, silentFor = 720): sign appears, not sent yet
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(true);
      expect(onSubmitText).not.toHaveBeenCalled();

      // Still waiting 50 ms before the full pause duration (silenceSince=120 + requiredSilenceMs - 50)
      const beforeSendMs = 120 + requiredSilenceMs - 50 - 840;
      if (beforeSendMs > 0) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(beforeSendMs);
        });
      }
      expect(onSubmitText).not.toHaveBeenCalled();

      // Crossing requiredSilenceMs on the next 120 ms poll sends at the exact same tick as before
      await act(async () => {
        await vi.advanceTimersByTimeAsync(170);
        fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(onSubmitText).toHaveBeenCalledTimes(1);
      expect(boxText).toBe("Check the deploy logs now");
      unmount();
    },
  );

  it("first take: late words arriving 1.5 s into a Balanced pause still send 900 ms after those words (unchanged)", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const startMs = Date.now();
    let sentAtOffset: number | null = null;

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
        onSubmitText: () => {
          sentAtOffset = Date.now() - startMs;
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
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
    });

    // Silence begins (first poll at t=120 sets silenceSince=120).
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    // At t=840 (silentFor=720), sign appears.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // At t=1620 (1.5 s into silence), late transcript words arrive -> sign clears, silenceSince stays at 120.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(780);
    });
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "and check the cache" });
    });
    // On a first take, arriving eligible words must not blink the sign off while silence continues.
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // At t=2400 (780 ms after late words): sign stays continuously on, not sent yet (< 900 ms quiet transcript).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(780);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);
    expect(sentAtOffset).toBeNull();

    // At t=2520 (900 ms after late words, 2400 ms of silence): sends on the exact same poll tick as base.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(sentAtOffset).toBe(2_520);
  });

  it("first take: soft sound (0.018) during the sign clears it and holds back auto-send", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const startMs = Date.now();
    let sentAtOffset: number | null = null;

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
        onSubmitText: () => {
          sentAtOffset = Date.now() - startMs;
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
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
    });

    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Soft speech (0.018, between SILENCE 0.015 and SPEECH 0.022) clears the sign and holds back sending.
    micMockState.rms = 0.018;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_560); // t=2400, well past 2000 ms
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(sentAtOffset).toBeNull();
    expect(result.current.state.phase).toBe("listening");

    // Returning to silence at t=2400 (silenceSince=2520) sends 2040 ms later at t=4560.
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_160);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(sentAtOffset).toBe(4_560);
  });

  it("first take: changing sensitivity during the pause applies immediately (Balanced -> Patient)", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway();
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const startMs = Date.now();
    let sentAtOffset: number | null = null;

    const { result, rerender } = renderHook(
      ({ sensitivity }: { sensitivity: "balanced" | "patient" }) =>
        useLiveDictation({
          gateway: fake.gateway,
          gatewayConnected: true,
          inputDeviceId: "",
          autoSubmitEnabled: true,
          autoSubmitSensitivity: sensitivity,
          speakBackPending: false,
          getTextAndSelection: () => ({ text: boxText, selection }),
          setTextAndSelection: (next, sel) => {
            boxText = next;
            selection = sel;
          },
          onSubmitText: () => {
            sentAtOffset = Date.now() - startMs;
          },
        }),
      { initialProps: { sensitivity: "balanced" as "balanced" | "patient" } },
    );

    await act(async () => {
      await result.current.start();
    });

    const bars = new Float32Array(16);
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
    });

    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Switch to Patient (4 s) mid-pause at t=1200 -> must NOT send at Balanced's 2 s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(360);
    });
    rerender({ sensitivity: "patient" });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_880); // t=4080, silentFor=3960 < 4000
    });
    expect(sentAtOffset).toBeNull();
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // At t=4200 (silentFor=4080 >= 4000): sends at the exact same poll tick as base.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(sentAtOffset).toBe(4_200);
  });

  it("keeps rearmed takes waiting the full pause after the 650 ms sign", async () => {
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
        autoSubmitSensitivity: "balanced",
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

    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    // Sign appears at t = 840 (silentFor = 720)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // At t = 2200 (past 2000 ms total, but only 1360 ms after sign): rearmed must NOT have sent yet
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_360);
    });
    expect(onSubmitText).not.toHaveBeenCalled();

    // At t = 2840 (2000 ms after sign): sends
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(onSubmitText).toHaveBeenCalledTimes(1);
  });

  it("first take: speaking again clears the sign and sends nothing", async () => {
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
        autoSubmitSensitivity: "balanced",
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
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
    });

    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Speaking again clears the sign and cancels the pending send
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("listening");
  });

  it("first take: tapping the sign keeps the text, sends nothing, and stops listening", async () => {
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
        autoSubmitSensitivity: "balanced",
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
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
    });

    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    await act(async () => {
      result.current.cancelAutoSendCountdown();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Cancel itself must request gateway stop and tear down the mic BEFORE any server `closed` event.
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(result.current.state.phase).toBe("stopping");
    expect(micMockState.stop).toHaveBeenCalled();
    expect(fake.requests.some((r) => r.method === "voice.dictation.stop")).toBe(true);

    await act(async () => {
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(boxText).toBe("Check the deploy logs now");
    expect(result.current.state.phase).toBe("idle");
    expect(result.current.state.autoSendCountdownActive).toBe(false);
  });

  it("first take: fewer than three words shows no sign and sends nothing; Auto send off shows no sign", async () => {
    vi.useFakeTimers();

    // 1) Fewer than three words: no sign at 650 ms, no send at 2 s
    {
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
          autoSubmitSensitivity: "balanced",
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
        fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Hello there" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(840);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
        fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(onSubmitText).not.toHaveBeenCalled();
      expect(boxText).toBe("Hello there");
      unmount();
    }

    // 2) Auto send off: no sign, no send
    {
      const fake = createFakeGateway();
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, unmount } = renderHook(() =>
        useLiveDictation({
          gateway: fake.gateway,
          gatewayConnected: true,
          inputDeviceId: "",
          autoSubmitEnabled: false,
          autoSubmitSensitivity: "balanced",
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
        fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs now" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("listening");
    unmount();
  }
  });

  it("first take: sign starts at 650 ms before words arrive and stays on without a gap when words land at 1.1 s or 3.0 s", async () => {
    vi.useFakeTimers();

    for (const [wordsDelayMs, expectedSendOffsetMs] of [
      [1_100, 2_160],
      [3_000, 3_960],
    ] as const) {
      const fake = createFakeGateway();
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const startMs = Date.now();
      let sentAtOffset: number | null = null;
      const onSubmitText = vi.fn(() => {
        sentAtOffset = Date.now() - startMs;
      });

      const { result, unmount } = renderHook(() =>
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
        }),
      );

      await act(async () => {
        await result.current.start();
      });

      // Speech detected (one 120 ms poll sees rms >= 0.022), box still empty (words still in flight).
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120);
      });
      const pauseStartMs = Date.now();
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);

      // Before 650 ms (480 ms): sign must NOT be up yet.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(480);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);

      // At 840 ms (silentFor = 720 ms >= 650 ms): sign is up even though box is empty.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(360);
      });
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      // Step poll-by-poll up to wordsDelayMs (including past Balanced 2.0 s for the 3.0 s case):
      // the sign must NEVER blink off.
      let elapsed = 840;
      while (elapsed + 120 <= wordsDelayMs) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120);
        });
        elapsed += 120;
        expect(result.current.state.autoSendCountdownActive).toBe(true);
        expect(onSubmitText).not.toHaveBeenCalled();
      }
      if (elapsed < wordsDelayMs) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(wordsDelayMs - elapsed);
        });
        elapsed = wordsDelayMs;
      }

      // Words arrive in the box -> sign must stay continuously on (no blink).
      act(() => {
        fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Please check the build status right now." });
      });
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      // Step on the exact 120 ms poll grid until finishStop triggers; sign must stay on without a gap.
      const toNextPoll = 120 - (elapsed % 120);
      if (toNextPoll < 120) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(toNextPoll);
        });
        elapsed += toNextPoll;
        expect(result.current.state.autoSendCountdownActive).toBe(true);
      }
      while (result.current.state.phase === "listening" && elapsed < 6_000) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(120);
        });
        elapsed += 120;
        expect(result.current.state.autoSendCountdownActive).toBe(true);
      }
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      await act(async () => {
        fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(onSubmitText).toHaveBeenCalledTimes(1);
      expect(sentAtOffset! - (pauseStartMs - startMs)).toBe(expectedSendOffsetMs);
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      unmount();
    }
  });

  it("first take: noise without words ends the early sign by itself and sends nothing", async () => {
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
        autoSubmitSensitivity: "balanced",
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

    // Brief cough/door noise (rms >= 0.022), then steady silence with zero words ever arriving.
    const bars = new Float32Array(16);
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // After 5 s of silence with still no words, the sign ends by itself and nothing is sent.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_400);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(onSubmitText).not.toHaveBeenCalled();

    // If very late words arrive at 6 s (after the 5 s cap cleared the empty-box sign),
    // the sign must reappear AT ONCE (not 650 ms later) and stay up until auto-send (~900 ms later).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(760); // t = 6_000 ms
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    const wordsArrivedAt = Date.now();
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Please check the build status right now." });
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    let sentAt: number | null = null;
    // Wait until auto-send fires; sign stays continuously up for ~900+ ms.
    let elapsed = 0;
    while (result.current.state.phase === "listening" && elapsed < 2_000) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120);
      });
      elapsed += 120;
      expect(result.current.state.autoSendCountdownActive).toBe(true);
    }
    expect(result.current.state.phase).toBe("stopping");
    expect(result.current.state.autoSendCountdownActive).toBe(true);
    await act(async () => {
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    sentAt = Date.now() - 50;
    expect(onSubmitText).toHaveBeenCalledTimes(1);
    expect(sentAt - wordsArrivedAt).toBeGreaterThanOrEqual(900);
  });

  it("first take: too few words arriving after early sign clears it immediately and sends nothing", async () => {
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
        autoSubmitSensitivity: "balanced",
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Fewer than three words arrive -> sign clears immediately.
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Hello there" });
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);

    // Silence continues past Balanced 2 s -> stops with nothing sent, text kept.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(boxText).toBe("Hello there");
  });

  it("first take: tapping the sign before words arrive keeps late chunked words (>1.5 s) in the box without sending", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway({
      startPayload: {
        dictationId: "dict-chunked",
        mode: "chunked",
        provider: "player-one-voice",
        providerName: "Player One Voice",
        model: "whisper-large-v3-turbo",
        chunkMs: 3_500,
        maxDurationMs: 300_000,
      },
    });
    let boxText = "";
    let selection = { start: 0, end: 0 };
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
      }),
    );

    await act(async () => {
      await result.current.start();
    });

    const bars = new Float32Array(16);
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120);
    });
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);
    expect(boxText).toBe("");

    // Tap before any words have arrived.
    await act(async () => {
      result.current.cancelAutoSendCountdown();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(result.current.state.phase).toBe("stopping");
    expect(fake.requests.some((r) => r.method === "voice.dictation.stop")).toBe(true);

    // Chunked transcription takes 2.2 s (> 1.5 s live flush timeout) before emitting final + closed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    expect(result.current.state.phase).toBe("stopping");

    await act(async () => {
      fake.emitDictation({
        dictationId: "dict-chunked",
        kind: "final",
        text: "Please check the build status right now.",
      });
      fake.emitDictation({ dictationId: "dict-chunked", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(boxText).toBe("Please check the build status right now.");
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("idle");
  });

  it("first take: sign stays visible and tappable during the final stop flush wait, and a tap cancels sending", async () => {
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
        autoSubmitSensitivity: "balanced",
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
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs" });
    });
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    // Advance until auto-send enters the final stop flush wait (waiting for server `closed`).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_160);
    });
    expect(result.current.state.phase).toBe("stopping");
    expect(result.current.state.autoSendCountdownActive).toBe(true);
    expect(onSubmitText).not.toHaveBeenCalled();

    // Wait 600 ms into the flush wait, then tap the sign in the last moment.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      result.current.cancelAutoSendCountdown();
      await Promise.resolve();
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(result.current.state.phase).toBe("stopping");

    // Trailing words arrive during the flush wait before `closed`: they must land, and nothing sends.
    await act(async () => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "right now" });
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(boxText).toBe("Check the deploy logs right now");
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("idle");
    // Must not have sent a duplicate stop RPC when tapped mid-stopping.
    expect(fake.requests.filter((r) => r.method === "voice.dictation.stop")).toHaveLength(1);
  });

  it("first take: tapping during the last wait before chunk upload finishes or after closed does not re-run finishStop", async () => {
    vi.useFakeTimers();

    // Moment A: tap while mic.stop() is still flushing/uploading the last chunk.
    {
      const fake = createFakeGateway({
        startPayload: {
          dictationId: "dict-chunked-a",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
          chunkMs: 3_500,
          maxDurationMs: 300_000,
        },
      });
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      let resolveMicStop!: () => void;
      micMockState.stop.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveMicStop = resolve;
          }),
      );

      const { result, unmount } = renderHook(() =>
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
        }),
      );

      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-chunked-a", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);

      // Enter finishStop({ sendAfter: true }): mic.stop() is now pending (uploading trailing chunk).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);
      expect(fake.requests.some((r) => r.method === "voice.dictation.stop")).toBe(false);

      // Tap the sign BEFORE mic.stop() finishes uploading the trailing chunk.
      await act(async () => {
        result.current.cancelAutoSendCountdown();
        await Promise.resolve();
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      // Must NOT have called voice.dictation.stop early before the chunk upload finished!
      expect(fake.requests.some((r) => r.method === "voice.dictation.stop")).toBe(false);

      // Now mic.stop() finishes uploading the last chunk -> gateway receives stop ONCE, emits final + closed.
      await act(async () => {
        resolveMicStop();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(fake.requests.filter((r) => r.method === "voice.dictation.stop")).toHaveLength(1);

      await act(async () => {
        fake.emitDictation({ dictationId: "dict-chunked-a", kind: "final", text: "right now" });
        fake.emitDictation({ dictationId: "dict-chunked-a", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(boxText).toBe("Check the deploy logs right now");
      expect(onSubmitText).not.toHaveBeenCalled();
      expect(result.current.state.phase).toBe("idle");
      unmount();
    }

    // Moment B: tap right after `closed` arrives (while stopping teardown is still finishing).
    {
      const fake = createFakeGateway({
        startPayload: {
          dictationId: "dict-chunked-b",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
          chunkMs: 3_500,
          maxDurationMs: 300_000,
        },
      });
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();

      const { result, unmount } = renderHook(() =>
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
        }),
      );

      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-chunked-b", kind: "final", text: "Check the deploy logs now" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      // Server emits `closed`, and synchronously in the same tick before teardown microtasks settle, user taps cancel.
      await act(async () => {
        fake.emitDictation({ dictationId: "dict-chunked-b", kind: "closed", reason: "stopped" });
        result.current.cancelAutoSendCountdown();
        await vi.advanceTimersByTimeAsync(50);
      });
      // Must return to idle immediately (NOT stuck waiting 10 s for a second `closed`), and NOT send.
      expect(result.current.state.phase).toBe("idle");
      expect(onSubmitText).not.toHaveBeenCalled();
      expect(boxText).toBe("Check the deploy logs now");
      expect(fake.requests.filter((r) => r.method === "voice.dictation.stop")).toHaveLength(1);
      unmount();
    }
  });

  it("DictationVuPill: tooltip hovered before the sign does not reopen by itself after the sign clears", async () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <DictationVuPill
        phase="listening"
        phone={false}
        continueListeningActive={false}
        session={{
          dictationId: "dict-tt",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
        }}
        sampleLevels={() => 0.25}
        autoSendCountdownActive={false}
        onStop={vi.fn()}
        onCancel={vi.fn()}
        onCancelAutoSend={vi.fn()}
      />,
    );

    const status = screen.getByRole("status");
    const trigger = status.parentElement?.querySelector("[data-state]") ?? status.querySelector("[data-state]") ?? status;
    fireEvent.pointerMove(trigger, { pointerType: "mouse" });
    fireEvent.pointerEnter(trigger, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.queryByRole("tooltip")).not.toBeNull();

    // Sign appears (hides the bars); pointer leaves while hidden (no pointerleave reaches hidden trigger).
    rerender(
      <DictationVuPill
        phase="listening"
        phone={false}
        continueListeningActive={false}
        session={{
          dictationId: "dict-tt",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
        }}
        sampleLevels={() => 0.25}
        autoSendCountdownActive={true}
        onStop={vi.fn()}
        onCancel={vi.fn()}
        onCancelAutoSend={vi.fn()}
      />,
    );
    expect(screen.queryByRole("tooltip")).toBeNull();

    // Sign goes away when speech resumes: tooltip must NOT pop back open by itself.
    rerender(
      <DictationVuPill
        phase="listening"
        phone={false}
        continueListeningActive={false}
        session={{
          dictationId: "dict-tt",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
        }}
        sampleLevels={() => 0.25}
        autoSendCountdownActive={false}
        onStop={vi.fn()}
        onCancel={vi.fn()}
        onCancelAutoSend={vi.fn()}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("rearmed take: sign stays up and clears cleanly on tap during the last wait; arriving words during stopping do not blink it", async () => {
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
        autoSubmitSensitivity: "balanced",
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
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "Check the deploy logs" });
    });
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    // 650 ms silence triggers sign, then full 2000 ms pause enters `stopping`.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(840);
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(result.current.state.phase).toBe("stopping");
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Trailing words arriving during `stopping` on a rearmed take must NOT blink the sign off.
    act(() => {
      fake.emitDictation({ dictationId: "dict-1", kind: "final", text: "please" });
    });
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Tapping the sign during `stopping` on a rearmed take must clear the sign immediately and prevent send.
    await act(async () => {
      result.current.cancelAutoSendCountdown();
      await Promise.resolve();
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);

    await act(async () => {
      fake.emitDictation({ dictationId: "dict-1", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(boxText).toBe("Check the deploy logs please");
    expect(result.current.state.phase).toBe("idle");
  });

  it("voice shortcut (stop) during the last wait takes back sending without re-running finishStop or dropping the trailing chunk", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway({
      startPayload: {
        dictationId: "dict-shortcut",
        mode: "chunked",
        provider: "player-one-voice",
        providerName: "Player One Voice",
        model: "whisper-large-v3-turbo",
        chunkMs: 3_500,
        maxDurationMs: 300_000,
      },
    });
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const onSubmitText = vi.fn();
    let resolveMicStop!: () => void;
    micMockState.stop.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveMicStop = resolve;
        }),
    );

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
      }),
    );

    await act(async () => {
      await result.current.start();
    });
    const bars = new Float32Array(16);
    micMockState.rms = 0.08;
    result.current.sampleLevels(bars);
    act(() => {
      fake.emitDictation({ dictationId: "dict-shortcut", kind: "final", text: "Check the deploy logs" });
    });
    micMockState.rms = 0.001;
    result.current.sampleLevels(bars);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_160);
    });
    expect(result.current.state.phase).toBe("stopping");
    expect(result.current.state.autoSendCountdownActive).toBe(true);

    // Voice shortcut calls stop() while mic.stop() is still uploading the trailing chunk.
    await act(async () => {
      await result.current.stop();
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    expect(fake.requests.some((r) => r.method === "voice.dictation.stop")).toBe(false);

    await act(async () => {
      resolveMicStop();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fake.requests.filter((r) => r.method === "voice.dictation.stop")).toHaveLength(1);

    await act(async () => {
      fake.emitDictation({ dictationId: "dict-shortcut", kind: "final", text: "right now" });
    });
    expect(result.current.state.autoSendCountdownActive).toBe(false);
    await act(async () => {
      fake.emitDictation({ dictationId: "dict-shortcut", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(boxText).toBe("Check the deploy logs right now");
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(result.current.state.phase).toBe("idle");
  });

  it("commit 1 stopping-wait safety: editing cancels send, :acp:->:aa: while listening keeps take, chat switch while stopping cancels, Send never double-sends", async () => {
    vi.useFakeTimers();

    const makeChunkedGateway = (id: string) =>
      createFakeGateway({
        startPayload: {
          dictationId: id,
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
          chunkMs: 3_500,
          maxDurationMs: 300_000,
        },
      });

    // 1) In-place sessionKey change (:acp: -> :aa: when toggling Run-on in a new chat) while listening keeps the take!
    {
      const fake = makeChunkedGateway("dict-acp-aa");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, rerender, unmount } = renderHook(
        ({ sessionKey }: { sessionKey: string }) =>
          useLiveDictation({
            gateway: fake.gateway,
            gatewayConnected: true,
            sessionKey,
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
          }),
        { initialProps: { sessionKey: "agent:main:acp:draft-1" } },
      );
      await act(async () => {
        await result.current.start();
      });
      expect(result.current.state.phase).toBe("listening");
      rerender({ sessionKey: "agent:main:aa:draft-1" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.state.phase).toBe("listening");
      expect(fake.requests.some((r) => r.method === "voice.dictation.cancel")).toBe(false);
      unmount();
    }

    // 2) Editing during stopping cancels send and preserves edit.
    {
      const fake = makeChunkedGateway("dict-edit-c1");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, unmount } = renderHook(() =>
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
        }),
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-edit-c1", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      act(() => {
        boxText = "Check the deploy logs please";
        selection = { start: boxText.length, end: boxText.length };
        result.current.markUserEditing();
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      await act(async () => {
        fake.emitDictation({ dictationId: "dict-edit-c1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(onSubmitText).not.toHaveBeenCalled();
      expect(boxText).toBe("Check the deploy logs please");
      unmount();
    }

    // 3) Chat switch during stopping tears down cleanly without sending or leaking late words.
    {
      const fake = makeChunkedGateway("dict-switch-c1");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, rerender, unmount } = renderHook(
        ({ sessionKey }: { sessionKey: string }) =>
          useLiveDictation({
            gateway: fake.gateway,
            gatewayConnected: true,
            sessionKey,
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
          }),
        { initialProps: { sessionKey: "chat-1" } },
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-switch-c1", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      boxText = "";
      selection = { start: 0, end: 0 };
      rerender({ sessionKey: "chat-2" });
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.state.phase).toBe("idle");
      await act(async () => {
        fake.emitDictation({ dictationId: "dict-switch-c1", kind: "final", text: "late words" });
        fake.emitDictation({ dictationId: "dict-switch-c1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(boxText).toBe("");
      expect(onSubmitText).not.toHaveBeenCalled();
      unmount();
    }

    // 4) Pressing Send during stopping sends once and late words never land in next draft.
    {
      const fake = makeChunkedGateway("dict-send-c1");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, unmount } = renderHook(() =>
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
        }),
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-send-c1", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      let sentByButton = "";
      act(() => {
        sentByButton = result.current.commitAndStopForSend();
      });
      expect(sentByButton).toBe("Check the deploy logs");
      boxText = "";
      selection = { start: 0, end: 0 };
      await act(async () => {
        fake.emitDictation({ dictationId: "dict-send-c1", kind: "final", text: "trailing" });
        fake.emitDictation({ dictationId: "dict-send-c1", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(boxText).toBe("");
      expect(onSubmitText).not.toHaveBeenCalled();
      unmount();
    }

    // 5) Lost connection during the stopping wait returns to idle, keeps text, and sends nothing.
    {
      const fake = makeChunkedGateway("dict-disc-c1");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, rerender, unmount } = renderHook(
        ({ gatewayConnected }: { gatewayConnected: boolean }) =>
          useLiveDictation({
            gateway: fake.gateway,
            gatewayConnected,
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
          }),
        { initialProps: { gatewayConnected: true } },
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-disc-c1", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      rerender({ gatewayConnected: false });
      await act(async () => {
        await Promise.resolve();
      });
      expect(result.current.state.phase).toBe("idle");
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(boxText).toBe("Check the deploy logs");
      expect(onSubmitText).not.toHaveBeenCalled();
      unmount();
    }

    // 6) Pressing X (cancel) during the stopping wait removes dictated words, keeps prior text, sends nothing.
    {
      const fake = makeChunkedGateway("dict-cancel-x-c1");
      let boxText = "Existing prefix";
      let selection = { start: boxText.length, end: boxText.length };
      const onSubmitText = vi.fn();
      const { result, unmount } = renderHook(() =>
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
        }),
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-cancel-x-c1", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      await act(async () => {
        await result.current.cancel();
      });
      expect(result.current.state.phase).toBe("idle");
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(boxText).toBe("Existing prefix");

      await act(async () => {
        fake.emitDictation({ dictationId: "dict-cancel-x-c1", kind: "final", text: "late words" });
        fake.emitDictation({ dictationId: "dict-cancel-x-c1", kind: "closed", reason: "cancelled" });
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(boxText).toBe("Existing prefix");
      expect(onSubmitText).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("clicking the Stop button during the last wait while the sign is up cancels sending, keeps text and late words, then disables Stop once the sign clears", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway({
      startPayload: {
        dictationId: "dict-stop-btn",
        mode: "chunked",
        provider: "player-one-voice",
        providerName: "Player One Voice",
        model: "whisper-large-v3-turbo",
        chunkMs: 3_500,
        maxDurationMs: 300_000,
      },
    });
    let boxText = "";
    let selection = { start: 0, end: 0 };
    const onSubmitText = vi.fn();
    let latestDictation!: ReturnType<typeof useLiveDictation>;

    function StopButtonHarness() {
      const dictation = useLiveDictation({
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
      });
      latestDictation = dictation;
      if (dictation.state.phase === "idle") return null;
      return (
        <DictationVuPill
          phase={dictation.state.phase}
          phone={false}
          continueListeningActive={false}
          session={dictation.state.session}
          sampleLevels={dictation.sampleLevels}
          autoSendCountdownActive={dictation.state.autoSendCountdownActive}
          onStop={() => void dictation.stop()}
          onCancel={() => void dictation.cancel()}
          onCancelAutoSend={dictation.cancelAutoSendCountdown}
        />
      );
    }

    render(<StopButtonHarness />);
    await act(async () => {
      await latestDictation.start();
    });

    const bars = new Float32Array(16);
    micMockState.rms = 0.08;
    latestDictation.sampleLevels(bars);
    act(() => {
      fake.emitDictation({ dictationId: "dict-stop-btn", kind: "final", text: "Check the deploy logs" });
    });
    micMockState.rms = 0.001;
    latestDictation.sampleLevels(bars);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_160);
    });
    expect(latestDictation.state.phase).toBe("stopping");
    expect(latestDictation.state.autoSendCountdownActive).toBe(true);

    // While the sign is up in stopping, the shown Stop button must be enabled and clicking it must cancel sending.
    const stopBtn = screen.getByRole("button", { name: "Stop dictating" }) as HTMLButtonElement;
    expect(stopBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(stopBtn);
      await Promise.resolve();
    });
    expect(latestDictation.state.autoSendCountdownActive).toBe(false);
    expect(latestDictation.state.phase).toBe("stopping");
    // Once the sign is gone and it is still finishing, Stop is disabled as today.
    expect(stopBtn.disabled).toBe(true);
    expect(fake.requests.filter((r) => r.method === "voice.dictation.stop")).toHaveLength(1);

    await act(async () => {
      fake.emitDictation({ dictationId: "dict-stop-btn", kind: "final", text: "right now" });
      fake.emitDictation({ dictationId: "dict-stop-btn", kind: "closed", reason: "stopped" });
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(boxText).toBe("Check the deploy logs right now");
    expect(onSubmitText).not.toHaveBeenCalled();
    expect(latestDictation.state.phase).toBe("idle");
  });

  it("chunked last wait: tap, Stop button, or 1.5 s timeout on a first take drops auto-send and waits up to 10 s for a slow trailing piece unsent, while a rearmed take still sends at 1.5 s", async () => {
    vi.useFakeTimers();

    const makeChunkedGateway = (id: string) =>
      createFakeGateway({
        startPayload: {
          dictationId: id,
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
          chunkMs: 3_500,
          maxDurationMs: 300_000,
        },
      });

    // 1) Tap on the sign at 1 s into the last wait -> trailing piece at 3 s still lands in the box, nothing sent.
    {
      const fake = makeChunkedGateway("dict-ext-tap");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      const { result, unmount } = renderHook(() =>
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
        }),
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-ext-tap", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);

      // Tap at 1 s into the last wait.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      await act(async () => {
        result.current.cancelAutoSendCountdown();
        await Promise.resolve();
      });
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(result.current.state.phase).toBe("stopping");

      // Advance another 2 s (3 s total into the last wait, well past 1.5 s): still waiting for trailing piece.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(result.current.state.phase).toBe("stopping");
      await act(async () => {
        fake.emitDictation({ dictationId: "dict-ext-tap", kind: "final", text: "after three seconds" });
        fake.emitDictation({ dictationId: "dict-ext-tap", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(boxText).toBe("Check the deploy logs after three seconds");
      expect(onSubmitText).not.toHaveBeenCalled();
      expect(result.current.state.phase).toBe("idle");
      unmount();
    }

    // 2) Real click on the Stop button at 1 s into the last wait -> trailing piece at 3 s lands unsent.
    {
      const fake = makeChunkedGateway("dict-ext-stop-btn");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const onSubmitText = vi.fn();
      let latestDictation!: ReturnType<typeof useLiveDictation>;

      function StopExtendHarness() {
        const dictation = useLiveDictation({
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
        });
        latestDictation = dictation;
        if (dictation.state.phase === "idle") return null;
        return (
          <DictationVuPill
            phase={dictation.state.phase}
            phone={false}
            continueListeningActive={false}
            session={dictation.state.session}
            sampleLevels={dictation.sampleLevels}
            autoSendCountdownActive={dictation.state.autoSendCountdownActive}
            onStop={() => void dictation.stop()}
            onCancel={() => void dictation.cancel()}
            onCancelAutoSend={dictation.cancelAutoSendCountdown}
          />
        );
      }

      const { unmount } = render(<StopExtendHarness />);
      await act(async () => {
        await latestDictation.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      latestDictation.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-ext-stop-btn", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      latestDictation.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_160);
      });
      expect(latestDictation.state.phase).toBe("stopping");
      expect(latestDictation.state.autoSendCountdownActive).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      const stopBtn = screen.getByRole("button", { name: "Stop dictating" }) as HTMLButtonElement;
      expect(stopBtn.disabled).toBe(false);
      await act(async () => {
        fireEvent.click(stopBtn);
        await Promise.resolve();
      });
      expect(latestDictation.state.autoSendCountdownActive).toBe(false);
      expect(stopBtn.disabled).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(latestDictation.state.phase).toBe("stopping");
      await act(async () => {
        fake.emitDictation({ dictationId: "dict-ext-stop-btn", kind: "final", text: "via stop button" });
        fake.emitDictation({ dictationId: "dict-ext-stop-btn", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(boxText).toBe("Check the deploy logs via stop button");
      expect(onSubmitText).not.toHaveBeenCalled();
      expect(latestDictation.state.phase).toBe("idle");
      unmount();
    }

    // 3) First take with Continue listening on, no tap and no `closed` within 1.5 s: drops auto-send, clears sign, turns the Continue listening loop off, and waits up to 10 s for the slow trailing piece unsent.
    {
      const fake = makeChunkedGateway("dict-slow-first-take");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const startMs = Date.now();
      let sentAt: number | null = null;
      let continueListeningLoopActive = true;
      const onRearmIdleStop = vi.fn(() => {
        continueListeningLoopActive = false;
      });
      const { result, unmount } = renderHook(() =>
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
          onSubmitText: () => {
            sentAt = Date.now() - startMs;
          },
          onRearmIdleStop,
        }),
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-slow-first-take", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_659);
      });
      expect(sentAt).toBeNull();
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(true);
      expect(continueListeningLoopActive).toBe(true);
      expect(onRearmIdleStop).not.toHaveBeenCalled();

      // 1.5 s expires before `closed`: sign clears, auto-send is dropped, Continue listening loop is disarmed, and it stays in `stopping` waiting for the slow piece.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(sentAt).toBeNull();
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(result.current.state.phase).toBe("stopping");
      expect(continueListeningLoopActive).toBe(false);
      expect(onRearmIdleStop).toHaveBeenCalledTimes(1);

      // Trailing piece arrives at 3 s into the last wait -> lands in the box, nothing sent.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
        fake.emitDictation({ dictationId: "dict-slow-first-take", kind: "final", text: "after the timeout" });
        fake.emitDictation({ dictationId: "dict-slow-first-take", kind: "closed", reason: "stopped" });
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(boxText).toBe("Check the deploy logs after the timeout");
      expect(sentAt).toBeNull();
      expect(result.current.state.phase).toBe("idle");
      unmount();
    }

    // 4) First take, no `closed` ever comes: after 1.5 s drops auto-send, waits out the full 10 s (2160 + 10000 = 12160 ms), and ends idle with text kept unsent.
    {
      const fake = makeChunkedGateway("dict-slow-never-closed");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const startMs = Date.now();
      let sentAt: number | null = null;
      const onRearmIdleStop = vi.fn();
      const { result, unmount } = renderHook(() =>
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
          onSubmitText: () => {
            sentAt = Date.now() - startMs;
          },
          onRearmIdleStop,
        }),
      );
      await act(async () => {
        await result.current.start();
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-slow-never-closed", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      // 1 ms before the 10 s cap ends (2160 ms pause + 10000 ms CHUNKED_STOP_FLUSH_WAIT_MS - 1 = 12159 ms)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_159);
      });
      expect(result.current.state.phase).toBe("stopping");
      expect(result.current.state.autoSendCountdownActive).toBe(false);
      expect(onRearmIdleStop).toHaveBeenCalledTimes(1);
      expect(sentAt).toBeNull();

      // At exact 10 s cap (12160 ms): ends idle, nothing sent, text stays in box.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(result.current.state.phase).toBe("idle");
      expect(sentAt).toBeNull();
      expect(boxText).toBe("Check the deploy logs");
      unmount();
    }

    // 5) Rearmed take (Arc started it itself), no tap and no `closed`: still sends at exact base time (1.5 s after stop).
    {
      const fake = makeChunkedGateway("dict-no-closed-rearmed");
      let boxText = "";
      let selection = { start: 0, end: 0 };
      const startMs = Date.now();
      let sentAt: number | null = null;
      const onRearmIdleStop = vi.fn();
      const { result, unmount } = renderHook(() =>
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
          onSubmitText: () => {
            sentAt = Date.now() - startMs;
          },
          onRearmIdleStop,
        }),
      );
      await act(async () => {
        await result.current.start({ rearmed: true });
      });
      const bars = new Float32Array(16);
      micMockState.rms = 0.08;
      result.current.sampleLevels(bars);
      act(() => {
        fake.emitDictation({ dictationId: "dict-no-closed-rearmed", kind: "final", text: "Check the deploy logs" });
      });
      micMockState.rms = 0.001;
      result.current.sampleLevels(bars);
      // Rearmed Balanced: 120 ms first silence poll + 720 ms (>= 650 ms trigger on 120 ms grid) + 2000 ms Balanced countdown + 1500 ms STOP_FLUSH_WAIT_MS = 4340 ms.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_339);
      });
      expect(sentAt).toBeNull();
      expect(result.current.state.phase).toBe("stopping");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(sentAt).toBe(4_340);
      expect(result.current.state.phase).toBe("idle");
      expect(onRearmIdleStop).not.toHaveBeenCalled();
      unmount();
    }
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

function loadRealRecordedPcmFrames(): Buffer[] {
  const wavPath = path.resolve(__dirname, "../../../scripts/voice-smoke/request.wav");
  const buf = fs.readFileSync(wavPath);
  let offset = 12;
  let pcm = Buffer.alloc(0);
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    offset += 8;
    if (id === "data") {
      pcm = buf.subarray(offset, Math.min(offset + size, buf.length));
      break;
    }
    offset += size + (size % 2);
  }
  const frameBytes = 1024 * 2; // 64 ms at 16 kHz mono PCM16
  const frames: Buffer[] = [];
  for (let i = 0; i + frameBytes <= pcm.length; i += frameBytes) {
    frames.push(Buffer.from(pcm.subarray(i, i + frameBytes)));
  }
  return frames;
}

describe("useLiveDictation pre-open buffering, pacing & cancel safety with real recorded PCM (T-1212)", () => {
  it("opens mic at click time (0 ms), keeps the first word of request.wav in live mode, and paces the flush", async () => {
    vi.useFakeTimers();
    const realFrames = loadRealRecordedPcmFrames();
    expect(realFrames.length).toBeGreaterThanOrEqual(12);

    let resolveStart!: (res: unknown) => void;
    const sentAudio: Array<{ atMs: number; dictationId: string; bytes: Buffer }> = [];
    const gateway = {
      request: vi.fn((method: string, params: Record<string, unknown> = {}) => {
        if (method === "voice.dictation.start") {
          return new Promise((resolve) => {
            resolveStart = resolve;
          });
        }
        if (method === "voice.dictation.audio") {
          sentAudio.push({
            atMs: Date.now(),
            dictationId: String(params.dictationId),
            bytes: Buffer.from(String(params.audioBase64), "base64"),
          });
        }
        return Promise.resolve({ ok: true, payload: { ok: true } });
      }),
      on: vi.fn(() => () => {}),
    } as unknown as GatewayClient;

    let text = "";
    let selection = { start: 0, end: 0 };
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway,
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

    // Click mic at t=0 ms while voice.dictation.start will take 400 ms (matching mai).
    let startPromise!: Promise<boolean>;
    act(() => {
      startPromise = result.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Mic MUST open immediately on click (before voice.dictation.start resolves!).
    expect(micMockState.startCalls).toHaveLength(1);
    const onPcm16 = micMockState.startCalls[0].onPcm16 as ((b64: string) => void) | undefined;
    expect(onPcm16).toBeTypeOf("function");

    // Replay the first 7 real 64 ms frames (0..448 ms — the entire first word of request.wav) while connecting.
    for (let i = 0; i < 7; i += 1) {
      act(() => {
        onPcm16?.(realFrames[i].toString("base64"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(64);
      });
    }
    // Nothing sent over the wire while connecting.
    expect(sentAudio).toHaveLength(0);

    // Server resolves voice.dictation.start at ~448 ms.
    await act(async () => {
      resolveStart({
        ok: true,
        payload: {
          dictationId: "dict-live-1",
          mode: "live",
          provider: "elevenlabs",
          providerName: "ElevenLabs",
          model: "scribe_v2_realtime",
          language: "en",
          maxDurationMs: 300_000,
        },
      });
      await startPromise;
    });

    expect(result.current.state.phase).toBe("listening");
    expect(micMockState.selectMode).toHaveBeenCalledWith("live");

    // Flush MUST be paced: only the first buffered frame sends immediately, not all 7 in one tick.
    expect(sentAudio).toHaveLength(1);
    expect(sentAudio[0].bytes.equals(realFrames[0])).toBe(true);

    // Frame 7 arrives live while pre-open frames 1..6 are still draining -> must stay in strict FIFO order.
    act(() => {
      onPcm16?.(realFrames[7].toString("base64"));
    });

    // Advance through the paced drain (7 remaining frames × LIVE_FLUSH_PACE_MS).
    for (let step = 0; step < 8; step += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(LIVE_FLUSH_PACE_MS);
      });
    }

    expect(sentAudio).toHaveLength(8);
    // Verify exact byte-for-byte preservation of the first 512 ms (first word + onset) in chronological order.
    for (let i = 0; i < 8; i += 1) {
      expect(sentAudio[i].dictationId).toBe("dict-live-1");
      expect(sentAudio[i].bytes.equals(realFrames[i])).toBe(true);
      if (i > 0) {
        expect(sentAudio[i].atMs - sentAudio[i - 1].atMs).toBeGreaterThanOrEqual(LIVE_FLUSH_PACE_MS);
      }
    }
  });

  it("opens mic at click time (0 ms) and keeps the first word of request.wav in chunked mode", async () => {
    vi.useFakeTimers();
    const realFrames = loadRealRecordedPcmFrames();
    const firstWordBytes = Buffer.concat(realFrames.slice(0, 8)); // 0..512 ms real PCM16

    let resolveStart!: (res: unknown) => void;
    const sentChunks: Array<{ dictationId: string; mimeType?: string; bytes: Buffer }> = [];
    const gateway = {
      request: vi.fn((method: string, params: Record<string, unknown> = {}) => {
        if (method === "voice.dictation.start") {
          return new Promise((resolve) => {
            resolveStart = resolve;
          });
        }
        if (method === "voice.dictation.audio") {
          sentChunks.push({
            dictationId: String(params.dictationId),
            mimeType: typeof params.mimeType === "string" ? params.mimeType : undefined,
            bytes: Buffer.from(String(params.audioBase64), "base64"),
          });
        }
        return Promise.resolve({ ok: true, payload: { ok: true } });
      }),
      on: vi.fn(() => () => {}),
    } as unknown as GatewayClient;

    // Simulate click-time MediaRecorder buffering pre-open audio from t=0 ms and flushing on selectMode("chunked").
    let bufferedChunkForMode: Buffer | null = null;
    micMockState.selectMode.mockImplementation((mode: string) => {
      if (mode === "chunked" && bufferedChunkForMode) {
        const onChunk = micMockState.startCalls[0]?.onChunk as ((b64: string, mime: string) => void) | undefined;
        onChunk?.(bufferedChunkForMode.toString("base64"), "audio/webm");
        bufferedChunkForMode = null;
      }
    });

    let text = "";
    let selection = { start: 0, end: 0 };
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway,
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

    let startPromise!: Promise<boolean>;
    act(() => {
      startPromise = result.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Mic opened immediately at click time before voice.dictation.start resolved.
    expect(micMockState.startCalls).toHaveLength(1);
    bufferedChunkForMode = firstWordBytes;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(sentChunks).toHaveLength(0);

    await act(async () => {
      resolveStart({
        ok: true,
        payload: {
          dictationId: "dict-chunked-1",
          mode: "chunked",
          provider: "player-one-voice",
          providerName: "Player One Voice",
          model: "whisper-large-v3-turbo",
          chunkMs: 3_500,
          maxDurationMs: 300_000,
        },
      });
      await startPromise;
    });

    expect(micMockState.selectMode).toHaveBeenCalledWith("chunked", { chunkMs: 3_500 });
    expect(sentChunks).toHaveLength(1);
    expect(sentChunks[0].dictationId).toBe("dict-chunked-1");
    expect(sentChunks[0].mimeType).toBe("audio/webm");
    expect(sentChunks[0].bytes.equals(firstWordBytes)).toBe(true);
  });

  it("sends zero audio when cancelled or failed during connecting", async () => {
    vi.useFakeTimers();
    const realFrames = loadRealRecordedPcmFrames();

    let resolveStart!: (res: unknown) => void;
    let rejectStart!: (err: unknown) => void;
    let startAttempt = 0;
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const gateway = {
      request: vi.fn((method: string, params: Record<string, unknown> = {}) => {
        requests.push({ method, params });
        if (method === "voice.dictation.start") {
          startAttempt += 1;
          return new Promise((resolve, reject) => {
            resolveStart = resolve;
            rejectStart = reject;
          });
        }
        return Promise.resolve({ ok: true, payload: { ok: true } });
      }),
      on: vi.fn(() => () => {}),
    } as unknown as GatewayClient;

    let text = "";
    let selection = { start: 0, end: 0 };
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway,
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

    // 1) Cancelled start while speaking real PCM frames -> sends NOTHING, cancels late server start.
    let p1!: Promise<boolean>;
    act(() => {
      p1 = result.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const onPcm1 = micMockState.startCalls[0].onPcm16 as (b64: string) => void;
    act(() => {
      for (let i = 0; i < 6; i += 1) onPcm1(realFrames[i].toString("base64"));
    });
    await act(async () => {
      await result.current.cancel();
    });
    await act(async () => {
      resolveStart({
        ok: true,
        payload: {
          dictationId: "dict-cancelled",
          mode: "live",
          provider: "elevenlabs",
          providerName: "ElevenLabs",
          model: "scribe_v2_realtime",
          maxDurationMs: 300_000,
        },
      });
      await p1;
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(requests.filter((r) => r.method === "voice.dictation.audio")).toHaveLength(0);
    expect(requests.some((r) => r.method === "voice.dictation.cancel" && r.params.dictationId === "dict-cancelled")).toBe(true);
    expect(micMockState.stop).toHaveBeenCalledWith({ discard: true });

    // 2) Failed start while speaking real PCM frames -> clears buffer, sends NOTHING, next take stays clean.
    let p2!: Promise<boolean>;
    act(() => {
      p2 = result.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const onPcm2 = micMockState.startCalls[1].onPcm16 as (b64: string) => void;
    act(() => {
      for (let i = 0; i < 5; i += 1) onPcm2(realFrames[i].toString("base64"));
    });
    await act(async () => {
      rejectStart(new Error("transcriber unavailable"));
      await p2;
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(startAttempt).toBe(2);
    expect(requests.filter((r) => r.method === "voice.dictation.audio")).toHaveLength(0);
    expect(result.current.state.phase).toBe("idle");
  });

  it("caps the pre-open PCM buffer and drops oldest frames beyond the cap, never the newest", async () => {
    vi.useFakeTimers();
    const realFrames = loadRealRecordedPcmFrames();
    const totalFrames = MAX_PRE_OPEN_PCM_FRAMES + 15;
    // Stamp each real PCM frame's first 2 bytes with its sequence number so we verify exact oldest-drop ordering.
    const stampedFrames = Array.from({ length: totalFrames }, (_, idx) => {
      const copy = Buffer.from(realFrames[idx % realFrames.length]);
      copy.writeUInt16LE(idx, 0);
      return copy;
    });

    let resolveStart!: (res: unknown) => void;
    const sentSeqs: number[] = [];
    const gateway = {
      request: vi.fn((method: string, params: Record<string, unknown> = {}) => {
        if (method === "voice.dictation.start") {
          return new Promise((resolve) => {
            resolveStart = resolve;
          });
        }
        if (method === "voice.dictation.audio") {
          const buf = Buffer.from(String(params.audioBase64), "base64");
          sentSeqs.push(buf.readUInt16LE(0));
        }
        return Promise.resolve({ ok: true, payload: { ok: true } });
      }),
      on: vi.fn(() => () => {}),
    } as unknown as GatewayClient;

    let text = "";
    let selection = { start: 0, end: 0 };
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway,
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

    let startPromise!: Promise<boolean>;
    act(() => {
      startPromise = result.current.start();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const onPcm = micMockState.startCalls[0].onPcm16 as (b64: string) => void;
    act(() => {
      for (const frame of stampedFrames) {
        onPcm(frame.toString("base64"));
      }
    });

    await act(async () => {
      resolveStart({
        ok: true,
        payload: {
          dictationId: "dict-bounded",
          mode: "live",
          provider: "elevenlabs",
          providerName: "ElevenLabs",
          model: "scribe_v2_realtime",
          maxDurationMs: 300_000,
        },
      });
      await startPromise;
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(MAX_PRE_OPEN_PCM_FRAMES * LIVE_FLUSH_PACE_MS + 200);
    });

    expect(sentSeqs).toHaveLength(MAX_PRE_OPEN_PCM_FRAMES);
    expect(sentSeqs[0]).toBe(15);
    expect(sentSeqs[sentSeqs.length - 1]).toBe(totalFrames - 1);
  });

  it("chunked draft edit detaches, sends resetBuffer, and lands new words at end of old draft (including whole/end deletes)", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway({
      startPayload: {
        dictationId: "dict-chunk-edit",
        mode: "chunked",
        provider: "player-one-voice",
        providerName: "Player One Voice",
        model: "whisper-large-v3-turbo",
        chunkMs: 3_500,
      },
    });
    let text = "";
    let selection = { start: 0, end: 0 };
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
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

    // 1) Typo fix inside draft ("stroe" -> "store"), markUserEditing fires before DOM update (onKeyDown pattern):
    // new words must land at the end of the old draft and keep the caret after "store".
    act(() => {
      fake.emitDictation({
        dictationId: "dict-chunk-edit",
        kind: "interim",
        text: "I went to the stroe yesterday and bought",
      });
    });
    expect(text).toBe("I went to the stroe yesterday and bought");
    expect(result.current.state.interimRange).toEqual({ start: 0, end: 40 });

    act(() => {
      result.current.markUserEditing();
      text = "I went to the store yesterday and bought";
      selection = { start: 19, end: 19 };
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(result.current.state.interimRange).toBeNull();
    expect(result.current.state.autoSendPausedWhileEditing).toBe(true);
    const resetCalls1 = fake.requests.filter(
      (r) => r.method === "voice.dictation.audio" && r.params.resetBuffer === true,
    );
    expect(resetCalls1).toHaveLength(1);
    expect(resetCalls1[0].params).toEqual({
      dictationId: "dict-chunk-edit",
      audioBase64: "",
      resetBuffer: true,
    });

    act(() => {
      fake.emitDictation({
        dictationId: "dict-chunk-edit",
        kind: "interim",
        text: "three apples.",
      });
    });
    expect(text).toBe("I went to the store yesterday and bought three apples.");
    expect(selection).toEqual({ start: 19, end: 19 });

    // 2) Edit strictly before active draft must NOT send resetBuffer.
    act(() => {
      text = "Note: I went to the store yesterday and bought three apples.";
      selection = { start: 6, end: 6 };
      result.current.markUserEditing();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(
      fake.requests.filter((r) => r.method === "voice.dictation.audio" && r.params.resetBuffer === true),
    ).toHaveLength(1);

    // 3) Deleting the whole active draft: next words append right where it was.
    act(() => {
      text = "Note: I went to the store yesterday and bought";
      selection = { start: text.length, end: text.length };
      result.current.markUserEditing();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(
      fake.requests.filter((r) => r.method === "voice.dictation.audio" && r.params.resetBuffer === true),
    ).toHaveLength(2);
    act(() => {
      fake.emitDictation({
        dictationId: "dict-chunk-edit",
        kind: "interim",
        text: "four pears.",
      });
    });
    expect(text).toBe("Note: I went to the store yesterday and bought four pears.");

    // 4) Deleting across the end of the draft into trailing text: next words land at the edit point, keeping trailing text.
    await act(async () => {
      await result.current.cancel();
    });
    text = "Start middle tail end";
    selection = { start: 5, end: 5 };
    fake.requests.length = 0;

    await act(async () => {
      await result.current.start();
    });
    act(() => {
      fake.emitDictation({ dictationId: "dict-chunk-edit", kind: "interim", text: "draft" });
    });
    expect(text).toBe("Start draft middle tail end");
    // Delete "ft middle" (across end of "draft" into " middle") -> "Start dra tail end", caret at 9.
    act(() => {
      text = "Start dra tail end";
      selection = { start: 9, end: 9 };
      result.current.markUserEditing();
    });
    act(() => {
      fake.emitDictation({ dictationId: "dict-chunk-edit", kind: "interim", text: "now" });
    });
    expect(text).toBe("Start dra now tail end");
    expect(
      fake.requests.filter((r) => r.method === "voice.dictation.audio" && r.params.resetBuffer === true),
    ).toHaveLength(1);

    // 5) Edit inside draft without markUserEditing before next chunk: onChunk attaches resetBuffer: true.
    act(() => {
      text = "Start dra later tail end";
      selection = { start: 15, end: 15 };
      const onChunk = micMockState.startCalls[micMockState.startCalls.length - 1].onChunk as (
        b64: string,
        mime: string,
      ) => void;
      onChunk("AQID", "audio/webm");
    });
    const chunkReset = fake.requests.filter(
      (r) => r.method === "voice.dictation.audio" && r.params.resetBuffer === true && r.params.audioBase64 === "AQID",
    );
    expect(chunkReset).toHaveLength(1);
    expect(result.current.state.interimRange).toBeNull();
  });

  it("does not push Auto send back when a repeated interim or final carries the same text", async () => {
    vi.useFakeTimers();
    const fake = createFakeGateway({
      startPayload: {
        dictationId: "dict-repeat-autosend",
        mode: "chunked",
        provider: "player-one-voice",
        providerName: "Player One Voice",
        model: "whisper-large-v3-turbo",
        chunkMs: 3_500,
      },
    });
    let text = "";
    let selection = { start: 0, end: 0 };
    const onSubmitText = vi.fn();
    const { result } = renderHook(() =>
      useLiveDictation({
        gateway: fake.gateway,
        gatewayConnected: true,
        inputDeviceId: "",
        autoSubmitEnabled: true,
        autoSubmitSensitivity: "quick",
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

    // Speak and receive initial draft.
    micMockState.rms = 0.12;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    act(() => {
      fake.emitDictation({
        dictationId: "dict-repeat-autosend",
        kind: "interim",
        text: "Check the deploy logs now",
      });
    });
    expect(text).toBe("Check the deploy logs now");

    // Go silent for 900 ms (quick threshold is 1100 ms), then receive identical interim & final text.
    micMockState.rms = 0;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    act(() => {
      fake.emitDictation({
        dictationId: "dict-repeat-autosend",
        kind: "interim",
        text: "Check the deploy logs now",
      });
      fake.emitDictation({
        dictationId: "dict-repeat-autosend",
        kind: "final",
        text: "Check the deploy logs now",
      });
    });

    // Advancing 350 ms (1250 ms silent total, only 350 ms since the repeat) must already trigger Auto send.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(result.current.state.phase).toBe("stopping");
    expect(fake.requests.some((r) => r.method === "voice.dictation.stop")).toBe(true);
  });
});
