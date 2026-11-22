/**
 * Frank's Copilot Free account (22 Nov 2026): GitHub serves it GPT-4.1 alone through the API, but describing images
 * and reading PDFs took Copilot's default straight from the catalogue, its recommended row, Claude Sonnet 5.5, which
 * GitHub refuses that account. A kind's default for an account is now a row the account serves: the provider's first
 * served row stands in, and with none the kind falls to its next provider. The served models come from the recorded
 * Free model list (`github-copilot-models.ts`), so the rule under test is the one the runtime applies.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import {
  COPILOT_MODELS_METADATA_KEY,
  copilotModelsMetadataValue,
  copilotServedModelIds,
} from "../agents/providers/github-copilot-models.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import { pdfReadingKindOrder } from "../agents/tools/pdf-kind.js";
import { defaultImageModelFor } from "./defaults.js";
import { mediaKindOrder } from "./media-kind.js";
import type { MediaUnderstandingProvider } from "./types.js";

const NONE: KindStoredLists = { routable: [], notRoutable: [] };
const FREE_LIST = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../test/fixtures/github-copilot/models-copilot-free-2026-11-22.json",
    ),
    "utf8",
  ),
) as unknown;

/** A Copilot account as connected, with the answer for its plan stored, or none. */
function copilotStore(served: readonly string[] | undefined): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "github-copilot:default": {
        type: "api_key",
        provider: "github-copilot",
        keyRef: { source: "vault", provider: "default", id: "fixture" },
        ...(served ? { metadata: { [COPILOT_MODELS_METADATA_KEY]: copilotModelsMetadataValue(served) } } : {}),
      },
    },
  } as AuthProfileStore;
}

const FREE = copilotStore(copilotServedModelIds(FREE_LIST, "free_limited_copilot"));
const ADAPTERS = new Map<string, MediaUnderstandingProvider>(
  ["github-copilot", "openai"].map((id) => [
    id,
    { id, describeImage: async () => ({ text: "" }) } as unknown as MediaUnderstandingProvider,
  ]),
);
const sources = {
  stored: () => NONE,
  providerOrder: () => ["github-copilot", "openai"],
  ignored: () => new Set<string>(),
};

function describing(authStore: AuthProfileStore, connected = ["github-copilot", "openai"]) {
  return mediaKindOrder("image-description", {
    cfg: {},
    agentDir: "/tmp/agent",
    registry: ADAPTERS,
    managedProviders: () => [],
    authStore,
    sources,
    blockOf: (provider) => (connected.includes(provider) ? undefined : "not-connected"),
  });
}

const copilotKeys = (rows: Array<{ key: string; provider: string }>) =>
  rows.filter((row) => row.provider === "github-copilot").map((row) => row.key);

describe("describing images on a Copilot Free account", () => {
  it("never defaults to the catalogue's Copilot row the account is refused, and lets GPT-4.1 stand in", () => {
    // The catalogue's own default, unchanged: the account, not the catalogue, decides.
    expect(defaultImageModelFor("github-copilot")).toBe("claude-sonnet-5.5");
    const order = describing(FREE);
    expect(copilotKeys(order.candidates)).toEqual(["github-copilot/gpt-4.1"]);
    expect(order.candidates[0]?.key).toBe("github-copilot/gpt-4.1");
    const refused = order.passedOver.find((entry) => entry.row.key === "github-copilot/claude-sonnet-5.5");
    expect(refused).toMatchObject({
      drop: "provider_unavailable",
      detail: "the account's plan does not serve this model",
    });
  });

  it("offers every Copilot row as before while the account's plan is not known yet", () => {
    expect(copilotKeys(describing(copilotStore(undefined)).candidates)).toEqual(["github-copilot/claude-sonnet-5.5"]);
  });

  it("falls to the next provider when the account serves none of Copilot's image rows", () => {
    const order = describing(copilotStore([]));
    expect(copilotKeys(order.candidates)).toEqual([]);
    expect(order.candidates[0]?.provider).toBe("openai");
  });
});

describe("reading a PDF on a Copilot Free account", () => {
  it("never picks a Copilot reader the account is refused", () => {
    const order = pdfReadingKindOrder({
      cfg: {},
      agentDir: "/tmp/agent",
      authStore: FREE,
      sources,
      blockOf: (provider) => (provider === "github-copilot" ? undefined : "not-connected"),
    });
    const copilot = copilotKeys(order.candidates);
    for (const key of copilot) {
      expect(key).toBe("github-copilot/gpt-4.1");
    }
  });
});
