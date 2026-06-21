import { describe, expect, it } from "vitest";
import { wrapToolWithAbortSignal } from "./pi-tools.abort.js";
import type { AnyAgentTool } from "./pi-tools.types.js";

function dummyTool(): AnyAgentTool {
  return {
    name: "dummy",
    execute: async () => ({ content: [{ type: "text", text: "ran" }] }),
  } as unknown as AnyAgentTool;
}

async function callPreAborted(reason?: unknown): Promise<Error> {
  const controller = new AbortController();
  controller.abort(reason as never);
  const wrapped = wrapToolWithAbortSignal(dummyTool(), controller.signal);
  const execute = wrapped.execute as (
    id: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
  ) => Promise<unknown>;
  return (await execute("id", {}, undefined, undefined).then(
    () => new Error("did not throw"),
    (e: Error) => e,
  )) as Error;
}

describe("wrapToolWithAbortSignal pre-aborted message", () => {
  it("relabels a sessions_yield pre-empt as an actionable re-run, keeping name AbortError", async () => {
    const err = await callPreAborted("sessions_yield");
    expect(err.name).toBe("AbortError"); // runtime abort recognition stays intact
    expect(err.message).toMatch(/re-run/i);
    expect(err.message).not.toBe("Aborted");
  });

  it("describes a known abort reason (user stop)", async () => {
    const err = await callPreAborted("user_stop");
    expect(err.name).toBe("AbortError");
    expect(err.message).toMatch(/Not run:/);
    expect(err.message).toMatch(/Re-run if still needed/);
  });

  it("falls back to bare Aborted for an unknown reason", async () => {
    const err = await callPreAborted(undefined);
    expect(err.name).toBe("AbortError");
    expect(err.message).toBe("Aborted");
  });
});
