import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { isVirtualAccountProfileId } from "../canon/machine-sign-in.js";
import { isPlayerOnePlanAccount } from "../canon/player-one-plans.js";
import { readLocalFileSafely } from "../infra/fs-safe.js";
import { probeAudioSource } from "../media-understanding/long-audio.js";
import { runFfprobe } from "../media/ffmpeg-exec.js";
import { detectMime } from "../media/mime.js";
import { PLAYED_SOUND_KEY } from "../sessions/played-sound-key.js";

/**
 * Sound the read tool opens for a model that can hear.
 *
 * The transcript never holds the sound. A read of an audio file answers with one text block that names the file
 * and says the sound is not attached, and that block carries a reference to the file (`PLAYED_SOUND_KEY`). The
 * stream wrapper (`pi-embedded-runner/played-sound-stream.ts`) attaches the sound as the request leaves, only for
 * a model that can hear, and rewrites the line to say so. Everything else that reads the chat (another model,
 * history, compaction, exports) meets plain text that is already true for it.
 *
 * The reference rides on the text block, not in the result's `details`, because history drops `details` before a
 * later turn (`stripToolResultDetails`). Provider adapters build a text part from `text` alone.
 */
export { PLAYED_SOUND_KEY };

/** The most sound one read plays, and one request carries. */
export const MAX_SOUND_SECONDS = 5 * 60;
/** A file cut to exactly five minutes comes out a fraction longer once encoded. */
const SOUND_SECONDS_SLACK = 1;
/** Every step of a turn sends the request's sound again, so its size is held too. */
export const MAX_SOUND_BYTES = 32 * 1024 * 1024;

/** The line in the read tool's description, only for a model that can hear. */
export const READ_TOOL_SOUND_DESCRIPTION =
  "Audio files (wav, mp3, m4a, webm, ogg) are played to you, up to 5 minutes and 32 MB at a time.";

/** The stored line. True for any model that meets it without the sound. */
export const SOUND_NOT_ATTACHED_LINE = "[The sound is not attached to this request, so you are not hearing it.]";

export type PlayedSound = {
  path: string;
  sha256: string;
  bytes: number;
  mimeType: string;
  seconds: number;
};

type TextBlock = { type: "text"; text: string };

const PLAYABLE_MIME_TYPES = new Set(["audio/wav", "audio/mpeg", "audio/mp4", "audio/webm", "audio/ogg"]);

const PLAYABLE_MIME_BY_DETECTED: Record<string, string> = {
  "audio/wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/mp4": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/webm": "audio/webm",
  "audio/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
};

/** The sound type a detected type stands for, or nothing when it is not sound. WebM and MP4 can hold either. */
function soundMimeType(mime: string | undefined, filePath: string): string | undefined {
  const detected = mime?.split(";")[0]?.trim().toLowerCase();
  if (!detected) {
    return undefined;
  }
  if (detected.startsWith("audio/")) {
    return PLAYABLE_MIME_BY_DETECTED[detected] ?? detected;
  }
  const extension = path.extname(filePath).toLowerCase();
  if (detected === "video/mp4" && extension === ".m4a") {
    return "audio/mp4";
  }
  if (detected === "video/webm") {
    return "audio/webm";
  }
  return undefined;
}

const TEXT_CHECK_BYTES = 4096;
/** Extensions of files made of bare MPEG frames, which have no signature of their own. */
const MPEG_FRAME_EXTENSIONS = new Set([".mp3", ".mp2", ".mpga", ".aac"]);

/**
 * The type of a sound file, by its content; nothing for any other file. A name is not enough: text named `.wav` (a
 * Git LFS pointer) stays readable as text. A signature is not always enough either:
 * - Some are plain letters ("ID3", "MAC ", "FORM"). A file whose first bytes hold no zero is text, and the header of
 *   every playable format holds some.
 * - A bare MPEG frame is two bytes any file can hold, so without an ID3 tag it counts only under a sound file's name,
 *   and never as `FF FE`, which opens a UTF-16 text file.
 */
