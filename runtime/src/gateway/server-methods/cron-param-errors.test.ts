import { describe, expect, it } from "vitest";
import {
  validateCronAddParams,
  validateCronRemoveParams,
  validateCronRunParams,
  validateCronUpdateParams,
} from "../protocol/index.js";
import { cronEmptyPatchMessage, cronParamsErrorMessage, describeCronParamsShape } from "./cron-param-errors.js";

/**
 * The shape sentence is derived from the compiled validator's own schema, so
 * these read the real `cron.*` schemas rather than a copy of them: a schema
 * change that adds or removes a root key moves these expectations with it.
 */
describe("describeCronParamsShape", () => {
  it("collapses the id/jobId union into one alternation", () => {
    expect(describeCronParamsShape(validateCronUpdateParams.schema)).toBe(
      "{ 'id' or 'jobId', 'patch', optional: 'makerSessionKey', 'parentJobs', 'parentJobMakers' }",
    );
    expect(describeCronParamsShape(validateCronRemoveParams.schema)).toBe("{ 'id' or 'jobId' }");
    expect(describeCronParamsShape(validateCronRunParams.schema)).toBe("{ 'id' or 'jobId', optional: 'mode' }");
  });

  it("lists a plain object schema's required keys before its optional ones", () => {
    const shape = describeCronParamsShape(validateCronAddParams.schema);
    expect(shape).toBe(
      "{ 'name', 'schedule', 'sessionTarget', 'wakeMode', 'payload', optional: 'agentId', 'sessionKey', " +
        "'description', 'enabled', 'deleteAfterRun', 'createdBy', 'makerSessionKey', 'parentJobs', " +
        "'parentJobMakers', 'delivery', 'failureAlert' }",
    );
    // The control the 0.3.194 shakedown needed: `projectId` is plainly not a
    // root key of cron.add, and the sentence says so by omission.
    expect(shape).not.toContain("projectId");
  });
});

describe("cronParamsErrorMessage", () => {
  /**
   * The verbatim shape the 0.3.194 shakedown sent (run.log:1131). The old
   * message read `must have required property 'jobId'; at root: unexpected
   * property 'id'` -- the branch the caller did not use, complaining about the
   * selector they did -- and the lane wrote up "cron.update takes {jobId,
   * patch}, not {id, ...}" off the back of it.
   */
  it("never blames the selector the caller correctly supplied", () => {
    const params = { id: "job-1", payload: { kind: "agentTurn", message: "hi" } };
    expect(validateCronUpdateParams(params)).toBe(false);
    const message = cronParamsErrorMessage({
      method: "cron.update",
      schema: validateCronUpdateParams.schema,
      params,
      errors: validateCronUpdateParams.errors,
    });
    expect(message).toContain(
      "expected { 'id' or 'jobId', 'patch', optional: 'makerSessionKey', 'parentJobs', 'parentJobMakers' }",
    );
    expect(message).toContain("must have required property 'patch'");
    expect(message).toContain("unexpected property 'payload'");
    expect(message).not.toContain("required property 'jobId'");
    expect(message).not.toContain("unexpected property 'id'");
    expect(message).not.toContain("anyOf");
  });

  it("names the alternation once when neither selector is supplied", () => {
    const params = {};
    expect(validateCronRemoveParams(params)).toBe(false);
    const message = cronParamsErrorMessage({
      method: "cron.remove",
      schema: validateCronRemoveParams.schema,
      params,
      errors: validateCronRemoveParams.errors,
    });
    expect(message).toBe(
      "invalid cron.remove params: expected { 'id' or 'jobId' }; must have required property 'id' or 'jobId'",
    );
  });

  it("says so when both selectors are supplied", () => {
    const params = { id: "job-1", jobId: "job-2" };
    expect(validateCronRemoveParams(params)).toBe(false);
    const message = cronParamsErrorMessage({
      method: "cron.remove",
      schema: validateCronRemoveParams.schema,
      params,
      errors: validateCronRemoveParams.errors,
    });
    expect(message).toContain("supply exactly one of 'id' or 'jobId', not both");
  });

  it("keeps every complaint that is not selector noise", () => {
    const params = { id: "job-1", mode: "soon" };
    expect(validateCronRunParams(params)).toBe(false);
    const message = cronParamsErrorMessage({
      method: "cron.run",
      schema: validateCronRunParams.schema,
      params,
      errors: validateCronRunParams.errors,
    });
    expect(message).toContain("expected { 'id' or 'jobId', optional: 'mode' }");
    expect(message).toContain("/mode");
  });

  it("leaves a plain object schema's errors alone under the shape sentence", () => {
    const params = { projectId: "proj-1", name: "probe" };
    expect(validateCronAddParams(params)).toBe(false);
    const message = cronParamsErrorMessage({
      method: "cron.add",
      schema: validateCronAddParams.schema,
      params,
      errors: validateCronAddParams.errors,
    });
    expect(message).toContain("invalid cron.add params: expected {");
    expect(message).toContain("unexpected property 'projectId'");
  });
});

describe("cronEmptyPatchMessage", () => {
  it("names the keys the normaliser dropped and where they belong", () => {
    const message = cronEmptyPatchMessage({
      method: "cron.update",
      schema: validateCronUpdateParams.schema,
      rawPatch: { model: "claude-opus-5" },
    });
    expect(message).toContain("patch would change nothing");
    expect(message).toContain("'model' is not a job field at the patch root");
    expect(message).toContain("belong under patch.payload");
  });

  it("says plainly that an empty patch is empty", () => {
    const message = cronEmptyPatchMessage({
      method: "cron.update",
      schema: validateCronUpdateParams.schema,
      rawPatch: {},
    });
    expect(message).toContain("patch is empty and would change nothing");
    expect(message).toContain("at least one job field in patch");
  });
});
