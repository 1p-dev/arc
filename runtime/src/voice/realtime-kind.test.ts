/**
 * Realtime (voice routing phase 3): the speech-to-speech models a realtime call runs on, `provider/model` rows in order.
 * The provider's Fast voice pick leads and is the one row used by itself, so an installation's realtime calls run on
 * what they ran on before the list; its other models wait below the line.
 */
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { KindStoredLists } from "../agents/routing/kind-resolver.js";
import type { KindSources } from "../agents/routing/kind-sources.js";
import { REALTIME_CALL_PROVIDERS, realtimeKindOrder, realtimeRows } from "./realtime-kind.js";

const none: KindStoredLists = { routable: [], notRoutable: [] };
const sources = (stored: KindStoredLists = none): KindSources => ({
  stored: () => stored,
  providerOrder: () => [],
  ignored: () => new Set(),
});
const authStore = { version: 1, profiles: {} } as never;

describe("the Realtime list", () => {
  const pick = realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id;
  const rows = realCatalogue.kindRows("realtime", "openai").map((row) => row.id);

  it("is OpenAI's realtime models, the pick first and used by itself, the rest below the line", () => {
    expect(REALTIME_CALL_PROVIDERS).toEqual(["openai"]);
    const order = realtimeKindOrder({ cfg: {}, connected: ["openai"], sources: sources(), authStore });
    expect(order.candidates.map((row) => row.key)).toEqual([`openai/${pick}`]);
    expect(order.notRoutable.map((state) => state.row.key).toSorted()).toEqual(
      rows
        .filter((id) => id !== pick)
        .map((id) => `openai/${id}`)
        .toSorted(),
    );
  });

  it("leads with the installation's saved pick, which is what Fast voice ran on before the list", () => {
    const other = rows.find((id) => id !== pick);
    expect(other).toBeDefined();
    const cfg = { agents: { defaults: { voiceModels: { realtimeVoice: { openai: other as string } } } } };
    expect(realtimeRows(cfg)[0]).toMatchObject({ key: `openai/${other}`, tier: 0 });
    expect(realtimeKindOrder({ cfg, connected: ["openai"], sources: sources(), authStore }).candidates[0]?.key).toBe(
      `openai/${other}`,
    );
  });

  it("has nothing to run on while OpenAI cannot serve, and follows an order the operator placed", () => {
    expect(realtimeKindOrder({ cfg: {}, connected: [], sources: sources(), authStore }).candidates).toEqual([]);
    const other = rows.find((id) => id !== pick) as string;
    const placed = sources({
      routable: [`openai/${other}`, `openai/${pick}`],
      notRoutable: [],
      allowed: [`openai/${other}`],
    });
    expect(realtimeKindOrder({ cfg: {}, connected: ["openai"], sources: placed, authStore }).candidates[0]?.key).toBe(
      `openai/${other}`,
    );
  });
});
