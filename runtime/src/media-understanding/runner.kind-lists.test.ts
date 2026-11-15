/**
 * The media runner on the kinds' lists (routable model lists plan, phase 5):
 * video description walks its list, and the next row serves when one fails;
 * a row the list keeps out is never tried; an entry the operator wrote with
 * settings of its own runs before the list and is not tried twice.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { setModelSwitch, writeKindLists } from "../agents/routing/store.js";
import "../test-utils/kind-lists.js";
import type { PlayerOneConfig } from "../config/config.js";
import { placeKindRows } from "../test-utils/kind-lists.js";
import { defaultVideoModelFor } from "./defaults.js";
import { buildProviderRegistry, runCapability } from "./runner.js";
import { withVideoFixture } from "./runner.test-utils.js";

const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">(),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

const GOOGLE = `google/${defaultVideoModelFor("google")}`;
// Moonshot has no catalogue video default: its row is one the operator wrote.
const MOONSHOT = "moonshot/kimi-k3";

async function describeVideo(params: { failing?: string[]; cfg?: PlayerOneConfig }) {
  const described: string[] = [];
  const provider = (id: string) => ({
    id,
    capabilities: ["video" as const],
    describeVideo: async (req: { model?: string }) => {
      described.push(`${id}/${req.model}`);
      if (params.failing?.includes(id)) {
        throw new Error(`${id} could not describe it`);
      }
      return { text: `described by ${id}`, model: req.model };
    },
  });
  let result: Awaited<ReturnType<typeof runCapability>> | undefined;
  await withVideoFixture("kind-lists-video", async ({ ctx, media, cache }) => {
    result = await runCapability({
      capability: "video",
      cfg: params.cfg ?? ({} as PlayerOneConfig),
      ctx,
      attachments: cache,
      media,
      providerRegistry: buildProviderRegistry({ google: provider("google"), moonshot: provider("moonshot") }),
    });
  });
  return { result: result!, described };
}

beforeEach(async () => {
  access.state.clear();
  access.state.set("google", "ok");
  access.state.set("moonshot", "ok");
  await placeKindRows({});
});

describe("video description on its list", () => {
  it("is served by the first row of the list that can serve, in the order the operator placed", async () => {
    await placeKindRows({ "video-description": [MOONSHOT, GOOGLE] });
    const { result, described } = await describeVideo({});
    expect(described).toEqual([MOONSHOT]);
    expect(result.outputs[0]).toMatchObject({ provider: "moonshot" });
  });

  it("goes to the next row when one fails", async () => {
    await placeKindRows({ "video-description": [MOONSHOT, GOOGLE] });
    const { result, described } = await describeVideo({ failing: ["moonshot"] });
    expect(described).toEqual([MOONSHOT, GOOGLE]);
    expect(result.outputs[0]).toMatchObject({ provider: "google" });
  });

  it("never tries a row of a provider that is not connected, or one the operator kept in the lower list", async () => {
    access.state.set("moonshot", "not-connected");
    await placeKindRows({ "video-description": [MOONSHOT, GOOGLE] });
    expect((await describeVideo({})).described).toEqual([GOOGLE]);
    access.state.set("moonshot", "ok");
    await writeKindLists("video-description", { routable: [GOOGLE], notRoutable: [MOONSHOT] });
    expect((await describeVideo({ failing: ["google"] })).described).toEqual([GOOGLE]);
  });

  it("runs an entry the operator wrote with settings of its own first, and does not try its row again", async () => {
    await placeKindRows({ "video-description": [GOOGLE, MOONSHOT] });
    const cfg = {
      tools: { media: { video: { models: [{ provider: "moonshot", model: "kimi-k3", timeoutSeconds: 30 }] } } },
    } as unknown as PlayerOneConfig;
    const { described } = await describeVideo({ cfg, failing: ["moonshot"] });
    expect(described).toEqual([MOONSHOT, GOOGLE]);
  });

  // The review of Turn off, 2026-11-15: an entry the operator wrote runs first and on purpose, and still ran a model
  // turned off for the kind. It is skipped now, its attempt carrying the refusal, and the list serves.
  it("skips an entry the operator wrote whose model is turned off for the kind, saying so, and the list serves", async () => {
    await placeKindRows({ "video-description": [GOOGLE] });
    setModelSwitch("video-description", MOONSHOT, "off");
    const cfg = {
      tools: { media: { video: { models: [{ provider: "moonshot", model: "kimi-k3", timeoutSeconds: 30 }] } } },
    } as unknown as PlayerOneConfig;
    const { result, described } = await describeVideo({ cfg });
    expect(described).toEqual([GOOGLE]);
    const [skipped] = result.decision.attachments[0]?.attempts ?? [];
    expect(skipped).toMatchObject({ provider: "moonshot", model: "kimi-k3", outcome: "skipped" });
    expect(skipped?.reason).toContain(`${MOONSHOT} is turned off for`);
  });

  it("reads an entry that names no model as its provider's default row, and skips it when that row is turned off", async () => {
    await placeKindRows({ "video-description": [MOONSHOT] });
    setModelSwitch("video-description", GOOGLE, "off");
    const cfg = {
      tools: { media: { video: { models: [{ provider: "google", timeoutSeconds: 30 }] } } },
    } as unknown as PlayerOneConfig;
    const { result, described } = await describeVideo({ cfg });
    expect(described).toEqual([MOONSHOT]);
    expect(result.decision.attachments[0]?.attempts[0]?.reason).toContain(`${GOOGLE} is turned off for`);
  });
});
