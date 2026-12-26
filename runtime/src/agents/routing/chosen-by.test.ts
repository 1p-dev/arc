import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { RoutingRule } from "../../config/types.model-routing.js";
import { chatRoutingContext } from "./chat-context.js";
import { isOperatorModelPin, routeModelChosenBy, sessionModelChosenBy } from "./chosen-by.js";
import type { ResolvedRoute } from "./router.js";

// The chat's model chip says what chose the model, from the runtime's own records (the production sweep, phase 1).

const pinned = (extra: Partial<SessionEntry> = {}): SessionEntry =>
  ({ sessionId: "s", updatedAt: 1, providerOverride: "openai", modelOverride: "gpt-6", ...extra }) as SessionEntry;

describe("sessionModelChosenBy", () => {
  it("names who pinned the model: the operator, the agent, Auto with its route, or the move to a plan", () => {
    expect(sessionModelChosenBy(pinned())).toEqual({ by: "you" });
    expect(sessionModelChosenBy(pinned({ modelInitiatedBy: "agent" }))).toEqual({ by: "agent" });
    expect(
      sessionModelChosenBy(
        pinned({
          modelInitiatedBy: "auto",
          autoModelChoice: { via: "classified", model: "openai/gpt-6", route: "coding" },
        }),
      ),
    ).toEqual({ by: "auto", model: "openai/gpt-6", route: "coding" });
    // The move says more than who picked: the pin is not on the row the pick named.
    expect(sessionModelChosenBy(pinned({ modelInitiatedBy: "auto", modelOnPlan: { from: "openai/gpt-6" } }))).toEqual({
      by: "plan",
      from: "openai/gpt-6",
    });
    // A fallback the run promoted after the chat's model failed is not the operator's pick.
    expect(sessionModelChosenBy(pinned({ modelPromotedFrom: "anthropic/claude-dead" }))).toEqual({
      by: "fallback",
      from: "anthropic/claude-dead",
    });
  });

  it("names the rule a harness start took the model from, or the agent's own models for its routing profile's", () => {
    const rule = { ruleId: "coding", when: [{ provider: "scope", value: "coding" }] };
    expect(sessionModelChosenBy(pinned({ modelInitiatedBy: "rule", modelRule: rule }))).toEqual({
      by: "rule",
      ...rule,
    });
    const own = { ruleId: "agent-writer", when: [{ provider: "agent", value: "writer" }] };
    expect(sessionModelChosenBy(pinned({ modelInitiatedBy: "rule", modelRule: own }))).toEqual({ by: "agent-models" });
    expect(sessionModelChosenBy(pinned({ modelInitiatedBy: "rule" }))).toEqual({ by: "agent-models" });
  });

  it("names Auto for a chat its route served with nothing pinned, and nothing for a chat that follows routing", () => {
    const routeServed = {
      sessionId: "s",
      updatedAt: 1,
      autoModelChoice: { via: "route", model: "anthropic/claude-x", route: "coding" },
    } as SessionEntry;
    expect(sessionModelChosenBy(routeServed)).toEqual({ by: "auto", model: "anthropic/claude-x", route: "coding" });
    expect(sessionModelChosenBy({ sessionId: "s", updatedAt: 1 } as SessionEntry)).toBeUndefined();
    expect(sessionModelChosenBy(undefined)).toBeUndefined();
  });
});

