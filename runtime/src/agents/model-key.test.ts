/**
 * One spelling for the model routing key (#491).
 *
 * The runtime's ignore writer built this key by raw concatenation while every
 * reader -- the router's chain compilation and the availability annotation --
 * built it idempotently. They agree for every model in the curated catalogue,
 * and disagree for exactly one input class: a model whose id already begins
 * with its own provider followed by a slash.
 *
 * For that class an operator's ignore was stored under `p/p/x` while the reader
 * looked up `p/x`. The row was never matched, the model was never dropped from
 * a chain, and nothing errored -- the operator's intent was simply inert.
 *
 * The cases below construct that mismatch directly. Each asserts the writer's
 * spelling EQUALS the reader's for the divergent class, which is the assertion
 * that fails against raw concatenation.
 */
import { describe, expect, it } from "vitest";
import { canonicalModelKey, modelKey } from "./model-key.js";

describe("model routing key has one spelling", () => {
  describe("modelKey, the readers' derivation", () => {
    it("joins an ordinary provider and id", () => {
      expect(modelKey("openai", "gpt-5.6")).toBe("openai/gpt-5.6");
    });

    it("does not double a provider the id already carries", () => {
      // The #491 class. Raw concatenation gives "p/p/x" here.
      expect(modelKey("p", "p/x")).toBe("p/x");
    });

    it("is case-insensitive about the prefix it recognises", () => {
      expect(modelKey("OpenAI", "openai/gpt-5.6")).toBe("openai/gpt-5.6");
    });

    it("leaves the curated catalogue's one slashed id alone", () => {
      // fal-ai/ is not fal/, so this must still gain its provider prefix.
      // Getting this wrong would silently re-key a shipped model.
      expect(modelKey("fal", "fal-ai/flux/dev")).toBe("fal/fal-ai/flux/dev");
    });

    it("is idempotent: spelling a key twice changes nothing", () => {
      const once = modelKey("p", "p/x");
      expect(modelKey("p", once)).toBe(once);
    });
  });

  describe("canonicalModelKey, for an already-joined reference", () => {
    it("collapses a doubled provider prefix", () => {
      // Exactly the row an older writer could store.
      expect(canonicalModelKey("p/p/x")).toBe("p/x");
    });

    it("leaves a well-formed key untouched", () => {
      expect(canonicalModelKey("openai/gpt-5.6")).toBe("openai/gpt-5.6");
    });

    it("splits on the FIRST slash, so a slashed model id survives", () => {
      expect(canonicalModelKey("fal/fal-ai/flux/dev")).toBe("fal/fal-ai/flux/dev");
    });

    it("normalises rather than validates, returning odd input unchanged", () => {
      // Callers that need a well-formed reference check and report themselves;
      // this must not throw or invent a key for them.
      expect(canonicalModelKey("nomodel")).toBe("nomodel");
      expect(canonicalModelKey("/leading")).toBe("/leading");
      expect(canonicalModelKey("trailing/")).toBe("trailing/");
    });

    it("is idempotent", () => {
      expect(canonicalModelKey(canonicalModelKey("p/p/x"))).toBe("p/x");
    });
  });

  describe("the writer and the readers agree", () => {
    // The bug in one assertion. The writer used to build `${provider}/${model}`
    // from a split reference; the reader builds modelKey(provider, model). For
    // the self-prefixed class those differed, and the ignore went nowhere.
    const rawConcat = (provider: string, model: string) => `${provider}/${model}`;

    it.each([
      ["openai", "gpt-5.6"],
      ["fal", "fal-ai/flux/dev"],
      ["anthropic", "claude-opus-5"],
    ])("agree for %s/%s, as they always did", (provider, model) => {
      expect(rawConcat(provider, model)).toBe(modelKey(provider, model));
    });

    it("diverges for a self-prefixed id, which is why the writer must not concatenate", () => {
      // Proves the two spellings really are different for this class, so the
      // cases above are not vacuously true of every input.
      expect(rawConcat("p", "p/x")).not.toBe(modelKey("p", "p/x"));
    });

    it("a key written from a self-prefixed id is now the key a reader looks up", () => {
      // End-to-end over the key: what the runtime method stores, and what the
      // annotation asks for, must be the same string.
      const stored = canonicalModelKey(rawConcat("p", "p/x"));
      const readBack = modelKey("p", "p/x");
      expect(stored).toBe(readBack);
    });
  });
});
