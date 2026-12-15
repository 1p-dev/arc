import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  COPILOT_MODELS_METADATA_KEY,
  copilotModelRefusal,
  copilotModelServed,
  copilotServedModelIds,
  copilotServedModels,
  readCopilotModels,
  readCopilotServedModels,
} from "./github-copilot-models.js";

/**
 * Frank's live bug on instance.example.com (22 Nov 2026): main on a Copilot Free account was sent Claude Sonnet 5.5, then Gemini 4
 * Argon, and GitHub refused both. The fixture is GitHub's model list for that Copilot Free account, read the same day
 * with the account's token and the Copilot SDK's integration (`GET {api}/models`), cut to the fields Arc reads. On that
 * account the API answered GPT-4.1 alone, though seven models were `enabled`: the others draw AI credits, which Free
 * reaches only through auto selection in GitHub's own apps.
 */
const FREE_LIST = JSON.parse(
  fs.readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../test/fixtures/github-copilot/models-copilot-free-2026-11-22.json",
    ),
    "utf8",
  ),
) as { data: Array<{ id: string; policy: { state: string } }> };
const FREE_SKU = "free_limited_copilot";

/**
 * A paid plan's list, built from the Free one (no paid account was read): the account's settings enable Claude Sonnet
 * 5.5, GPT-6 Sol and Gemini 4 Argon, and Kimi K3 stays off.
 */
function paidList() {
  const enabled = new Set(["claude-sonnet-5.5", "gpt-6-sol", "gemini-4-argon", "gpt-4.1", "gpt-6-luna"]);
  return {
    ...FREE_LIST,
    data: FREE_LIST.data.map((model) => ({
      ...model,
      policy: { state: enabled.has(model.id) ? "enabled" : model.id === "kimi-k3" ? "disabled" : "unconfigured" },
    })),
  };
}

function store(entries: Record<string, { provider: string; models?: string }>): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(
      Object.entries(entries).map(([id, entry]) => [
        id,
        {
          type: "api_key",
          provider: entry.provider,
          keyRef: { source: "vault", provider: "default", id },
          ...(entry.models === undefined ? {} : { metadata: { [COPILOT_MODELS_METADATA_KEY]: entry.models } }),
        },
      ]),
    ),
  } as AuthProfileStore;
}

describe("the models GitHub serves a Copilot account", () => {
  it("is GPT-4.1 alone on Copilot Free, the one enabled model that draws no credits", () => {
    expect(copilotServedModelIds(FREE_LIST, FREE_SKU)).toEqual(["gpt-4.1", "gpt-4.1-2025-04-14"]);
  });

  it("leaves out on Free every model Frank's main was sent, and every priced one that is enabled", () => {
    const served = copilotServedModelIds(FREE_LIST, FREE_SKU) ?? [];
    for (const refused of [
      "claude-sonnet-5.5",
      "gemini-4-argon",
      "gpt-6-luna",
      "claude-haiku-4.5",
      "mai-code-2-flash",
    ]) {
      expect(served, refused).not.toContain(refused);
    }
  });

  it("is every model the account's own policy enables on a paid plan, priced or not", () => {
    expect(copilotServedModelIds(paidList(), "copilot_pro_plus")).toEqual([
      "claude-sonnet-5.5",
      "gemini-4-argon",
      "gpt-4.1",
      "gpt-6-luna",
      "gpt-6-sol",
    ]);
  });

  it("is no answer for a reply that is not a model list, and skips entries it cannot read", () => {
    for (const reply of [undefined, null, "list", { data: "x" }, []]) {
      expect(copilotServedModelIds(reply, FREE_SKU), JSON.stringify(reply)).toBeUndefined();
    }
    const odd = {
      data: [
        null,
        "gpt-4.1",
        { id: 42, policy: { state: "enabled" } },
        { id: "", policy: { state: "enabled" } },
        { id: "no-policy" },
        { id: "string-policy", policy: "enabled" },
        {
          id: "zero-priced",
          policy: { state: "enabled" },
          billing: { token_prices: { default: { input_price: 0, output_price: 0 } } },
        },
        {
          id: "priced-as-text",
          policy: { state: "enabled" },
          billing: { token_prices: { default: { input_price: "0", output_price: "0" } } },
        },
        {
          id: "free-not-listed",
          policy: { state: "enabled" },
          billing: { restricted_to: ["pro"], token_prices: { default: { input_price: 0, output_price: 0 } } },
        },
      ],
    };
    expect(copilotServedModelIds(odd, FREE_SKU)).toEqual(["zero-priced"]);
  });
});

