// Unit tests for the voice smoke's helpers: node --test scripts/voice-smoke/lib.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FAIL,
  NOT_RUN,
  PASS,
  classifyClick,
  classifySocket,
  countVoiceTurns,
  decodeVoiceFrame,
  energyInWindows,
  exitCodeFor,
  padWav,
  parseCsp,
  readWav,
  redactText,
  redactUrl,
  noteRunLifecycle,
  renderTable,
  sessionBusy,
  sessionKeyFromChatPath,
  speechWindows,
  summariseEnergy,
  voiceViolations,
  writeWav,
} from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECRET = "Zq3v8Lk2Pw9Rt5Yx1Mn7Bc4Df6Gh0Jk2Lp8Qs"; // secret-scan-ok: test fixture, not a credential
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

// ── Redaction ────────────────────────────────────────────────────────────────

test("redactUrl drops the query and fragment and keeps the host and path", () => {
  assert.equal(redactUrl("https://voice.example/voice-bot/start"), "https://voice.example/voice-bot/start");
  assert.equal(redactUrl(`wss://voice.example/ws/abc?token=${SECRET}`), "wss://voice.example/ws/abc?<redacted>");
  assert.equal(redactUrl(`https://h.example/p#access_token=${SECRET}`), "https://h.example/p?<redacted>");
});

test("redactUrl replaces an opaque path segment but keeps a UUID", () => {
  assert.equal(redactUrl(`https://h.example/join/${SECRET}`), "https://h.example/join/<redacted>");
  assert.equal(redactUrl(`https://h.example/chat/agent/main/voice/${UUID}`), `https://h.example/chat/agent/main/voice/${UUID}`);
});

test("redactText removes a known secret wherever it appears, even short of the generic patterns", () => {
  const short = "abcDEF123456"; // below the 32-character generic rule
  assert.equal(redactText(`mint said ${short}.`, [short]), "mint said <redacted>.");
  assert.ok(!redactText(`x${SECRET}y`, [SECRET]).includes(SECRET));
});

test("redactText catches bearer credentials, token parameters and long opaque runs it was not told about", () => {
  assert.equal(redactText("Authorization: Bearer abc.def-ghi"), "Authorization: Bearer <redacted>");
  assert.ok(!redactText(`https://h.example/a?x=1&voiceToken=${SECRET}`).includes(SECRET));
  assert.ok(!redactText(`localStorage held ${SECRET} for a while`).includes(SECRET));
  assert.ok(!redactText(`"bootstrapToken":"${SECRET}"`).includes(SECRET));
});

test("redactText leaves ordinary evidence alone", () => {
  const line = `connect-src refused https://voice.example/voice-bot/start (served connect-src 'self' ws: wss: blob:) in agent:main:voice:${UUID}`;
  assert.equal(redactText(line), line);
});

test("redactText survives hostile input without throwing", () => {
  for (const input of [null, undefined, 42, "http://", "https://[::1", "a".repeat(10_000), "\u0000‮", { toString: () => "obj" }]) {
    assert.equal(typeof redactText(input), "string");
  }
  assert.equal(typeof redactUrl("not a url"), "string");
  assert.equal(redactUrl("data:text/plain;base64,QUJD"), "data:<…>");
});

// ── WAV ──────────────────────────────────────────────────────────────────────

const pcm = (samples) => {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => data.writeInt16LE(value, i * 2));
  return data;
};

test("padWav puts the requested silence either side of the speech", () => {
  const speech = pcm(Array.from({ length: 1600 }, (_, i) => (i % 2 ? 8000 : -8000)));
  const { buffer, speechSeconds, sampleRate } = padWav(writeWav({ channels: 1, sampleRate: 16000, data: speech }), 0.5, 0.25);
  const out = readWav(buffer);
  assert.equal(sampleRate, 16000);
  assert.equal(speechSeconds, 0.1);
  assert.equal(out.data.length, (8000 + 1600 + 4000) * 2);
  assert.equal(out.data.readInt16LE(0), 0);
  assert.equal(out.data.readInt16LE(8000 * 2), -8000);
  assert.equal(out.data.readInt16LE(out.data.length - 2), 0);
});

