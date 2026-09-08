/**
 * The save_memory nudge fires for faults, never for refusals.
 *
 * Abnormality 2 of the 0.3.208 shakedown of ai.host.example.com: the "distil the
 * failure ... call save_memory" banner rendered on the Vault's `kind_use_only`
 * refusal, on a `tools_load` `owner_only`, on a `channel_pairing`
 * INVALID_REQUEST and on a name that is not a tool. Each of those is the
 * platform answering correctly, and each of them pointed the agent at a durable
 * memory write; the two 0.3.206 coordinator notes came from that mechanism.
 *
 * `exploratory: true` is what suppresses the banner and keeps the failure out
 * of the per-session tracker, so it is what these assert. The error itself is
 * still surfaced to the agent unchanged in every case.
 */
import { describe, expect, it } from "vitest";
import { detectToolFailure } from "./turn-failures.js";

/** The envelope a tool that RETURNS a coded refusal produces. */
function refusalEnvelope(code: string, message: string) {
  return { details: { status: "error", error: code, message } };
}

describe("refusals do not arm the save_memory nudge", () => {
  it("suppresses it for tools_load's owner-only verdict", () => {
    const detected = detectToolFailure(
      refusalEnvelope("owner_only", "Owner-only, cannot load in this session: oc_cron."),
    );
    expect(detected?.exploratory).toBe(true);
  });

  it("suppresses it for a Vault kind refusal", () => {
    const detected = detectToolFailure(
      refusalEnvelope("kind_use_only", "This item's kind may be used but never read back."),
    );
    expect(detected?.exploratory).toBe(true);
  });

  it("suppresses it for an access refusal and a resource probe", () => {
    expect(detectToolFailure(refusalEnvelope("access_denied", "not yours"))?.exploratory).toBe(true);
    expect(detectToolFailure(refusalEnvelope("not_found", "no such row"))?.exploratory).toBe(true);
    // The same code spelled the other way is the same refusal.
    expect(detectToolFailure(refusalEnvelope("NOT-FOUND", "no such row"))?.exploratory).toBe(true);
  });

  it("suppresses it for a tool this agent does not have, and for a name that is not a tool", () => {
    expect(
      detectToolFailure(refusalEnvelope("unavailable_for_agent", "Not available to this agent (tool policy): oc_cron."))
        ?.exploratory,
    ).toBe(true);
    expect(
      detectToolFailure(refusalEnvelope("unknown_toolset", "None of the requested toolsets are defined: nope."))
        ?.exploratory,
    ).toBe(true);
    expect(
      detectToolFailure(refusalEnvelope("excluded_by_design", "Excluded by design, not by policy: oc_vault_manage."))
        ?.exploratory,
    ).toBe(true);
  });

  it("suppresses it for a gateway INVALID_REQUEST the tool boundary already classified", () => {
    // The thrown refusal is flattened to a sentence before this reader sees it,
    // so the boundary carries its verdict on the envelope instead.
    const detected = detectToolFailure({
      details: {
        status: "error",
        tool: "channel_pairing",
        error: "Invalid channel: telegram (expected one of: whatsapp, discord)",
        refusal: true,
      },
    });
    expect(detected?.exploratory).toBe(true);
  });
});

describe("real failures still arm it", () => {
  it("arms it for a thrown bug", () => {
    const detected = detectToolFailure({
      details: { status: "error", tool: "oc_browser", error: "boom: undefined is not a function" },
    });
    expect(detected).not.toBeNull();
    expect(detected?.exploratory).toBe(false);
  });

  it("arms it for an UNAVAILABLE the boundary did not classify as a refusal", () => {
    const detected = detectToolFailure({
      details: { status: "error", tool: "channel_pairing", error: "pairing store unavailable" },
    });
    expect(detected?.exploratory).toBe(false);
  });

  it("arms it for a coded failure that is not a platform refusal", () => {
    const detected = detectToolFailure(refusalEnvelope("spawn_failed", "could not start the worker"));
    expect(detected?.exploratory).toBe(false);
  });

  it("leaves a timeout alone as the fault it is", () => {
    const detected = detectToolFailure({
      details: { status: "timeout", tool: "exec", error: "the command did not finish in 600s" },
    });
    expect(detected?.exploratory).toBe(false);
  });
});