// Live on instance.example.com, 22 Nov 2026: GitHub's list without an API version carries no billing block, every model read as
// priced, and Copilot Free stored an empty answer that offered it nothing. A list the plan's rule cannot read stores no
// answer at all, so every row is offered, as for an account connected before Arc read one.
describe("a model list the plan's rule cannot read", () => {
  const withoutBilling = { data: FREE_LIST.data.map(({ id, policy }) => ({ id, policy })) };

  it("stores no answer when the list carries no billing for Free's rule", () => {
    expect(readCopilotServedModels(withoutBilling, FREE_SKU)).toEqual({ ok: false, missing: "billing" });
    expect(copilotServedModelIds(withoutBilling, FREE_SKU)).toBeUndefined();
  });

  it("stores no answer when the list enables models but the rule serves none", () => {
    const allPriced = {
      data: FREE_LIST.data.map((model) => ({
        ...model,
        billing: { token_prices: { default: { input_price: 1, output_price: 1 } } },
      })),
    };
    expect(readCopilotServedModels(allPriced, FREE_SKU)).toEqual({ ok: false, missing: "served_models" });
  });

  it("still stores an answer of none when the list enables no model for the account", () => {
    const noneEnabled = { data: FREE_LIST.data.map((model) => ({ ...model, policy: { state: "disabled" } })) };
    expect(readCopilotServedModels(noneEnabled, FREE_SKU)).toEqual({ ok: true, ids: [] });
  });

  it("serves a paid plan from its policy alone, billing or not", () => {
    expect(readCopilotServedModels({ data: [{ id: "gpt-4.1", policy: { state: "enabled" } }] }, "copilot_pro")).toEqual(
      {
        ok: true,
        ids: ["gpt-4.1"],
      },
    );
  });
});

describe("the models the connected Copilot accounts are served", () => {
  it("is every account's together, and nothing known while none has GitHub's answer", () => {
    expect(
      copilotServedModels(
        store({
          "github-copilot:free": { provider: "github-copilot", models: "gpt-4.1" },
          "github-copilot:pro": { provider: "github-copilot", models: "gpt-4.1,claude-sonnet-5.5" },
          "anthropic:default": { provider: "anthropic", models: "claude-opus-5-5" },
        }),
      ),
    ).toEqual(new Set(["gpt-4.1", "claude-sonnet-5.5"]));
    expect(copilotServedModels(store({ "github-copilot:default": { provider: "github-copilot" } }))).toBeUndefined();
    expect(copilotServedModels(undefined)).toBeUndefined();
  });

  it("serves nothing when the account's answer was an empty list", () => {
    const served = copilotServedModels(store({ "github-copilot:default": { provider: "github-copilot", models: "" } }));
    expect(served).toEqual(new Set());
    expect(copilotModelServed("gpt-4.1", served)).toBe(false);
  });

  it("offers everything while nothing is known, so an older connection is not emptied on a guess", () => {
    expect(copilotModelServed("claude-sonnet-5.5", undefined)).toBe(true);
  });
});

describe("the refusal a pinned Copilot model the account is not served gets", () => {
  it("names the model and what the account is served, by their names", () => {
    const text = copilotModelRefusal("claude-sonnet-5.5", new Set(["gpt-4.1"]));
    expect(text).toContain("Claude Sonnet 5.5");
    expect(text).toContain("It serves GPT-4.1");
  });

  it("says it serves none of Arc's models when the account is served none of them", () => {
    expect(copilotModelRefusal("gpt-4.1", new Set())).toContain("serves none of the models");
  });
});

describe("reading GitHub's model list", () => {
  it("names the Copilot SDK's integration, follows no redirect, and never quotes a failed request's message", async () => {
    const token = "github_pat_fixture"; // secret-scan-ok: inert fixture
    const ok = vi.fn(async () => ({ ok: true, status: 200, json: async () => FREE_LIST }) as Response);
    const read = await readCopilotModels({ token, baseUrl: "https://api.individual.githubcopilot.com", fetchFn: ok });
    expect(read.ok).toBe(true);
    const [url, init] = ok.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.individual.githubcopilot.com/models");
    expect((init.headers as Record<string, string>)["Copilot-Integration-Id"]).toBe("copilot-sdk");
    // Without a version GitHub's list carries no billing, and every model read as priced served Free nothing (live on
    // instance.example.com, 22 Nov 2026).
    expect((init.headers as Record<string, string>)["X-GitHub-Api-Version"]).toBe("2026-06-01");
    expect(init.redirect).toBe("error");
    const failing = vi.fn(async () => {
      throw new TypeError(`Headers.append: "Bearer ${token}" is an invalid header value`);
    });
    const failed = await readCopilotModels({
      token,
      baseUrl: "https://api.individual.githubcopilot.com",
      fetchFn: failing,
    });
    expect(failed).toEqual({ ok: false, refused: false, message: "TypeError" });
    const refused = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({}) }) as Response);
    expect(
      await readCopilotModels({ token, baseUrl: "https://api.individual.githubcopilot.com", fetchFn: refused }),
    ).toMatchObject({ ok: false, refused: true, status: 400 });
  });
});
