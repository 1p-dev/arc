import { Blob as NativeBlob } from "node:buffer";
import "fake-indexeddb/auto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  type AudioRecorderDurableIdentity,
  type AudioRecordingResult,
  useAudioRecorder,
} from "@/hooks/useAudioRecorder";
import {
  CHAT_QUEUE_ITEM_RETENTION_MS,
  chatQueueStorageKey,
} from "@/lib/chat-queue-storage";
import { createVoiceMediaStore } from "@/lib/voice-media-store";
import * as voiceMediaStoreModule from "@/lib/voice-media-store";

const jsdomBlob = globalThis.Blob;
const originalMediaDevices = navigator.mediaDevices;
const originalUrl = globalThis.URL;

beforeAll(() => {
  Object.defineProperty(globalThis, "Blob", {
    configurable: true,
    writable: true,
    value: NativeBlob,
  });
});

afterAll(() => {
  Object.defineProperty(globalThis, "Blob", {
    configurable: true,
    writable: true,
    value: jsdomBlob,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: originalMediaDevices,
  });
});

function identity(label: string): AudioRecorderDurableIdentity {
  return {
    ownerId: `agent:${label}:${crypto.randomUUID()}`,
    sessionKey: `agent:${label}:chat:${crypto.randomUUID()}`,
  };
}

class FakeMediaRecorder extends EventTarget {
  static latest: FakeMediaRecorder | undefined;
  static deferData = false;
  static deferPause = false;
  static dropData = false;
  static failRequestData = false;
  static nextData = "voice";

  static isTypeSupported() {
    return true;
  }

  state: MediaRecorder["state"] = "inactive";
  onstart: ((event: Event) => void) | null = null;
  onstop: ((event: Event) => void) | null = null;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  private pendingData: (() => void) | null = null;
  private pendingPause: (() => void) | null = null;

  constructor() {
    super();
    FakeMediaRecorder.latest = this;
  }

  start() {
    this.state = "recording";
    this.onstart?.(new Event("start"));
  }

  pause() {
    this.state = "paused";
    const emit = () => this.dispatchEvent(new Event("pause"));
    if (FakeMediaRecorder.deferPause) this.pendingPause = emit;
    else emit();
  }

  resume() {
    this.state = "recording";
  }

  requestData() {
    if (FakeMediaRecorder.failRequestData) throw new Error("requestData failed");
    if (FakeMediaRecorder.dropData) return;
    const emit = () => this.emitData(FakeMediaRecorder.nextData);
    if (FakeMediaRecorder.deferData) this.pendingData = emit;
    else emit();
  }

  emitData(value: string) {
      const event = new Event("dataavailable") as BlobEvent;
      Object.defineProperty(event, "data", {
        configurable: true,
        value: new Blob([value], { type: "audio/webm" }),
      });
      this.ondataavailable?.(event);
      this.dispatchEvent(event);
  }

  releaseData() {
    const pending = this.pendingData;
    this.pendingData = null;
    pending?.();
  }

  releasePause() {
    const pending = this.pendingPause;
    this.pendingPause = null;
    pending?.();
  }

  stop() {
    this.state = "inactive";
    this.onstop?.(new Event("stop"));
  }
}

function installMediaHarness(getUserMedia?: (stream: MediaStream) => Promise<MediaStream>) {
  const stopTrack = vi.fn();
  const track = { stop: stopTrack, onended: null };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  const media = getUserMedia
    ? vi.fn(() => getUserMedia(stream))
    : vi.fn(async () => stream);
  const analyser = {
    fftSize: 0,
    frequencyBinCount: 64,
    getByteTimeDomainData: (data: Uint8Array) => data.fill(128),
  } as unknown as AnalyserNode;
  class FakeAudioContext {
    state: AudioContextState = "running";

    createMediaStreamSource() {
      return { connect: vi.fn(), disconnect: vi.fn() };
    }

    // Capture always runs through a destination node so a mid-recording device
    // switch can replace the source without restarting the recorder.
    createMediaStreamDestination() {
      return { stream: { getTracks: () => [] }, channelCount: 2, channelCountMode: "max" };
    }

    createAnalyser() {
      return analyser;
    }

    close() {
      return Promise.resolve();
    }
  }

  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: media },
  });
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("URL", {
    ...originalUrl,
    createObjectURL: vi.fn(() => "blob:recovered-recording"),
    revokeObjectURL: vi.fn(),
  });
  FakeMediaRecorder.latest = undefined;
  FakeMediaRecorder.deferData = false;
  FakeMediaRecorder.deferPause = false;
  FakeMediaRecorder.dropData = false;
  FakeMediaRecorder.failRequestData = false;
  FakeMediaRecorder.nextData = "voice";
  return { stopTrack, stream };
}

