import { describe, expect, it, vi } from "vitest";
import { APP_PORT_KINDS, isValidEntryId, parseEntryIdParam } from "./app-frame-protocol";
import { relayAppPort, type PortLike } from "./app-relay";
import {
  APP_VOICE_MIN_GAP_MS,
  createAppVoiceCaptureGate,
  readVoiceCaptureRequest,
  resolveProjectWorkspaceId,
} from "./app-voice-capture";

describe("host-delegated voice capture protocol & security gate", () => {
  it("parses valid voiceCapture requests and rejects unknown keys such as frame-supplied workspaceId", () => {
    expect(readVoiceCaptureRequest({ t: APP_PORT_KINDS.voiceCapture, id: "vc_1" })).toEqual({
      ask: { id: "vc_1", mode: "record" },
    });
    expect(readVoiceCaptureRequest({ t: APP_PORT_KINDS.voiceCapture, id: 7, mode: "dictate" })).toEqual({
      ask: { id: 7, mode: "dictate" },
    });

    // Reject frame-supplied workspaceId or agentId so uploads & dictation stay held to host context.
    expect(
      readVoiceCaptureRequest({
        t: APP_PORT_KINDS.voiceCapture,
        id: "vc_2",
        workspaceId: "ws-other-project",
      }),
    ).toMatchObject({ refuse: { id: "vc_2" } });
    expect(
      readVoiceCaptureRequest({
        t: APP_PORT_KINDS.voiceCapture,
        id: "vc_2b",
        agentId: "planner",
      }),
    ).toMatchObject({ refuse: { id: "vc_2b" } });

    // Reject invalid modes or missing id.
    expect(readVoiceCaptureRequest({ t: APP_PORT_KINDS.voiceCapture, id: "vc_3", mode: "stream" })).toMatchObject({
      refuse: { id: "vc_3" },
    });
    expect(readVoiceCaptureRequest({ t: APP_PORT_KINDS.voiceCapture })).toMatchObject({
      refuse: { message: expect.any(String) },
    });
  });

  it("requires user activation and frame focus, enforces single in-flight capture, and applies cooldown", async () => {
    let focused = false;
    let active = false;
    let clock = 10_000;
    let finishCapture: ((val: { kind: "text"; text: string } | null) => void) | null = null;

    const gate = createAppVoiceCaptureGate({
      inFrame: () => focused,
      active: () => active,
      now: () => clock,
      capture: () =>
        new Promise((resolve) => {
          finishCapture = resolve;
        }),
    });

    // Refused without user activation or frame focus.
    await expect(gate({ id: "1", mode: "record" })).resolves.toMatchObject({
      ok: false,
      error: { code: "not_active" },
    });

    active = true;
    await expect(gate({ id: "2", mode: "record" })).resolves.toMatchObject({
      ok: false,
      error: { code: "not_active" },
    });

    // Allowed when both active and focused; concurrent second ask (same OR another app view gate) is refused immediately.
    focused = true;
    const otherGate = createAppVoiceCaptureGate({
      inFrame: () => true,
      active: () => true,
      now: () => clock,
      capture: async () => null,
    });
    const first = gate({ id: "3", mode: "dictate" });
    await expect(gate({ id: "4", mode: "record" })).resolves.toMatchObject({
      ok: false,
      error: { code: "already_capturing" },
    });
    await expect(otherGate({ id: "4b", mode: "record" })).resolves.toMatchObject({
      ok: false,
      error: { code: "already_capturing" },
    });

    finishCapture?.({ kind: "text", text: "Ship the release" });
    await expect(first).resolves.toEqual({ ok: true, result: { kind: "text", text: "Ship the release" } });

    // Immediate retry within cooldown is refused; succeeds after cooldown.
    await expect(gate({ id: "5", mode: "record" })).resolves.toMatchObject({
      ok: false,
      error: { code: "too_soon" },
    });
    clock += APP_VOICE_MIN_GAP_MS + 10;
    const next = gate({ id: "6", mode: "record" });
    finishCapture?.(null);
    await expect(next).resolves.toEqual({ ok: true, result: null });
  });

  it("relays voiceCapture over the app MessagePort and answers voiceCaptureRes", async () => {
    const sent: unknown[] = [];
    const port: PortLike = {
      postMessage: (msg) => sent.push(msg),
      onmessage: null,
      close: vi.fn(),
    };
    const transport = { request: vi.fn() };
    const onVoiceCapture = vi.fn(async () => ({
      ok: true as const,
      result: { kind: "text" as const, text: "Captured on host" },
    }));

    relayAppPort(port, transport, { onVoiceCapture });
    port.onmessage?.({ data: { t: APP_PORT_KINDS.voiceCapture, id: "vc_9", mode: "dictate" } } as MessageEvent);
    await new Promise((r) => setTimeout(r, 0));

    expect(onVoiceCapture).toHaveBeenCalledWith({ id: "vc_9", mode: "dictate" });
    expect(sent).toEqual([
      {
        t: APP_PORT_KINDS.voiceCaptureRes,
        id: "vc_9",
        ok: true,
        result: { kind: "text", text: "Captured on host" },
      },
    ]);
    expect(transport.request).not.toHaveBeenCalled();
  });

  it("resolves upload workspace strictly from context projectId and fails closed when none exists", async () => {
    const uiRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "project.get" && params?.projectId === "proj-a") {
        return { type: "res" as const, id: "1", ok: true, payload: { project: { defaultWorkspaceId: "ws-proj-a" } } };
      }
      if (method === "project.get" && params?.projectId === "proj-b") {
        return { type: "res" as const, id: "2", ok: true, payload: { project: {} } };
      }
      if (method === "project.links.list" && params?.projectId === "proj-b") {
        return { type: "res" as const, id: "3", ok: true, payload: { links: [{ entityId: "ws-linked-b" }] } };
      }
      return { type: "res" as const, id: "4", ok: true, payload: {} };
    });

    await expect(resolveProjectWorkspaceId(uiRequest, "proj-a")).resolves.toBe("ws-proj-a");
    await expect(resolveProjectWorkspaceId(uiRequest, "proj-b")).resolves.toBe("ws-linked-b");
    await expect(resolveProjectWorkspaceId(uiRequest, "proj-empty")).resolves.toBeNull();
    await expect(resolveProjectWorkspaceId(uiRequest, "")).resolves.toBeNull();
  });

  it("validates host-parsed ?entry=<id> strictly for host->frame navigate", () => {
    expect(parseEntryIdParam("?entry=req_abc-123")).toBe("req_abc-123");
    expect(parseEntryIdParam("?tab=inbox&entry=req:42.v1")).toBe("req:42.v1");
    expect(parseEntryIdParam("?tab=inbox")).toBeNull();
    expect(parseEntryIdParam("?entry=../escape")).toBeNull();
    expect(parseEntryIdParam("?entry=a%20b")).toBeNull();
    expect(isValidEntryId("entry-01")).toBe(true);
    expect(isValidEntryId("bad/slash")).toBe(false);
    expect(isValidEntryId("")).toBe(false);
  });
});
