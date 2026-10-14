import { describe, expect, it } from "vitest";

import {
  FoldSourcesError,
  optionalFoldSourceCredentialRef,
  parseFoldSourceCredentialRef,
  rejectLegacyFoldSourceCredentialInput,
} from "../../runtime/src/knowledge/fold-sources/types.js";

/**
 * The parser that decides what may be handed to a Fold source as a credential,
 * pinned before it moves.
 *
 * This is the gate that keeps raw secrets out of the Fold source path
 * altogether: a source may reference a permanent native vault item and nothing
 * else. The tool and service suites pin the two error CODES at their
 * boundaries; this pins the rules that produce them, because each one is a way
 * in if it drifts -- an extra key smuggling a literal token beside the ref, a
 * `provider` that is not this vault, an unbounded id, or a legacy field name
 * the rejection list forgot.
 */

describe("parseFoldSourceCredentialRef", () => {
  it("accepts exactly a native vault ref, and trims the id", () => {
    expect(
      parseFoldSourceCredentialRef({ source: "vault", provider: "player-one", id: "  item-1  " }),
    ).toEqual({ source: "vault", provider: "player-one", id: "item-1" });
  });

  it("refuses anything that is not an object", () => {
    for (const value of [undefined, null, "vault:item-1", 7, true, ["vault"]]) {
      expect(() => parseFoldSourceCredentialRef(value), JSON.stringify(value) ?? "undefined")
        .toThrow(FoldSourcesError);
    }
    // A raw string is the shape a caller reaches for first, and it is exactly
    // what must not work: it is how a literal token gets in.
    expect(() => parseFoldSourceCredentialRef("sk-live-not-a-ref")).toThrow(
      /invalid_credential_ref|permanent native/i,
    );
  });

  it("refuses a ref carrying any key beyond source, provider and id", () => {
    // An accepted extra key is a place to hide a literal credential beside the
    // reference, which the caller downstream might then read.
    expect(() =>
      parseFoldSourceCredentialRef({
        source: "vault",
        provider: "player-one",
        id: "item-1",
        token: "sk-live-smuggled",
      }),
    ).toThrow(FoldSourcesError);
  });

  it("refuses a foreign source or provider, and an absent or over-long id", () => {
    const valid = { source: "vault", provider: "player-one", id: "item-1" };
    for (const [label, ref] of [
      ["legacy vault: source", { ...valid, source: "vault:legacy" }],
      ["foreign provider", { ...valid, provider: "onepassword" }],
      ["empty id", { ...valid, id: "" }],
      ["whitespace id", { ...valid, id: "   " }],
      ["non-string id", { ...valid, id: 12 }],
      ["id over 200 characters", { ...valid, id: "x".repeat(201) }],
    ] as const) {
      expect(() => parseFoldSourceCredentialRef(ref), label).toThrow(FoldSourcesError);
    }
    // The controls: the ceiling itself is accepted, and so is the valid ref.
    expect(parseFoldSourceCredentialRef({ ...valid, id: "x".repeat(200) }).id).toHaveLength(200);
    expect(parseFoldSourceCredentialRef(valid)).toEqual(valid);
  });

  it("carries the code the tool surface reports", () => {
    try {
      parseFoldSourceCredentialRef("not a ref");
      expect.unreachable("expected a FoldSourcesError");
    } catch (error) {
      expect(error).toBeInstanceOf(FoldSourcesError);
      expect((error as FoldSourcesError).code).toBe("invalid_credential_ref");
      expect((error as FoldSourcesError).name).toBe("FoldSourcesError");
    }
  });
});

describe("optionalFoldSourceCredentialRef", () => {
  it("lets undefined through and parses anything else, including null", () => {
    expect(optionalFoldSourceCredentialRef(undefined)).toBeUndefined();
    expect(optionalFoldSourceCredentialRef({ source: "vault", provider: "player-one", id: "i" })).toEqual(
      { source: "vault", provider: "player-one", id: "i" },
    );
    // Null is not "absent": a caller that meant to clear the credential must
    // say so with undefined, not with a value the parser would have to guess at.
    expect(() => optionalFoldSourceCredentialRef(null)).toThrow(FoldSourcesError);
  });
});

describe("rejectLegacyFoldSourceCredentialInput", () => {
  it("rejects every spelling a raw credential arrives under", () => {
    for (const field of [
      "apiKey",
      "api_key",
      "apiKeyToken",
      "api_key_token",
      "credential",
      "key",
      "secret",
      "token",
      "value",
    ]) {
      expect(() => rejectLegacyFoldSourceCredentialInput({ [field]: "x" }), field).toThrow(
        FoldSourcesError,
      );
    }
  });

  it("reports raw_credential_rejected, and passes an input with none of them", () => {
    try {
      rejectLegacyFoldSourceCredentialInput({ displayName: "ok", token: "x" });
      expect.unreachable("expected a FoldSourcesError");
    } catch (error) {
      expect((error as FoldSourcesError).code).toBe("raw_credential_rejected");
    }
    expect(() =>
      rejectLegacyFoldSourceCredentialInput({
        displayName: "ok",
        endpointUrl: "https://fold.example",
        credentialRef: { source: "vault", provider: "player-one", id: "i" },
      }),
    ).not.toThrow();
  });

  it("looks at the field name only, not at the value, so an empty one is still refused", () => {
    expect(() => rejectLegacyFoldSourceCredentialInput({ token: "" })).toThrow(FoldSourcesError);
  });
});
