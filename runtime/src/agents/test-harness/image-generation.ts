import fs from "node:fs/promises";
import path from "node:path";
import { resolveAvatarPoolDir } from "../../canon/avatar-assets.js";
import { IMAGE_GENERATION_MAX_COUNT } from "../../image-generation/capabilities.js";
import type {
  ImageGenerationProvider,
  ImageGenerationRequest,
  ImageGenerationResult,
} from "../../image-generation/types.js";
import { TEST_HARNESS_IMAGE_MODEL_ID, TEST_HARNESS_PROVIDER_ID } from "./catalog.js";

/**
 * The test harness's image generation model, `player-one-test-harness/avatar-image`.
 *
 * It answers through the same path a real image provider does (the
 * image-generation registry, `generateImage`, the `image_generate` tool), with
 * no network and no cost: each image is an avatar picked at random from the
 * runtime's avatar pool (`assets/avatars/pool/`), and the result says it is a
 * test image. The registry adds it only while PLAYER_ONE_TEST_HARNESS_PROVIDER=1.
 *
 * It has no `defaultModel`, on purpose. Automatic selection (the tool's
 * inferred model and the runtime's connected-provider extension) only ever
 * extends to a provider's default, so a real provider that fails on an
 * instance with the harness enabled never falls through to an avatar. The
 * model serves only when it is chosen: pinned with `model`, or set as the
 * image generation model.
 *
 * Deterministic mode: a prompt that starts `SEED <n>` picks with a seeded
 * generator, so the same seed and count give the same files on any runtime
 * with the same pool. Scenario control cannot reach this path, because an
 * image request carries no session key; the prompt is its only per-call
 * channel, as the latest message is for the chat models' quick commands.
 */

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

const SEED_COMMAND = /^\s*SEED\s+(\d{1,10})(?=\s|$)/i;

/** The pool's image files, sorted by name, so a seed picks the same files wherever the pool is the same. */
export async function listTestHarnessAvatarPool(poolDir: string = resolveAvatarPoolDir()): Promise<string[]> {
  const entries = await fs.readdir(poolDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && Object.hasOwn(MIME_BY_EXTENSION, path.extname(entry.name).toLowerCase()))
    .map((entry) => entry.name)
    .toSorted();
}

/** The seed a prompt asks for with a leading `SEED <n>`, or undefined. */
export function parseTestHarnessImageSeed(prompt: string): number | undefined {
  const match = prompt.match(SEED_COMMAND);
  return match ? Number(match[1]) >>> 0 : undefined;
}

/** A seeded generator in [0, 1) (mulberry32): the same seed gives the same sequence. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** `count` distinct files from `pool` (every file when the pool is smaller), each drawn at random. */
export function pickTestHarnessAvatars(pool: readonly string[], count: number, random: () => number): string[] {
  const remaining = [...pool];
  const picks: string[] = [];
  const wanted = Math.min(Math.max(1, Math.floor(count)), remaining.length);
  for (let index = 0; index < wanted; index += 1) {
    const span = remaining.length - index;
    const swap = index + Math.min(span - 1, Math.floor(random() * span));
    [remaining[index], remaining[swap]] = [remaining[swap], remaining[index]];
    picks.push(remaining[index]);
  }
  return picks;
}

/** The sentence the result carries: these are test images, and what was asked for but not applied. */
function testImageNotice(req: ImageGenerationRequest, count: number): string {
  const ignored = [
    ...(req.size ? [`size ${req.size}`] : []),
    ...(req.aspectRatio ? [`aspect ratio ${req.aspectRatio}`] : []),
    ...(req.resolution ? [`resolution ${req.resolution}`] : []),
  ];
  const images = count === 1 ? "This is a test image" : "These are test images";
  return [
    `${images} from ${TEST_HARNESS_PROVIDER_ID}: ${count === 1 ? "an avatar" : "avatars"} picked at random from the runtime's avatar pool, not generated from the prompt.`,
    ...(ignored.length > 0
      ? [`The requested ${ignored.join(", ")} ${ignored.length === 1 ? "was" : "were"} accepted but not applied.`]
      : []),
  ].join(" ");
}

export function buildTestHarnessImageGenerationProvider(
  options: { poolDir?: string; random?: () => number } = {},
): ImageGenerationProvider {
  return {
    id: TEST_HARNESS_PROVIDER_ID,
    // The harness calls nothing, so it takes no credential.
    auth: "none",
    label: "Player One Test Harness: avatar test images (size, aspect ratio and resolution accepted, not applied)",
    models: [TEST_HARNESS_IMAGE_MODEL_ID],
    capabilities: {
      // Size, aspect ratio and resolution are accepted so a test can send what a
      // real call sends, and none is applied: the pool's files are returned as
      // they are, and the notice names what was not applied. There are no
      // geometry lists, because any value is accepted equally.
      generate: {
        maxCount: IMAGE_GENERATION_MAX_COUNT,
        supportsSize: true,
        supportsAspectRatio: true,
        supportsResolution: true,
      },
      edit: { enabled: false, maxCount: 0, maxInputImages: 0 },
    },
    async generateImage(req): Promise<ImageGenerationResult> {
      if (req.model !== TEST_HARNESS_IMAGE_MODEL_ID) {
        throw new Error(
          `${TEST_HARNESS_PROVIDER_ID} has no image model "${req.model}"; its image model is ${TEST_HARNESS_IMAGE_MODEL_ID}.`,
        );
      }
      const poolDir = options.poolDir ?? resolveAvatarPoolDir();
      const pool = await listTestHarnessAvatarPool(poolDir);
      if (pool.length === 0) {
        throw new Error(`${TEST_HARNESS_PROVIDER_ID}: the avatar pool at ${poolDir} has no images.`);
      }
      const seed = parseTestHarnessImageSeed(req.prompt);
      const random = seed !== undefined ? seededRandom(seed) : (options.random ?? Math.random);
      const picks = pickTestHarnessAvatars(pool, Math.min(req.count ?? 1, IMAGE_GENERATION_MAX_COUNT), random);
      const images = await Promise.all(
        picks.map(async (file) => ({
          buffer: await fs.readFile(path.join(poolDir, file)),
          mimeType: MIME_BY_EXTENSION[path.extname(file).toLowerCase()] ?? "application/octet-stream",
          fileName: `test-avatar-${file}`,
          metadata: { testImage: true, avatar: file },
        })),
      );
      return {
        images,
        model: TEST_HARNESS_IMAGE_MODEL_ID,
        metadata: { testImage: true, avatars: picks, ...(seed !== undefined ? { seed } : {}) },
        notice: testImageNotice(req, images.length),
      };
    },
  };
}
