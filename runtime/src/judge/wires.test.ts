import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadFixtureCatalogue } from "../../test/helpers/models.js";
import { JUDGEMENT_APIS } from "../catalog/catalogue-format.js";
import { currentCatalogue, replaceCatalogue } from "../catalog/catalogue-holder.js";
import { decisionsUrl } from "./decisions-url.js";
import { judgementAdapters, judgementChain, judgementOptInRefs, judgementProviderIds } from "./judgement-providers.js";
import { judge, type JudgeServiceDeps } from "./service.js";
import { JUDGEMENT_WIRES } from "./wires.js";

/**
 * A decision provider on a wire the judge speaks is added with catalogue rows
 * alone (plan one-provider-connection, phase 3): a catalogue of three providers
 * no code has heard of, one on each wire, is called on each, at the path its
 * file names and on the base its connection names.
 */

const decider = (id: string, judgement: "native" | "limited") => ({
  id,
  name: `Invented ${id}`,
  reasoning: false,
  input: ["text"],
  contextWindow: 32_000,
  cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 },
  tokenizerFamily: "invented-decider",
  capabilities: {
    agentic: "limited",
    vision: "unsupported",
    judgement,
    chat: "unsupported",
    "tool-use": "unsupported",
  },
  effort: { levels: ["off"], native: "off", default: "off" },
});

/** The three invented providers: each file names its wire, and two a path of their own. */
const INVENTED = {
  "invented-envelope": {
    judgementApi: "typesafe-decisions",
    judgementPath: "/decide/v2/run",
    models: [decider("env-1", "native")],
  },
  "invented-openai": { judgementApi: "openai-decisions", models: [decider("oai-1", "limited")] },
  "invented-google": {
    judgementApi: "google-decisions",
    judgementPath: "v9/decide",
    models: [decider("goo-1", "limited")],
  },
} as const;

/** Each one's connection base. */
const BASES: Record<string, string> = {
  "invented-envelope": "https://envelope.example/api/v1",
  "invented-openai": "https://openai-shaped.example/v1",
  "invented-google": "https://google-shaped.example/gemini",
};

let restore: (() => void) | undefined;
let dir: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "judgement-wires-"));
  fs.writeFileSync(
    path.join(dir, "index.jsonc"),
    JSON.stringify({ schemaVersion: 1, revision: 1, news: null, providers: Object.keys(INVENTED) }),
  );
  for (const [provider, file] of Object.entries(INVENTED)) {
    fs.writeFileSync(
      path.join(dir, `${provider}.jsonc`),
      JSON.stringify({ provider, ...file, superseded: {}, removed: [], disabled: [] }),
    );
  }
  const previous = currentCatalogue();
  restore = () => replaceCatalogue(previous);
  replaceCatalogue(loadFixtureCatalogue(dir));
});

