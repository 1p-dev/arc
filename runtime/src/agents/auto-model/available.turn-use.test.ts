import { describe, expect, it, vi } from "vitest";

// Whether a chat can be put on Auto at all is a status for no turn (T-1207): reached by an agent's start with no turn of
// its own, it must not read as an outsider's and refuse every start where decisions are off for other people's use.
const seen = vi.hoisted(() => ({ turn: undefined as unknown }));

vi.mock("../../judge/service.js", async () => {
  const { currentTurnUseScope } = await import("../turn-use-scope.js");
  return {
    resolveJudgementTarget: () => {
      seen.turn = currentTurnUseScope();
      return { provider: "typesafe", model: "jev-1.13.0" };
    },
  };
});
vi.mock("../routing/router.js", () => ({
  autoProvidersInRoutingOrder: () => ({ providers: ["anthropic"], routable: [] }),
}));
vi.mock("./candidates.js", () => ({
  autoModelChoices: () => [{ provider: "anthropic", model: "claude" }],
  autoModelRowsForProvider: () => [],
}));
vi.mock("../routing/store.js", () => ({ readOperatorIgnoredModelKeys: () => new Set() }));
vi.mock("../agent-scope.js", () => ({ resolveAgentDir: () => "/tmp/agent" }));

const { autoModelUnavailable } = await import("./available.js");
const { runInTurnUseScope } = await import("../turn-use-scope.js");

describe("autoModelUnavailable (T-1207)", () => {
  it("asks whether a decision model exists for no turn, even inside an outsider's scope", () => {
    const answer = runInTurnUseScope({ unattended: false, outside: true }, () =>
      autoModelUnavailable({ cfg: {} as never, agentId: "main" }),
    );
    expect(answer).toBeUndefined();
    expect(seen.turn).toEqual({ unattended: false, outside: false });
  });
});
