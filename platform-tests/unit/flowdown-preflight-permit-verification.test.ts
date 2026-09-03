/**
 * Characterisation pins for the three exports of the Flowdown operator
 * pre-flight module that no test named: `deriveFlowdownOperatorPreflightToken`,
 * `verifyFlowdownPrebuildReadinessRecord` and `verifyFlowdownJobDispatchPermit`.
 *
 * Chunk 17, lane 17B. Written green against the module in `plugin/src`, then
 * repointed with it at `runtime/src/flowdown/builds/operator-preflight.ts`.
 *
 * These three are the admission chain job creation runs before it will dispatch
 * a Flowdown compile: a permit is a claim by the caller, and these functions are
 * the only thing that decides whether the claim is true. `flowdown-job-preflight`
 * drives them end to end through `job_create`; nothing pinned them at their own
 * boundary, so a refusal that silently became an acceptance would surface only
 * as a compile job that should never have been created.
 */

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";

import {
  deriveFlowdownOperatorPreflightToken,
  verifyFlowdownJobDispatchPermit,
  verifyFlowdownPrebuildReadinessRecord,
  type FlowdownOperatorPreflight,
} from "../../runtime/src/flowdown/builds/operator-preflight.js";
import type { FlowdownJobDispatchPermit, FlowdownPrebuildReadinessRecord } from "../../runtime/src/orchestration/types.js";

const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

const SOURCE_HASH = hex("source");
const REVIEW_HASH = hex("review");
const REPORT_ID = hex("report");
const INGRESS_DIGEST = hex("ingress");
const CAPABILITY_DIGEST = hex("capabilities");

function currentPreflight(
  overrides: Partial<FlowdownOperatorPreflight> = {},
): FlowdownOperatorPreflight {
  return {
    version: 1,
    status: "complete",
    sourceHash: SOURCE_HASH,
    recordedSourceHash: SOURCE_HASH,
    reviewHash: REVIEW_HASH,
    recordedReviewHash: REVIEW_HASH,
    reviewFilePresent: true,
    token: deriveFlowdownOperatorPreflightToken(SOURCE_HASH, REVIEW_HASH),
    ...overrides,
  };
}

function readiness(
  overrides: Partial<FlowdownPrebuildReadinessRecord> = {},
): FlowdownPrebuildReadinessRecord {
  return {
    version: 1,
    reportId: REPORT_ID,
    sourceHash: SOURCE_HASH,
    ingressContractDigest: INGRESS_DIGEST,
    readyForBuild: true,
    generatedAt: "2026-08-30T00:00:00.000Z",
    ...overrides,
  };
}

function dispatchPermit(
  overrides: Partial<FlowdownJobDispatchPermit> = {},
): FlowdownJobDispatchPermit {
  return {
    version: 1,
    sourceHash: SOURCE_HASH,
    reviewHash: REVIEW_HASH,
    capabilityReportDigest: CAPABILITY_DIGEST,
    capabilitiesReady: true,
    externalIngress: false,
    readinessReportId: null,
    token: hex("permit-token"),
    ...overrides,
  };
}

describe("deriveFlowdownOperatorPreflightToken", () => {
  it("is a deterministic 64-character lowercase hex digest of the pair", () => {
    const first = deriveFlowdownOperatorPreflightToken(SOURCE_HASH, REVIEW_HASH);
    const second = deriveFlowdownOperatorPreflightToken(SOURCE_HASH, REVIEW_HASH);
    expect(first).toBe(second);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
  });

  it("changes when either half of the pair changes", () => {
    const base = deriveFlowdownOperatorPreflightToken(SOURCE_HASH, REVIEW_HASH);
    expect(deriveFlowdownOperatorPreflightToken(hex("other-source"), REVIEW_HASH)).not.toBe(base);
    expect(deriveFlowdownOperatorPreflightToken(SOURCE_HASH, hex("other-review"))).not.toBe(base);
  });

  /**
   * The separator is the security property. Without the NUL bytes a source
   * hash with a review suffix would derive the same token as the honest pair,
   * so a caller able to influence one field could mint a token for another.
   */
  it("cannot be forged by moving bytes across the field boundary", () => {
    const honest = deriveFlowdownOperatorPreflightToken("aaaa", "bbbb");
    expect(deriveFlowdownOperatorPreflightToken("aaaabbbb", "")).not.toBe(honest);
    expect(deriveFlowdownOperatorPreflightToken("", "aaaabbbb")).not.toBe(honest);
    expect(deriveFlowdownOperatorPreflightToken("aaaab", "bbb")).not.toBe(honest);
  });

  /**
   * OBSERVED: the derivation does not normalise case. Every production caller
   * feeds it a lowercase digest computed by `inspectFlowdownOperatorPreflight`,
   * so this never bites today -- but a future caller that upper-cases a hash
   * gets a different token and a `permit_stale` refusal rather than a match.
   */
  it("is case-sensitive in its inputs (observed, not a normaliser)", () => {
    expect(deriveFlowdownOperatorPreflightToken(SOURCE_HASH.toUpperCase(), REVIEW_HASH)).not.toBe(
      deriveFlowdownOperatorPreflightToken(SOURCE_HASH, REVIEW_HASH),
    );
  });
});

