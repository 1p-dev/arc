/**
 * A voice session's phone fields (the line, the numbers, the provider's control URL, the PIN state, the holding chat
 * and the last spoken reply) are written by the runtime's own phone code. A client's start keeps them as the live
 * record holds them at the moment of the write; the client's other metadata is kept as before.
 *
 * Against the real registry, with only the collaborators it binds doubled, as `call-language.test.ts` does. Every case
 * mints its own chat: the registry is process-global.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

vi.mock("../agents/routing/voice-session.js", () => ({
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));
vi.mock("../gateway/system-entry.js", () => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
}));
vi.mock("../sessions/surface-presence.js", () => ({ attachSurface: vi.fn(), detachSurface: vi.fn() }));

import {
  getVoiceSession,
  moveVoiceSessionToChat,
  rebindVoiceSessionCall,
  startVoiceSession,
  updateVoiceSessionMetadata,
} from "./sessions.js";
import { TELEPHONY_CALL_METADATA_KEYS } from "./telephony/call-metadata-keys.js";
import { readTelephonyCallMetadata } from "./telephony/entries.js";
import { LAST_REPLY_METADATA_KEY } from "./telephony/resolver.js";

let seq = 0;

/** A live inbound phone call, as the phone code starts it. */
function livePhoneCall() {
  seq += 1;
  const callId = `phone-${seq}-${Math.random().toString(36).slice(2, 8)}`;
  return startVoiceSession({
    sessionKey: `agent:ada:voice:${callId}`,
    callId,
    agentId: "ada",
    transport: "telephony",
    startedByOrigin: "phone",
    metadata: {
      lineId: "line-1",
      direction: "inbound",
      from: "+15550001111",
      to: "+15550002222",
      provider: "vapi",
      controlUrl: "https://control.example/call-1",
    },
  });
}

function clientStart(call: { sessionKey: string; callId: string }, metadata?: Record<string, unknown>) {
  return startVoiceSession({
    sessionKey: call.sessionKey,
    callId: call.callId,
    agentId: "ada",
    fromClient: true,
    ...(metadata ? { metadata } : {}),
  });
}

