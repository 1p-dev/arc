import { describe, expect, it } from "vitest";
import { CronJobPatchSchema, CronJobStateSchema, CronPayloadSchema } from "../gateway/protocol/schema.js";

type SchemaLike = {
  anyOf?: Array<SchemaLike>;
  properties?: Record<string, unknown>;
  const?: unknown;
};

function extractConstUnionValues(schema: SchemaLike): string[] {
  return Array.from(
    new Set(
      (schema.anyOf ?? []).map((entry) => entry?.const).filter((value): value is string => typeof value === "string"),
    ),
  );
}

describe("cron protocol conformance", () => {
  it("exposes bounded session callbacks in cron payload and state schemas", () => {
    const sessionInputSchema = ((CronPayloadSchema as SchemaLike).anyOf ?? []).find(
      (entry) => (entry.properties?.kind as SchemaLike | undefined)?.const === "sessionInput",
    );
    const stateProperties = (CronJobStateSchema as SchemaLike).properties ?? {};

    expect(sessionInputSchema).toBeDefined();
    expect(stateProperties.completedRuns).toBeDefined();
    expect(extractConstUnionValues((sessionInputSchema?.properties?.setBy as SchemaLike | undefined) ?? {})).toEqual([
      "agent",
      "person",
    ]);
  });

  it("reads a one-time job's acted marks in its state, and takes neither from a patch", () => {
    const stateProperties = (CronJobStateSchema as SchemaLike).properties ?? {};
    expect(stateProperties.actedAtMs).toBeDefined();
    expect(stateProperties.stoppedAfterActing).toBeDefined();
    const patchState = ((CronJobPatchSchema as SchemaLike).properties?.state ?? {}) as SchemaLike;
    expect(patchState.properties?.runningAtMs).toBeDefined();
    expect(patchState.properties?.actedAtMs).toBeUndefined();
    expect(patchState.properties?.stoppedAfterActing).toBeUndefined();
  });

  it("reads a job's record of refusals for unreadable settings in its state, and takes none from a patch", () => {
    const stateProperties = (CronJobStateSchema as SchemaLike).properties ?? {};
    expect(stateProperties.settingsUnreadableCount).toBeDefined();
    expect(stateProperties.settingsUnreadableSinceMs).toBeDefined();
    const patchState = ((CronJobPatchSchema as SchemaLike).properties?.state ?? {}) as SchemaLike;
    expect(patchState.properties?.settingsUnreadableCount).toBeUndefined();
    expect(patchState.properties?.settingsUnreadableSinceMs).toBeUndefined();
  });

  it("cron job state schema keeps the full failover reason set", () => {
    const properties = (CronJobStateSchema as SchemaLike).properties ?? {};
    const lastErrorReason = properties.lastErrorReason as SchemaLike | undefined;
    expect(lastErrorReason).toBeDefined();
    expect(extractConstUnionValues(lastErrorReason ?? {})).toEqual([
      "auth",
      "format",
      "rate_limit",
      "billing",
      "timeout",
      "model_not_found",
      "unknown",
    ]);
  });
});
