import { describe, expect, it } from "vitest";
import { readCompactionSettingsParam } from "../agents/tools/compaction-settings-param.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import {
  applyCompactionSettingsPatch,
  type CompactionSettings,
  readCompactionIdle,
  readCompactionSettings,
  readCompactionSummary,
  readCompactionTrigger,
} from "./compaction-settings.js";
import { PlayerOneSchema } from "./zod-schema.js";

describe("the shape's checks agree", () => {
  // The configuration (zod), sessions.patch (typebox), the session's stored
  // record (the readers) and a sub-agent's creation (the tools' parameter)
  // each check the same values, from the same ranges.
  const cases: Array<{ field: "trigger" | "summary" | "idle"; value: unknown; valid: boolean }> = [
    { field: "trigger", value: "full", valid: true },
    { field: "trigger", value: { percent: 1 }, valid: true },
    { field: "trigger", value: { percent: 100 }, valid: true },
    { field: "trigger", value: { percent: 0 }, valid: false },
    { field: "trigger", value: { percent: 101 }, valid: false },
    { field: "trigger", value: { percent: 50.5 }, valid: false },
    { field: "trigger", value: 50, valid: false },
    { field: "trigger", value: "when full", valid: false },
    { field: "summary", value: { tokens: 1 }, valid: true },
    { field: "summary", value: { tokens: 1_000_000 }, valid: true },
    { field: "summary", value: { tokens: 1_000_001 }, valid: false },
    { field: "summary", value: { tokens: 0 }, valid: false },
    { field: "summary", value: { percent: 50 }, valid: true },
    { field: "summary", value: { percent: 51 }, valid: false },
    { field: "summary", value: { tokens: 1_000, percent: 10 }, valid: false },
    { field: "summary", value: 10_000, valid: false },
    { field: "idle", value: { enabled: true }, valid: true },
    { field: "idle", value: { enabled: false, percent: 40 }, valid: true },
    { field: "idle", value: { percent: 100 }, valid: true },
    { field: "idle", value: { percent: 0 }, valid: false },
    { field: "idle", value: { enabled: "on" }, valid: false },
  ];
  const readers = { trigger: readCompactionTrigger, summary: readCompactionSummary, idle: readCompactionIdle };

  it.each(cases)("$field $value is valid: $valid", ({ field, value, valid }) => {
    const inConfig = PlayerOneSchema.safeParse({ agents: { defaults: { compaction: { [field]: value } } } }).success;
    const inPatch = validateSessionsPatchParams({ key: "agent:main:main", compaction: { [field]: value } });
    const onRecord = readers[field](value) !== undefined;
    const atCreation = readCompactionSettingsParam({ [field]: value }).ok;

    expect({ inConfig, inPatch, onRecord, atCreation }).toEqual({
      inConfig: valid,
      inPatch: valid,
      onRecord: valid,
      atCreation: valid,
    });
  });
});

describe("readCompactionSettings", () => {
  it("takes only the three fields from the configuration's whole compaction block", () => {
    expect(readCompactionSettings({ mode: "safeguard", reserveTokens: 1, trigger: "full" })).toEqual({
      trigger: "full",
    });
  });

  it("leaves out a field a stored record holds outside its range, and keeps the rest", () => {
    expect(readCompactionSettings({ trigger: { percent: 500 }, summary: { tokens: 8_000 } })).toEqual({
      summary: { tokens: 8_000 },
    });
  });

  it("reads a record with nothing valid in it as no settings at all", () => {
    expect(readCompactionSettings({ trigger: 50 })).toBeUndefined();
    expect(readCompactionSettings(undefined)).toBeUndefined();
  });
});

describe("applyCompactionSettingsPatch", () => {
  const current: CompactionSettings = { trigger: { percent: 50 }, summary: { tokens: 8_000 } };

  it("sets the fields a patch names and leaves the rest", () => {
    expect(applyCompactionSettingsPatch(current, { idle: { enabled: true } })).toEqual({
      ok: true,
      settings: { trigger: { percent: 50 }, summary: { tokens: 8_000 }, idle: { enabled: true } },
    });
  });

  it("returns a field set to null to the default", () => {
    expect(applyCompactionSettingsPatch(current, { summary: null })).toEqual({
      ok: true,
      settings: { trigger: { percent: 50 } },
    });
  });

  it("clears every field for a null patch, and for a patch that clears the last one", () => {
    expect(applyCompactionSettingsPatch(current, null)).toEqual({ ok: true, settings: undefined });
    expect(applyCompactionSettingsPatch({ trigger: "full" }, { trigger: null })).toEqual({
      ok: true,
      settings: undefined,
    });
  });

  it("changes idle's on or off and its threshold apart", () => {
    const withIdle: CompactionSettings = { idle: { enabled: false, percent: 30 } };

    expect(applyCompactionSettingsPatch(withIdle, { idle: { enabled: true } })).toEqual({
      ok: true,
      settings: { idle: { enabled: true, percent: 30 } },
    });
    expect(applyCompactionSettingsPatch(withIdle, { idle: { percent: null } })).toEqual({
      ok: true,
      settings: { idle: { enabled: false } },
    });
  });

  it.each([
    { name: "a trigger out of range", patch: { trigger: { percent: 0 } }, field: "compaction.trigger" },
    { name: "a summary in both forms", patch: { summary: { tokens: 1, percent: 1 } }, field: "compaction.summary" },
    { name: "idle switched on by a string", patch: { idle: { enabled: "yes" } }, field: "compaction.idle.enabled" },
    { name: "an idle threshold out of range", patch: { idle: { percent: 101 } }, field: "compaction.idle.percent" },
  ])("refuses $name, naming the field", ({ patch, field }) => {
    const result = applyCompactionSettingsPatch(current, patch as never);

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain(`invalid ${field}`);
  });
});
