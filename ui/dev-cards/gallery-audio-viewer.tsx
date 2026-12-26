/**
 * The audio viewer gallery: the real `FileViewer` with a sound made in the page, so no file and no gateway are needed.
 * Served by vite from `ui/` at `/dev-cards/gallery-audio-viewer.html`; `gallery-audio-viewer.shoot.mjs` drives it.
 *
 * - `case=slow`: the download stops at 42% and waits.
 * - `case=fail`: the first request fails, and Retry gets the file.
 * - `case=ready` (default): the file comes at once.
 *
 * `seconds=` sets the length (24-bit stereo at 44.1 kHz, 5 by default; 296 is about 78 MB). `theme=light|dark`.
 */
/* eslint-disable react-refresh/only-export-components */
import { createRoot } from "react-dom/client";
import "../src/index.css";
import FileViewer from "../src/components/workspace/FileViewer";

const params = new URLSearchParams(window.location.search);
const scene = params.get("case") ?? "ready";
const seconds = Math.min(600, Math.max(1, Number(params.get("seconds")) || 5));
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");

const RATE = 44_100;
const FRAME_BYTES = 6;
const HEADER_BYTES = 44;

/** A tone that swells and fades, as a 24-bit stereo WAV. */
function makeWav(): Uint8Array<ArrayBuffer> {
  const frames = Math.floor(seconds * RATE);
  const bytes = new Uint8Array(HEADER_BYTES + frames * FRAME_BYTES);
  const view = new DataView(bytes.buffer);
  const word = (at: number, text: string) =>
    [...text].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  word(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * FRAME_BYTES, true);
  view.setUint16(32, FRAME_BYTES, true);
  view.setUint16(34, 24, true);
  word(36, "data");
  view.setUint32(40, frames * FRAME_BYTES, true);
  for (let frame = 0; frame < frames; frame += 1) {
    const at = frame / RATE;
    const level = 0.15 + 0.6 * Math.abs(Math.sin(at * 1.7) * Math.sin(at * 0.31));
    const sample = Math.round(Math.sin(at * 220 * 2 * Math.PI) * level * 0x7fffff);
    for (let channel = 0; channel < 2; channel += 1) {
      const offset = HEADER_BYTES + frame * FRAME_BYTES + channel * 3;
      bytes[offset] = sample & 0xff;
      bytes[offset + 1] = (sample >> 8) & 0xff;
      bytes[offset + 2] = (sample >> 16) & 0xff;
    }
  }
  return bytes;
}

const AUDIO_URL = new URL("/gallery-audio/tone.wav", window.location.href).toString();
const wav = makeWav();
let requests = 0;

/** The player asks for its file with `fetch`: this answers for the gallery's one file. */
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== AUDIO_URL) return realFetch(input, init);
  requests += 1;
  if (scene === "fail" && requests === 1) throw new TypeError("Failed to fetch");
  const headers = { "Content-Type": "audio/wav", "Content-Length": String(wav.length) };
  if (scene !== "slow") return new Response(wav, { headers });
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => controller.enqueue(wav.slice(0, Math.floor(wav.length * 0.42))),
  });
  return new Response(body, { headers });
};

createRoot(document.getElementById("root")!).render(
  <div className="flex h-dvh items-center justify-center overflow-auto bg-background text-foreground">
    <FileViewer
      content=""
      mimeType="audio/wav"
      fileName="tone.wav"
      directUrl={AUDIO_URL}
      className="h-full"
    />
  </div>,
);