export async function detectSoundMimeType(buffer: Buffer, filePath: string): Promise<string | undefined> {
  const mime = soundMimeType(await detectMime({ buffer }), filePath);
  if ((mime === "audio/mpeg" || mime === "audio/aac") && buffer.toString("latin1", 0, 3) !== "ID3") {
    const utf16 = buffer[0] === 0xff && buffer[1] === 0xfe;
    return !utf16 && MPEG_FRAME_EXTENSIONS.has(path.extname(filePath).toLowerCase()) ? mime : undefined;
  }
  return buffer.subarray(0, TEXT_CHECK_BYTES).includes(0) ? mime : undefined;
}

/** The one model marked as able to hear, under any provider's name for it (`a1/gpt-6.3-astra`). */
const HEARING_MODEL_RE = /(?:^|\/)gpt-6\.3-astra$/;

/**
 * Whether a request's sound reaches a model that hears it. "played" is GPT-6.3 Astra on a direct OpenAI connection,
 * by sign-in or API key. "connection" is that model behind anything else: a router account or a plan account goes
 * through a service that may drop the sound without a word, and the agent would then be told it heard something it
 * didn't. "model" is any other model.
 */
export type SoundReach = "played" | "connection" | "model";

export function resolveSoundReach(
  model: { id?: unknown; provider?: unknown; api?: unknown; baseUrl?: unknown },
  authProfileId: string | undefined,
): SoundReach {
  if (typeof model.id !== "string" || !HEARING_MODEL_RE.test(model.id)) {
    return "model";
  }
  if (authProfileId && (isVirtualAccountProfileId(authProfileId) || isPlayerOnePlanAccount(authProfileId))) {
    return "connection";
  }
  let url: URL;
  try {
    url = new URL(typeof model.baseUrl === "string" ? model.baseUrl : "");
  } catch {
    return "connection";
  }
  const direct =
    (model.provider === "openai" && model.api === "openai-responses" && url.hostname === "api.openai.com") ||
    (model.provider === "openai-codex" && model.api === "openai-codex-responses" && url.hostname === "chatgpt.com");
  return direct && url.protocol === "https:" ? "played" : "connection";
}

/** What a read of a sound file says when the sound can't reach the model: that it wasn't heard, why, what to do. */
const NOT_HEARD_LINES: Record<Exclude<SoundReach, "played">, string> = {
  connection:
    "[You have not heard this file. This model can hear, but the account this chat runs on, such as a router account, " +
    "can't carry sound to it. To hear audio, the chat needs a direct ChatGPT sign-in.]",
  model:
    "[You have not heard this file, because this model can't hear audio. To hear it, the chat needs a model that can: " +
    "GPT-6.3 Astra on a direct ChatGPT sign-in.]",
};

/** Thrown by the read tool's type check to take a sound file off the text path; caught by the read tool itself. */
export class SoundFileOpened extends Error {
  constructor(
    readonly mimeType: string,
    /** Where the gateway can read the file again; nothing when a sandbox does not say. */
    readonly hostPath: string | undefined,
    readonly bytes: number,
    readonly readFile: () => Promise<Buffer>,
  ) {
    super(`sound file (${mimeType})`);
    this.name = "SoundFileOpened";
  }
}

function formatSeconds(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds));
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)} min ${whole % 60} s`;
}

function formatMegabytes(bytes: number): string {
  return `${Math.max(0.1, bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function textResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details: undefined };
}

async function holdsVideo(filePath: string, signal?: AbortSignal): Promise<boolean> {
  const stdout = await runFfprobe(
    ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_type", "-of", "csv=p=0", filePath],
    { signal },
  );
  return stdout.trim().length > 0;
}