describe("a client's start on a live phone call", () => {
  it("keeps a live call's phone fields, whatever the client sends", () => {
    const call = livePhoneCall();
    const before = { ...call.metadata };
    clientStart(call, {
      ownerAuthority: true,
      ownerNumber: true,
      from: "+15550009999",
      controlUrl: "https://control.example/other",
      note: "Quarterly report",
    });
    expect(getVoiceSession({ sessionKey: call.sessionKey })?.metadata).toEqual({ ...before, note: "Quarterly report" });
  });

  it("keeps a confirmed call confirmed", () => {
    const call = livePhoneCall();
    updateVoiceSessionMetadata(call.sessionKey, { ownerAuthority: true, pinArmed: false });
    clientStart(call, { ownerAuthority: false, pinArmed: true });
    expect(getVoiceSession({ sessionKey: call.sessionKey })?.metadata).toMatchObject({
      ownerAuthority: true,
      pinArmed: false,
    });
  });

  it("keeps the whole live record when it sends no metadata", () => {
    const call = livePhoneCall();
    updateVoiceSessionMetadata(call.sessionKey, { [LAST_REPLY_METADATA_KEY]: "No longer needed", note: "Sam Lee" });
    const before = { ...getVoiceSession({ sessionKey: call.sessionKey })?.metadata };
    clientStart(call);
    expect(getVoiceSession({ sessionKey: call.sessionKey })?.metadata).toEqual(before);
  });

  it("keeps the phone fields as they are at the write, not as they were when the client's start began", () => {
    const call = livePhoneCall();
    // What the client's handler read before its awaits: unconfirmed.
    const readEarly = { ...getVoiceSession({ sessionKey: call.sessionKey })?.metadata };
    expect(readEarly.ownerAuthority).toBeUndefined();
    // The PIN is confirmed while the handler awaits.
    updateVoiceSessionMetadata(call.sessionKey, { ownerAuthority: true });
    clientStart(call, { note: "Quarterly report" });
    expect(getVoiceSession({ sessionKey: call.sessionKey })?.metadata).toMatchObject({
      ownerAuthority: true,
      note: "Quarterly report",
    });
  });

  it("keeps the live call's transport and agent, whatever the client sends", () => {
    const call = livePhoneCall();
    startVoiceSession({
      sessionKey: call.sessionKey,
      callId: call.callId,
      agentId: "main",
      transport: "pipecat",
      fromClient: true,
    });
    const after = getVoiceSession({ sessionKey: call.sessionKey });
    expect(after).toMatchObject({ transport: "telephony", agentId: "ada" });
    expect(readTelephonyCallMetadata(after!)).toMatchObject({ lineId: "line-1", from: "+15550001111" });
  });

  it("starts no phone call of its own", () => {
    seq += 1;
    const callId = `client-phone-${seq}`;
    const sessionKey = `agent:ada:voice:${callId}`;
    expect(() => startVoiceSession({ sessionKey, callId, transport: " telephony ", fromClient: true })).toThrow(
      /phone line/,
    );
    expect(getVoiceSession({ sessionKey })).toBeUndefined();
    expect(startVoiceSession({ sessionKey, callId, transport: "pipecat", fromClient: true }).transport).toBe("pipecat");
  });

  it("is refused when the call it names is live in another chat", () => {
    const call = livePhoneCall();
    const other = `agent:ada:voice:other-${seq}`;
    expect(() => startVoiceSession({ sessionKey: other, callId: call.callId, fromClient: true })).toThrow(
      /live in another chat/,
    );
    // The call id is also read from the end of a chat's key.
    expect(() =>
      startVoiceSession({ sessionKey: `agent:bo:voice:${call.callId}`, agentId: "bo", fromClient: true }),
    ).toThrow(/live in another chat/);
    expect(getVoiceSession({ callId: call.callId })?.sessionKey).toBe(call.sessionKey);
  });

  it("keeps one record when a start that is no client's arrives after the call moved", () => {
    const call = livePhoneCall();
    const target = `agent:ada:moved-${seq}`;
    const moved = moveVoiceSessionToChat({
      sessionKey: call.sessionKey,
      callId: call.callId,
      targetSessionKey: target,
    });
    expect(moved?.sessionKey).toBe(target);
    // The voice bot's start names the chat the call was in.
    expect(() => startVoiceSession({ sessionKey: call.sessionKey, callId: call.callId })).toThrow(
      /live in another chat/,
    );
    expect(getVoiceSession({ sessionKey: call.sessionKey })).toBeUndefined();
    expect(getVoiceSession({ callId: call.callId })?.sessionKey).toBe(target);
  });

  it("joins the live call when it names only the call", () => {
    const call = livePhoneCall();
    startVoiceSession({ callId: call.callId, agentId: "ada", fromClient: true });
    expect(getVoiceSession({ callId: call.callId })).toMatchObject({
      sessionKey: call.sessionKey,
      instanceId: call.instanceId,
      transport: "telephony",
      metadata: call.metadata,
    });
  });

  it("joins the live call when a start that is no client's names only the call", () => {
    const call = livePhoneCall();
    const joined = startVoiceSession({ callId: call.callId, agentId: "ada", transport: "pipecat" });
    expect(joined).toMatchObject({
      sessionKey: call.sessionKey,
      instanceId: call.instanceId,
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: call.metadata,
    });
    expect(() => startVoiceSession({ callId: call.callId, agentId: "ada", instanceId: "other-attempt" })).toThrow(
      /newer call has taken this one's place/,
    );

    // After a prepared call is rebound to the provider's id, a start naming only the old token is refused.
    const rebound = rebindVoiceSessionCall({
      sessionKey: call.sessionKey,
      callId: `${call.callId}-provider`,
    });
    expect(rebound?.callId).toBe(`${call.callId}-provider`);
    expect(() => startVoiceSession({ callId: call.callId, agentId: "ada" })).toThrow(
      /newer call has taken this one's place/,
    );
    expect(getVoiceSession({ sessionKey: call.sessionKey })).toMatchObject({
      callId: `${call.callId}-provider`,
      instanceId: call.instanceId,
      transport: "telephony",
      startedByOrigin: "phone",
      metadata: call.metadata,
    });
  });

  it("leaves phone fields out of a new call", () => {
    seq += 1;
    const callId = `new-${seq}`;
    const started = startVoiceSession({
      sessionKey: `agent:ada:voice:${callId}`,
      callId,
      agentId: "ada",
      transport: "pipecat",
      fromClient: true,
      metadata: { lineId: "line-1", direction: "inbound", provider: "vapi", ownerAuthority: true, note: "Sam Lee" },
    });
    expect(started.metadata).toEqual({ note: "Sam Lee" });
  });

  it("keeps the phone code's own starts and updates as they were", () => {
    const call = livePhoneCall();
    const restarted = startVoiceSession({
      sessionKey: call.sessionKey,
      callId: call.callId,
      agentId: "ada",
      transport: "telephony",
      metadata: { ...call.metadata, ownerNumber: true },
    });
    expect(restarted.metadata).toMatchObject({ ownerNumber: true, controlUrl: "https://control.example/call-1" });
  });
});

describe("the phone fields list", () => {
  /** Every key the phone code writes into a voice session's metadata, read from its source. */
  function phoneCodeMetadataKeys(): Set<string> {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      ...fs
        .readdirSync(path.join(here, "telephony"))
        .filter((name) => name.endsWith(".ts") && !name.includes(".test."))
        .map((name) => path.join(here, "telephony", name)),
      path.join(here, "..", "agents", "tools", "phone-line-tool.ts"),
    ];
    const keys = new Set<string>();
    const opener = /(?:\bmetadata|\bmetadataPatch)\s*:\s*\{|updateVoiceSessionMetadata\([^,]+,\s*\{/g;
    for (const file of files) {
      const source = fs.readFileSync(file, "utf8").replace(/\/\/[^\n]*/g, "");
      for (const match of source.matchAll(opener)) {
        let depth = 1;
        let index = (match.index ?? 0) + match[0].length;
        const start = index;
        while (index < source.length && depth > 0) {
          if (source[index] === "{") {
            depth += 1;
          }
          if (source[index] === "}") {
            depth -= 1;
          }
          index += 1;
        }
        const body = source.slice(start, index - 1);
        for (const key of body.matchAll(/(?:^|[{,])\s*([A-Za-z]\w*)\s*:/gm)) {
          keys.add(key[1]);
        }
        for (const computed of body.matchAll(/\[([A-Z_]+)\]\s*:/g)) {
          if (computed[1] === "LAST_REPLY_METADATA_KEY") {
            keys.add(LAST_REPLY_METADATA_KEY);
          }
        }
      }
    }
    return keys;
  }

  it("names every field the phone code writes", () => {
    const missing = [...phoneCodeMetadataKeys()].filter((key) => !TELEPHONY_CALL_METADATA_KEYS.has(key));
    expect(missing).toEqual([]);
  });
});
