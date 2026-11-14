import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { withEnvAsync } from "../test-utils/env.js";
import { fakeConnectionKey } from "../test-utils/provider-access-fake.js";
import { runCapability as runCapabilityRaw } from "./runner.js";
import { withPlacedRows, withVideoFixture } from "./runner.test-utils.js";

const runCapability = withPlacedRows(runCapabilityRaw);

// The provider access seam, as each case connects it: a video call takes its key
// and endpoint from the provider's connection only (one-provider-connection, phase 5).
const access = vi.hoisted(() => ({
  state: new Map<string, "ok" | "not-connected">(),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
  baseUrls: new Map<string, string>(),
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

beforeEach(() => {
  access.state.clear();
  access.calls.length = 0;
  access.baseUrls.clear();
});

describe("runCapability video provider wiring", () => {
  it("calls with the connection's key and endpoint, never a configured key, endpoint or header", async () => {
    let seenBaseUrl: string | undefined;
    let seenHeaders: Record<string, string> | undefined;
    let seenKey: string | undefined;
    access.state.set("moonshot", "ok");
    access.baseUrls.set("moonshot", "https://moonshot.connection.test/v1");

    await withVideoFixture("player-one-video-merge", async ({ ctx, media, cache }) => {
      // As an older build stored it: an inline provider key, endpoint and headers,
      // and media's own (retired) endpoint and headers, none of which is read.
      const cfg = {
        models: {
          providers: {
            moonshot: {
              apiKey: "provider-key", // pragma: allowlist secret
              baseUrl: "https://provider.example/v1",
              headers: { "X-Provider": "1" },
              models: [],
            },
          },
        },
        tools: {
          media: {
            video: {
              enabled: true,
              baseUrl: "https://config.example/v1",
              headers: { "X-Config": "2" },
              models: [
                {
                  provider: "moonshot",
                  model: "kimi-k2.5",
                  baseUrl: "https://entry.example/v1",
                  headers: { "X-Entry": "3" },
                },
              ],
            },
          },
        },
      } as unknown as PlayerOneConfig;

      const result = await runCapability({
        capability: "video",
        cfg,
        ctx,
        attachments: cache,
        media,
        providerRegistry: new Map([
          [
            "moonshot",
            {
              id: "moonshot",
              capabilities: ["video"],
              describeVideo: async (req) => {
                seenBaseUrl = req.baseUrl;
                seenHeaders = req.headers;
                seenKey = req.apiKey;
                return { text: "video ok", model: req.model };
              },
            },
          ],
        ]),
      });

      expect(result.outputs[0]?.text).toBe("video ok");
      expect(result.outputs[0]?.provider).toBe("moonshot");
      expect(seenBaseUrl).toBe("https://moonshot.connection.test/v1");
      expect(seenKey).toBe(fakeConnectionKey("moonshot"));
      expect(seenHeaders).toBeUndefined();
    });
  });

  it("sends a superseded model from a media entry as its successor", async () => {
    // tools.media entries are { provider, model } objects the boot routing check
    // does not rewrite, so the runner sends the catalogue's current id. Both ids
    // are read from the catalogue by what they are.
    const superseded = realCatalogue.superseded("google");
    const successor = realCatalogue.successorOf(superseded.ref);
    let seenModel: string | undefined;
    access.state.set("google", "ok");

    await withVideoFixture("player-one-video-successor", async ({ ctx, media, cache }) => {
      const cfg = {
        tools: { media: { video: { enabled: true, models: [{ provider: "google", model: superseded.id }] } } },
      } as unknown as PlayerOneConfig;
      const result = await runCapability({
        capability: "video",
        cfg,
        ctx,
        attachments: cache,
        media,
        providerRegistry: new Map([
          [
            "google",
            {
              id: "google",
              capabilities: ["video"],
              describeVideo: async (req) => {
                seenModel = req.model;
                return { text: "video ok", model: req.model };
              },
            },
          ],
        ]),
      });
      expect(result.outputs[0]?.model).toBe(successor?.id);
    });
    expect(seenModel).toBe(successor?.id);
  });

  it("auto-selects the catalogue's connected video provider, and never the chat model's own provider outside the list", async () => {
    const isolatedAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-video-agent-"));
    const registry = () =>
      new Map([
        ["google", { id: "google", capabilities: ["video" as const], describeVideo: async () => ({ text: "google" }) }],
        [
          "moonshot",
          {
            id: "moonshot",
            capabilities: ["video" as const],
            describeVideo: async () => ({ text: "moonshot", model: "kimi-k2.5" }),
          },
        ],
      ]);
    const cfg = { tools: { media: { video: { enabled: true } } } } as unknown as PlayerOneConfig;
    try {
      await withEnvAsync(
        {
          // A key in the environment is never a connection (phase 5).
          GEMINI_API_KEY: "gemini-env-key", // secret-scan-ok: inert fixture
          GOOGLE_API_KEY: undefined,
          MOONSHOT_API_KEY: "moonshot-env-key", // secret-scan-ok: inert fixture
          PLAYER_ONE_AGENT_DIR: isolatedAgentDir,
          PI_CODING_AGENT_DIR: isolatedAgentDir,
        },
        async () => {
          await withVideoFixture("player-one-video-auto", async ({ ctx, media, cache }) => {
            // Nothing connected: nothing describes the video, whatever the environment holds.
            const none = await runCapability({
              capability: "video",
              cfg,
              ctx,
              attachments: cache,
              media,
              providerRegistry: registry(),
            });
            expect(none.outputs).toEqual([]);

            // Google connected: the catalogue's video provider describes it.
            access.state.set("google", "ok");
            const google = await runCapability({
              capability: "video",
              cfg,
              ctx,
              attachments: cache,
              media,
              providerRegistry: registry(),
            });
            expect(google.outputs[0]?.provider).toBe("google");

            // Google not connected, the chat model on a connected Moonshot, which has no row in the Video list: the
            // list alone decides, so nothing joins it from outside and the video is not described.
            access.state.set("google", "not-connected");
            access.state.set("moonshot", "ok");
            const moonshot = await runCapability({
              capability: "video",
              cfg,
              ctx,
              attachments: cache,
              media,
              providerRegistry: registry(),
              activeModel: { provider: "moonshot", model: "kimi-k2.5" },
            });
            expect(moonshot.decision.outcome).toBe("skipped");
            expect(moonshot.outputs).toEqual([]);
          });
        },
      );
    } finally {
      await fs.rm(isolatedAgentDir, { recursive: true, force: true });
    }
  });
});
