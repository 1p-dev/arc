import { curatedKindModels } from "../../../catalog/curated-models.js";
import type { AccountTestContext, ProviderAccountTest } from "./contract.js";
import { countWords, listLength, readAccountTestResponse } from "./http.js";

/**
 * The tests of the providers that have no plugin to offer one: TypeSafe (the
 * judge calls it from core) and Voyage (the embeddings call it from core).
 * Each sits here beside the others rather than in a plugin, and says the same
 * kind of thing a plugin's test says.
 */

function endpoint(ctx: AccountTestContext, fallback: string): string {
  return (ctx.connection.baseUrl?.trim() || fallback).replace(/\/+$/, "");
}

/**
 * TypeSafe: its free model list, the same check the key passed when it was
 * connected (typesafe-credential-validation.ts). It spends nothing and changes
 * nothing, and goes to the connection's own endpoint.
 */
export function typesafeAccountTest(fetchFn?: typeof fetch): ProviderAccountTest {
  return async (ctx) => {
    const response = await (fetchFn ?? fetch)(`${endpoint(ctx, "https://api.typesafe.ai/v1")}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${ctx.connection.apiKey}`, Accept: "application/json" },
      // Never followed: the key goes only to the address the connection names.
      redirect: "manual",
      signal: ctx.signal,
    });
    return readAccountTestResponse(response, {
      method: "Checked the key with TypeSafe's /v1/models",
      detail: (body) => {
        const count = listLength(body, "data");
        return count === undefined ? undefined : countWords(count, "model", "models");
      },
    });
  };
}

/** Voyage's cheapest embedding row, for the smallest real call: one word. */
function cheapestVoyageModel(): string | undefined {
  const rows = [...curatedKindModels("embedding", "voyage")];
  const price = (row: (typeof rows)[number]) =>
    (row as { price?: { textInput?: number } }).price?.textInput ?? Number.POSITIVE_INFINITY;
  return rows.toSorted((a, b) => price(a) - price(b))[0]?.id;
}

/**
 * Voyage: it has no free endpoint that reads the key (no model list), so the
 * cheapest real call of its kind: one word embedded with its cheapest model.
 */
export function voyageAccountTest(fetchFn?: typeof fetch): ProviderAccountTest {
  return async (ctx) => {
    const model = cheapestVoyageModel();
    if (!model) {
      return undefined;
    }
    const response = await (fetchFn ?? fetch)(`${endpoint(ctx, "https://api.voyageai.com/v1")}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ctx.connection.apiKey}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, input: ["ping"], input_type: "query" }),
      redirect: "manual",
      signal: ctx.signal,
    });
    return readAccountTestResponse(response, {
      method: `Embedded one word with ${model}`,
      detail: (body) => {
        const first = (body as { data?: Array<{ embedding?: unknown }> } | undefined)?.data?.[0]?.embedding;
        return Array.isArray(first) ? countWords(first.length, "dimension", "dimensions") : undefined;
      },
    });
  };
}

/** The core's own tests, by provider id. A provider with a plugin offers its test there instead. */
export const CORE_ACCOUNT_TESTS: Readonly<Record<string, ProviderAccountTest>> = {
  typesafe: typesafeAccountTest(),
  voyage: voyageAccountTest(),
};
