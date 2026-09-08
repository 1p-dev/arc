/**
 * The refusal reader against the envelopes tools actually produce.
 *
 * Two families write "this failed" two different ways. `tools_load` and the
 * tool-execution boundary answer `{status:"error", ...}`; the Vault builds its
 * result by hand and answers `{ok:false, ...}` with no `status` key at all. Only
 * the first shape was read until int-8, so the live Vault refusal --
 * `{"ok":false,"error":"access_denied","reason":"kind_use_only"}` -- classified
 * as a fault and raised the save_memory nudge
 * (`.local/next-stage/mai-probe-int8.md`, FAIL 3).
 *
 * The fixtures come from the tools' own result builders, not from a restatement
 * of them: a fixture that says what the code does not produce is what let the
 * batch-8 fix ship green against a defect that was still live.
 */
import { describe, expect, it } from "vitest";
import { errorResult } from "./oc-vault-tool.results.js";
import { readPlatformRefusalCode, readPlatformRefusalCodeFromText } from "./tool-refusal.js";

/** The bytes `oc_vault` puts on the wire for a kind-use-only item. */
function vaultRefusalText(): string {
  const built = errorResult("access_denied", { reason: "kind_use_only" });
  return String(built.content[0]?.text);
}

describe("readPlatformRefusalCode reads the ok:false envelope", () => {
  it("reads the Vault's live refusal, code in `error` and verdict in `reason`", () => {
    const envelope = JSON.parse(vaultRefusalText());

    expect(envelope).toEqual({ ok: false, error: "access_denied", reason: "kind_use_only" });
    expect(envelope.status).toBeUndefined();
    expect(readPlatformRefusalCode(envelope)).toBe("access_denied");
    expect(readPlatformRefusalCodeFromText(vaultRefusalText())).toBe("access_denied");
  });

  it("reads the verdict out of `reason` when the code beside it is not one", () => {
    expect(readPlatformRefusalCode({ ok: false, error: "vault_unavailable", reason: "kind_use_only" })).toBe(
      "kind_use_only",
    );
  });

  it("still reads the status-error shapes it always did", () => {
    expect(readPlatformRefusalCode({ status: "error", error: "owner_only", message: "no" })).toBe("owner_only");
    expect(readPlatformRefusalCode({ status: "error", code: "not_found" })).toBe("not_found");
    expect(readPlatformRefusalCode({ status: "error", error: { code: "invalid_request" } })).toBe("invalid_request");
  });

  it("says nothing for a fault, a success, or a shape that is neither", () => {
    // The Vault's "something is wrong" answer is the same envelope shape with a
    // code that is not a refusal, and it must stay a fault.
    expect(
      readPlatformRefusalCode(JSON.parse(String(errorResult("vault_unavailable").content[0]?.text))),
    ).toBeUndefined();
    expect(readPlatformRefusalCode({ ok: false, error: "spawn_failed" })).toBeUndefined();
    expect(readPlatformRefusalCode({ ok: true, error: "access_denied" })).toBeUndefined();
    expect(readPlatformRefusalCode({ status: "ok", loaded: ["oc_cron"] })).toBeUndefined();
    expect(readPlatformRefusalCode({ error: "access_denied" })).toBeUndefined();
    expect(readPlatformRefusalCode(null)).toBeUndefined();
  });
});
