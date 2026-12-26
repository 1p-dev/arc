import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Whether Auto can start is read for no turn and on no pool, so it asks no model anything: an account resting for
// billing is rechecked only for a decision being made, by that decision's own turn. The judge service is the real one.
const dirs = vi.hoisted(() => ({ agentDir: "" }));

vi.mock("../routing/router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/router.js")>()),
  autoProvidersInRoutingOrder: () => ({ providers: ["anthropic"], routable: [] }),
}));
vi.mock("./candidates.js", () => ({
  autoModelChoices: () => [{ provider: "anthropic", model: "claude" }],
  autoModelRowsForProvider: () => [],
}));
vi.mock("../agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-scope.js")>()),
  resolveAgentDir: () => dirs.agentDir,
}));

const { autoModelUnavailable, AUTO_NEEDS_DECISION_MODEL } = await import("./available.js");
const { recheckAuthSingleStoreEnabled } = await import("../auth-profiles/paths.js");
const { clearRuntimeAuthProfileStoreSnapshots } = await import("../auth-profiles/store.js");
const { runInTurnUseScope } = await import("../turn-use-scope.js");
const { resetBillingRechecksForTests } = await import("../../judge/billing-recheck.js");
const { judge } = await import("../../judge/service.js");

const ACCOUNT = "typesafe:default";

describe("whether Auto can start, with the decision account resting for billing", () => {
  const fetchFn = vi.fn(async () => new Response("{}", { status: 402 }));

  beforeEach(() => {
    dirs.agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-recheck-"));
    vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    recheckAuthSingleStoreEnabled();
    vi.stubGlobal("fetch", fetchFn);
    fetchFn.mockClear();
    resetBillingRechecksForTests();
    const now = Date.now();
    fs.writeFileSync(
      path.join(dirs.agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { [ACCOUNT]: { type: "api_key", provider: "typesafe", key: "inert-fixture" } }, // secret-scan-ok: inert fixture
        usageStats: {
          [ACCOUNT]: { disabledReason: "billing", disabledUntil: now + 3_600_000, lastFailureAt: now - 3_600_000 },
        },
        othersUse: { [ACCOUNT]: { allowed: false, by: "operator", at: new Date(now).toISOString() } },
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    fs.rmSync(dirs.agentDir, { recursive: true, force: true });
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  const decide = (outside: boolean) =>
    runInTurnUseScope({ unattended: false, outside }, () =>
      judge({
        state: { brief: "a request" },
        questions: { needed: { type: "noul", instructions: "Is it needed?" } },
        cfg: {},
        agentDir: dirs.agentDir,
      }).catch(() => undefined),
    );

  it("asks nothing, whoever's turn starts the chat; only a decision in a turn the account serves does", async () => {
    for (const outside of [true, false]) {
      const answer = runInTurnUseScope({ unattended: false, outside }, () =>
        autoModelUnavailable({ cfg: {}, agentId: "main" }),
      );
      expect(answer).toBe(AUTO_NEEDS_DECISION_MODEL);
    }
    await decide(true);
    await settle();
    expect(fetchFn).not.toHaveBeenCalled();

    await decide(false);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledOnce());
  });
});
