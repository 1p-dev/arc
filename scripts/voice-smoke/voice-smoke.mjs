#!/usr/bin/env node
/**
 * voice-smoke.mjs -- one live voice call on a tenant, unattended, with a verdict.
 *
 * Signs a headless Chromium in to the tenant's web UI, starts a voice call from
 * a new chat's composer, speaks a short request into a fake microphone, listens
 * for the bot's answer, hangs up, and prints a PASS / FAIL / NOT RUN table.
 * Exit 1 on any FAIL. Written for the shakedown rule "one live voice call on a
 * Kubernetes tenant": only the Kubernetes UI container serves the real
 * Content-Security-Policy, so a call anywhere else proves nothing about it (#903).
 *
 * Usage (the host and the token file normally come from a private env file):
 *
 *   node --env-file=<private env file> scripts/voice-smoke/voice-smoke.mjs
 *   node scripts/voice-smoke/voice-smoke.mjs --host <tenant-host> --gateway-token-file <path>
 *
 *   --host <host>               Tenant host (env VOICE_SMOKE_HOST). https is assumed.
 *   --gateway-token-file <path> File holding the tenant's runtime token (env
 *                               VOICE_SMOKE_GATEWAY_TOKEN_FILE). Needed only when the
 *                               profile is not signed in yet; see "Sign-in" below.
 *   --agent <id>                Agent to call (default main).
 *   --profile <dir>             Browser profile (env VOICE_SMOKE_PROFILE). Default
 *                               ~/.local/state/player-one-voice-smoke/<host>.
 *   --listen <seconds>          How long to wait for the reply after the request
 *                               has been spoken (default 30).
 *   --lead <seconds>            Silence before the request (default 6).
 *   --wav <file>                The spoken request (default request.wav beside this
 *                               script; 16-bit PCM).
 *   --no-call                   Sign in, check the microphone and the call button, and
 *                               stop. Exits 2: it is a check of the rig, not a verdict.
 *   --bypass-csp                Diagnostic: tell Chromium to ignore the page's CSP, so
 *                               the rest of the call can be exercised on a build the CSP
 *                               breaks. The CSP arm is NOT RUN and the run exits 2.
 *   --json                      Print the result as JSON instead of the table.
 *   --verbose                   After the table, print the call's timeline: levels on
 *                               the wire, at the page's playback and at its microphone,
 *                               and the voice-bot's event types, by half second.
 *   --headed                    Show the browser.
 *
 * ── Sign-in ─────────────────────────────────────────────────────────────────
 * The profile holds a paired device of the tenant's web UI, so a signed-in
 * profile needs no credential at all. When it is not signed in (first run, or
 * its device was revoked), the script mints ONE single-use bootstrap token with
 * `POST /__jobs__/device-bootstrap/issue`, which accepts only the runtime token,
 * puts it where the web UI keeps its connection settings, and reloads. The UI
 * redeems it, the runtime auto-approves the pairing (a bootstrap token is itself
 * the proof), and the profile keeps the device token it is handed. That is one
 * row on the tenant's Devices page, `player-one-control-ui` with role operator,
 * reused by every later run. It is the same authority the runtime token already
 * carries, in a weaker form that can be revoked on its own. Deleting the profile
 * and running again pairs a second device: revoke the old row first.
 *
 * ── What it prints, and what it never prints ─────────────────────────────────
 * Arms, verdicts and evidence: URLs without their query strings, CSP directives,
 * levels, counts and timings. Never a token, key, cookie or link that carries one
 * (every printed string passes the redactor, which also knows the secrets this
 * run handled), and never conversation content: the transcript arm counts turns
 * inside the page and only the counts leave it.
 *
 * ── An agent nobody has called yet ──────────────────────────────────────────
 * Its first clicks run turns instead of a call: a brand-new agent's first-run
 * (hatch) turn, and a turn that picks its voice. The run lets each finish, opens
 * a new chat and clicks again, at most three times; the "agent setup" row says
 * what ran.
 *
 * ── Cost ────────────────────────────────────────────────────────────────────
 * A call that connects runs one short agent turn plus speech-to-text and
 * text-to-speech for a few seconds of audio: a few cents on the tenant's own
 * providers, and one more agent turn for each setup turn above. The call is
 * left in the agent's chat list as the record of the run.
 *
 * Exit codes: 0 no FAIL, 1 a FAIL, 2 a diagnostic run (--no-call, --bypass-csp),
 * 3 could not start (bad arguments, no Playwright, host unreachable).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  FAIL,
  NOT_RUN,
  PASS,
  countVoiceTurns,
  dbfs,
  decodeVoiceFrame,
  exitCodeFor,
  padWav,
  parseCsp,
  redactText,
  redactUrl,
  renderTable,
  summariseEnergy,
  speechWindows,
  energyInWindows,
  SPEECH_STARTS,
  SPEECH_STOPS,
  BOT_WORDS,
  classifyClick,
  classifySocket,
  noteRunLifecycle,
  sessionBusy,
  sessionKeyFromChatPath,
  voiceViolations,
} from "./lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

// ── Arguments ────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const has = (name) => argv.includes(name);
const flag = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at === -1 || at + 1 >= argv.length ? fallback : argv[at + 1];
};

if (has("--help") || has("-h")) {
  const header = readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0];
  console.log(header.replace(/^#!.*\n\/\*\*\n?/, "").replace(/^ \* ?/gm, ""));
  process.exit(0);
}

function startFailure(message) {
  console.error(`voice-smoke: ${message}`);
  process.exit(3);
}

const rawHost = String(flag("--host") ?? process.env.VOICE_SMOKE_HOST ?? "").trim();
if (!rawHost) startFailure("--host <tenant host> (or VOICE_SMOKE_HOST) is required");
const host = rawHost.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host)) startFailure(`--host is not a host name: ${redactText(rawHost)}`);
const origin = `https://${host}`;

const agent = String(flag("--agent", "main"));
if (!/^[A-Za-z0-9_-]+$/.test(agent)) startFailure("--agent must be an agent id");
const tokenFile = flag("--gateway-token-file") ?? process.env.VOICE_SMOKE_GATEWAY_TOKEN_FILE ?? null;
const profileDir = path.resolve(
  flag("--profile") ??
    process.env.VOICE_SMOKE_PROFILE ??
    path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "player-one-voice-smoke", host),
);
const listenSeconds = Number.parseFloat(flag("--listen", "30"));
const leadSeconds = Number.parseFloat(flag("--lead", "6"));
if (!(listenSeconds > 0) || !(leadSeconds >= 0)) startFailure("--listen and --lead take seconds");
const wavPath = path.resolve(flag("--wav") ?? path.join(HERE, "request.wav"));
const noCall = has("--no-call");
const bypassCsp = has("--bypass-csp");
const asJson = has("--json");
const headed = has("--headed");
const verbose = has("--verbose");

/** Every secret this run touches, so every printed line can be scrubbed of it. */
const secrets = new Set();
const say = (line) => {
  if (!asJson) console.log(redactText(line, [...secrets]));
};

