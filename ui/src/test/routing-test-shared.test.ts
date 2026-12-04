import { describe, expect, it, vi } from "vitest";
import { markModelCatalogChanged } from "@/gateway/modelCatalogRevision";
import { readRoutingTest } from "@/gateway/routingTestShared";

describe("the shared routing.test read", () => {
  it("asks once per context and revision, and again after a bump", async () => {
    const gw = { request: vi.fn(async () => ({ ok: true, payload: { primary: "p/m" } })) };
    const answers = await Promise.all([readRoutingTest(gw, {}), readRoutingTest(gw, {}), readRoutingTest(gw, {})]);
    expect(gw.request).toHaveBeenCalledTimes(1);
    expect(answers.every((answer) => answer.ok)).toBe(true);

    await readRoutingTest(gw, { agentId: "main" });
    expect(gw.request).toHaveBeenCalledTimes(2);

    markModelCatalogChanged();
    await readRoutingTest(gw, {});
    await readRoutingTest(gw, {});
    expect(gw.request).toHaveBeenCalledTimes(3);
  });

  it("keeps no refused or failed answer, so the next reader asks again", async () => {
    const gw = {
      request: vi
        .fn()
        .mockResolvedValueOnce({ ok: false })
        .mockRejectedValueOnce(new Error("socket closed"))
        .mockResolvedValue({ ok: true, payload: {} }),
    };
    expect((await readRoutingTest(gw, {})).ok).toBe(false);
    await expect(readRoutingTest(gw, {})).rejects.toThrow("socket closed");
    expect((await readRoutingTest(gw, {})).ok).toBe(true);
    await readRoutingTest(gw, {});
    expect(gw.request).toHaveBeenCalledTimes(3);
  });
});
