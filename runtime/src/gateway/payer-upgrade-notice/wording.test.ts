/** The steps the entry gives where a harness's own account list paid before, and for helpers of another project. */
import { describe, expect, it } from "vitest";
import type { OtherProjectHelperChange, PoolChange } from "./pool-changes.js";
import { otherProjectHelpersText, type PayerNames, payerUpgradeText } from "./wording.js";

const names: PayerNames = {
  agent: () => "Nova",
  project: () => "Website",
  pool: (id) => (id === "client-a" ? "Client A" : "Codex's own account list"),
  agentPool: () => undefined,
  isPool: (id) => !id.startsWith("own-list:"),
};

describe("payerUpgradeText", () => {
  it("says how to choose the pool where a harness's own account list paid before", () => {
    const change: PoolChange = {
      agentId: "nova",
      projectId: "website",
      before: "own-list:codex",
      now: "client-a",
      certain: false,
      harness: true,
      heldByChat: false,
    };
    const context = payerUpgradeText({ pools: [change], helpers: [], since: "22 Dec 2026" }, names)?.context;
    expect(context).toContain("they may have paid from **Codex's own account list**");
    expect(context).toContain(
      "For every chat in **Website** that follows the project: open the project **Website**, then **Advanced**. " +
        "Under Default pool, choose the pool that should pay, then choose **Save pool settings**.",
    );
    expect(context).not.toContain("Account pool,");
  });
});

describe("otherProjectHelpersText", () => {
  const pools: Record<string, string> = { "client-a": "Client A", personal: "Personal" };
  const say: PayerNames = { ...names, pool: (id) => pools[id] ?? id };
  const change: OtherProjectHelperChange = {
    agentId: "nova",
    projectId: "website",
    before: "personal",
    now: "client-a",
    harness: false,
    passedOnBy: "choice",
    ownPool: true,
    projectDefault: "client-a",
    projectHasList: false,
    projectAllowsBefore: false,
  };
  const context = (over: Partial<OtherProjectHelperChange>) =>
    otherProjectHelpersText([{ ...change, ...over }], "28 Dec 2026", [], say)?.context ?? "";

  it("keeps the project's default pool allowed when it has no list yet", () => {
    expect(context({})).toContain("set the agent's account pool, in its **Settings**, to **Personal**");
    expect(context({})).toContain("Under Allowed pools tick **Personal** and **Client A**");
    expect(context({})).toContain("elsewhere they use the project's pool");
  });

  it("gives the day of the update", () => {
    expect(context({})).toContain("since the update on 28 Dec 2026, they pay from Nova's own pool, **Client A**.");
  });

  it("gives coding-harness helpers their agent's step, and no step for one chat", () => {
    const harness = context({ harness: true, projectHasList: true });
    expect(harness).toContain("set the agent's account pool, in its **Settings**, to **Personal**");
    expect(harness).toContain("Under Allowed pools tick **Personal**, then choose");
    expect(harness).not.toContain("open its Account pool");
  });

  it("says that a new default is the only pool allowed where the project has no list", () => {
    expect(context({ ownPool: false })).toContain("Only **Personal** is then allowed there");
    expect(context({ ownPool: false, projectHasList: true })).not.toContain("is then allowed there");
  });
});