/** The read tool's answer for a sound file. */
export async function readSoundFile(params: {
  opened: SoundFileOpened;
  /** The path as the agent gave it. */
  filePath: string;
  soundReach: SoundReach;
  signal?: AbortSignal;
}): Promise<AgentToolResult<unknown>> {
  const { opened, filePath, signal } = params;
  const head = `Audio file [${opened.mimeType}]: ${filePath}`;
  if (params.soundReach !== "played") {
    return textResult(`${head}\n${NOT_HEARD_LINES[params.soundReach]}`);
  }
  const notPlayed = (reason: string) => textResult(`${head}\n[Not played, so you have not heard it: ${reason}]`);
  if (!PLAYABLE_MIME_TYPES.has(opened.mimeType)) {
    return notPlayed("this format can't be played. Convert it to wav or mp3 and read that file.");
  }
  if (!opened.hostPath) {
    return notPlayed("this sandbox doesn't give access to the file's sound.");
  }
  if (opened.bytes > MAX_SOUND_BYTES) {
    return notPlayed(
      `it is ${formatMegabytes(opened.bytes)} and the limit is ${formatMegabytes(MAX_SOUND_BYTES)}. ` +
        "Save it as mp3, or cut out the part you need, and read that file.",
    );
  }
  const buffer = await opened.readFile();
  const realPath = await fs.realpath(opened.hostPath).catch(() => undefined);
  if (!realPath || buffer.length === 0 || buffer.length > MAX_SOUND_BYTES) {
    return notPlayed("the file changed or went while it was being read. Read it again.");
  }
  let seconds: number;
  try {
    if (opened.mimeType === "audio/webm" && (await holdsVideo(realPath, signal))) {
      return notPlayed("it is a video. Save its sound as mp3 and read that file.");
    }
    const probe = await probeAudioSource({
      filePath: realPath,
      maxDurationMs: MAX_SOUND_SECONDS * 1000,
      ...(signal ? { signal } : {}),
    });
    seconds = probe.durationMs / 1000;
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return notPlayed(
      (error as { code?: unknown }).code === "ENOENT"
        ? "its length can't be measured because ffprobe is not installed."
        : "its length can't be measured. The file may be damaged.",
    );
  }
  if (seconds > MAX_SOUND_SECONDS + SOUND_SECONDS_SLACK) {
    return notPlayed(
      `it is longer than ${MAX_SOUND_SECONDS / 60} minutes. Cut out the part you need, up to ` +
        `${MAX_SOUND_SECONDS / 60} minutes, and read that file.`,
    );
  }
  const sound: PlayedSound = {
    path: realPath,
    sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
    bytes: buffer.length,
    mimeType: opened.mimeType,
    seconds,
  };
  const block = {
    type: "text",
    text: `${head} (${formatSeconds(seconds)}, ${formatMegabytes(buffer.length)})\n${SOUND_NOT_ATTACHED_LINE}`,
    [PLAYED_SOUND_KEY]: sound,
  };
  return { content: [block as TextBlock], details: undefined };
}

/** The reference on a text block the read tool wrote, or nothing when it is absent or not one of ours. */
export function playedSoundOf(block: unknown): { text: string; sound: PlayedSound } | undefined {
  const record = block as (TextBlock & { [PLAYED_SOUND_KEY]?: Partial<PlayedSound> }) | null | undefined;
  const sound = record?.[PLAYED_SOUND_KEY];
  if (!record || !sound || record.type !== "text" || typeof record.text !== "string") {
    return undefined;
  }
  const { path: filePath, sha256, bytes, mimeType, seconds } = sound;
  if (
    typeof filePath !== "string" ||
    !path.isAbsolute(filePath) ||
    typeof sha256 !== "string" ||
    typeof mimeType !== "string" ||
    !PLAYABLE_MIME_TYPES.has(mimeType) ||
    typeof bytes !== "number" ||
    !(bytes > 0 && bytes <= MAX_SOUND_BYTES) ||
    typeof seconds !== "number" ||
    !(seconds > 0 && seconds <= MAX_SOUND_SECONDS + SOUND_SECONDS_SLACK)
  ) {
    return undefined;
  }
  return { text: record.text, sound: { path: filePath, sha256, bytes, mimeType, seconds } };
}

/** Whether a request already carrying this much sound has room for one more. */
export function soundFits(carried: { seconds: number; bytes: number }, sound: PlayedSound): boolean {
  return (
    carried.seconds + sound.seconds <= MAX_SOUND_SECONDS + SOUND_SECONDS_SLACK &&
    carried.bytes + sound.bytes <= MAX_SOUND_BYTES
  );
}

/**
 * The sound's bytes, only if the file still holds exactly what the read opened. The read tool's path rules passed
 * that content; anything else now at the path never passed them and is not sent.
 */
export async function loadPlayedSound(sound: PlayedSound): Promise<Buffer | undefined> {
  try {
    const { buffer } = await readLocalFileSafely({ filePath: sound.path, maxBytes: sound.bytes });
    return crypto.createHash("sha256").update(buffer).digest("hex") === sound.sha256 ? buffer : undefined;
  } catch {
    return undefined;
  }
}