test("readWav refuses what the fake microphone cannot play", () => {
  assert.throws(() => readWav(Buffer.from("not a wave file at all")), /RIFF/);
  const float = writeWav({ channels: 1, sampleRate: 16000, data: pcm([0, 0]) });
  float.writeUInt16LE(3, 20); // IEEE float
  assert.throws(() => readWav(float), /16-bit PCM/);
  const truncated = writeWav({ channels: 1, sampleRate: 16000, data: pcm([0, 0]) }).subarray(0, 30);
  assert.throws(() => readWav(truncated), /no fmt or data/);
});

test("the committed request is 16-bit PCM speech of a few seconds", () => {
  const wav = readWav(readFileSync(path.join(HERE, "request.wav")));
  assert.equal(wav.channels, 1);
  assert.equal(wav.bitsPerSample, 16);
  assert.ok(wav.seconds > 2 && wav.seconds < 8, `${wav.seconds} s`);
});

// ── Pipecat frames ───────────────────────────────────────────────────────────

const varint = (n) => {
  const out = [];
  while (n > 127) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
};
const field = (number, bytes) => Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
const rtviFrame = (message) => field(4, field(1, Buffer.from(JSON.stringify(message))));

test("decodeVoiceFrame counts an RTVI message's words and keeps none of them", () => {
  const decoded = decodeVoiceFrame(rtviFrame({ label: "rtvi-ai", type: "bot-tts-text", data: { text: "the word is banana" } }));
  assert.deepEqual(decoded, { kind: "message", rtvi: { type: "bot-tts-text", words: 4 } });
  assert.ok(!JSON.stringify(decoded).includes("banana"));
});

test("decodeVoiceFrame reports a bot error's code and whether it was terminal", () => {
  const decoded = decodeVoiceFrame(rtviFrame({ type: "error", data: { message: "STT refused the key", code: "stt_auth", terminal: true } }));
  assert.deepEqual(decoded.rtvi, { type: "error", words: 0, code: "stt_auth", terminal: true });
});

test("decodeVoiceFrame measures an audio frame and shrugs at garbage", () => {
  const audio = field(2, Buffer.concat([Buffer.from([0x08, 0x01]), field(3, Buffer.alloc(640)), Buffer.from([0x20, 0x80, 0x7d])]));
  assert.deepEqual(decodeVoiceFrame(audio), { kind: "audio", audioBytes: 640, sampleRate: 16000, rms: 0 });
  const loud = Buffer.alloc(8);
  for (let i = 0; i < 4; i += 1) loud.writeInt16LE(i % 2 ? -16384 : 16384, i * 2);
  assert.equal(decodeVoiceFrame(field(2, field(3, loud))).rms, 0.5);
  assert.equal(decodeVoiceFrame(Buffer.from([0xff, 0xff, 0xff])).kind, "unknown");
  assert.equal(decodeVoiceFrame(field(4, field(1, Buffer.from("{not json")))).rtvi, null);
  assert.equal(decodeVoiceFrame(Buffer.alloc(0)).kind, "unknown");
});

// ── CSP ──────────────────────────────────────────────────────────────────────

test("parseCsp reads the served policy by directive", () => {
  const policy = parseCsp("default-src 'self'; connect-src 'self' ws: wss: blob:; media-src 'self' blob:");
  assert.deepEqual(policy["connect-src"], ["'self'", "ws:", "wss:", "blob:"]);
  assert.deepEqual(parseCsp(undefined), {});
});

test("voiceViolations counts every connect-src refusal and anything on the voice host, not unrelated noise", () => {
  const violations = [
    { directive: "connect-src", blocked: "https://voice.example/voice-bot/start" },
    { directive: "script-src-elem", blocked: "inline" },
    { directive: "media-src", blocked: "https://voice.example/clip.mp3" },
    { directive: "img-src", blocked: "https://other.example/a.png" },
  ];
  assert.deepEqual(
    voiceViolations(violations, "voice.example").map((v) => v.directive),
    ["connect-src", "media-src"],
  );
  assert.deepEqual(voiceViolations(violations, null).map((v) => v.directive), ["connect-src"]);
});

// ── Sockets ──────────────────────────────────────────────────────────────────