describe("routeModelChosenBy", () => {
  const primary = { provider: "openai", model: "gpt-6" };
  const rules: RoutingRule[] = [
    { id: "coding", when: [{ provider: "scope", value: "coding" }], use: { models: ["openai/gpt-6"] } },
    { id: "agent-writer", when: [{ provider: "agent", value: "writer" }], use: { models: ["openai/gpt-6"] } },
  ];
  const route = (source: string, matchedRuleId?: string) =>
    ({ primary, fallbacks: [], source, ...(matchedRuleId ? { matchedRuleId } : {}) }) as ResolvedRoute;

  it("names the rule with its conditions, an agent's own models, the default order and the chat's own route", () => {
    expect(routeModelChosenBy(route("rule", "coding"), rules)).toEqual({
      by: "rule",
      ruleId: "coding",
      when: [{ provider: "scope", value: "coding" }],
    });
    expect(routeModelChosenBy(route("rule", "agent-writer"), rules)).toEqual({ by: "agent-models" });
    expect(routeModelChosenBy(route("default"), rules)).toEqual({ by: "default-order" });
    expect(routeModelChosenBy(route("platform"), rules)).toEqual({ by: "default-order" });
    expect(routeModelChosenBy(route("session"), rules)).toEqual({ by: "chat-route" });
  });

  it("says nothing for the tiers a web chat does not meet by itself, or a rule it cannot find", () => {
    expect(routeModelChosenBy(route("activation"), rules)).toBeUndefined();
    expect(routeModelChosenBy(route("need"), rules)).toBeUndefined();
    expect(routeModelChosenBy(route("rule", "gone"), rules)).toBeUndefined();
    expect(routeModelChosenBy({ fallbacks: [], source: "none", reason: "x" } as ResolvedRoute, rules)).toBeUndefined();
  });
});

describe("chatRoutingContext", () => {
  it("is the web chat turn's context: its agent, its key, the web chat's channel and the key's scope", () => {
    expect(chatRoutingContext({ sessionKey: "agent:writer:aa:1234" })).toEqual({
      agentId: "writer",
      sessionId: "agent:writer:aa:1234",
      messageChannel: "webchat",
      scope: "aa",
    });
  });

  it("keeps the capability scope a worker carries across its runs", () => {
    expect(
      chatRoutingContext({
        sessionKey: "agent:main:subagent:abc",
        entry: { subagentRoutingScope: "coding" },
      }),
    ).toMatchObject({ agentId: "main", scope: "coding", taskKind: "run" });
  });

  it("preserves an explicit Default Project binding while keeping unbound sessions free of a sentinel projectId (Astra P2)", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
    const { setSessionProjectId } = await import("../../projects/store.js");
    const { DEFAULT_PROJECT_ID } = await import("../../projects/types.js");
    const dir = mkdtempSync(join(tmpdir(), "p3-1-chat-ctx-"));
    closePlayerOneDb();
    setPlayerOneDbPathForTests(join(dir, "1p.db"));
    try {
      setSessionProjectId("agent:writer:aa:explicit-default", DEFAULT_PROJECT_ID);
      expect(chatRoutingContext({ sessionKey: "agent:writer:aa:explicit-default" })).toMatchObject({
        agentId: "writer",
        sessionId: "agent:writer:aa:explicit-default",
        projectId: DEFAULT_PROJECT_ID,
      });
      // An unbound session with no row in `session_projects` still omits `projectId`.
      expect(chatRoutingContext({ sessionKey: "agent:writer:aa:unbound" })).not.toHaveProperty("projectId");
    } finally {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("isOperatorModelPin: only the operator's own pick names a router model on purpose", () => {
  it("is true only for an unstamped pin", () => {
    expect(isOperatorModelPin(pinned())).toBe(true);
    expect(isOperatorModelPin(pinned({ modelInitiatedBy: "auto" }))).toBe(false);
    expect(isOperatorModelPin(pinned({ modelInitiatedBy: "agent" }))).toBe(false);
    expect(isOperatorModelPin(pinned({ modelInitiatedBy: "rule" }))).toBe(false);
    // A rule record of the wrong shape, as an edited backup can hold.
    for (const broken of [{ ruleId: "x" }, { when: [] }, { ruleId: "x", when: [null] }, "x"]) {
      const entry = pinned({ modelInitiatedBy: "rule", modelRule: broken as never });
      expect(sessionModelChosenBy(entry)).toEqual({ by: "agent-models" });
      expect(isOperatorModelPin(entry)).toBe(false);
    }
    expect(isOperatorModelPin(pinned({ modelOnPlan: { from: "openai/gpt-5" } }))).toBe(false);
    expect(isOperatorModelPin(pinned({ modelPromotedFrom: "openai/gpt-5" }))).toBe(false);
    expect(isOperatorModelPin({ sessionId: "s", updatedAt: 1 } as SessionEntry)).toBe(false);
    expect(isOperatorModelPin(undefined)).toBe(false);
  });
});