describe("verifyFlowdownPrebuildReadinessRecord", () => {
  it("accepts a well-formed ready record for the current source", () => {
    const result = verifyFlowdownPrebuildReadinessRecord(readiness(), SOURCE_HASH);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.readiness).toEqual({
      version: 1,
      reportId: REPORT_ID,
      sourceHash: SOURCE_HASH,
      ingressContractDigest: INGRESS_DIGEST,
      readyForBuild: true,
      generatedAt: "2026-08-30T00:00:00.000Z",
    });
  });

  it("requires a record at all", () => {
    const result = verifyFlowdownPrebuildReadinessRecord(undefined, SOURCE_HASH);
    expect(result).toMatchObject({ ok: false, reason: "readiness_required" });
  });

  it.each([
    ["a version other than 1", { version: 2 as unknown as 1 }],
    ["a report id that is not a sha-256", { reportId: "not-a-digest" }],
    ["a missing report id", { reportId: undefined as unknown as string }],
    ["an ingress digest that is not a sha-256", { ingressContractDigest: "0123" }],
    ["a non-string source hash", { sourceHash: 7 as unknown as string }],
    ["a non-boolean readyForBuild", { readyForBuild: "yes" as unknown as boolean }],
    ["a non-string generatedAt", { generatedAt: 0 as unknown as string }],
    ["an unparsable generatedAt", { generatedAt: "not-a-date" }],
  ])("refuses %s as readiness_required", (_label, overrides) => {
    const result = verifyFlowdownPrebuildReadinessRecord(
      readiness(overrides as Partial<FlowdownPrebuildReadinessRecord>),
      SOURCE_HASH,
    );
    expect(result).toMatchObject({ ok: false, reason: "readiness_required" });
  });

  it("reports a well-formed record that is not ready as readiness_not_ready", () => {
    const result = verifyFlowdownPrebuildReadinessRecord(
      readiness({ readyForBuild: false }),
      SOURCE_HASH,
    );
    expect(result).toMatchObject({ ok: false, reason: "readiness_not_ready" });
  });

  it("reports a ready record for another source revision as readiness_stale", () => {
    const result = verifyFlowdownPrebuildReadinessRecord(readiness(), hex("a-later-edit"));
    expect(result).toMatchObject({ ok: false, reason: "readiness_stale" });
  });

  /**
   * Shape is checked before readiness and before staleness, so a malformed
   * not-ready record reports `readiness_required` rather than the reason a
   * reader of the record's own fields would expect.
   */
  it("checks shape before readiness and staleness", () => {
    const result = verifyFlowdownPrebuildReadinessRecord(
      readiness({ readyForBuild: false, reportId: "bad" }),
      hex("a-later-edit"),
    );
    expect(result).toMatchObject({ ok: false, reason: "readiness_required" });
  });

  it("lowercases the report id and the ingress digest but not the source hash", () => {
    const result = verifyFlowdownPrebuildReadinessRecord(
      readiness({
        reportId: REPORT_ID.toUpperCase(),
        ingressContractDigest: INGRESS_DIGEST.toUpperCase(),
        sourceHash: SOURCE_HASH.toUpperCase(),
      }),
      SOURCE_HASH.toUpperCase(),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.readiness.reportId).toBe(REPORT_ID);
    expect(result.readiness.ingressContractDigest).toBe(INGRESS_DIGEST);
    // OBSERVED asymmetry: the source hash is returned exactly as supplied.
    expect(result.readiness.sourceHash).toBe(SOURCE_HASH.toUpperCase());
  });

  it("returns readyForBuild as the literal true, never the caller's value object", () => {
    const supplied = readiness();
    const result = verifyFlowdownPrebuildReadinessRecord(supplied, SOURCE_HASH);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.readiness).not.toBe(supplied);
    expect(result.readiness.readyForBuild).toBe(true);
  });
});