test("classifySocket finds the audio socket on Kubernetes and on a bare-metal host", () => {
  // Kubernetes: the runtime socket is /ws on the tenant, the audio socket is on the cluster's voice host.
  assert.equal(classifySocket("wss://ai.example/ws", "ai.example"), "runtime");
  assert.equal(classifySocket(`wss://voice.cluster.example/voice-bot/ws/${UUID}`, "ai.example"), "voice");
  // Bare metal (mai): the runtime socket is the bare origin, the audio socket is on the same host.
  assert.equal(classifySocket("wss://mai.example/", "mai.example"), "runtime");
  assert.equal(classifySocket(`wss://mai.example/voice-bot/ws/${UUID}`, "mai.example"), "voice");
  // A voice-bot served at its root, as in local development.
  assert.equal(classifySocket(`ws://127.0.0.1:7860/ws/${UUID}`, "localhost:3248"), "voice");
});

test("classifySocket counts nothing else as the call's socket", () => {
  // The old rule took any socket that was not the tenant's /ws: on mai that was the runtime socket.
  assert.notEqual(classifySocket("wss://mai.example/", "mai.example"), "voice");
  assert.equal(classifySocket("wss://other.example/ws", "mai.example"), "other");
  assert.equal(classifySocket("wss://other.example/", "mai.example"), "other");
  assert.equal(classifySocket("wss://mai.example/voice-bot/ws/", "mai.example"), "runtime");
  assert.equal(classifySocket(`wss://mai.example/voice-bot/ws/${UUID}/extra`, "mai.example"), "runtime");
  assert.equal(classifySocket(`https://mai.example/voice-bot/ws/${UUID}`, "mai.example"), "other");
  assert.equal(classifySocket("not a url", "mai.example"), "other");
  assert.equal(classifySocket(undefined, "mai.example"), "other");
});

// ── Transcript ───────────────────────────────────────────────────────────────

test("countVoiceTurns needs a spoken user turn and an assistant turn after it", () => {
  const rows = [
    { role: "user", content: "x", __playerOne: { kind: "system" } }, // a typed entry by kind
    { role: "user", content: "x", playerOneSystem: true, __playerOne: { kind: null } }, // the call-start card as the runtime writes it
    { role: "assistant", content: "x", __playerOne: { kind: null } }, // the prime turn's reply
    { role: "user", content: "[[oc:]]", __playerOne: { kind: null } }, // a hidden synthetic input
    { role: "user", content: "x", provenance: { kind: "remote_peer" }, __playerOne: { kind: null } },
    { role: "user", content: "", __playerOne: { kind: null } },
  ];
  assert.deepEqual(countVoiceTurns(rows), { userTurns: 0, assistantAfterUser: 0 });
  rows.push({ role: "user", content: "x", __playerOne: { kind: null } });
  assert.deepEqual(countVoiceTurns(rows), { userTurns: 1, assistantAfterUser: 0 });
  rows.push({ role: "assistant", content: [{ type: "text", text: "x" }], __playerOne: { kind: null } });
  assert.deepEqual(countVoiceTurns(rows), { userTurns: 1, assistantAfterUser: 1 });
});

test("countVoiceTurns does not count an assistant row with no words", () => {
  const rows = [
    { role: "user", content: "x", __playerOne: { kind: null } },
    { role: "assistant", content: [{ type: "toolCall" }], __playerOne: { kind: null } },
  ];
  assert.deepEqual(countVoiceTurns(rows), { userTurns: 1, assistantAfterUser: 0 });
  assert.deepEqual(countVoiceTurns(undefined), { userTurns: 0, assistantAfterUser: 0 });
});

// ── Energy and verdict ───────────────────────────────────────────────────────

test("summariseEnergy weighs each sample by the real time since the last, capped", () => {
  const samples = [
    [0, 0.2], // before the window: a connection cue
    [100, 0.001],
    [220, 0.05], // 120 ms after the last sample: timers are coarse in headless Chromium
    [340, 0.06],
    [2340, 0.06], // a two-second stall counts as the cap, not as two seconds of sound
    [2460, 0.004],
  ];
  const after = summariseEnergy(samples, { fromMs: 100, threshold: 0.01, maxGapMs: 250 });
  assert.deepEqual(after, { voicedMs: 120 + 120 + 250, firstAt: 220, lastAt: 2340, peak: 0.06 });
  assert.equal(summariseEnergy(samples, { untilMs: 99, threshold: 0.01, firstMs: 50 }).voicedMs, 50);
  assert.equal(summariseEnergy([], { threshold: 0.01 }).voicedMs, 0);
});

