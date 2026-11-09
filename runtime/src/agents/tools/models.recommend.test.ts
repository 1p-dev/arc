/**
 * The models tool's recommend action asks what the work is and hands it to the
 * recommender (agents/auto-model/recommend.ts, whose answers are pinned in its
 * own test); it never switches a model.
 */
import { describe, expect, it, vi } from "vitest";

const recommend = vi.hoisted(() => vi.fn(async () => ({ status: "ok", recommendation: { model: "p/m" } })));
vi.mock("../auto-model/recommend.js", () => ({ recommendModel: recommend }));
vi.mock("../auto-model/run.js", () => ({ autoModelInputs: () => ({ choices: [], accounts: "", routing: "" }) }));

const { createModelsTool } = await import("./models.js");

function run(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  return (
    createModelsTool({ sessionKey: "agent:main:chat-1" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
  )("call", params);
}

describe("models action=recommend", () => {
  it("asks for the work before recommending", async () => {
    expect(await run({ action: "recommend" })).toMatchObject({ status: "error", error: "work_required" });
    expect(recommend).not.toHaveBeenCalled();
  });

  it("hands the work to the recommender and returns its answer", async () => {
    const result = await run({ action: "recommend", work: "  Plan the database migration  " });
    expect(recommend).toHaveBeenCalledWith(
      expect.objectContaining({
        work: "Plan the database migration",
        // The agent's own accounts, where the decision model's key is found.
        agentDir: expect.any(String),
        chatFallback: expect.objectContaining({ job: expect.objectContaining({ scope: "model-recommend" }) }),
      }),
      expect.anything(),
    );
    expect(result).toMatchObject({ status: "ok", recommendation: { model: "p/m" } });
  });
});