describe("verifyFlowdownJobDispatchPermit", () => {
  it("accepts a matching permit when no readiness result is required", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit(),
      currentPreflight(),
      undefined,
      false,
      false,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.permit.readinessReportId).toBeNull();
  });

  it("accepts a matching permit bound to the readiness report when one is required", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({ externalIngress: true, readinessReportId: REPORT_ID }),
      currentPreflight(),
      readiness(),
      true,
      true,
    );
    expect(result).toMatchObject({ ok: true });
  });

  it("requires a permit at all", () => {
    const result = verifyFlowdownJobDispatchPermit(
      undefined,
      currentPreflight(),
      undefined,
      false,
      false,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_required" });
  });

  it.each([
    ["a version other than 1", { version: 2 as unknown as 1 }],
    ["capabilitiesReady that is not exactly true", { capabilitiesReady: 1 as unknown as true }],
    // A permit is a CLAIM by the caller, so the gate reads `!== true` and not
    // `!capabilitiesReady`: a truthy non-boolean is exactly what a hand-rolled
    // or replayed permit carries, and `!x` would wave both of these through.
    // The linter's safe-fix sweep (9bd964e96) made that rewrite and this suite
    // caught it.
    ["a truthy string capabilitiesReady", { capabilitiesReady: "yes" as unknown as true }],
    ["the string \"false\" as capabilitiesReady", { capabilitiesReady: "false" as unknown as true }],
    ["an object capabilitiesReady", { capabilitiesReady: {} as unknown as true }],
    ["a source hash that is not a sha-256", { sourceHash: "short" }],
    ["a review hash that is not a sha-256", { reviewHash: "short" }],
    ["a capability digest that is not a sha-256", { capabilityReportDigest: "short" }],
    ["a non-boolean externalIngress", { externalIngress: "no" as unknown as boolean }],
    ["a token that is not a sha-256", { token: "short" }],
  ])("refuses %s as dispatch_permit_required", (_label, overrides) => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit(overrides as Partial<FlowdownJobDispatchPermit>),
      currentPreflight(),
      undefined,
      false,
      false,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_required" });
  });

  /**
   * The readiness slot is strict in BOTH directions: required means a digest,
   * not-required means exactly `null`. `undefined` is refused, which is what
   * stops a caller omitting the field to slip past the binding below.
   */
  it("requires a readiness report id when readiness is required", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({ readinessReportId: null }),
      currentPreflight(),
      readiness(),
      false,
      true,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_required" });
  });

  it("refuses a readiness report id when readiness is not required", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({ readinessReportId: REPORT_ID }),
      currentPreflight(),
      undefined,
      false,
      false,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_required" });
  });

  it("refuses an omitted readiness slot even when readiness is not required", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({ readinessReportId: undefined as unknown as null }),
      currentPreflight(),
      undefined,
      false,
      false,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_required" });
  });

  it.each([
    ["the source changed", { sourceHash: hex("a-later-edit") }, false],
    ["the review changed", { reviewHash: hex("a-later-review") }, false],
    ["the ingress shape disagrees", { externalIngress: true }, false],
  ])("reports %s as dispatch_permit_stale", (_label, overrides, externalIngress) => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit(overrides as Partial<FlowdownJobDispatchPermit>),
      currentPreflight(),
      undefined,
      externalIngress as boolean,
      false,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_stale" });
  });

  it("binds the permit to the readiness report it was issued against", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({ externalIngress: true, readinessReportId: hex("another-report") }),
      currentPreflight(),
      readiness(),
      true,
      true,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_stale" });
  });

  /**
   * Control for the case above: with readiness NOT required the readiness
   * argument is not read at all, so a mismatched report cannot make an
   * otherwise-good permit stale.
   */
  it("ignores the readiness argument entirely when readiness is not required", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit(),
      currentPreflight(),
      readiness({ reportId: hex("an-unrelated-report") }),
      false,
      false,
    );
    expect(result).toMatchObject({ ok: true });
  });

  /**
   * OBSERVED ordering: the hex checks accept upper case, but the equality
   * comparison against the current pre-flight runs BEFORE normalisation, so an
   * upper-cased permit for the very same source is refused as stale rather than
   * accepted and lowercased.
   */
  it("compares against the current pre-flight before it lowercases", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({ sourceHash: SOURCE_HASH.toUpperCase() }),
      currentPreflight(),
      undefined,
      false,
      false,
    );
    expect(result).toMatchObject({ ok: false, reason: "dispatch_permit_stale" });
  });

  it("lowercases the four digests it returns and carries the rest through", () => {
    const result = verifyFlowdownJobDispatchPermit(
      dispatchPermit({
        capabilityReportDigest: CAPABILITY_DIGEST.toUpperCase(),
        token: hex("permit-token").toUpperCase(),
        externalIngress: true,
        readinessReportId: REPORT_ID.toUpperCase(),
      }),
      currentPreflight(),
      readiness({ reportId: REPORT_ID.toUpperCase() }),
      true,
      true,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.permit.capabilityReportDigest).toBe(CAPABILITY_DIGEST);
    expect(result.permit.token).toBe(hex("permit-token"));
    expect(result.permit.readinessReportId).toBe(REPORT_ID);
    expect(result.permit.capabilitiesReady).toBe(true);
    expect(result.permit.externalIngress).toBe(true);
    expect(result.permit.version).toBe(1);
  });
});