test("speechWindows brackets the bot's speech and leaves its hold sound and beeps out", () => {
  const events = [
    { type: "bot-tts-started", at: 1000 }, // the connection cue, before the caller spoke
    { type: "bot-tts-stopped", at: 3000 },
    { type: "user-llm-text", at: 10000 },
    { type: "bot-tts-started", at: 22500 },
    { type: "bot-tts-stopped", at: 24500 },
  ];
  const windows = speechWindows(events, { fromMs: 10000, endMs: 40000, lagMs: 1500 });
  assert.deepEqual(windows, [[22500, 26000]]);
  const samples = [
    [18500, 0.04], // hold sound
    [19000, 0.04],
    [22600, 0.04], // the reply
    [22720, 0.04],
    [22840, 0.04],
  ];
  assert.equal(energyInWindows(samples, windows, { threshold: 0.01, maxGapMs: 250, firstMs: 50 }).voicedMs, 50 + 120 + 120);
});

test("speechWindows closes a window still open at the end, and merges overlaps", () => {
  assert.deepEqual(speechWindows([{ type: "bot-tts-started", at: 5000 }], { endMs: 9000 }), [[5000, 9000]]);
  const events = [
    { type: "bot-started-speaking", at: 1000 },
    { type: "bot-stopped-speaking", at: 2000 },
    { type: "bot-started-speaking", at: 2500 },
    { type: "bot-stopped-speaking", at: 4000 },
  ];
  assert.deepEqual(speechWindows(events, { endMs: 9000, lagMs: 1000 }), [[1000, 5000]]);
  assert.deepEqual(speechWindows([], { endMs: 9000 }), []);
});

test("exitCodeFor fails on any FAIL and never passes a diagnostic run", () => {
  assert.equal(exitCodeFor([{ result: PASS }, { result: NOT_RUN }]), 0);
  assert.equal(exitCodeFor([{ result: PASS }, { result: FAIL }]), 1);
  assert.equal(exitCodeFor([{ result: PASS }], { diagnostic: true }), 2);
  assert.equal(exitCodeFor([{ result: FAIL }], { diagnostic: true }), 1);
});

test("renderTable refuses a NOT RUN with no reason and scrubs secrets from evidence", () => {
  assert.throws(() => renderTable([{ arm: "d", result: NOT_RUN, evidence: " " }]), /without a reason/);
  const table = renderTable([{ arm: "sign-in", result: PASS, evidence: `used ${SECRET}` }], [SECRET]);
  assert.ok(!table.includes(SECRET));
  assert.match(table, /sign-in\s+PASS\s+used <redacted>/);
});

// ── The agent's first-run turns ──────────────────────────────────────────────
// On mai (2026-10-03) the smoke reported "voice.session.start never answered"
// for a brand-new agent: its first click ran the agent's hatch turn, the second
// a turn that picked its voice, and only the third placed a call.

const lifecycle = (runId, sessionKey, phase, extra = {}) =>
  JSON.stringify({ type: "event", event: "agent", payload: { runId, sessionKey, stream: "lifecycle", data: { phase, ...extra } } });

test("sessionKeyFromChatPath reads a chat's session from its path, and a new chat has none", () => {
  assert.equal(sessionKeyFromChatPath(`/chat/agent/zz-new/aa/${UUID}`), `agent:zz-new:aa:${UUID}`);
  assert.equal(sessionKeyFromChatPath(`/chat/agent/zz-new/voice/${UUID}`), `agent:zz-new:voice:${UUID}`);
  assert.equal(sessionKeyFromChatPath("/chat/zz-new"), null);
  assert.equal(sessionKeyFromChatPath("/settings/agent/zz-new/aa"), null);
  assert.equal(sessionKeyFromChatPath(undefined), null);
});