afterEach(() => {
  restore?.();
  restore = undefined;
  if (dir) {
    fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

/** A server for each wire, answering the one question `ok` yes, in that wire's own shape. */
function servers(): typeof fetch {
  // The wires always post to a string address.
  return vi.fn(async (at: string) => {
    const answers = at.startsWith("https://envelope.example/")
      ? { ok: { type: "noul", noul: 0.8 } }
      : at.startsWith("https://openai-shaped.example/")
        ? [{ type: "predicate", name: "q0", probability: 0.8 }]
        : { q0: { type: "noul", noul: 0.8, confidence: 1 } };
    return new Response(JSON.stringify({ answers }), { status: 200 });
  }) as unknown as typeof fetch;
}

function tenant(connected: string, fetchFn: typeof fetch): JudgeServiceDeps {
  const none = { endpoints: () => [] };
  return {
    chain: () => judgementChain(none),
    optIns: judgementOptInRefs,
    adapters: judgementAdapters(none),
    isConnected: (provider) => provider === connected,
    isSwitchedOff: () => false,
    resolveApiKey: async () => "k",
    resolveBaseUrl: (provider) => BASES[provider],
    sleep: async () => {},
    now: () => 0,
    fetchFn,
  };
}

describe("a decision provider on a known wire, from catalogue rows alone", () => {
  it("has an adapter and a place in the chain", () => {
    expect(judgementProviderIds({ endpoints: () => [] })).toEqual([
      "invented-envelope",
      "invented-openai",
      "invented-google",
    ]);
    expect(judgementChain({ endpoints: () => [] })).toEqual([
      "invented-envelope/env-1",
      "invented-openai/oai-1",
      "invented-google/goo-1",
    ]);
  });

  it("is called on its wire, at its file's path against its connection's base, and answers", async () => {
    const expected: Record<string, string> = {
      // `/decide/v2/run` hangs off the origin; `v9/decide` off the base; the OpenAI wire's own `decisions` off the base.
      "invented-envelope": "https://envelope.example/decide/v2/run",
      "invented-openai": "https://openai-shaped.example/v1/decisions",
      "invented-google": "https://google-shaped.example/gemini/v9/decide",
    };
    for (const provider of Object.keys(INVENTED)) {
      const fetchFn = servers();
      const result = await judge(
        { state: "The parcel arrived.", questions: { ok: { type: "noul", instructions: "Did it arrive?" } } },
        tenant(provider, fetchFn),
      );
      const calls = (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls;
      expect(
        calls.map((call) => call[0]),
        provider,
      ).toEqual([expected[provider]]);
      expect(result.provider, provider).toBe(provider);
      expect(result.answers.ok, provider).toEqual({ type: "noul", noul: 0.8 });
    }
  });
});

describe("the adapter table", () => {
  it("has one factory for every wire the catalogue knows, and no other", () => {
    expect(Object.keys(JUDGEMENT_WIRES).toSorted()).toEqual([...JUDGEMENT_APIS].toSorted());
  });
});

describe("decisionsUrl: where a key may be sent", () => {
  it("resolves judgementPath as catalogue-format.ts defines it: a leading / replaces the base's path, none appends", () => {
    // Origin-relative: OpenRouter's own base and path.
    expect(decisionsUrl("https://openrouter.ai/api/v1", "/api/alpha/decisions")).toBe(
      "https://openrouter.ai/api/alpha/decisions",
    );
    // Appended: TypeSafe's base and its wire's own path.
    expect(decisionsUrl("https://api.typesafe.ai/v1", "systemone")).toBe("https://api.typesafe.ai/v1/systemone");
    expect(decisionsUrl("https://google-shaped.example/gemini", "v9/decide")).toBe(
      "https://google-shaped.example/gemini/v9/decide",
    );
  });

  it("resolves a path against the base, or against its origin when it starts with /", () => {
    expect(decisionsUrl("https://api.example/v1", "systemone")).toBe("https://api.example/v1/systemone");
    expect(decisionsUrl("https://api.example/v1/", "decisions")).toBe("https://api.example/v1/decisions");
    expect(decisionsUrl("https://api.example/api/v1", "/api/alpha/decisions")).toBe(
      "https://api.example/api/alpha/decisions",
    );
    expect(decisionsUrl("https://api.example", "/v1/decisions")).toBe("https://api.example/v1/decisions");
    // The base's own query and fragment never travel with a decisions call.
    expect(decisionsUrl("https://api.example/v1?key=x#f", "decisions")).toBe("https://api.example/v1/decisions");
  });

  it("never names a host the base does not, whatever the path says", () => {
    for (const path of [
      "//evil.example/decisions",
      "https://evil.example/decisions",
      "http:evil.example",
      "javascript:alert(1)",
      "/\\evil.example/x",
      "\\\\evil.example\\x",
      "../../../decisions",
      "v1/../../x",
      "%2e%2e/%2e%2e/x",
      "decisions?redirect=https://evil.example",
      "decisions#x",
      " decisions",
      "",
    ]) {
      expect(decisionsUrl("https://api.example/v1", path), path).toBeUndefined();
    }
  });

  it("refuses a base that is missing or not an http address", () => {
    for (const base of [undefined, "", "   ", "not a url", "file:///etc/passwd", "ftp://api.example/v1", "data:,x"]) {
      expect(decisionsUrl(base, "decisions"), String(base)).toBeUndefined();
    }
  });
});
