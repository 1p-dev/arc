import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import {
  addToHarnessPool,
  harnessesInTable,
  HarnessPoolEditError,
  inlineChain,
  orderHarnessPool,
  removeFromHarnessPool,
} from "@/gateway/harnessPool";
import type { RoutingRule, RoutingTable } from "@/gateway/routing";

/**
 * The rule Admin > Harnesses reads: an ordinary routing rule for scope `harness:<name>`. The page saves it through
 * `routing.profiles.set` on the harness's built-in profile, whose writer keeps what the page does not touch
 * (runtime `agents/routing/profile-writes.test.ts`).
 */

const claudeRule = (patch: Partial<RoutingRule> = {}): RoutingRule => ({
  id: "harness-claude",
  enabled: true,
  when: [{ provider: "scope", value: "harness:claude" }],
  use: { models: ["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"] },
  ...patch,
});

describe("harnessesInTable", () => {
  it("names the harnesses the table has a scope rule for, in order, once each", () => {
    const table: RoutingTable = {
      rules: [
        claudeRule(),
        { id: "agent-main", when: [{ provider: "agent", value: "main" }], use: { models: ["x/y"] } },
        { id: "scope-search", when: [{ provider: "scope", value: "search-ranking" }], use: { models: ["x/y"] } },
        { id: "harness-gemini", when: [{ provider: "scope", op: "in", value: ["harness:gemini", "harness:claude"] }], use: { models: ["x/y"] } },
        { id: "harness-regex", when: [{ provider: "scope", op: "matches", value: "harness:.*" }], use: { models: ["x/y"] } },
      ],
    };
    expect(harnessesInTable(table)).toEqual(["claude", "gemini"]);
    // A name the runtime would refuse is no tab: its link would open another harness.
    expect(
      harnessesInTable({ rules: [{ id: "x", when: [{ provider: "scope", value: ["harness:My Tool", "harness:Upper", "harness:ok_2"] }], use: { models: ["x/y"] } }] }),
    ).toEqual(["ok_2"]);
    expect(harnessesInTable(undefined)).toEqual([]);
  });
});

describe("inlineChain", () => {
  it("is the models a rule names, empty with no rule, and null for a rule the page does not edit", () => {
    expect(inlineChain(claudeRule())).toEqual(["anthropic/claude-opus-5-5[high]", "anthropic/claude-sonnet-5"]);
    expect(inlineChain(null)).toEqual([]);
    expect(inlineChain(claudeRule({ use: { list: "main" } }))).toBeNull();
    expect(inlineChain(claudeRule({ use: { role: "coding" } }))).toBeNull();
    // An Auto pick has models too, but a chain written back would turn it into a fixed one.
    expect(inlineChain(claudeRule({ use: { auto: true, models: ["anthropic/claude-opus-5-5"] } }))).toBeNull();
  });
});

/**
 * The list's three writes. The runtime answers `{ ok, harness, changed, list }`, or an error frame whose payload says why
 * (`code`, and for billing the `phrase`). They throw on a refusal, as `clearAccountCooldown` does, so a caller that
 * toasts "added" never says so for an add that was refused.
 */
function gateway(answer: unknown) {
  const request = vi.fn(async (_method: string, _params?: Record<string, unknown>) => answer);
  return { client: { request } as unknown as GatewayClient, request };
}
const EDITED = { ok: true, payload: { ok: true, harness: "claude", changed: true, list: [{ profileId: "anthropic:a" }] } };

describe("the list's writes", () => {
  it("adds by profile id, at a place when given, with the phrase the dialog showed", async () => {
    const { client, request } = gateway(EDITED);
    const done = await addToHarnessPool(client, "claude", "anthropic:key", { position: 0, phrase: "pay_per_use" });
    expect(request).toHaveBeenCalledWith("harnesses.pool.add", { harness: "claude", profileId: "anthropic:key", position: 0, phrase: "pay_per_use" });
    expect(done).toMatchObject({ changed: true, list: [{ profileId: "anthropic:a" }] });
  });

  it("sends neither a place nor a phrase it was not given, so an account already listed stays where it is", async () => {
    const { client, request } = gateway(EDITED);
    await addToHarnessPool(client, "codex", "openai-codex:main");
    expect(request).toHaveBeenCalledWith("harnesses.pool.add", { harness: "codex", profileId: "openai-codex:main" });
  });

  it("takes an account out, and sends the whole list's ids for an order", async () => {
    const { client, request } = gateway(EDITED);
    await removeFromHarnessPool(client, "claude", "anthropic:a");
    expect(request).toHaveBeenLastCalledWith("harnesses.pool.remove", { harness: "claude", profileId: "anthropic:a" });
    await orderHarnessPool(client, "claude", ["anthropic:b", "anthropic:a"]);
    expect(request).toHaveBeenLastCalledWith("harnesses.pool.order", { harness: "claude", order: ["anthropic:b", "anthropic:a"] });
  });

  it("throws the runtime's reason on an error frame, with its code and the phrase it asks again with", async () => {
    const { client } = gateway({
      ok: false,
      payload: { code: "changed", phrase: "plan_can_cost_extra" },
      error: { code: "INVALID_REQUEST", message: "anthropic:key bills another way than when this was asked. Ask again." },
    });
    const refused = await addToHarnessPool(client, "claude", "anthropic:key", { phrase: "pay_per_use" }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(HarnessPoolEditError);
    expect(refused).toMatchObject({
      code: "changed",
      phrase: "plan_can_cost_extra",
      message: "anthropic:key bills another way than when this was asked. Ask again.",
    });
  });

  it("throws with no code when the refusal gave none, or one this build does not know", async () => {
    const plain = await removeFromHarnessPool(gateway({ ok: false, error: { code: "UNAVAILABLE", message: "no store" } }).client, "claude", "x").catch(
      (error: unknown) => error,
    );
    expect(plain).toMatchObject({ message: "no store" });
    expect((plain as HarnessPoolEditError).code).toBeUndefined();
    const unknown = await orderHarnessPool(
      gateway({ ok: false, payload: { code: "from_the_future" }, error: { code: "INVALID_REQUEST", message: "no" } }).client,
      "claude",
      ["a"],
    ).catch((error: unknown) => error);
    expect((unknown as HarnessPoolEditError).code).toBeUndefined();
  });
});
