// Pure helpers for voice-smoke.mjs: no browser, no network, so the unit tests
// in lib.test.mjs can hold them to their contract. Everything that decides a
// verdict or touches a secret lives here.

// ── Redaction ────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_OPAQUE_RE = /^[A-Za-z0-9_\-.~%]{24,}$/;

/**
 * A URL as it may be printed: scheme, host and path only. The query and the
 * fragment are dropped whole, because that is where a token rides, and a path
 * segment that looks like an opaque credential (long, not a UUID) is replaced.
 */
export function redactUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    // Not parseable, so not trusted to have a clean shape: drop whatever
    // follows a query or fragment marker and scrub the rest.
    return scrubPlain(String(raw).replace(/[?#].*$/s, "?<redacted>"));
  }
  if (url.protocol === "data:" || url.protocol === "blob:") return `${url.protocol}<…>`;
  const path = url.pathname
    .split("/")
    .map((segment) => (LONG_OPAQUE_RE.test(segment) && !UUID_RE.test(segment) ? "<redacted>" : segment))
    .join("/");
  const had = url.search || url.hash ? "?<redacted>" : "";
  return `${url.protocol}//${url.host}${path}${had}`;
}

/**
 * Text as it may be printed. Known secrets are replaced wherever they occur,
 * then anything shaped like one: a bearer credential, a token-bearing query
 * parameter, a URL's query string, or a long opaque run of base64url.
 */
export function redactText(text, secrets = []) {
  let out = String(text ?? "");
  for (const secret of secrets) {
    if (secret && secret.length >= 8) out = out.split(secret).join("<redacted>");
  }
  out = out.replace(/(https?|wss?):\/\/[^\s"'<>]+/gi, (match) => redactUrl(match));
  return scrubPlain(out);
}

/** The shape-based rules alone, with no URL handling, so redactUrl can use them without recursing. */
function scrubPlain(text) {
  return text
    .replace(/\b(Bearer|Basic)\s+[^\s"',]+/gi, "$1 <redacted>")
    .replace(/([?&#](?:[^=&#\s]*(?:token|key|secret|auth|sig|signature|code|password)[^=&#\s]*)=)[^&#\s"']+/gi, "$1<redacted>")
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g, (match) => (UUID_RE.test(match) ? match : "<redacted>"));
}

// ── WAV ──────────────────────────────────────────────────────────────────────

/** Read a RIFF WAVE file holding 16-bit PCM. Throws on anything else. */
export function readWav(buffer) {
  if (buffer.length < 12 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF WAVE file");
  }
  let fmt = null;
  let data = null;
  let at = 12;
  while (at + 8 <= buffer.length) {
    const id = buffer.toString("ascii", at, at + 4);
    const size = buffer.readUInt32LE(at + 4);
    const body = at + 8;
    if (body + size > buffer.length && id !== "data") break;
    if (id === "fmt " && size >= 16) {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = buffer.subarray(body, Math.min(buffer.length, body + size));
    }
    at = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("WAVE file has no fmt or data chunk");
  if (fmt.format !== 1 || fmt.bitsPerSample !== 16) {
    throw new Error(`WAVE must be 16-bit PCM (format ${fmt.format}, ${fmt.bitsPerSample} bits)`);
  }
  const frameBytes = fmt.channels * 2;
  return { ...fmt, data, seconds: data.length / frameBytes / fmt.sampleRate };
}

/** Build a 16-bit PCM WAVE file around raw sample bytes. */
export function writeWav({ channels, sampleRate, data }) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * The spoken request with silence either side. The fake microphone starts
 * playing the file the moment the page opens it, which is before the voice
 * socket is up, so the lead keeps the words from being spoken to nobody.
 */
export function padWav(buffer, leadSeconds, tailSeconds) {
  const wav = readWav(buffer);
  const frameBytes = wav.channels * 2;
  const silence = (seconds) => Buffer.alloc(Math.max(0, Math.round(seconds * wav.sampleRate)) * frameBytes);
  const data = Buffer.concat([silence(leadSeconds), wav.data, silence(tailSeconds)]);
  return { buffer: writeWav({ ...wav, data }), speechSeconds: wav.seconds, sampleRate: wav.sampleRate };
}

// ── Pipecat frames on the voice socket ───────────────────────────────────────

function readVarint(bytes, at) {
  let value = 0;
  let shift = 0;
  while (at < bytes.length) {
    const byte = bytes[at++];
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [value, at];
    shift += 7;
    if (shift > 49) break;
  }
  throw new Error("truncated varint");
}

/** Length-delimited fields of one protobuf message, by field number. */
function readFields(bytes) {
  const fields = new Map();
  let at = 0;
  while (at < bytes.length) {
    let tag;
    [tag, at] = readVarint(bytes, at);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      [, at] = readVarint(bytes, at);
    } else if (wire === 2) {
      let length;
      [length, at] = readVarint(bytes, at);
      if (at + length > bytes.length) throw new Error("truncated field");
      fields.set(field, bytes.subarray(at, at + length));
      at += length;
    } else if (wire === 1) {
      at += 8;
    } else if (wire === 5) {
      at += 4;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return fields;
}

/** The value of one varint field of a protobuf message, or null. */
function readVarintField(bytes, wanted) {
  let at = 0;
  while (at < bytes.length) {
    let tag;
    [tag, at] = readVarint(bytes, at);
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      let value;
      [value, at] = readVarint(bytes, at);
      if (field === wanted) return value;
    } else if (wire === 2) {
      let length;
      [length, at] = readVarint(bytes, at);
      at += length;
    } else if (wire === 1) {
      at += 8;
    } else if (wire === 5) {
      at += 4;
    } else {
      return null;
    }
  }
  return null;
}

/** RMS of 16-bit little-endian PCM, on the 0..1 scale an AnalyserNode reports. */
export function pcm16Rms(bytes) {
  const count = Math.floor(bytes.length / 2);
  if (!count) return 0;
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    const sample = bytes.readInt16LE(i * 2) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / count);
}

/**
 * What one binary frame from the voice-bot was, reduced to what a verdict
 * needs. `pipecat.Frame` is a oneof: 1 text, 2 audio, 3 transcription,
 * 4 message (an RTVI JSON string in its field 1). The words of a transcript or
 * of the bot's speech are counted, never kept.
 */
export function decodeVoiceFrame(payload) {
  const bytes = payload instanceof Uint8Array ? payload : Buffer.from(payload ?? []);
  let fields;
  try {
    fields = readFields(bytes);
  } catch {
    return { kind: "unknown" };
  }
  if (fields.has(2)) {
    let audio = Buffer.alloc(0);
    let sampleRate = null;
    try {
      const inner = fields.get(2);
      audio = Buffer.from(readFields(inner).get(3) ?? []);
      sampleRate = readVarintField(inner, 4);
    } catch {
      /* counted as empty */
    }
    return { kind: "audio", audioBytes: audio.length, sampleRate, rms: pcm16Rms(audio) };
  }
  if (fields.has(4)) {
    let message;
    try {
      const data = readFields(fields.get(4)).get(1);
      message = JSON.parse(Buffer.from(data ?? []).toString("utf8"));
    } catch {
      return { kind: "message", rtvi: null };
    }
    const type = typeof message?.type === "string" ? message.type : "unknown";
    const text = typeof message?.data?.text === "string" ? message.data.text : "";
    const rtvi = { type, words: text.trim() ? text.trim().split(/\s+/).length : 0 };
    if (type === "error" || type === "bot-error") {
      if (typeof message?.data?.code === "string") rtvi.code = message.data.code.slice(0, 60);
      rtvi.terminal = message?.data?.terminal === true;
    }
    return { kind: "message", rtvi };
  }
  if (fields.has(1)) return { kind: "text" };
  if (fields.has(3)) return { kind: "transcription" };
  return { kind: "unknown" };
}

// ── Content-Security-Policy ──────────────────────────────────────────────────

/** A served CSP header as { directive: [sources] }. */
export function parseCsp(header) {
  const policy = {};
  for (const part of String(header ?? "").split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) policy[name.toLowerCase()] = sources;
  }
  return policy;
}

/**
 * The violations that bear on a voice call: anything refused under
 * connect-src (a fetch or a socket), and anything else refused on the voice
 * host. An inline-script report elsewhere on the page is a separate defect and
 * does not decide this arm.
 */
export function voiceViolations(violations, voiceHost) {
  return violations.filter((v) => {
    const directive = String(v.directive ?? "");
    if (directive.startsWith("connect-src")) return true;
    if (!voiceHost) return false;
    try {
      return new URL(v.blocked).host === voiceHost;
    } catch {
      return false;
    }
  });
}

// ── Sockets ──────────────────────────────────────────────────────────────────

// The voice-bot's audio socket is `/ws/<session id>` under its public URL
// (docs/technical/subsystems/voice.md), so the path ends in one `/ws/<id>`
// segment pair whatever prefix the public URL carries.
const VOICE_SOCKET_PATH_RE = /\/ws\/[^/]+$/;

/**
 * Which of the page's sockets a WebSocket URL is: "voice" for a call's audio
 * socket, "runtime" for the web UI's runtime socket, "other" for anything else.
 *
 * The audio socket is recognised by its own path, wherever it is served: on
 * Kubernetes `wss://voice.<cluster>/voice-bot/ws/<id>`, on a bare-metal host
 * such as mai `wss://<tenant host>/voice-bot/ws/<id>`. The runtime socket is
 * any other socket on the tenant host, which is `/ws` on Kubernetes and the
 * bare origin `/` on a bare-metal host. A socket that is neither is not a
 * voice socket, so it cannot stand in for the call.
 */
export function classifySocket(rawUrl, tenantHost) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    return "other";
  }
  if (url.protocol !== "wss:" && url.protocol !== "ws:") return "other";
  if (VOICE_SOCKET_PATH_RE.test(url.pathname)) return "voice";
  if (url.host === tenantHost) return "runtime";
  return "other";
}

// ── The agent's first-run turns ──────────────────────────────────────────────

/**
 * The chat a page path shows, as its session key: `/chat/agent/<id>/aa/<uuid>`
 * is `agent:<id>:aa:<uuid>` (the UI's own `parseChatRoute` rule); a new chat's
 * `/chat/<id>` has none yet.
 */
export function sessionKeyFromChatPath(pathname) {
  const segments = String(pathname ?? "")
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  if (segments[0]?.toLowerCase() !== "chat" || segments[1] !== "agent" || segments.length < 4) return null;
  return segments.slice(1).join(":");
}

/**
 * Records an agent run's lifecycle from one runtime frame: `turns` maps a run
 * id to `{ sessionKey, startedAt, endedAt }`, for runs in the agent's own
 * sessions (`agent:<agentId>:...`). Only ids, phases and times are kept, never
 * the text a frame carries. Returns true when the frame was such an event.
 */
export function noteRunLifecycle(turns, payload, agentId, now = Date.now()) {
  if (typeof payload !== "string" || !payload.includes('"lifecycle"')) return false;
  let frame;
  try {
    frame = JSON.parse(payload);
  } catch {
    return false;
  }
  const event = frame?.type === "event" && frame.event === "agent" ? frame.payload : null;
  if (!event || event.stream !== "lifecycle" || typeof event.runId !== "string") return false;
  const sessionKey = typeof event.sessionKey === "string" ? event.sessionKey.toLowerCase() : "";
  if (!sessionKey.startsWith(`agent:${String(agentId).toLowerCase()}:`)) return false;
  const phase = event.data?.phase;
  const turn = turns.get(event.runId) ?? { sessionKey, startedAt: null, endedAt: null };
  if (phase === "start" && turn.startedAt === null) turn.startedAt = now;
  // An error with a fallback pending is the same run moving to its next model.
  if (phase === "end" || (phase === "error" && event.data?.fallbackPending !== true)) {
    if (turn.startedAt === null) turn.startedAt = now;
    turn.endedAt = now;
  }
  turns.set(event.runId, turn);
  return true;
}

/**
 * What one click on "Voice call" has done so far. `call` once the page asked
 * the runtime for a voice session, opened the microphone or moved to a voice
 * URL. `setup-turn` when instead a run of the agent started, after the click,
 * in the chat the page now shows: the button places no call for an agent with
 * no voice, it sends a chat message that has the agent pick one, and a brand-new
 * agent's first message runs its first-run (hatch) turn. `nothing` otherwise.
 */
export function classifyClick({ clickAt, voiceRequestAt = null, voiceUrlAt = null, micAt = null, pageSessionKey = null, turns }) {
  if ((voiceRequestAt !== null && voiceRequestAt >= clickAt) || voiceUrlAt !== null || (micAt !== null && micAt >= clickAt)) {
    return { kind: "call" };
  }
  const chat = pageSessionKey ? pageSessionKey.toLowerCase() : null;
  if (chat && !chat.split(":").includes("voice")) {
    for (const [runId, turn] of turns ?? new Map()) {
      if (turn.sessionKey === chat && turn.startedAt !== null && turn.startedAt >= clickAt) return { kind: "setup-turn", runId };
    }
  }
  return { kind: "nothing" };
}

/** True while any run in the session has started and not ended. */
export function sessionBusy(turns, sessionKey) {
  const chat = String(sessionKey ?? "").toLowerCase();
  for (const turn of turns?.values() ?? []) {
    if (turn.sessionKey === chat && turn.startedAt !== null && turn.endedAt === null) return true;
  }
  return false;
}

// ── Transcript ───────────────────────────────────────────────────────────────

function textOf(message) {
  if (typeof message?.content === "string") return message.content;
  if (typeof message?.text === "string") return message.text;
  if (Array.isArray(message?.content)) {
    return message.content
      .filter((block) => block?.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
}

/**
 * Count the turns of a voice session from `chat.history.page` rows: a spoken
 * user turn, and an assistant turn with words in it that comes after one. A
 * typed runtime entry is a user-role row too (the call-start and call-ended
 * cards, the component versions note), marked by a top-level `playerOneSystem`
 * or an `__playerOne.kind`; it, a hidden synthetic input (`[[oc:...]]`) and a
 * peer's row are not the caller speaking, and the prime turn's reply comes
 * before any user turn, so none of them can stand in for the call. Only counts
 * leave this function.
 */
export function countVoiceTurns(messages) {
  let userTurns = 0;
  let assistantAfterUser = 0;
  let seenUser = false;
  for (const message of Array.isArray(messages) ? messages : []) {
    const meta = message?.__playerOne ?? {};
    const text = textOf(message).trim();
    if (message?.role === "user") {
      if (meta.kind || message?.playerOneSystem || !text || text.startsWith("[[oc:")) continue;
      if (message?.provenance?.kind === "remote_peer") continue;
      userTurns += 1;
      seenUser = true;
    } else if (message?.role === "assistant" && seenUser && text) {
      assistantAfterUser += 1;
    }
  }
  return { userTurns, assistantAfterUser };
}

// ── Audio energy ─────────────────────────────────────────────────────────────

/** RMS as dBFS, for evidence lines. */
export function dbfs(rms) {
  return rms >= 0.00003 ? `${(20 * Math.log10(rms)).toFixed(0)} dBFS` : "silent";
}

/**
 * Summarise sampled levels between `fromMs` and `untilMs`. Samples are
 * `[wallClockMs, rms]`. A page's timers do not keep time in headless Chromium
 * (a 50 ms interval fires every 100 to 200 ms), so each sample stands for the
 * real time since the one before it, capped at `maxGapMs` so a stall does not
 * count as sound. The first sample in range stands for `firstMs`.
 */
export function summariseEnergy(samples, { fromMs = -Infinity, untilMs = Infinity, threshold, maxGapMs = 250, firstMs = 50 }) {
  let voicedMs = 0;
  let firstAt = null;
  let lastAt = null;
  let peak = 0;
  let previous = null;
  for (const [at, rms] of samples) {
    if (at < fromMs || at > untilMs) {
      previous = at;
      continue;
    }
    const span = previous === null || previous < fromMs ? firstMs : Math.min(at - previous, maxGapMs);
    previous = at;
    if (rms > peak) peak = rms;
    if (rms >= threshold) {
      voicedMs += span;
      if (firstAt === null) firstAt = at;
      lastAt = at;
    }
  }
  return { voicedMs, firstAt, lastAt, peak };
}

/** RTVI events that open and close the bot's speech, and those that carry its words. */
export const SPEECH_STARTS = new Set(["bot-tts-started", "bot-started-speaking"]);
export const SPEECH_STOPS = new Set(["bot-tts-stopped", "bot-stopped-speaking"]);
export const BOT_WORDS = new Set(["bot-tts-text", "bot-output"]);

/**
 * When the bot was speaking, from its own RTVI events: each window opens at a
 * TTS (or speaking) start and closes at the next stop, plus `lagMs` for the
 * page's jitter buffer to play out what had already arrived. The bot's hold
 * sound and its send beep play outside these windows, which is the point: they
 * are as loud as speech, so energy alone cannot tell them from a reply. A
 * window still open at `endMs` closes there.
 */
export function speechWindows(events, { fromMs = -Infinity, endMs, lagMs = 1500 }) {
  const windows = [];
  let open = null;
  for (const event of [...events].sort((a, b) => a.at - b.at)) {
    if (SPEECH_STARTS.has(event.type) && open === null && event.at >= fromMs) open = event.at;
    else if (SPEECH_STOPS.has(event.type) && open !== null) {
      windows.push([open, event.at + lagMs]);
      open = null;
    }
  }
  if (open !== null) windows.push([open, Math.max(open, endMs)]);
  // Merge overlaps so a stop-then-start inside the lag is counted once.
  const merged = [];
  for (const window of windows) {
    const last = merged[merged.length - 1];
    if (last && window[0] <= last[1]) last[1] = Math.max(last[1], window[1]);
    else merged.push([...window]);
  }
  return merged;
}

/** summariseEnergy over several windows, added up. */
export function energyInWindows(samples, windows, options) {
  const total = { voicedMs: 0, firstAt: null, lastAt: null, peak: 0 };
  for (const [fromMs, untilMs] of windows) {
    const part = summariseEnergy(samples, { ...options, fromMs, untilMs });
    total.voicedMs += part.voicedMs;
    total.peak = Math.max(total.peak, part.peak);
    if (part.firstAt !== null && total.firstAt === null) total.firstAt = part.firstAt;
    if (part.lastAt !== null) total.lastAt = part.lastAt;
  }
  return total;
}

// ── Verdict ──────────────────────────────────────────────────────────────────

export const PASS = "PASS";
export const FAIL = "FAIL";
export const NOT_RUN = "NOT RUN";

/** 0 when nothing failed, 1 on any FAIL, 2 for a diagnostic run that can never be a verdict. */
export function exitCodeFor(rows, { diagnostic = false } = {}) {
  if (rows.some((row) => row.result === FAIL)) return 1;
  if (diagnostic) return 2;
  return 0;
}

/**
 * The table. A NOT RUN row must say why, and every row's evidence passes
 * through the redactor, so a secret that reached an evidence string by
 * accident still does not reach the terminal.
 */
export function renderTable(rows, secrets = []) {
  for (const row of rows) {
    if (row.result === NOT_RUN && !String(row.evidence ?? "").trim()) {
      throw new Error(`arm "${row.arm}" is NOT RUN without a reason`);
    }
  }
  const armWidth = Math.max(3, ...rows.map((row) => row.arm.length));
  const resultWidth = Math.max(6, ...rows.map((row) => row.result.length));
  const line = (arm, result, evidence) => `${arm.padEnd(armWidth)}  ${result.padEnd(resultWidth)}  ${evidence}`;
  return [
    line("ARM", "RESULT", "EVIDENCE"),
    line("-".repeat(armWidth), "-".repeat(resultWidth), "--------"),
    ...rows.map((row) => line(row.arm, row.result, redactText(row.evidence, secrets))),
  ].join("\n");
}
