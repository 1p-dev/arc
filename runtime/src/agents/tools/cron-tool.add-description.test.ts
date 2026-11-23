/**
 * The `add` action's shape has to be derivable from the tool's own description.
 *
 * On the 0.3.206 tenant-1a2b3c4e shakedown the driver needed three attempts to
 * create one scheduled task, and every refusal was correct: `schedule.value`
 * should have been `everyMs`, `payload.text` should have been `message` (the
 * `kind` decides which field carries the text), and `agentId` belongs at job
 * level. Honest, and not guessable from a description that named the fields
 * and never their contents (abnormality 6).
 *
 * The description now states the required and the optional properties, so this
 * pins it against the schema the gateway actually validates against. A key that
 * is added to `cron.add` and not to the description fails here, which is the
 * only thing that stops the sentence rotting: the tool deliberately does not
 * import the runtime schema (its nested unions are not provider-friendly as a
 * tool parameter schema), so the description is a copy and a copy needs a pin.
 */
import { describe, expect, it } from "vitest";
import { validateCronAddParams } from "../../gateway/protocol/index.js";
import { createCronTool } from "./cron-tool.js";

/**
 * Provenance is not the model's to write: the tool stamps `createdBy` from the
 * turn it is running inside, `makerSessionKey` from the session calling it
 * (`agents/harness-permissions/job-maker.ts`) and `parentJobs` with their
 * maker stamps (`parentJobMakers`) from the jobs that turn descends from
 * (`cron/scheduled-lineage.ts`), and drops anything the job carried
 * (`cron-tool.test.ts`), so all four are deliberately absent from the
 * description.
 */
const NOT_THE_CALLER_S_TO_SET = new Set(["createdBy", "makerSessionKey", "parentJobs", "parentJobMakers"]);

const description = createCronTool().description ?? "";

function addParamsSchema(): { properties: Record<string, unknown>; required: string[] } {
  const schema = validateCronAddParams.schema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return { properties: schema.properties ?? {}, required: schema.required ?? [] };
}

describe("the cron tool's add description", () => {
  it("names every required property of cron.add", () => {
    const { required } = addParamsSchema();

    expect(required.length).toBeGreaterThan(0);
    for (const key of required) {
      expect(description).toContain(key);
    }
  });

  it("names every optional property of cron.add", () => {
    const { properties, required } = addParamsSchema();
    const optional = Object.keys(properties).filter(
      (key) => !required.includes(key) && !NOT_THE_CALLER_S_TO_SET.has(key),
    );

    expect(optional.length).toBeGreaterThan(0);
    for (const key of optional) {
      expect(description).toContain(key);
    }
  });

  it("names the three fields the shakedown had to guess", () => {
    // schedule.everyMs, payload.message, and agentId at job level.
    expect(description).toContain('{kind:"every",everyMs');
    expect(description).toContain('{kind:"agentTurn",message}');
    expect(description).toContain("agentId (at job level, never inside payload");
  });

  it("offers several rules of clock times as one job, with a worked example", () => {
    expect(description).toContain('{kind:"times",rules:[{days?:["mon",...],times:["14:00",...]},...],tz?}');
    expect(description).toContain(
      '{kind:"times",rules:[{days:["mon"],times:["14:00","16:00"]},{days:["thu"],times:["13:00","20:00"]}],tz:"Europe/London"}',
    );
    expect(description).toContain("never several jobs or clones for one task");
    expect(description).toContain("reschedule-self{every|at|cron|rules}");
  });

  it("gives a worked example the gateway accepts as written", () => {
    const example = description.match(/(\{kind:"times",rules:\[\{days:\["mon"\].*?tz:"Europe\/London"\})/)?.[1];
    expect(example).toBeDefined();
    // The description's shorthand keys are unquoted; quote them to read it as JSON.
    const schedule = JSON.parse((example ?? "").replace(/([{,])(\w+):/g, '$1"$2":')) as Record<string, unknown>;
    expect(
      validateCronAddParams({
        name: "Clinic check-in",
        schedule,
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "check in" },
      }),
    ).toBe(true);
  });

  it("does not advertise createdBy, which the gateway stamps", () => {
    expect(description).not.toContain("createdBy");
  });
});
