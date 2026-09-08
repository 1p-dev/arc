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

/**
 * The shape the hook actually calls with.
 *
 * `sessions/assistant-images-hooks.ts:271` passes `isError: msg.isError` beside
 * the result and the details, and the tool-result boundary derives that flag
 * from `isToolResultError`, which is true for every coded refusal envelope. The
 * detector's first branch was `if (input?.isError === true)` and it returned
 * before any refusal reading, so the mark the boundary stamped was never read
 * and the nudge rendered on a stamped refusal anyway
 * (`.local/next-stage/mai-probe-int8.md`, FAIL 2). The batch-8 suite called the
 * detector without `isError`, so it exercised a path the hook never takes.
 */
describe("the hook's own call shape, isError and all", () => {
  const OWNER_ONLY = {
    status: "error",
    error: "owner_only",
    message: "Owner-only, cannot load in this session: oc_cron. Do NOT retry.",
  };

  it("suppresses the nudge when isError is true and the boundary stamped the refusal", () => {
    const detected = detectToolFailure({
      toolName: "tools_load",
      isError: true,
      error: undefined,
      result: [{ type: "text", text: JSON.stringify(OWNER_ONLY, null, 2) }],
      details: { ...OWNER_ONLY, refusal: true },
    });

    expect(detected?.exploratory).toBe(true);
  });

  it("suppresses it when isError is true and only the coded envelope says refusal", () => {
    // Nothing stamped this one; the code alone is enough, as it is on the path
    // that does not set isError.
    const detected = detectToolFailure({
      toolName: "tools_load",
      isError: true,
      result: [{ type: "text", text: JSON.stringify(OWNER_ONLY, null, 2) }],
      details: OWNER_ONLY,
    });

    expect(detected?.exploratory).toBe(true);
  });

  it("suppresses it when isError is true and the code reaches it only as text", () => {
    // A tool that builds its result by hand attaches no envelope, so the
    // serialised JSON in the text block is the only copy of the code.
    const detected = detectToolFailure({
      toolName: "tools_load",
      isError: true,
      result: [{ type: "text", text: JSON.stringify(OWNER_ONLY, null, 2) }],
      details: undefined,
    });

    expect(detected?.exploratory).toBe(true);
  });

  it("still arms it when isError is true and nothing says refusal", () => {
    const detected = detectToolFailure({
      toolName: "oc_browser",
      isError: true,
      result: [{ type: "text", text: JSON.stringify({ status: "error", error: "spawn_failed" }) }],
      details: { status: "error", error: "spawn_failed", message: "could not start the worker" },
    });

    expect(detected).not.toBeNull();
    expect(detected?.exploratory).toBe(false);
  });
});