test("noteRunLifecycle keeps the agent's runs by phase and time, and nothing else", () => {
  const turns = new Map();
  const chat = `agent:zz-new:aa:${UUID}`;
  assert.equal(noteRunLifecycle(turns, lifecycle("r1", chat, "start"), "zz-new", 1000), true);
  assert.equal(noteRunLifecycle(turns, lifecycle("r1", chat, "error", { fallbackPending: true }), "zz-new", 1500), true);
  assert.deepEqual(turns.get("r1"), { sessionKey: chat, startedAt: 1000, endedAt: null });
  noteRunLifecycle(turns, lifecycle("r1", chat, "end"), "zz-new", 4000);
  assert.deepEqual(turns.get("r1"), { sessionKey: chat, startedAt: 1000, endedAt: 4000 });
  // Another agent's run, a text frame and garbage are not recorded.
  assert.equal(noteRunLifecycle(turns, lifecycle("r2", "agent:main:main", "start"), "zz-new", 1200), false);
  assert.equal(
    noteRunLifecycle(turns, JSON.stringify({ type: "event", event: "agent", payload: { runId: "r3", sessionKey: chat, stream: "assistant", data: { text: "lifecycle" } } }), "zz-new"),
    false,
  );
  assert.equal(noteRunLifecycle(turns, '{"lifecycle": [', "zz-new"), false);
  assert.equal(noteRunLifecycle(turns, null, "zz-new"), false);
  assert.deepEqual([...turns.keys()], ["r1"]);
  assert.ok(!JSON.stringify([...turns.values()]).includes("text"));
});

test("classifyClick tells a placed call from a setup turn, and says nothing until either shows", () => {
  const chat = `agent:zz-new:aa:${UUID}`;
  const turns = new Map([["r1", { sessionKey: chat, startedAt: 5000, endedAt: null }]]);
  // The call: a voice session request, the microphone or a voice URL after the click.
  assert.deepEqual(classifyClick({ clickAt: 4000, voiceRequestAt: 4300, turns: new Map() }), { kind: "call" });
  assert.deepEqual(classifyClick({ clickAt: 4000, micAt: 4400, turns: new Map() }), { kind: "call" });
  assert.deepEqual(classifyClick({ clickAt: 4000, voiceUrlAt: 4500, turns: new Map() }), { kind: "call" });
  // A call wins over a run it started itself.
  assert.deepEqual(classifyClick({ clickAt: 4000, voiceRequestAt: 4300, pageSessionKey: chat, turns }), { kind: "call" });
  // The setup turn: the agent ran in the chat the click opened, and no call was asked for.
  assert.deepEqual(classifyClick({ clickAt: 4000, pageSessionKey: chat, turns }), { kind: "setup-turn", runId: "r1" });
  assert.deepEqual(classifyClick({ clickAt: 4000, pageSessionKey: chat.toUpperCase(), turns }), { kind: "setup-turn", runId: "r1" });
  // Not before the run shows, not for a run that started before the click, not in another chat.
  assert.deepEqual(classifyClick({ clickAt: 4000, pageSessionKey: null, turns }), { kind: "nothing" });
  assert.deepEqual(classifyClick({ clickAt: 6000, pageSessionKey: chat, turns }), { kind: "nothing" });
  assert.deepEqual(classifyClick({ clickAt: 4000, pageSessionKey: `agent:zz-new:aa:${UUID.replace("0f8f", "1f8f")}`, turns }), { kind: "nothing" });
  // A voice session's own runs are the call's, never a setup turn.
  const voiceChat = `agent:zz-new:voice:${UUID}`;
  assert.deepEqual(
    classifyClick({ clickAt: 4000, pageSessionKey: voiceChat, turns: new Map([["r2", { sessionKey: voiceChat, startedAt: 5000, endedAt: null }]]) }),
    { kind: "nothing" },
  );
  // An old voice request from before this click is not this click's call.
  assert.deepEqual(classifyClick({ clickAt: 4000, voiceRequestAt: 3000, turns: new Map() }), { kind: "nothing" });
});

test("sessionBusy is true only while one of the chat's runs is open", () => {
  const chat = `agent:zz-new:aa:${UUID}`;
  const turns = new Map([
    ["r1", { sessionKey: chat, startedAt: 1000, endedAt: 2000 }],
    ["r2", { sessionKey: "agent:zz-new:main", startedAt: 1000, endedAt: null }],
  ]);
  assert.equal(sessionBusy(turns, chat), false);
  turns.set("r3", { sessionKey: chat, startedAt: 2500, endedAt: null });
  assert.equal(sessionBusy(turns, chat.toUpperCase()), true);
  assert.equal(sessionBusy(new Map(), chat), false);
});
