import { describe, expect, it } from "vitest";
import {
  formatServedModelLabel,
  requestNamesAModel,
  readServedModelIdentity,
  resolveActiveModelLabel,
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

  it("answers a BARE requested id with the canonical qualified form", () => {
    // Operator ruling: "we should report the full provider/model format that
    // most systems use". A bare id names a model that routing ignores
    // entirely, so echoing it claimed a model that never ran. This is the
    // widest-blast-radius case -- bare ids are how most off-the-shelf clients
    // address us -- so it is pinned deliberately rather than left implied.
    expect(resolveServedModelLabel({ requested: "gpt-4", result: servedByOpus })).toBe(
      "anthropic/claude-opus-5",
    );
    expect(resolveServedModelLabel({ requested: "openclaw", result: servedByOpus })).toBe(
      "anthropic/claude-opus-5",
    );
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

describe("requestNamesAModel", () => {
  it("separates model names from the agent namespace", () => {
    for (const named of ["anthropic/claude-opus-5", "easy-dev-fake/echo-16k", "gpt-4", "openclaw"]) {
      expect(requestNamesAModel(named), `${named} names a model`).toBe(true);
    }
    // The agent namespace is not an unqualified model id: these keep their
    // label, and the operator's widening ruling was read as not touching them.
    for (const alias of ["agent:main", "openclaw:main", "openclaw/main"]) {
      expect(requestNamesAModel(alias), `${alias} addresses an agent`).toBe(false);
    }
    for (const nothing of ["", "   ", undefined]) {
      expect(requestNamesAModel(nothing)).toBe(false);
    }
  });
});

/**
 * Streaming half: one label per chunk, because a turn can be served by two
 * models and no single label is true of the whole stream.
 */
describe("resolveActiveModelLabel", () => {
  const dispatched = { activeProvider: "anthropic", activeModel: "claude-opus-5" };

  it("names the dispatch producing this chunk, composed", () => {
    expect(
      resolveActiveModelLabel({ requested: "openai-codex/gpt-5.6-luna", context: dispatched }),
    ).toBe("anthropic/claude-opus-5");
  });

  it("follows a mid-stream switch: the same request, two labels", () => {
    const requested = "openai-codex/gpt-5.6-luna";
    const first = resolveActiveModelLabel({
      requested,
      context: { activeProvider: "openai-codex", activeModel: "gpt-5.6-luna" },
    });
    const afterSwitch = resolveActiveModelLabel({ requested, context: dispatched });
    // This is the whole point of per-chunk labeling: the switch is visible in
    // the stream rather than hidden behind one label chosen up front.
    expect(first).toBe("openai-codex/gpt-5.6-luna");
    expect(afterSwitch).toBe("anthropic/claude-opus-5");
    expect(first).not.toBe(afterSwitch);
  });

  it("falls back to the request when nothing has been dispatched yet", () => {
    // The role chunk can be written before any dispatch is recorded, and the
    // created/in_progress resources on /v1/responses always are. That is the
    // accepted gap, not a bug: the operator priced it.
    const requested = "openai-codex/gpt-5.6-luna";
    for (const context of [undefined, {}, { activeProvider: "anthropic" }, { activeModel: "  " }]) {
      expect(resolveActiveModelLabel({ requested, context })).toBe(requested);
    }
  });

  it("uses the bare id when the dispatch recorded no provider", () => {
    expect(
      resolveActiveModelLabel({ requested: "a/b", context: { activeModel: "claude-opus-5" } }),
    ).toBe("claude-opus-5");
  });

  it("keeps the agent namespace and proxy mode untouched, as the completed-run path does", () => {
    for (const alias of ["agent:main", "openclaw:main", "openclaw/main"]) {
      expect(resolveActiveModelLabel({ requested: alias, context: dispatched })).toBe(alias);
    }
    expect(
      resolveActiveModelLabel({ requested: "openai/proxy", proxyMode: true, context: dispatched }),
    ).toBe("openai/proxy");
    // A bare id is NOT in that group: it names a model, so it is answered with
    // the canonical form, streaming included.
    expect(resolveActiveModelLabel({ requested: "gpt-4", context: dispatched })).toBe(
      "anthropic/claude-opus-5",
    );
  });
});
