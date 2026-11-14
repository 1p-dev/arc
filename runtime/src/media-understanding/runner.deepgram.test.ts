import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { fakeConnectionKey } from "../test-utils/provider-access-fake.js";
import { buildProviderRegistry, runCapability as runCapabilityRaw } from "./runner.js";
import { withAudioFixture, withPlacedRows } from "./runner.test-utils.js";

const runCapability = withPlacedRows(runCapabilityRaw);

// Deepgram connected on the Providers page: its key and endpoint come from the
// connection, through the provider access seam (one-provider-connection, phase 5).
const access = vi.hoisted(() => ({
  state: new Map([["deepgram", "ok" as const]]),
  fallback: "not-connected" as const,
  calls: [] as Array<{ provider: string }>,
  baseUrls: new Map([["deepgram", "https://deepgram.connection.test/v1"]]),
}));
vi.mock("../agents/providers/provider-access.js", async (importOriginal) =>
  (await import("../test-utils/provider-access-fake.js")).fakeProviderAccessModule(await importOriginal(), access),
);

describe("runCapability deepgram provider options", () => {
  it("merges provider options, and sends the connection's key and endpoint, never a configured endpoint or header", async () => {
    await withAudioFixture("player-one-deepgram", async ({ ctx, media, cache }) => {
      let seenQuery: Record<string, string | number | boolean> | undefined;
      let seenBaseUrl: string | undefined;
      let seenHeaders: Record<string, string> | undefined;
      let seenKey: string | undefined;

      const providerRegistry = buildProviderRegistry({
        deepgram: {
          id: "deepgram",
          capabilities: ["audio"],
          transcribeAudio: async (req) => {
            seenQuery = req.query;
            seenBaseUrl = req.baseUrl;
            seenHeaders = req.headers;
            seenKey = req.apiKey;
            return { text: "ok", model: req.model };
          },
        },
      });

      const cfg = {
        models: {
          providers: {
            deepgram: {
              baseUrl: "https://provider.example",
              apiKey: "test-key",
              headers: {
                "X-Provider": "1",
                "X-Provider-Managed": "secretref-managed",
              },
              models: [],
            },
          },
        },
        tools: {
          media: {
            audio: {
              enabled: true,
              baseUrl: "https://config.example",
              headers: {
                "X-Config": "2",
                "X-Config-Managed": "secretref-env:DEEPGRAM_HEADER_TOKEN",
              },
              providerOptions: {
                deepgram: {
                  detect_language: true,
                  punctuate: true,
                },
              },
              deepgram: { smartFormat: true },
              models: [
                {
                  provider: "deepgram",
                  model: "nova-3",
                  baseUrl: "https://entry.example",
                  headers: {
                    "X-Entry": "3",
                    "X-Entry-Managed": "secretref-managed",
                  },
                  providerOptions: {
                    deepgram: {
                      detectLanguage: false,
                      punctuate: false,
                      smart_format: true,
                    },
                  },
                },
              ],
            },
          },
        },
      } as unknown as PlayerOneConfig;

      const result = await runCapability({
        capability: "audio",
        cfg,
        ctx,
        attachments: cache,
        media,
        providerRegistry,
      });
      expect(result.outputs[0]?.text).toBe("ok");
      // An older build's endpoint and header settings (now retired) and the inline provider block are not read.
      expect(seenBaseUrl).toBe("https://deepgram.connection.test/v1");
      expect(seenKey).toBe(fakeConnectionKey("deepgram"));
      expect(seenHeaders).toBeUndefined();
      expect(seenQuery).toMatchObject({
        detect_language: false,
        punctuate: false,
        smart_format: true,
      });
      expect((seenQuery as Record<string, unknown>)["detectLanguage"]).toBeUndefined();
    });
  });
});
