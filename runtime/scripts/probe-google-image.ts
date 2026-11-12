/// <reference types="node" />
// scripts/ is outside the runtime's tsconfig, and nothing this file imports brings Node's types in.
/**
 * Live probe of Google image generation for Nano Banana 2.1 (gemini-nano-banana-2.1), which the
 * image provider (extensions/google/image-generation-provider.ts) defaults to and which answered
 * 200 with no image on mai.
 *
 * Four requests, each recorded as the response's SHAPE (keys, part and step types, finish reasons,
 * text cut to 200 characters, every base64 field replaced by its length), and every image found is
 * saved to --out-dir:
 *   A  generateContent on 2.1, the body the image provider sends today (responseModalities TEXT+IMAGE)
 *   B  generateContent on 2.1 with responseModalities IMAGE only
 *   C  the Interactions API on 2.1 (POST /v1beta/interactions), as Google's image guide shows it,
 *      with store false so Google keeps no copy
 *   D  control: generateContent on gemini-3.1-flash-image, the body the provider sends today
 *   E  the image provider's own code (generateImage), as the image tool calls it, with --model (default 2.1),
 *      --size, --aspect and --resolution as the tool would pass them; the raw reply's shape is recorded too
 *
 *   node --import tsx scripts/probe-google-image.ts --live --google-key <file> --out-dir <dir> [--only A,E]
 *     [--prompt <text>] [--model <id>] [--size 1024x1024] [--aspect 16:9] [--resolution 2K] [--out <file>]
 *
 * --prompt applies to every call: give E the prompt of the call that failed. E points HOME and PLAYER_ONE_STATE_DIR
 * at a fresh temporary directory before it loads the runtime, so the key lookup sees no auth store and no CLI
 * credentials of this machine and writes nothing to them, and puts the key in GEMINI_API_KEY for this process only.
 * The directory is removed afterwards.
 *
 * The key is read from the file named, trimmed, and NEVER printed: error text has it cut out.
 * Nothing is sent without --live, and nothing at all when the module is imported rather than run.
 * Each image costs about $0.03 (2.1 at 1K) to $0.07 (Nano Banana 2): the full run is under $0.25.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseGeminiAuth } from "../src/infra/gemini-auth.js";

type Json = Record<string, unknown>;

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const out = arg("out");
const outDir = arg("out-dir");
const only = arg("only")
  ?.split(",")
  .map((id) => id.trim().toUpperCase());

function record(line: Json): void {
  const text = JSON.stringify({ at: new Date().toISOString(), ...line });
  console.log(text);
  if (out) {
    appendFileSync(out, `${text}\n`);
  }
}

const BASE = "https://generativelanguage.googleapis.com/v1beta";
const PROMPT = arg("prompt") ?? "A small red bicycle leaning against a white wall, flat illustration.";

/** The JSON with every long string (base64 image data, signatures) replaced by its length, and text cut short. */
function shape(value: unknown, key = ""): unknown {
  if (typeof value === "string") {
    if (key === "text" || key === "output_text") {
      return value.length > 200 ? `${value.slice(0, 200)}... (${value.length} chars)` : value;
    }
    return value.length > 120 ? `<${value.length} chars>` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => shape(item, key));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, k)]));
  }
  return value;
}

/** Every base64 image in the response, wherever it sits: an inlineData part or an Interactions image block. */
function findImages(value: unknown, at = "$"): Array<{ at: string; data: string; mimeType?: string }> {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findImages(item, `${at}[${index}]`));
  }
  if (!value || typeof value !== "object") {
    return [];
  }
  const node = value as Json;
  const found: Array<{ at: string; data: string; mimeType?: string }> = [];
  const inline = (node.inlineData ?? node.inline_data) as Json | undefined;
  if (inline && typeof inline.data === "string") {
    found.push({ at: `${at}.inlineData`, data: inline.data, mimeType: String(inline.mimeType ?? inline.mime_type) });
  }
  if (node.type === "image" && typeof node.data === "string") {
    found.push({ at, data: node.data, mimeType: typeof node.mime_type === "string" ? node.mime_type : undefined });
  }
  for (const [key, child] of Object.entries(node)) {
    if (key !== "inlineData" && key !== "inline_data") {
      found.push(...findImages(child, `${at}.${key}`));
    }
  }
  return found;
}

/** What the bytes are, by their first bytes, whatever the response claims. */
function sniff(bytes: Buffer): string {
  if (bytes.subarray(0, 4).toString("hex") === "89504e47") {
    return "png";
  }
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") {
    return "jpeg";
  }
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") {
    return "webp";
  }
  return "unknown";
}

async function send(label: string, url: string, body: Json, apiKey: string): Promise<void> {
  const cut = (text: string) => text.split(apiKey).join("[key]");
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { ...parseGeminiAuth(apiKey).headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    });
    const ms = Math.round(performance.now() - started);
    const raw = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      record({ probe: label, status: response.status, ms, ok: false, body: cut(raw.slice(0, 400)) });
      return;
    }
    const images = findImages(payload);
    const saved = images.map((image, index) => {
      const bytes = Buffer.from(image.data, "base64");
      const kind = sniff(bytes);
      let file: string | undefined;
      if (outDir) {
        mkdirSync(outDir, { recursive: true });
        file = path.join(
          outDir,
          `${label}-${index + 1}.${kind === "jpeg" ? "jpg" : kind === "unknown" ? "bin" : kind}`,
        );
        writeFileSync(file, bytes);
      }
      return { at: image.at, mimeType: image.mimeType, bytes: bytes.length, sniffed: kind, file };
    });
    record({
      probe: label,
      status: response.status,
      ms,
      ok: response.ok,
      images: saved,
      shape: JSON.parse(cut(JSON.stringify(shape(payload)))),
    });
  } catch (error) {
    record({
      probe: label,
      ok: false,
      ms: Math.round(performance.now() - started),
      error: cut(error instanceof Error ? error.message : String(error)).slice(0, 400),
    });
  }
}

