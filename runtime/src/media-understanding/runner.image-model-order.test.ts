/**
 * The model that describes an image sent to a chat model that cannot see it.
 * An image model the operator SET (Admin > Image Models, which writes
 * agents.defaults.imageModel) describes before the chat model's own provider,
 * which stays behind it for when the set model fails. With nothing set, the
 * chat model's own provider leads, exactly as before.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, installFixtureCatalogue } from "../../test/helpers/models.js";
import type { MsgContext } from "../auto-reply/templating.js";
import { curatedProviderIds } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";

const authed = vi.hoisted(() => new Set<string>());

vi.mock("../agents/model-auth.js", async () => {
  const actual = await vi.importActual<typeof import("../agents/model-auth.js")>("../agents/model-auth.js");
  return {
    ...actual,
    hasAvailableAuthForProvider: async ({ provider }: { provider: string }) => authed.has(provider),
    // The Images list asks the same question of the account store (media-kind.ts).
    hasStaticProviderAuth: ({ provider }: { provider: string }) => authed.has(provider),
  };
});
// No catalogue entry for the chat model, so it counts as one that cannot see.
vi.mock("../agents/model-catalog.js", async () => {
  const actual = await vi.importActual<typeof import("../agents/model-catalog.js")>("../agents/model-catalog.js");
  return { ...actual, loadModelCatalog: async () => [] };
});

import {
  buildProviderRegistry,
  createMediaAttachmentCache,
  normalizeMediaAttachments,
  runCapability as runCapabilityRaw,
} from "./runner.js";
import { withPlacedRows } from "./runner.test-utils.js";
import type { ImageDescriptionRequest } from "./types.js";

const runCapability = withPlacedRows(runCapabilityRaw);

// The chat model (text only) and the image model the operator set, on two fixture providers.
const chat = fixtureModel("api-mini");
const describer = fixtureModel("l2-describer");

let restoreCatalogue: (() => void) | undefined;
let dir: string;

beforeEach(async () => {
  restoreCatalogue = installFixtureCatalogue();
  authed.clear();
  authed.add(chat.provider);
  // A row whose provider is not connected is passed over, so the set model's provider is connected as well.
  authed.add(describer.provider);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "image-model-order-"));
});

afterEach(async () => {
  restoreCatalogue?.();
  await fs.rm(dir, { recursive: true, force: true });
});

async function describeSentImage(cfg: PlayerOneConfig, opts: { failing?: string[] } = {}) {
  const file = path.join(dir, "photo.png");
  await fs.writeFile(file, Buffer.from("not really a png, the describers never look"));
  const ctx: MsgContext = { MediaPath: file, MediaType: "image/png" };
  const media = normalizeMediaAttachments(ctx);
  const cache = createMediaAttachmentCache(media, { localPathRoots: [dir] });
  const describedBy: string[] = [];
  const describerFor = (provider: string, fails = false) => ({
    id: provider,
    capabilities: ["image" as const],
    describeImage: async (req: ImageDescriptionRequest) => {
      describedBy.push(`${provider}/${req.model}`);
      if (fails) {
        throw new Error("set model refused");
      }
      return { text: `described by ${provider}`, model: req.model };
    },
  });
  try {
    const result = await runCapability({
      capability: "image",
      cfg,
      ctx,
      attachments: cache,
      media,
      agentDir: dir,
      providerRegistry: buildProviderRegistry({
        [chat.provider]: describerFor(chat.provider, opts.failing?.includes(chat.provider)),
        [describer.provider]: describerFor(describer.provider, opts.failing?.includes(describer.provider)),
      }),
      activeModel: { provider: chat.provider, model: chat.id },
    });
    return { result, describedBy };
  } finally {
    await cache.cleanup();
  }
}

describe("image understanding order", () => {
  it("describes with the set image model before the chat model's own provider", async () => {
    const { result, describedBy } = await describeSentImage({
      agents: { defaults: { imageModel: describer.ref } },
    });
    expect(describedBy).toEqual([describer.ref]);
    expect(result.outputs[0]).toMatchObject({ provider: describer.provider, model: describer.id });
  });

  it("falls back to the chat model's own provider when the set model fails", async () => {
    const { result, describedBy } = await describeSentImage(
      { agents: { defaults: { imageModel: { primary: describer.ref } } } },
      { failing: [describer.provider] },
    );
    // The set model first; when it fails, the next row of the list: the chat model's provider's own image row.
    expect(describedBy[0]).toBe(describer.ref);
    expect(describedBy[1]?.startsWith(`${chat.provider}/`)).toBe(true);
    expect(result.outputs[0]).toMatchObject({ provider: chat.provider });
  });

  it("tries a set model once when it is the chat model itself", async () => {
    const { result, describedBy } = await describeSentImage(
      { agents: { defaults: { imageModel: chat.ref } } },
      { failing: [chat.provider] },
    );
    // The set model is the chat model's own row: it is tried once, then the next row of the list (the provider's default).
    expect(describedBy[0]).toBe(chat.ref);
    expect(describedBy.filter((ref) => ref === chat.ref)).toHaveLength(1);
    // The chat provider's rows all fail; the other connected provider's row serves.
    expect(result.outputs[0]).toMatchObject({ provider: describer.provider });
  });

  it("with no image model placed, takes the catalogue's order, and nothing joins it from outside the list", async () => {
    const ids = curatedProviderIds();
    const [first, second] = [chat, describer].toSorted((a, b) => ids.indexOf(a.provider) - ids.indexOf(b.provider));
    const { result, describedBy } = await describeSentImage({}, { failing: [first.provider] });
    // Both providers are connected and none of their rows is placed: the first in the catalogue tries, then the next.
    expect(describedBy.map((ref) => ref.split("/")[0])).toEqual([first.provider, second.provider]);
    expect(result.outputs[0]).toMatchObject({ provider: second.provider });
  });
});
