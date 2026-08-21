import { describe, expect, it } from "vitest";
import {
  formatServedModelLabel,
  isProviderQualifiedModel,
  readServedModelIdentity,
  resolveServedModelLabel,
} from "./served-model-label.js";

/**
 * #489: an OpenAI-compatible response must name the model that SERVED the
 * turn, not the one the caller asked for.
 *
 * The cases that matter are the ones where the two differ, and the ones where
 * substituting would be wrong (an agent alias, proxy mode, a run that reported
 * nothing). The composed-label case is the reason this is not a one-liner:
 * `agentMeta` reports a bare model id, callers write provider-qualified ids,
 * and returning the bare form would both change what the field means and stop
 * the value round-tripping into a following request.
 */

const servedByOpus = {
  meta: { agentMeta: { provider: "anthropic", model: "claude-opus-5", usage: { input: 1 } } },
  payloads: [{ text: "hello" }],
};

describe("resolveServedModelLabel", () => {
  it("reports the model that served, composed into the caller's vocabulary", () => {
    expect(
      resolveServedModelLabel({
        requested: "openai-codex/gpt-5.6-luna",
        result: servedByOpus,
      }),
    ).toBe("anthropic/claude-opus-5");
  });

  it("round-trips: a qualified request answers with a qualified id", () => {
    const label = resolveServedModelLabel({
      requested: "easy-dev-fake/echo-16k",
      result: { meta: { agentMeta: { provider: "easy-dev-fake", model: "echo-16k" } } },
    });
    // The bare id would be a different request shape on the way back in: no
    // slash means no provider-qualified override, so the next call would route
    // somewhere else entirely.
    expect(label).toBe("easy-dev-fake/echo-16k");
    expect(label).toContain("/");
  });

  it("echoes the request when the caller addressed an agent, not a model", () => {
    for (const alias of ["agent:main", "agent:passthrough", "openclaw:main", "openclaw/main"]) {
      expect(resolveServedModelLabel({ requested: alias, result: servedByOpus })).toBe(alias);
    }
  });

  it("echoes the request in proxy mode", () => {
    expect(
      resolveServedModelLabel({ requested: "proxy", proxyMode: true, result: servedByOpus }),
    ).toBe("proxy");
    expect(
      resolveServedModelLabel({
        requested: "openai/proxy",
        proxyMode: true,
        result: servedByOpus,
      }),
    ).toBe("openai/proxy");
  });

  it("echoes the request when the run reported no model", () => {
    const requested = "openai-codex/gpt-5.6-luna";
    for (const result of [
      undefined,
      null,
      {},
      { meta: {} },
      { meta: { agentMeta: {} } },
      { meta: { agentMeta: { model: "" } } },
      { meta: { agentMeta: { model: "   " } } },
      { meta: "not-an-object" },
    ]) {
      expect(resolveServedModelLabel({ requested, result })).toBe(requested);
    }
  });

  it("falls back to the bare id when the run reported no provider", () => {
    expect(
      resolveServedModelLabel({
        requested: "some/thing",
        result: { meta: { agentMeta: { model: "claude-opus-5" } } },
      }),
    ).toBe("claude-opus-5");
  });

  it("leaves a BARE requested id echoing, deliberately", () => {
    // `gpt-4` and `openclaw` select no agent either, so routing ignores them
    // exactly as it ignores a qualified id it cannot serve -- but widening the
    // substitution to bare ids would change what every generic caller sees,
    // which was not in this change's scope. Pinned so the narrowness is a
    // decision on the record rather than an accident, and so widening it later
    // has to come here first. Open question on #489.
    expect(resolveServedModelLabel({ requested: "gpt-4", result: servedByOpus })).toBe("gpt-4");
    expect(resolveServedModelLabel({ requested: "openclaw", result: servedByOpus })).toBe(
      "openclaw",
    );
  });

  it("is not fooled by shapes that only look qualified", () => {
    for (const requested of ["/leading", "trailing/", "a/ ", " ", ""]) {
      expect(resolveServedModelLabel({ requested, result: servedByOpus })).toBe(requested);
    }
  });
});

describe("readServedModelIdentity", () => {
  it("reads the pair the runner stamped on the result", () => {
    expect(readServedModelIdentity(servedByOpus)).toEqual({
      provider: "anthropic",
      model: "claude-opus-5",
    });
  });

  it("trims and drops empty values rather than reporting blanks", () => {
    expect(readServedModelIdentity({ meta: { agentMeta: { provider: " ", model: " x " } } })).toEqual(
      { provider: undefined, model: "x" },
    );
  });

  it("survives every shape the plugin boundary can hand it", () => {
    for (const result of [undefined, null, 0, "", [], { meta: null }, { meta: { agentMeta: 7 } }]) {
      expect(readServedModelIdentity(result)).toEqual({});
    }
  });
});

describe("formatServedModelLabel", () => {
  it("composes, or returns undefined when there is no model to report", () => {
    expect(formatServedModelLabel({ provider: "anthropic", model: "claude-opus-5" })).toBe(
      "anthropic/claude-opus-5",
    );
    expect(formatServedModelLabel({ model: "claude-opus-5" })).toBe("claude-opus-5");
    expect(formatServedModelLabel({ provider: "anthropic" })).toBeUndefined();
    expect(formatServedModelLabel({})).toBeUndefined();
  });
});

describe("isProviderQualifiedModel", () => {
  it("accepts a provider-qualified model and nothing else", () => {
    expect(isProviderQualifiedModel("anthropic/claude-opus-5")).toBe(true);
    expect(isProviderQualifiedModel("easy-dev-fake/echo-16k")).toBe(true);
    for (const not of [
      "agent:main",
      "openclaw:main",
      // wears the qualified shape, but selects an agent
      "openclaw/main",
      "gpt-4",
      "openclaw",
      "/leading",
      "trailing/",
      "",
      undefined,
    ]) {
      expect(isProviderQualifiedModel(not), `${String(not)} must not count as qualified`).toBe(
        false,
      );
    }
  });
});