// Levels are sampled in the page every STEP_MS (in practice every 100 to 200
// ms: headless Chromium's timers are coarse, so each sample is weighed by the
// real time it stands for, up to MAX_GAP_MS). "Audible" is -40 dBFS or more.
// The bot's reply must be audible for SPEECH_MIN_MS inside its own speech
// windows; a one-word answer is about half a second. A bot that reports no
// speech events is held to FALLBACK_REPLY_MIN_MS of any sound instead.
const STEP_MS = 50;
const MAX_GAP_MS = 250;
const AUDIBLE_RMS = 0.01;
const SPEECH_MIN_MS = 300;
const FALLBACK_REPLY_MIN_MS = 1000;
const REQUEST_MIN_MS = 1000;
const LEVELS = { threshold: AUDIBLE_RMS, maxGapMs: MAX_GAP_MS, firstMs: STEP_MS };
const VOICE_PATH_RE = new RegExp(`^/chat/agent/${agent}/voice/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, "i");
// An agent nobody has called yet answers its first clicks with turns, not a
// call (see "The agent's first-run turns" below). A click shows which within
// SETUP_DECIDE_MS; a setup turn may take SETUP_TURN_MS, and counts as over once
// the chat has had no open run for SETUP_SETTLE_MS. Three is the most a new
// agent has needed: its hatch turn, then the turn that picks its voice.
const SETUP_DECIDE_MS = 20_000;
const SETUP_TURN_MS = 240_000;
const SETUP_SETTLE_MS = 3_000;
const MAX_SETUP_TURNS = 3;

// ── Playwright ───────────────────────────────────────────────────────────────

function loadChromium() {
  const bases = [path.join(REPO, "ui/package.json"), path.join(REPO, "platform-tests/package.json"), path.join(process.cwd(), "package.json")];
  for (const base of bases) {
    for (const name of ["playwright", "playwright-core"]) {
      try {
        return createRequire(base)(name).chromium;
      } catch {
        /* try the next */
      }
    }
  }
  return null;
}

// ── In-page instruments ──────────────────────────────────────────────────────

/**
 * Runs before the app's own code on every load. It records CSP violations,
 * taps the voice client's playback worklet (`play-processor`) with an
 * AnalyserNode, taps the microphone stream the page opens, and samples both
 * every stepMs. It changes nothing the app sees: the tap is an extra output of
 * the same node, and the microphone stream is read, not cloned or replaced.
 */
function instrumentPage({ stepMs }) {
  if (window.top !== window || window.__vsmoke) return;
  const state = { csp: [], play: [], mic: [], gumAt: null, playTaps: 0, playRates: [], playStates: {} };
  window.__vsmoke = state;

  document.addEventListener(
    "securitypolicyviolation",
    (event) => {
      if (state.csp.length >= 50) return;
      state.csp.push({
        directive: event.effectiveDirective || event.violatedDirective || "",
        blocked: String(event.blockedURI || ""),
        at: Date.now(),
      });
    },
    true,
  );

  const playAnalysers = [];
  const micAnalysers = [];
  const Native = window.AudioWorkletNode;
  if (typeof Native === "function") {
    class TappedAudioWorkletNode extends Native {
      constructor(context, name, options) {
        super(context, name, options);
        if (name === "play-processor") {
          try {
            const analyser = context.createAnalyser();
            analyser.fftSize = 8192;
            this.connect(analyser);
            playAnalysers.push(analyser);
            state.playTaps += 1;
            state.playRates.push(context.sampleRate);
          } catch {
            /* an untapped call reads as silent, which fails the arm honestly */
          }
        }
      }
    }
    window.AudioWorkletNode = TappedAudioWorkletNode;
  }

  const devices = navigator.mediaDevices;
  if (devices && typeof devices.getUserMedia === "function") {
    const original = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (constraints) => {
      const stream = await original(constraints);
      if (constraints && constraints.audio && state.gumAt === null) {
        state.gumAt = Date.now();
        try {
          const context = new AudioContext();
          const analyser = context.createAnalyser();
          analyser.fftSize = 8192;
          context.createMediaStreamSource(stream).connect(analyser);
          micAnalysers.push(analyser);
        } catch {
          /* the request arm then reads silent */
        }
      }
      return stream;
    };
  }

  const buffers = new Map();
  const loudest = (analysers) => {
    let max = 0;
    for (const analyser of analysers) {
      if (!buffers.has(analyser.fftSize)) buffers.set(analyser.fftSize, new Float32Array(analyser.fftSize));
      const buffer = buffers.get(analyser.fftSize);
      analyser.getFloatTimeDomainData(buffer);
      let sum = 0;
      for (let i = 0; i < buffer.length; i += 1) sum += buffer[i] * buffer[i];
      const rms = Math.sqrt(sum / buffer.length);
      if (rms > max) max = rms;
    }
    return max;
  };
  setInterval(() => {
    const now = Date.now();
    if (playAnalysers.length && state.play.length < 20000) {
      state.play.push([now, loudest(playAnalysers)]);
      const contextState = playAnalysers[playAnalysers.length - 1].context.state;
      state.playStates[contextState] = (state.playStates[contextState] ?? 0) + 1;
    }
    if (micAnalysers.length && state.mic.length < 20000) state.mic.push([now, loudest(micAnalysers)]);
  }, stepMs);
}

// ── Run ──────────────────────────────────────────────────────────────────────

const rows = [];
const row = (arm, result, evidence) => rows.push({ arm, result, evidence });
const info = { host, agent, startedAt: new Date().toISOString(), runtimeVersion: null, sessionKey: null, mode: noCall ? "no-call" : bypassCsp ? "bypass-csp" : "call" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const chromium = loadChromium();
if (!chromium) startFailure("Playwright is not resolvable: link ui/node_modules from the main checkout");
if (!existsSync(wavPath)) startFailure(`no spoken request at ${wavPath}`);

let padded;
try {
  padded = padWav(readFileSync(wavPath), leadSeconds, 3);
} catch (error) {
  startFailure(`the spoken request is not usable: ${error.message}`);
}
const scratch = mkdtempSync(path.join(os.tmpdir(), "player-one-voice-smoke-"));
const fakeMic = path.join(scratch, "request.wav");
writeFileSync(fakeMic, padded.buffer);
const speechMs = padded.speechSeconds * 1000;

// Reachability first, so a dead host is exit 3 rather than a table of FAILs.
try {
  const probe = await fetch(`${origin}/`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(15_000) });
  await probe.body?.cancel();
} catch (error) {
  rmSync(scratch, { recursive: true, force: true });
  startFailure(`cannot reach ${origin}: ${redactText(error.cause?.code ?? error.message)}`);
}

// The profile holds a paired operator device's token: private to this user.
mkdirSync(profileDir, { recursive: true, mode: 0o700 });
const launchOptions = {
  headless: !headed,
  viewport: { width: 1280, height: 900 },
  permissions: ["microphone"],
  bypassCSP: bypassCsp,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${fakeMic}%noloop`,
    "--autoplay-policy=no-user-gesture-required",
  ],
};