async function waitForRecoveryCheck(result: { current: ReturnType<typeof useAudioRecorder> }) {
  await waitFor(() => expect(result.current[0].durability).not.toBe("saving"));
}

describe("useAudioRecorder durable media", () => {
  it("creates the durable job before requesting microphone capture", async () => {
    const durableIdentity = identity("create-first");
    let existedBeforeCapture = false;
    installMediaHarness(async (stream) => {
      const inspector = createVoiceMediaStore();
      existedBeforeCapture = (await inspector.listByOwner(durableIdentity.ownerId))
        .some((job) => job.sessionKey === durableIdentity.sessionKey);
      inspector.close();
      return stream;
    });
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);

    await act(async () => {
      await result.current[1].start();
    });

    expect(existedBeforeCapture).toBe(true);
    expect(result.current[0]).toMatchObject({
      phase: "recording",
      durability: "saved",
    });
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("keeps periodic background saves out of the visible checkpoint state", async () => {
    const durableIdentity = identity("periodic-save");
    installMediaHarness();
    const createStore = voiceMediaStoreModule.createVoiceMediaStore;
    let releaseAppend!: () => void;
    let reportAppendStarted!: () => void;
    const appendGate = new Promise<void>((resolve) => { releaseAppend = resolve; });
    const appendStarted = new Promise<void>((resolve) => { reportAppendStarted = resolve; });
    const createStoreSpy = vi.spyOn(voiceMediaStoreModule, "createVoiceMediaStore")
      .mockImplementation((options) => {
        const store = createStore(options);
        const appendChunk = store.appendChunk.bind(store);
        return {
          ...store,
          appendChunk: async (...args) => {
            reportAppendStarted();
            await appendGate;
            return await appendChunk(...args);
          },
        };
      });
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    createStoreSpy.mockRestore();
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });

    act(() => {
      FakeMediaRecorder.latest?.emitData("periodic");
    });

    await appendStarted;
    const stateWhileWriting = result.current[0];
    await act(async () => {
      releaseAppend();
    });
    const jobId = result.current[0].jobId!;
    const inspector = createVoiceMediaStore();
    await waitFor(async () => {
      expect(await inspector.getJob(jobId)).toMatchObject({ chunkCount: 1 });
    });
    inspector.close();
    expect(stateWhileWriting).toMatchObject({
      phase: "recording",
      durability: "saved",
    });
    expect(result.current[0].durability).toBe("saved");
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("keeps Pause pending until the latest audio and duration are saved", async () => {
    const durableIdentity = identity("pause");
    installMediaHarness();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    now = 1_500;
    FakeMediaRecorder.deferData = true;

    let pauseSettled = false;
    let pausePromise: Promise<void> | undefined;
    act(() => {
      pausePromise = result.current[1].pause();
      void pausePromise.then(() => { pauseSettled = true; });
    });
    expect(result.current[0]).toMatchObject({ phase: "paused", durability: "saving" });
    await Promise.resolve();
    expect(pauseSettled).toBe(false);

    await act(async () => {
      FakeMediaRecorder.latest?.releaseData();
      await pausePromise;
    });
    expect(result.current[0].durability).toBe("saved");
    const inspector = createVoiceMediaStore();
    expect(await inspector.getJob(result.current[0].jobId!)).toMatchObject({
      status: "paused",
      durationMs: 1_500,
      chunkCount: 1,
    });
    inspector.close();
    FakeMediaRecorder.deferData = false;
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("does not mistake an already queued timeslice for the Pause flush", async () => {
    const durableIdentity = identity("pause-timeslice-race");
    installMediaHarness();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    now = 1_500;
    FakeMediaRecorder.deferPause = true;
    FakeMediaRecorder.deferData = true;

    let pauseSettled = false;
    let pausePromise: Promise<void> | undefined;
    act(() => {
      pausePromise = result.current[1].pause();
      void pausePromise.then(() => { pauseSettled = true; });
    });
    act(() => {
      FakeMediaRecorder.latest?.emitData("periodic");
    });
    await Promise.resolve();
    expect(pauseSettled).toBe(false);

    act(() => {
      FakeMediaRecorder.latest?.releasePause();
    });
    await Promise.resolve();
    expect(pauseSettled).toBe(false);

    await act(async () => {
      FakeMediaRecorder.latest?.releaseData();
      await pausePromise;
    });
    const inspector = createVoiceMediaStore();
    expect(await inspector.getJob(result.current[0].jobId!)).toMatchObject({
      status: "paused",
      chunkCount: 2,
    });
    inspector.close();
    FakeMediaRecorder.deferPause = false;
    FakeMediaRecorder.deferData = false;
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("reports an error instead of claiming Saved when the Pause flush never arrives", async () => {
    const durableIdentity = identity("pause-timeout");
    installMediaHarness();
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    FakeMediaRecorder.dropData = true;
    vi.useFakeTimers();

    let pausePromise: Promise<void> | undefined;
    act(() => {
      pausePromise = result.current[1].pause();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_001);
      await pausePromise;
    });

    expect(result.current[0]).toMatchObject({
      phase: "paused",
      durability: "error",
      durabilityError: "This browser could not save the latest part of the recording safely.",
    });
    vi.useRealTimers();
    FakeMediaRecorder.dropData = false;
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("reports a pause checkpoint failure without rejecting the UI event", async () => {
    const durableIdentity = identity("pause-error");
    installMediaHarness();
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    FakeMediaRecorder.failRequestData = true;

    await act(async () => {
      await expect(result.current[1].pause()).resolves.toBeUndefined();
    });

    expect(result.current[0]).toMatchObject({
      phase: "paused",
      durability: "error",
      durabilityError: "This browser could not save the latest part of the recording safely.",
    });
    FakeMediaRecorder.failRequestData = false;
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("returns a Blob and durable job identity only after Stop finalises it", async () => {
    const durableIdentity = identity("stop");
    installMediaHarness();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    now = 1_600;

    let recording: AudioRecordingResult | null = null;
    await act(async () => {
      recording = await result.current[1].stop();
    });

    expect(recording).toMatchObject({
      jobId: result.current[0].jobId,
      durationMs: 1_600,
    });
    expect(await recording!.blob.text()).toBe("voice");
    const inspector = createVoiceMediaStore();
    expect(await inspector.getJob(recording!.jobId!)).toMatchObject({
      status: "ready",
      durationMs: 1_600,
      chunkCount: 1,
    });
    inspector.close();
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("deletes the durable job when Cancel is confirmed", async () => {
    const durableIdentity = identity("cancel");
    installMediaHarness();
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    const jobId = result.current[0].jobId!;

    await act(async () => {
      await result.current[1].cancel();
    });

    const inspector = createVoiceMediaStore();
    expect(await inspector.getJob(jobId)).toBeNull();
    inspector.close();
  });

  it("recovers the latest saved recording after the hook remounts", async () => {
    const durableIdentity = identity("recover");
    installMediaHarness();
    const seed = createVoiceMediaStore();
    const job = await seed.createJob({
      ownerId: durableIdentity.ownerId,
      sessionKey: durableIdentity.sessionKey,
      mimeType: "audio/webm",
    });
    await seed.appendChunk(job.id, { sequence: 0, blob: new Blob(["remember me"]) });
    await seed.checkpointJob(job.id, { status: "ready", durationMs: 3_400 });
    const wrongSession = await seed.createJob({
      ownerId: durableIdentity.ownerId,
      sessionKey: `${durableIdentity.sessionKey}:other`,
      mimeType: "audio/webm",
    });
    await seed.appendChunk(wrongSession.id, { sequence: 0, blob: new Blob(["wrong chat"]) });
    await seed.checkpointJob(wrongSession.id, { status: "paused", durationMs: 9_000 });
    const completed = await seed.createJob({
      ownerId: durableIdentity.ownerId,
      sessionKey: durableIdentity.sessionKey,
      mimeType: "audio/webm",
    });
    await seed.appendChunk(completed.id, { sequence: 0, blob: new Blob(["already sent"]) });
    await seed.checkpointJob(completed.id, {
      status: "uploaded",
      durationMs: 8_000,
      workspaceRef: {
        workspaceId: "workspace-complete",
        path: "attachments/already-sent.webm",
        fileName: "already-sent.webm",
        mimeType: "audio/webm",
        size: 12,
        origin: "voice-recorder",
      },
    });
    seed.close();

    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitFor(() => expect(result.current[0].phase).toBe("recovered"));

    expect(result.current[0]).toMatchObject({
      durability: "saved",
      elapsed: 3,
      jobId: job.id,
      playbackUrl: "blob:recovered-recording",
    });
    let recording: AudioRecordingResult | null = null;
    await act(async () => {
      recording = await result.current[1].stop();
    });
    expect(recording?.jobId).toBe(job.id);
    expect(await recording?.blob.text()).toBe("remember me");
    await act(async () => {
      await result.current[1].cancel();
    });
    const cleanup = createVoiceMediaStore();
    await cleanup.deleteJob(wrongSession.id);
    await cleanup.deleteJob(completed.id);
    cleanup.close();
  });

  it("does not recover a ready recording already claimed by the durable chat queue", async () => {
    const durableIdentity = identity("queued");
    installMediaHarness();
    const seed = createVoiceMediaStore();
    const job = await seed.createJob({
      ownerId: durableIdentity.ownerId,
      sessionKey: durableIdentity.sessionKey,
      mimeType: "audio/webm",
    });
    await seed.appendChunk(job.id, { sequence: 0, blob: new Blob(["queued voice"]) });
    await seed.checkpointJob(job.id, { status: "ready", durationMs: 2_200 });
    seed.close();
    const queueKey = chatQueueStorageKey(durableIdentity.sessionKey);
    localStorage.setItem(queueKey, JSON.stringify({
      version: 1,
      paused: false,
      pending: [{
        kind: "message",
        id: "queued-message",
        createdAt: Date.now(),
        sessionKey: durableIdentity.sessionKey,
        text: "",
        attachments: [{ localVoiceJobId: job.id }],
      }],
    }));

    const { result, unmount } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);

    expect(result.current[0]).toMatchObject({ phase: "idle", durability: "none" });
    expect(result.current[0].playbackUrl).toBeUndefined();
    unmount();
    localStorage.removeItem(queueKey);
    const cleanup = createVoiceMediaStore();
    await cleanup.deleteJob(job.id);
    cleanup.close();
  });

  it("recovers recordings hidden behind invalid or expired queue claims", async () => {
    const cases = [
      {
        label: "wrong-version",
        buildQueue: (sessionKey: string, jobId: string) => ({
          version: 999,
          paused: false,
          pending: [{
            kind: "message",
            id: "invalid-version-row",
            createdAt: Date.now(),
            sessionKey,
            text: "",
            attachments: [{ localVoiceJobId: jobId }],
          }],
        }),
      },
      {
        label: "expired",
        buildQueue: (sessionKey: string, jobId: string) => ({
          version: 1,
          paused: false,
          pending: [{
            kind: "message",
            id: "expired-row",
            createdAt: Date.now() - CHAT_QUEUE_ITEM_RETENTION_MS,
            sessionKey,
            text: "",
            attachments: [{ localVoiceJobId: jobId }],
          }],
        }),
      },
      {
        label: "wrong-session",
        buildQueue: (_sessionKey: string, jobId: string) => ({
          version: 1,
          paused: false,
          pending: [{
            kind: "message",
            id: "wrong-session-row",
            createdAt: Date.now(),
            sessionKey: "agent:another:chat",
            text: "",
            attachments: [{ localVoiceJobId: jobId }],
          }],
        }),
      },
    ];

    for (const testCase of cases) {
      const durableIdentity = identity(`invalid-claim-${testCase.label}`);
      installMediaHarness();
      const seed = createVoiceMediaStore();
      const job = await seed.createJob({
        ownerId: durableIdentity.ownerId,
        sessionKey: durableIdentity.sessionKey,
        mimeType: "audio/webm",
      });
      await seed.finaliseJob(job.id, { sequence: 0, blob: new Blob([testCase.label]) });
      seed.close();
      const queueKey = chatQueueStorageKey(durableIdentity.sessionKey);
      localStorage.setItem(
        queueKey,
        JSON.stringify(testCase.buildQueue(durableIdentity.sessionKey, job.id)),
      );

      const { result, unmount } = renderHook(() => useAudioRecorder(durableIdentity));
      await waitFor(() => expect(result.current[0].phase).toBe("recovered"));
      expect(result.current[0].jobId).toBe(job.id);
      await act(async () => {
        await result.current[1].cancel();
      });
      unmount();
      localStorage.removeItem(queueKey);
    }
  });

  it("flushes and checkpoints an active recording as recovered on unmount", async () => {
    const durableIdentity = identity("unmount");
    installMediaHarness();
    const closeDatabase = vi.spyOn(IDBDatabase.prototype, "close");
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { result, unmount } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    now = 2_500;
    const jobId = result.current[0].jobId!;

    unmount();

    const inspector = createVoiceMediaStore();
    await waitFor(async () => {
      expect(await inspector.getJob(jobId)).toMatchObject({
        status: "recovered",
        durationMs: 2_500,
        chunkCount: 1,
      });
    });
    await waitFor(() => expect(closeDatabase).toHaveBeenCalled());
    await inspector.deleteJob(jobId);
    inspector.close();
  });

  it("restores a stopped durable result when a later hand-off fails", async () => {
    const durableIdentity = identity("restore");
    installMediaHarness();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { result } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitForRecoveryCheck(result);
    await act(async () => {
      await result.current[1].start();
    });
    now = 1_700;
    let recording: AudioRecordingResult | null = null;
    await act(async () => {
      recording = await result.current[1].stop();
    });
    expect(recording).not.toBeNull();

    act(() => {
      result.current[1].setSending();
      result.current[1].restore(recording!);
    });

    expect(result.current[0]).toMatchObject({
      phase: "recovered",
      durability: "saved",
      jobId: recording!.jobId,
      playbackUrl: "blob:recovered-recording",
    });
    await act(async () => {
      await result.current[1].cancel();
    });
  });

  it("keeps a recovered recording available when durable deletion fails", async () => {
    const durableIdentity = identity("delete-failure");
    installMediaHarness();
    const seed = createVoiceMediaStore();
    await seed.open();
    const job = await seed.createJob({
      ownerId: durableIdentity.ownerId,
      sessionKey: durableIdentity.sessionKey,
      mimeType: "audio/webm",
    });
    await seed.finaliseJob(job.id, { sequence: 0, blob: new Blob(["saved voice"]) });
    await seed.checkpointJob(job.id, { status: "recovered", durationMs: 2_100 });
    seed.close();

    const { result, unmount } = renderHook(() => useAudioRecorder(durableIdentity));
    await waitFor(() => expect(result.current[0].phase).toBe("recovered"));
    const deleteSpy = vi.spyOn(IDBObjectStore.prototype, "delete")
      .mockImplementationOnce(() => {
        throw new Error("IndexedDB delete failed");
      });
    let failure: unknown;
    await act(async () => {
      try {
        await result.current[1].cancel();
      } catch (error) {
        failure = error;
      }
    });

    expect(failure).toEqual(expect.objectContaining({
      code: "unavailable",
      message: expect.stringContaining("couldn’t delete"),
    }));
    expect(result.current[0]).toMatchObject({
      phase: "recovered",
      durability: "error",
      durabilityError: expect.stringContaining("couldn’t delete"),
      jobId: job.id,
      playbackUrl: "blob:recovered-recording",
    });
    deleteSpy.mockRestore();
    unmount();
    const cleanup = createVoiceMediaStore();
    await cleanup.deleteJob(job.id);
    cleanup.close();
  });
});