/** The body the image provider sends today, for a text prompt with no size. */
const generateContentBody = (modalities: string[]): Json => ({
  contents: [{ role: "user", parts: [{ text: PROMPT }] }],
  generationConfig: { responseModalities: modalities },
});

const USAGE =
  "Sends real, billed image requests to Google. Run it on purpose, from runtime/:\n" +
  "  node --import tsx scripts/probe-google-image.ts --live --google-key <file> --out-dir <dir> [--only A,E]\n" +
  "    [--prompt <text>] [--model <id>] [--size 1024x1024] [--aspect 16:9] [--resolution 2K] [--out <file>]";

async function main(): Promise<void> {
  const keyFile = arg("google-key");
  if (!process.argv.includes("--live") || !keyFile) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const apiKey = readFileSync(keyFile, "utf8").trim(); // secret-scan-ok: read from the file named, never a literal
  if (!apiKey) {
    console.error(`the key file ${keyFile} is empty`);
    process.exitCode = 2;
    return;
  }
  const want = (id: string) => !only || only.includes(id);
  record({ probe: "start", outDir: outDir ?? null });
  if (want("A")) {
    await send(
      "A-generateContent-2.1",
      `${BASE}/models/gemini-nano-banana-2.1:generateContent`,
      generateContentBody(["TEXT", "IMAGE"]),
      apiKey,
    );
  }
  if (want("B")) {
    await send(
      "B-generateContent-2.1-image-only",
      `${BASE}/models/gemini-nano-banana-2.1:generateContent`,
      generateContentBody(["IMAGE"]),
      apiKey,
    );
  }
  if (want("C")) {
    await send(
      "C-interactions-2.1",
      `${BASE}/interactions`,
      {
        model: "gemini-nano-banana-2.1",
        input: [{ type: "text", text: PROMPT }],
        response_format: { type: "image" },
        store: false,
      },
      apiKey,
    );
  }
  if (want("D")) {
    await send(
      "D-control-generateContent-3.1-flash-image",
      `${BASE}/models/gemini-3.1-flash-image:generateContent`,
      generateContentBody(["TEXT", "IMAGE"]),
      apiKey,
    );
  }
  if (want("E")) {
    await viaProvider(apiKey);
  }
  record({ probe: "done" });
}

/** E: the provider's own generateImage, with every reply it receives recorded by shape. */
async function viaProvider(apiKey: string): Promise<void> {
  const cut = (text: string) => text.split(apiKey).join("[key]");
  const label = "E-provider";
  const model = arg("model") ?? "gemini-nano-banana-2.1";
  const resolution = arg("resolution");
  const replies: unknown[] = [];
  const realFetch = globalThis.fetch;
  // The provider reads the global fetch when it calls, so this sees its exact request and reply.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await realFetch(input, init);
    const text = await response.clone().text();
    let reply: unknown = text.slice(0, 400);
    try {
      reply = shape(JSON.parse(text));
    } catch {
      // not JSON: the first 400 characters stand
    }
    let sent: unknown;
    try {
      sent = typeof init?.body === "string" ? shape(JSON.parse(init.body)) : undefined;
    } catch {
      sent = undefined;
    }
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    replies.push({ url, status: response.status, sent, reply });
    return response;
  }) as typeof fetch;
  const home = mkdtempSync(path.join(os.tmpdir(), "probe-google-image-"));
  const saved = { HOME: process.env.HOME, PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR };
  process.env.HOME = home;
  process.env.PLAYER_ONE_STATE_DIR = path.join(home, "state");
  process.env.GEMINI_API_KEY = apiKey;
  const started = performance.now();
  try {
    // Loaded only now, so the runtime's paths resolve under the temporary home.
    const { buildGoogleImageGenerationProvider } = await import("../extensions/google/image-generation-provider.js");
    const result = await buildGoogleImageGenerationProvider().generateImage({
      provider: "google",
      model,
      prompt: PROMPT,
      cfg: {},
      ...(arg("size") ? { size: arg("size") } : {}),
      ...(arg("aspect") ? { aspectRatio: arg("aspect") } : {}),
      ...(resolution === "1K" || resolution === "2K" || resolution === "4K" ? { resolution } : {}),
    });
    const images = result.images.map(
      (image: { buffer: Buffer; mimeType: string; fileName?: string }, index: number) => {
        let file: string | undefined;
        if (outDir) {
          mkdirSync(outDir, { recursive: true });
          file = path.join(outDir, `${label}-${index + 1}-${image.fileName}`);
          writeFileSync(file, image.buffer);
        }
        return { mimeType: image.mimeType, bytes: image.buffer.length, sniffed: sniff(image.buffer), file };
      },
    );
    record({
      probe: label,
      model: result.model,
      ok: true,
      ms: Math.round(performance.now() - started),
      images,
      replies,
    });
  } catch (error) {
    record({
      probe: label,
      model,
      ok: false,
      ms: Math.round(performance.now() - started),
      error: cut(error instanceof Error ? error.message : String(error)).slice(0, 600),
      replies: JSON.parse(cut(JSON.stringify(replies))),
    });
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    rmSync(home, { recursive: true, force: true });
  }
}

// Run only as a script: importing this module (a lint pass, a test) sends nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