let context;
try {
  // The full Chromium build in new headless mode is the closest thing to the
  // browser an operator uses; the headless shell is the fallback.
  try {
    context = await chromium.launchPersistentContext(profileDir, { ...launchOptions, channel: "chromium" });
  } catch {
    context = await chromium.launchPersistentContext(profileDir, launchOptions);
  }
} catch (error) {
  rmSync(scratch, { recursive: true, force: true });
  const busy = /ProcessSingleton|SingletonLock|profile.*in use/i.test(String(error.message));
  startFailure(busy ? `the profile ${profileDir} is in use by another run` : `cannot start Chromium: ${redactText(error.message).slice(0, 300)}`);
}

let interrupted = false;
let timeline = null;
process.once("SIGINT", () => {
  interrupted = true;
});

try {
  await context.addInitScript(instrumentPage, { stepMs: STEP_MS });
  const page = context.pages()[0] ?? (await context.newPage());

  // ── Passive observers ──────────────────────────────────────────────────────
  const seen = {
    rpcIds: new Map(),
    voiceStart: null,
    voiceRequestAt: null,
    voiceEndSentAt: null,
    // The agent's runs by id: session, start and end times only.
    turns: new Map(),
    voiceSockets: [],
    rtvi: [],
    consoleCsp: [],
    failed: [],
  };
  page.on("websocket", (ws) => {
    const kind = classifySocket(ws.url(), host);
    if (kind === "other") return;
    if (kind === "runtime") {
      // The runtime socket: watch only the voice methods, and keep only what
      // a verdict needs from their answers. The start answer carries a voice
      // token; it is added to the redactor and dropped.
      ws.on("framesent", ({ payload }) => {
        if (typeof payload !== "string" || !payload.includes('"voice.session.')) return;
        try {
          const frame = JSON.parse(payload);
          if (frame?.type === "req" && typeof frame.method === "string" && frame.method.startsWith("voice.session.")) {
            seen.rpcIds.set(frame.id, frame.method);
            if (frame.method === "voice.session.start") seen.voiceRequestAt = Date.now();
            if (frame.method === "voice.session.end" && seen.voiceEndSentAt === null) seen.voiceEndSentAt = Date.now();
          }
        } catch {
          /* not JSON */
        }
      });
      ws.on("framereceived", ({ payload }) => {
        if (noteRunLifecycle(seen.turns, payload, agent)) return;
        if (typeof payload !== "string" || !seen.rpcIds.size) return;
        let frame;
        try {
          frame = JSON.parse(payload);
        } catch {
          return;
        }
        const method = frame?.type === "res" ? seen.rpcIds.get(frame.id) : undefined;
        if (method !== "voice.session.start") return;
        const body = frame.payload ?? {};
        for (const key of ["voiceToken", "token", "gatewayToken"]) {
          if (typeof body[key] === "string") secrets.add(body[key]);
        }
        let voiceHost = null;
        try {
          voiceHost = body.voiceBotUrl ? new URL(body.voiceBotUrl).host : null;
        } catch {
          /* left null */
        }
        seen.voiceStart = {
          at: Date.now(),
          ok: frame.ok === true,
          code: frame.error?.code ?? null,
          sessionKey: typeof body.sessionKey === "string" ? body.sessionKey : null,
          voiceBotUrl: body.voiceBotUrl ? redactUrl(body.voiceBotUrl) : null,
          voiceHost,
        };
      });
      return;
    }
    const socket = { url: redactUrl(ws.url()), host: new URL(ws.url()).host, createdAt: Date.now(), firstFrameAt: null, closedAt: null, frames: 0, audioFrames: 0, wire: [], rates: new Set(), error: null };
    seen.voiceSockets.push(socket);
    ws.on("framereceived", ({ payload }) => {
      socket.frames += 1;
      if (socket.firstFrameAt === null) socket.firstFrameAt = Date.now();
      if (typeof payload === "string") return;
      const decoded = decodeVoiceFrame(payload);
      if (decoded.kind === "audio") {
        socket.audioFrames += 1;
        if (decoded.sampleRate) socket.rates.add(decoded.sampleRate);
        if (socket.wire.length < 50000) socket.wire.push([Date.now(), decoded.rms, decoded.audioBytes, decoded.sampleRate]);
      }
      else if (decoded.kind === "message" && decoded.rtvi) seen.rtvi.push({ at: Date.now(), ...decoded.rtvi });
    });
    ws.on("socketerror", (error) => {
      socket.error = redactText(String(error), [...secrets]).slice(0, 160);
    });
    ws.on("close", () => {
      socket.closedAt = Date.now();
    });
  });
  page.on("console", (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to (connect|load)|ERR_BLOCKED_BY/i.test(text) && seen.consoleCsp.length < 20) {
      seen.consoleCsp.push(redactText(text, [...secrets]).slice(0, 300));
    }
  });
  page.on("requestfailed", (request) => {
    if (seen.failed.length >= 50) return;
    let requestHost = null;
    try {
      requestHost = new URL(request.url()).host;
    } catch {
      /* left null */
    }
    seen.failed.push({ url: redactUrl(request.url()), host: requestHost, error: request.failure()?.errorText ?? "" });
  });

  const gatewayState = () =>
    page
      .evaluate(() => {
        const client = window.gatewayClient;
        let configured = false;
        let paired = false;
        try {
          const config = JSON.parse(localStorage.getItem("oc:gateway") || "{}");
          configured = Boolean(config.url && (config.bootstrapToken || config.sidecarToken || config.token));
          for (let i = 0; i < localStorage.length; i += 1) {
            if (/device-auth/i.test(localStorage.key(i) ?? "")) paired = true;
          }
        } catch {
          /* storage unreadable reads as signed out */
        }
        return { status: client?.status ?? null, version: client?.serverInfo?.version ?? null, configured, paired };
      })
      .catch(() => ({ status: null, version: null, configured: false, paired: false }));

  async function waitForConnected(ms) {
    const started = Date.now();
    let state = await gatewayState();
    while (state.status !== "connected" && Date.now() - started < ms && !interrupted) {
      // A page with no connection settings never connects; nothing to wait for.
      if (!state.configured && Date.now() - started > 3000) break;
      await sleep(500);
      state = await gatewayState();
    }
    return state;
  }

  /** One gateway call through the page's own signed-in client; only ok and the error code come back. */
  const pageRpcStatus = (method, params) =>
    page
      .evaluate(
        async ([m, p]) => {
          try {
            const response = await window.gatewayClient.request(m, p);
            return { ok: response.ok === true, code: response.error?.code ?? null };
          } catch (error) {
            return { ok: false, code: error?.code ?? String(error?.message ?? error).slice(0, 80) };
          }
        },
        [method, params],
      )
      .catch((error) => ({ ok: false, code: String(error.message).slice(0, 80) }));

  // ── Sign-in ────────────────────────────────────────────────────────────────
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded", timeout: 45_000 });
  let state = await waitForConnected(25_000);
  let signIn;
  if (state.status === "connected") {
    signIn = { result: PASS, evidence: "the profile's paired device connected; no credential used" };
  } else if (!tokenFile) {
    signIn = { result: FAIL, evidence: `not signed in (status ${state.status ?? "none"}) and no --gateway-token-file to mint a bootstrap token with` };
  } else {
    let runtimeToken = "";
    try {
      runtimeToken = readFileSync(path.resolve(tokenFile), "utf8").trim(); // secret-scan-ok: read from the private token file at run time
    } catch (error) {
      signIn = { result: FAIL, evidence: `cannot read the gateway token file: ${error.code ?? "unreadable"}` };
    }
    if (runtimeToken) {
      secrets.add(runtimeToken);
      const mintUrl = `${origin}/__jobs__/device-bootstrap/issue`;
      const post = (headers) =>
        fetch(mintUrl, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: "{}",
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
        }).then(
          async (response) => ({ status: response.status, body: await response.json().catch(() => ({})) }),
          (error) => ({ status: 0, body: { error: error.cause?.code ?? error.message } }),
        );
      // A mistyped host must not be handed the token. Ask without it first:
      // a Player One runtime answers this route 401 "unauthorized", and nothing
      // else is trusted with the token.
      const unauthenticated = await post({});
      const minted =
        unauthenticated.status === 401 && unauthenticated.body?.error === "unauthorized"
          ? await post({ authorization: `Bearer ${runtimeToken}` })
          : { status: -1, body: {} };
      if (minted.status === -1) {
        signIn = {
          result: FAIL,
          evidence: `${host} does not answer the bootstrap route like a Player One runtime (HTTP ${unauthenticated.status} without credentials), so the token was not sent`,
        };
      } else if (minted.status !== 200 || typeof minted.body?.token !== "string") {
        signIn = {
          result: FAIL,
          evidence: `bootstrap mint refused: HTTP ${minted.status}${minted.status === 401 ? " (the runtime token in the file is not this tenant's current one)" : ""}`,
        };
      } else {
        secrets.add(minted.body.token);
        await page.evaluate(
          ([key, value]) => localStorage.setItem(key, value),
          [
            "oc:gateway",
            JSON.stringify({ url: `wss://${host}/ws`, bootstrapToken: minted.body.token, sessionKey: "team-agent-main", language: "English" }), // secret-scan-ok: minted at run time, never printed
          ],
        );
        await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 });
        state = await waitForConnected(30_000);
        signIn =
          state.status === "connected" && state.paired
            ? { result: PASS, evidence: "minted one bootstrap token and paired this profile as a new operator device" }
            : { result: FAIL, evidence: `minted a bootstrap token but the UI did not connect (status ${state.status ?? "none"})` };
      }
    }
  }
  info.runtimeVersion = state.version;
  row("sign-in", signIn.result, signIn.evidence);

  const callArms = ["request spoken", "a. voice URL", "b. CSP and network", "c. bot spoke back", "d. transcript turns", "e. hang-up"];
  if (signIn.result !== PASS) {
    for (const arm of callArms) row(arm, NOT_RUN, "not signed in");
  } else {
    // ── The call page ────────────────────────────────────────────────────────
    // A new chat with the agent, its served CSP, and the composer's call button.
    async function openCallPage() {
      const response = await page.goto(`${origin}/chat/${agent}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      const servedCsp = parseCsp(response?.headers()["content-security-policy"] ?? "");
      const served = servedCsp["connect-src"] ? `connect-src ${servedCsp["connect-src"].join(" ")}` : "no CSP header served";
      await waitForConnected(25_000);
      // What the sign-in page logged is not the call's business.
      seen.consoleCsp.length = 0;
      seen.failed.length = 0;

      // A fresh profile meets the home announcement, a modal that hides the rest
      // of the page. Its dismissal lives in this browser's storage, so pressing
      // its own button changes nothing for anybody else. Only a dialog's own
      // dismiss buttons are pressed, never anything on the page behind it.
      const closed = [];
      for (let i = 0; i < 12 && closed.length < 3; i += 1) {
        const dialog = page.locator('[role="dialog"]').first();
        if (await dialog.isVisible().catch(() => false)) {
          const button = dialog.locator("button").filter({ hasText: /^(Got it|Dismiss|Close)$/ }).first();
          const title = ((await dialog.locator("h2").first().textContent().catch(() => "")) ?? "").trim().slice(0, 40);
          if (await button.click({ timeout: 3_000 }).then(() => true, () => false)) closed.push(title || "untitled");
        }
        await sleep(500);
      }

      // Found by its label rather than by role, because a modal still open would
      // hide it from the accessibility tree and read as "missing".
      const button = page.locator('button[aria-label="Voice call"]').first();
      const ready = await button
        .waitFor({ state: "visible", timeout: 30_000 })
        .then(async () => {
          for (let i = 0; i < 20; i += 1) {
            if (await button.isEnabled().catch(() => false)) return "enabled";
            await sleep(500);
          }
          return "disabled";
        })
        .catch(() => "missing");
      return { servedConnect: served, dismissed: closed, callButton: button, buttonReady: ready };
    }
    let { servedConnect, dismissed, callButton, buttonReady } = await openCallPage();

    if (noCall) {
      // Rig check: does the fake microphone speak the request, and is the call button there?
      await page.evaluate(async (holdMs) => {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        await new Promise((resolve) => setTimeout(resolve, holdMs));
        for (const track of stream.getTracks()) track.stop();
      }, leadSeconds * 1000 + speechMs + 1500);
      const probe = await page.evaluate(() => ({ mic: window.__vsmoke?.mic ?? [], gumAt: window.__vsmoke?.gumAt ?? null }));
      const mic = summariseEnergy(probe.mic, LEVELS);
      row(
        "request spoken",
        mic.voicedMs >= REQUEST_MIN_MS ? PASS : FAIL,
        `fake microphone: ${(mic.voicedMs / 1000).toFixed(1)} s audible, peak ${dbfs(mic.peak)}, first ${probe.gumAt && mic.firstAt ? ((mic.firstAt - probe.gumAt) / 1000).toFixed(1) : "-"} s after capture opened`,
      );
      row(
        "call button",
        buttonReady === "enabled" ? PASS : FAIL,
        `"Voice call" in the composer is ${buttonReady}${dismissed.length ? ` (dismissed: ${dismissed.join(", ")})` : ""}; served ${servedConnect}`,
      );
      for (const arm of callArms.slice(1)) row(arm, NOT_RUN, "--no-call");
    } else if (buttonReady !== "enabled") {
      row("request spoken", NOT_RUN, "no call was started");
      row("a. voice URL", FAIL, `the composer's "Voice call" button is ${buttonReady} on /chat/${agent}`);
      for (const arm of callArms.slice(2)) row(arm, NOT_RUN, "no call was started");
    } else {
      // ── The agent's first-run turns ────────────────────────────────────────
      // An agent nobody has called yet places no call on its first clicks. The
      // button sends a chat message instead when the agent has no voice (the
      // agent picks one), and a brand-new agent's first message runs its
      // first-run (hatch) turn whatever it says: on mai a new agent took three
      // clicks, and the smoke reported "voice.session.start never answered".
      // Each turn is needed once, so the run lets it finish, opens a new chat
      // and clicks again, at most MAX_SETUP_TURNS times. The turns stay in the
      // agent's chat list beside the call.
      const agentVoice = () =>
        page
          .evaluate(async (agentId) => {
            try {
              const response = await window.gatewayClient.request("voice.config.get", { agentId });
              if (!response.ok) return `unknown (${response.error?.code ?? "refused"})`;
              return response.payload?.config?.ttsVoiceId ? "assigned" : "not assigned";
            } catch {
              return "unknown";
            }
          }, agent)
          .catch(() => "unknown");
      const clickVoiceCall = async () => {
        const at = Date.now();
        await callButton.click();
        const consentDialog = page.getByRole("alertdialog").filter({ hasText: "Voice Mode (Beta)" });
        if (await consentDialog.waitFor({ state: "visible", timeout: 4_000 }).then(() => true, () => false)) {
          await consentDialog.getByRole("button", { name: "I understand" }).click();
          return { clickAt: at, consentAccepted: true };
        }
        return { clickAt: at, consentAccepted: false };
      };
      const clickOutcome = async (since) => {
        for (;;) {
          const pathname = new URL(page.url()).pathname;
          const micAt = await page.evaluate(() => window.__vsmoke?.gumAt ?? null).catch(() => null);
          const pageSessionKey = sessionKeyFromChatPath(pathname);
          const outcome = classifyClick({
            clickAt: since,
            voiceRequestAt: seen.voiceRequestAt,
            voiceUrlAt: VOICE_PATH_RE.test(pathname) ? Date.now() : null,
            micAt,
            pageSessionKey,
            turns: seen.turns,
          });
          if (outcome.kind !== "nothing" || Date.now() - since >= SETUP_DECIDE_MS || interrupted) return { ...outcome, pageSessionKey };
          await sleep(250);
        }
      };
      const waitForSetupTurn = async (sessionKey) => {
        const started = Date.now();
        let quietSince = null;
        while (Date.now() - started < SETUP_TURN_MS && !interrupted) {
          if (sessionBusy(seen.turns, sessionKey)) quietSince = null;
          else if (quietSince === null) quietSince = Date.now();
          else if (Date.now() - quietSince >= SETUP_SETTLE_MS) return quietSince - started;
          await sleep(500);
        }
        return null;
      };

      const voiceBefore = await agentVoice();
      const setupTurns = [];
      let setupFailure = null;
      let click = await clickVoiceCall();
      let consentAccepted = click.consentAccepted;
      let outcome = await clickOutcome(click.clickAt);
      while (outcome.kind === "setup-turn" && !setupFailure) {
        if (setupTurns.length >= MAX_SETUP_TURNS) {
          setupFailure = `click ${setupTurns.length + 1} ran another setup turn`;
          break;
        }
        const tookMs = await waitForSetupTurn(outcome.pageSessionKey);
        setupTurns.push(tookMs);
        if (tookMs === null) {
          setupFailure = `setup turn ${setupTurns.length} did not finish within ${SETUP_TURN_MS / 1000} s`;
          break;
        }
        ({ servedConnect, dismissed, callButton, buttonReady } = await openCallPage());
        if (buttonReady !== "enabled") {
          setupFailure = `after setup turn ${setupTurns.length} the composer's "Voice call" button is ${buttonReady}`;
          break;
        }
        click = await clickVoiceCall();
        consentAccepted ||= click.consentAccepted;
        outcome = await clickOutcome(click.clickAt);
      }
      const voiceAfter = setupTurns.length ? await agentVoice() : voiceBefore;
      const setupEvidence = setupTurns.length
        ? `${setupTurns.length} click(s) ran the agent's first-run turns instead of a call (${setupTurns.map((ms) => (ms === null ? "unfinished" : `${(ms / 1000).toFixed(0)} s`)).join(", ")}); voice ${voiceBefore} before them, ${voiceAfter} after`
        : `no setup turn ran; the agent's voice is ${voiceBefore}`;
      if (setupFailure) {
        row("agent setup", FAIL, `${setupFailure}; ${setupEvidence}. Call this agent once by hand, or pick one whose setup is done (--agent)`);
        for (const arm of callArms) row(arm, NOT_RUN, "the agent's first-run turns did not finish, so no call was placed");
      } else {
        row(
          "agent setup",
          outcome.kind === "call" ? PASS : NOT_RUN,
          outcome.kind === "call" ? `the last click placed the call; ${setupEvidence}` : `the click started neither a call nor a turn (see a.); ${setupEvidence}`,
        );

        // ── The call ───────────────────────────────────────────────────────────
        const clickAt = click.clickAt;
        const consent = consentAccepted ? "accepted" : "not shown (already acknowledged in this profile)";

        const pageInstruments = () =>
          page
            .evaluate(() => {
              const s = window.__vsmoke ?? {};
              return {
                csp: s.csp ?? [],
                play: s.play ?? [],
                mic: s.mic ?? [],
                gumAt: s.gumAt ?? null,
                playTaps: s.playTaps ?? 0,
                playRates: s.playRates ?? [],
                playStates: s.playStates ?? {},
              };
            })
            .catch(() => ({ csp: [], play: [], mic: [], gumAt: null, playTaps: 0, playRates: [], playStates: {} }));

        let urlAt = null;
        let voicePath = null;
        let deadline = clickAt + (leadSeconds * 1000 + speechMs) + listenSeconds * 1000 + 10_000;
        let instruments = await pageInstruments();
        while (Date.now() < deadline && !interrupted) {
          await sleep(250);
          const pathname = new URL(page.url()).pathname;
          if (urlAt === null && VOICE_PATH_RE.test(pathname)) {
            urlAt = Date.now();
            voicePath = pathname;
          }
          instruments = await pageInstruments();
          if (instruments.gumAt) deadline = instruments.gumAt + leadSeconds * 1000 + speechMs + listenSeconds * 1000;
          // The page ended the call itself and no audio ever flowed: nothing more will happen.
          if (seen.voiceEndSentAt && !seen.voiceSockets.some((s) => s.frames > 0 && s.closedAt === null)) break;
          // The bot has answered the caller, finished speaking, and the page
          // has had time to play out what it was sent.
          const accepted = seen.rtvi.find((m) => m.type === "user-llm-text");
          if (accepted) {
            const speech = seen.rtvi.filter((m) => m.at >= accepted.at && (SPEECH_STARTS.has(m.type) || SPEECH_STOPS.has(m.type)));
            const last = speech[speech.length - 1];
            const spoke = speech.some((m) => SPEECH_STARTS.has(m.type));
            const words = seen.rtvi.some((m) => BOT_WORDS.has(m.type) && m.at >= accepted.at && m.words > 0);
            if (spoke && words && last && SPEECH_STOPS.has(last.type) && Date.now() - last.at > 2500) break;
          }
        }
        const listenEndedAt = Date.now();

        const sessionKey = seen.voiceStart?.sessionKey ?? (voicePath ? voicePath.split("/").slice(2).join(":") : null);
        info.sessionKey = sessionKey;
        // The call's socket: the one still open if the call reconnected, else
        // the first that carried anything. Only audio sockets are listed here.
        const voiceSocket =
          seen.voiceSockets.find((s) => s.frames > 0 && s.closedAt === null) ??
          seen.voiceSockets.find((s) => s.frames > 0) ??
          seen.voiceSockets[0] ??
          null;
        const voiceHost = seen.voiceStart?.voiceHost ?? voiceSocket?.host ?? null;
        const everLive = Boolean(voiceSocket && voiceSocket.frames > 0);
        const endedEarly =
          seen.voiceEndSentAt && !everLive ? `the page ended the call ${((seen.voiceEndSentAt - clickAt) / 1000).toFixed(1)} s after the click` : null;

        timeline = { clickAt, instruments, voiceSocket, rtvi: seen.rtvi, voiceEndSentAt: seen.voiceEndSentAt, urlAt };

        // ── Request spoken ─────────────────────────────────────────────────────
        const requestEndAt = instruments.gumAt ? instruments.gumAt + leadSeconds * 1000 + speechMs : null;
        if (!instruments.gumAt) {
          row("request spoken", NOT_RUN, "the page never opened the microphone, so the call failed before capture");
        } else {
          const mic = summariseEnergy(instruments.mic, { ...LEVELS, fromMs: instruments.gumAt });
          row(
            "request spoken",
            mic.voicedMs >= REQUEST_MIN_MS ? PASS : FAIL,
            `${(mic.voicedMs / 1000).toFixed(1)} s audible at the page's microphone, peak ${dbfs(mic.peak)}`,
          );
        }

        // ── a. URL ─────────────────────────────────────────────────────────────
        row(
          "a. voice URL",
          urlAt ? PASS : FAIL,
          urlAt
            ? `${voicePath} ${((urlAt - clickAt) / 1000).toFixed(1)} s after the click (consent dialog ${consent})`
            : `URL stayed ${new URL(page.url()).pathname}; ${endedEarly ?? `no voice URL within ${((listenEndedAt - clickAt) / 1000).toFixed(0)} s`} (consent dialog ${consent}; voice.session.start ${seen.voiceStart ? (seen.voiceStart.ok ? "ok" : `refused ${seen.voiceStart.code}`) : "never answered"})`,
        );

        // ── b. CSP and network ─────────────────────────────────────────────────
        const violations = voiceViolations(instruments.csp, voiceHost);
        // A request the page itself cancelled (ERR_ABORTED, e.g. a status poll
        // at hang-up) is not a block.
        const blocked = seen.failed.filter(
          (f) => !/ERR_ABORTED/i.test(f.error) && ((voiceHost && f.host === voiceHost) || /BLOCKED_BY/i.test(f.error)),
        );
        if (bypassCsp) {
          row("b. CSP and network", NOT_RUN, `--bypass-csp: Chromium ignored the page's CSP, so it was not tested (served ${servedConnect})`);
        } else if (violations.length || blocked.length || seen.consoleCsp.some((line) => /Refused to connect/i.test(line))) {
          const named = [
            ...violations.map((v) => `${v.directive} refused ${redactUrl(v.blocked)}`),
            ...blocked.map((f) => `${f.url} failed ${f.error}`),
          ];
          const unique = [...new Set(named)].slice(0, 3);
          row(
            "b. CSP and network",
            FAIL,
            `${unique.join("; ") || seen.consoleCsp[0]} (served ${servedConnect})`,
          );
        } else if (!voiceSocket || voiceSocket.frames === 0) {
          row(
            "b. CSP and network",
            FAIL,
            `no violation, but no voice socket carried traffic either${voiceSocket?.error ? ` (${voiceSocket.error})` : ""} (served ${servedConnect})`,
          );
        } else {
          row(
            "b. CSP and network",
            PASS,
            `${voiceSocket.url} carried ${voiceSocket.frames} frames (${voiceSocket.audioFrames} audio); no CSP violation or blocked request (served ${servedConnect})`,
          );
        }

        // ── c. Bot spoke back ──────────────────────────────────────────────────
        const accepted = seen.rtvi.find((m) => m.type === "user-llm-text");
        const stoppedSpeaking = seen.rtvi.find((m) => m.type === "user-stopped-speaking");
        const reference = accepted
          ? { at: accepted.at, label: "caller's turn was accepted" }
          : stoppedSpeaking
            ? { at: stoppedSpeaking.at, label: "caller stopped speaking" }
            : requestEndAt
              ? { at: requestEndAt, label: "request ended" }
              : { at: clickAt, label: "click" };
        const listenUntil = Math.min(reference.at + listenSeconds * 1000, listenEndedAt);
        const windows = speechWindows(seen.rtvi, { fromMs: reference.at, endMs: listenUntil, lagMs: 1500 }).filter(([start]) => start <= listenUntil);
        const speechEventsSeen = seen.rtvi.some((m) => SPEECH_STARTS.has(m.type));
        const spoken = energyInWindows(instruments.play, windows, LEVELS);
        const anySound = summariseEnergy(instruments.play, { ...LEVELS, fromMs: reference.at, untilMs: listenUntil });
        const otherSoundMs = Math.max(0, anySound.voicedMs - spoken.voicedMs);
        const words = seen.rtvi.filter((m) => BOT_WORDS.has(m.type) && m.at >= reference.at).reduce((sum, m) => sum + m.words, 0);
        // The bot's own audio as it arrived, before the page played it, inside
        // the same windows: a frame counts for the time its samples last.
        const inWindows = (at) => windows.some(([start, end]) => at >= start && at <= end);
        const wireSpokenMs = (voiceSocket?.wire ?? [])
          .filter(([at, rms]) => rms >= AUDIBLE_RMS && inWindows(at))
          .reduce((sum, [, , bytes, rate]) => sum + (rate ? (bytes / 2 / rate) * 1000 : 0), 0);
        const botErrors = seen.rtvi.filter((m) => m.type === "error" || m.type === "bot-error").map((m) => m.code ?? "error");
        const errorsNote = botErrors.length ? `; bot errors: ${[...new Set(botErrors)].join(", ")}` : "";
        const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
        if (instruments.playTaps === 0) {
          row("c. bot spoke back", FAIL, `no voice audio reached the page: the call's playback never started${endedEarly ? ` (${endedEarly})` : ` within ${listenSeconds} s`}${errorsNote}`);
        } else if (!speechEventsSeen) {
          // An older bot that reports no speech events: any sound will have to
          // do, and a hold sound would pass too, which the evidence says.
          row(
            "c. bot spoke back",
            anySound.voicedMs >= FALLBACK_REPLY_MIN_MS ? PASS : FAIL,
            `${seconds(anySound.voicedMs)} audible within ${listenSeconds} s after the ${reference.label}, peak ${dbfs(anySound.peak)}; the bot reports no speech events, so this is energy alone${errorsNote}`,
          );
        } else if (!windows.length) {
          row(
            "c. bot spoke back",
            FAIL,
            `the bot never started speaking within ${listenSeconds} s after the ${reference.label} (${seconds(otherSoundMs)} of other bot sound: send beeps, hold sound)${errorsNote}`,
          );
        } else {
          row(
            "c. bot spoke back",
            spoken.voicedMs >= SPEECH_MIN_MS && words > 0 ? PASS : FAIL,
            `the bot's speech played for ${seconds(spoken.voicedMs)} at the page (peak ${dbfs(spoken.peak)}), first +${spoken.firstAt ? ((spoken.firstAt - reference.at) / 1000).toFixed(1) : "-"} s after the ${reference.label}; ` +
              `${windows.length} speech window(s), ${words} word(s), ${seconds(wireSpokenMs)} audible on the wire; ${seconds(otherSoundMs)} of other bot sound outside them${errorsNote}`,
          );
        }

        // ── e. Hang-up (before the transcript, so the turns are flushed) ───────
        const live = voiceSocket && voiceSocket.frames > 0 && voiceSocket.closedAt === null;
        let hangUp;
        if (!live) {
          hangUp = { result: NOT_RUN, evidence: `no live call to hang up${endedEarly ? ` (${endedEarly})` : seen.voiceEndSentAt ? " (the call had already ended)" : ""}` };
        } else {
          const beforeGet = sessionKey ? await pageRpcStatus("voice.session.get", { sessionKey }) : { ok: false, code: "no session key" };
          const endButton = page.locator('button[aria-label="End voice call"]').first();
          await endButton.click({ timeout: 10_000 }).catch(() => undefined);
          const hungAt = Date.now();
          while (Date.now() - hungAt < 15_000 && (voiceSocket.closedAt === null || (await endButton.isVisible().catch(() => false)))) {
            await sleep(250);
          }
          const afterGet = sessionKey ? await pageRpcStatus("voice.session.get", { sessionKey }) : { ok: false, code: "no session key" };
          const ended = voiceSocket.closedAt !== null && !(await endButton.isVisible().catch(() => false)) && afterGet.code === "voice_session_not_found";
          hangUp = {
            result: ended ? PASS : FAIL,
            evidence:
              `voice socket ${voiceSocket.closedAt ? `closed ${((voiceSocket.closedAt - hungAt) / 1000).toFixed(1)} s after End` : "still open after 15 s"}; ` +
              `runtime voice session ${beforeGet.ok ? "live" : `not live (${beforeGet.code})`} before, ${afterGet.ok ? "still live" : afterGet.code} after`,
          };
        }

        // ── d. Transcript ──────────────────────────────────────────────────────
        if (!sessionKey) {
          row("d. transcript turns", NOT_RUN, "no voice session key: the runtime never answered voice.session.start");
        } else {
          // Counted inside the page: only role, kind and whether there was text
          // leave it, so no conversation content reaches this process.
          const readTurns = () =>
            page
              .evaluate(async (key) => {
                const client = window.gatewayClient;
                const methods = client?.features?.methods ?? [];
                const method = methods.includes("chat.history.page") ? "chat.history.page" : "chat.history";
                try {
                  const response = await client.request(method, { sessionKey: key, limit: 100 });
                  // A call that never produced a turn may have no transcript at all yet.
                  if (!response.ok && /^No session for /.test(response.error?.message ?? "")) return { method, rows: [], missing: true };
                  if (!response.ok) return { error: `${response.error?.code ?? "refused"} ${(response.error?.message ?? "").slice(0, 80)}`.trim(), method };
                  const rows = Array.isArray(response.payload?.messages) ? response.payload.messages : [];
                  return {
                    method,
                    rows: rows.map((m) => {
                      const text =
                        typeof m?.content === "string"
                          ? m.content
                          : typeof m?.text === "string"
                            ? m.text
                            : Array.isArray(m?.content)
                              ? m.content.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("")
                              : "";
                      const trimmed = text.trim();
                      return {
                        role: m?.role,
                        __playerOne: { kind: m?.__playerOne?.kind ?? null },
                        playerOneSystem: Boolean(m?.playerOneSystem),
                        provenance: m?.provenance?.kind ? { kind: m.provenance.kind } : undefined,
                        content: trimmed ? (trimmed.startsWith("[[oc:") ? "[[oc:]]" : "x") : "",
                      };
                    }),
                  };
                } catch (error) {
                  return { error: error?.code ?? String(error?.message ?? error).slice(0, 80), method };
                }
              }, sessionKey)
              .catch((error) => ({ error: String(error.message).slice(0, 80) }));
          let turns = await readTurns();
          for (let i = 0; i < 12 && !turns.error; i += 1) {
            const counted = countVoiceTurns(turns.rows);
            if (counted.userTurns >= 1 && counted.assistantAfterUser >= 1) break;
            await sleep(1000);
            turns = await readTurns();
          }
          if (turns.error) {
            row("d. transcript turns", NOT_RUN, `${turns.method ?? "chat.history.page"} refused for ${sessionKey}: ${turns.error}`);
          } else {
            const counted = countVoiceTurns(turns.rows);
            row(
              "d. transcript turns",
              counted.userTurns >= 1 && counted.assistantAfterUser >= 1 ? PASS : FAIL,
              turns.missing
                ? `the runtime holds no transcript for ${sessionKey} (${turns.method}: no session), so no turns`
                : `${counted.userTurns} spoken user turn(s), ${counted.assistantAfterUser} assistant turn(s) after one, in ${sessionKey} (${turns.method}, ${turns.rows.length} rows)`,
            );
          }
        }
        row("e. hang-up", hangUp.result, hangUp.evidence);
      }
    }
  }
} catch (error) {
  row("run", FAIL, `the run stopped: ${redactText(error.message, [...secrets]).split("\n")[0].slice(0, 240)}`);
} finally {
  await context.close().catch(() => undefined);
  rmSync(scratch, { recursive: true, force: true });
}

