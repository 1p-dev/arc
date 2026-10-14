/**
 * A served fallback candidate takes the params of ITS OWN config entry.
 *
 * The mai thread of 2026-09-15: a chat requesting `openai-codex/gpt-5.6-terra`
 * fell back to `xai/grok-4.6` every turn, and the transcript's thinking
 * snapshot read grok-4.6 at `medium`. The box had no effort configuration at
 * all bar one line -- `agents.defaults.models["openai-codex/gpt-5.6-terra"]
 * .params.thinking = "medium"` -- the REQUESTED model's entry. grok-4.6's own
 * catalogue default is `high` and the chain entry carries no level, so `high`
 * is what the served model must run at, and what the snapshot must say.
 *
 * Deliberately real catalogue ids, against the convention in the sibling
 * resolver test: the catalogue's own per-model defaults are the fact under
 * test, and a fake provider cannot express "this model's default is high while
 * the requested model's configured default is medium". Both resolvers that
 * read a per-model config entry are covered here, because the level reaches
 * the provider twice -- once as the dispatched thinking level and once as the
 * entry's params.
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveExtraParams } from "./pi-embedded-runner/extra-params.js";
import { resolveAttemptThinking } from "./thinking-resolution.js";

const REQUESTED = { provider: "openai-codex", model: "gpt-5.6-terra" } as const;
const SERVED = { provider: "xai", model: "grok-4.7" } as const;

/** mai's shape: one line of effort config, on the requested model only. */
const MAI_CONFIG = {
  agents: { defaults: { models: { "openai-codex/gpt-5.6-terra": { params: { thinking: "medium" } } } } },
} as unknown as PlayerOneConfig;

describe("a served fallback candidate and the requested model's config entry", () => {
  it("runs the served model at its own catalogue default, not the requested model's configured medium", () => {
    // What the snapshot and the run-start log line read for the served model.
    const served = resolveAttemptThinking({
      cfg: MAI_CONFIG,
      ...SERVED,
      requestedModel: REQUESTED,
      // The chat's own level, as the displaced model left it.
      session: "medium",
    });
    expect(served.level).toBe("high");
    expect(served.source).toBe("catalogue");
    expect(served.displacedFromRequested).toBe(true);

    // The requested model is unaffected: its entry still names medium.
    expect(resolveAttemptThinking({ cfg: MAI_CONFIG, ...REQUESTED })).toMatchObject({
      level: "medium",
      source: "model-default",
    });
  });

  it("hands the served model none of the requested model's entry params", () => {
    expect(resolveExtraParams({ cfg: MAI_CONFIG, provider: REQUESTED.provider, modelId: REQUESTED.model })).toEqual({
      thinking: "medium",
    });
    // The served model has no entry, so nothing from the requested model's
    // reaches the provider with it.
    const servedParams = resolveExtraParams({ cfg: MAI_CONFIG, provider: SERVED.provider, modelId: SERVED.model });
    expect(servedParams?.thinking).toBeUndefined();
  });

  it("lets the served model's own entry params win when it has some", () => {
    const cfg = {
      agents: {
        defaults: {
          models: {
            "openai-codex/gpt-5.6-terra": { params: { thinking: "medium" } },
            "xai/grok-4.7": { params: { thinking: "low" } },
          },
        },
      },
    } as unknown as PlayerOneConfig;

    expect(resolveAttemptThinking({ cfg, ...SERVED, requestedModel: REQUESTED, session: "medium" })).toMatchObject({
      level: "low",
      source: "model-default",
      displacedFromRequested: true,
    });
    expect(resolveExtraParams({ cfg, provider: SERVED.provider, modelId: SERVED.model })).toMatchObject({
      thinking: "low",
    });
    expect(resolveExtraParams({ cfg, provider: REQUESTED.provider, modelId: REQUESTED.model })).toMatchObject({
      thinking: "medium",
    });
  });
});