/**
 * The call by half second from the click: the loudest level on the wire, at
 * the page's playback tap and at its microphone, and the voice-bot's event
 * types. Levels and event names only; no words.
 */
function printTimeline({ clickAt, instruments, voiceSocket, rtvi, voiceEndSentAt, urlAt }) {
  const BUCKET = 500;
  const buckets = new Map();
  const at = (t) => {
    const key = Math.floor((t - clickAt) / BUCKET);
    if (!buckets.has(key)) buckets.set(key, { wire: 0, play: 0, mic: 0, events: [] });
    return buckets.get(key);
  };
  for (const [t, rms] of voiceSocket?.wire ?? []) at(t).wire = Math.max(at(t).wire, rms);
  for (const [t, rms] of instruments.play) at(t).play = Math.max(at(t).play, rms);
  for (const [t, rms] of instruments.mic) at(t).mic = Math.max(at(t).mic, rms);
  for (const m of rtvi) at(m.at).events.push(m.words ? `${m.type}(${m.words}w)` : m.type);
  if (instruments.gumAt) at(instruments.gumAt).events.push("[mic opened]");
  if (urlAt) at(urlAt).events.push("[voice URL]");
  if (voiceSocket?.firstFrameAt) at(voiceSocket.firstFrameAt).events.push("[voice socket traffic]");
  if (voiceSocket?.closedAt) at(voiceSocket.closedAt).events.push("[voice socket closed]");
  if (voiceEndSentAt) at(voiceEndSentAt).events.push("[voice.session.end sent]");
  const level = (rms) => (rms >= 0.00003 ? (20 * Math.log10(rms)).toFixed(0).padStart(4) : "   -");
  console.log("");
  console.log(`timeline (from the click; dBFS; playback contexts ${JSON.stringify(instruments.playRates)} Hz, states ${JSON.stringify(instruments.playStates)}; wire rates ${JSON.stringify([...(voiceSocket?.rates ?? [])])})`);
  console.log("   t(s)  wire  play   mic  events");
  for (const key of [...buckets.keys()].sort((a, b) => a - b)) {
    const b = buckets.get(key);
    if (b.wire < 0.003 && b.play < 0.003 && b.mic < 0.003 && !b.events.length) continue;
    console.log(`${((key * BUCKET) / 1000).toFixed(1).padStart(7)}  ${level(b.wire)}  ${level(b.play)}  ${level(b.mic)}  ${b.events.join(" ")}`);
  }
}

const diagnostic = noCall || bypassCsp;
const code = exitCodeFor(rows, { diagnostic });
if (asJson) {
  const scrub = (value) => (typeof value === "string" ? redactText(value, [...secrets]) : value);
  console.log(
    JSON.stringify(
      { ...info, rows: rows.map((r) => ({ arm: r.arm, result: r.result, evidence: scrub(r.evidence) })), exitCode: code },
      null,
      2,
    ),
  );
} else {
  say(
    `voice smoke: ${host}, runtime ${info.runtimeVersion ?? "unknown"}, agent ${agent}, ${info.startedAt}` +
      (diagnostic ? ` (${info.mode}: diagnostic, not a verdict)` : ""),
  );
  console.log(renderTable(rows, [...secrets]));
  say(code === 0 ? "verdict: PASS" : code === 2 ? "verdict: none (diagnostic run)" : "verdict: FAIL");
  if (verbose && timeline) printTimeline(timeline);
}
process.exit(code);
