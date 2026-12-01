// providers.retarget (router plan B-7) on a sample install: the dry run lists every reference and changes
// nothing; an apply needs that dry run's fingerprint and moves exactly what it listed; every kind is found.

import { afterEach, describe, expect, it } from "vitest";
import {
  flagModelUnavailable,
  hasModelPinGrant,
  writeHarnessPoolValue,
  readKindSeed,
  readOperatorIgnoredModelKeys,
  readHarnessPoolValue,
  readKindOrder,
  readModelSwitches,
  readRoutingTable,
  getSessionRoute,
  setRoutingDbPathForTests,
} from "../../routing/store.js";
import { applyRetarget, planRetarget, type RetargetStores } from "./retarget.js";
import {
  AUTO_CHOICE,
  CHAT_ROUTE,
  HARNESS_CHAT,
  LAST_RUN,
  MANAGERS,
  PINNED,
  PINNED_OPENAI,
  UNRELATED,
  maiShapedInstall,
} from "./retarget.test-helpers.js";
import { keptToChangeLine, RETARGET_REFERENCE_KINDS } from "./types.js";

const MOVE = { from: "1p-provider", to: "player-one-provider" };

function defaultModels(): string[] | undefined {
  const route = readRoutingTable().default;
  return route && "models" in route ? route.models : undefined;
}

function routeModels(sessionKey: string): string[] | undefined {
  const route = getSessionRoute(sessionKey);
  return route && "models" in route ? route.models : undefined;
}

afterEach(() => {
  setRoutingDbPathForTests(null);
});

describe("providers.retarget dry run", () => {
  it("lists every kind of reference a retarget moves", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const found = new Set(plan.references.map((ref) => ref.kind));
    // The openai connection's chat is a different `from`; every other kind is in this install.
    for (const kind of RETARGET_REFERENCE_KINDS) {
      expect(found, `no ${kind} reference found`).toContain(kind);
    }
    expect(plan.blockers).toEqual([]);
  });

  it("finds mai's own references, each with what it becomes", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const rules = plan.references.filter((ref) => ref.kind === "routing-rule");
    expect(rules.map((ref) => ref.where).toSorted()).toEqual(MANAGERS.map((m) => `routing rule agent-${m}`).toSorted());
    for (const rule of rules) {
      expect(rule.after).toContain('"player-one-provider/claude-opus-5-5[high]"');
      expect(rule.after).not.toContain("1p-provider/");
    }
    const pool = plan.references.find((ref) => ref.kind === "harness-pool");
    expect(JSON.parse(pool!.after!)).toMatchObject({ out: ["player-one-provider:default"] });
    const account = plan.references.find(
      (ref) => ref.kind === "chat-account" && ref.where.startsWith(`chat ${PINNED}`),
    );
    expect(account).toMatchObject({ before: "1p-provider:default", after: "player-one-provider:default" });
  });

  it("changes nothing", async () => {
    const install = await maiShapedInstall();
    const tableBefore = readRoutingTable();
    const configBefore = structuredClone(install.config());
    const pinnedBefore = structuredClone(install.session(PINNED));
    await planRetarget(install.stores, MOVE);
    expect(readRoutingTable()).toEqual(tableBefore);
    expect(readHarnessPoolValue("claude")).toMatchObject({ out: ["1p-provider:default"] });
    expect(routeModels(CHAT_ROUTE)?.[0]).toBe("1p-provider/claude-opus-5-5");
    expect(install.config()).toEqual(configBefore);
    expect(install.session(PINNED)).toEqual(pinnedBefore);
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
  });

  it("keeps the connection and its accounts, and lists a cron job's model for the cron tool", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const kept = plan.kept.map((entry) => entry.where);
    expect(kept).toContain("connection 1p-provider");
    expect(kept).toContain("1p.json models.providers[1p-provider]");
    expect(kept).toContain("1p.json auth.profiles[1p-provider:default]");
    expect(kept.some((where) => where.startsWith("cron job Morning summary"))).toBe(true);
    expect(kept).toContain("model switch image-description 1p-provider/claude-opus-5-5 (always)");
    expect(kept).toContain("pin grant 1p-provider/claude-haiku-5-5");
    expect(kept).toContain("harness agent coder (1p-provider/claude-opus-5-5)");
  });

  it("names what is left for its own tool to change, in one line, and its fingerprint covers it", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    expect(keptToChangeLine(plan)).toBe(
      "2 kept: harness agent coder (1p-provider/claude-opus-5-5), cron job Morning summary (1p-provider/claude-sonnet-5-5). Change them on their own page before you disconnect.",
    );
    // A cron job naming it that appears after the dry run changes the fingerprint, so the apply writes nothing.
    const stores: RetargetStores = {
      ...install.stores,
      cronJobs: async () => [
        ...(await install.stores.cronJobs()),
        { id: "job-2", name: "Evening", model: "1p-provider/claude-opus-5-5" },
      ],
    };
    const result = await applyRetarget(stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, error: "plan_changed" });
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
  });

  it("names models the target does not list", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    expect(plan.unmatchedModels).toEqual(["claude-haiku-5-5"]);
  });

  it("is blocked when the target has no account yet, so a harness pool's out never loses the old account", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, { from: "1p-provider", to: "no-account-yet" });
    expect(plan.blockers.join(" ")).toContain("no-account-yet has no account yet");
    expect(plan.references).toEqual([]);
    const result = await applyRetarget(install.stores, {
      from: "1p-provider",
      to: "no-account-yet",
      fingerprint: plan.fingerprint,
    });
    expect(result).toMatchObject({ ok: false, error: "blocked" });
    expect(readHarnessPoolValue("claude")).toMatchObject({ out: ["1p-provider:default"] });
  });

  it("says how each target account bills, and when failover would skip it", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    expect(plan.targetAccounts).toEqual([
      { profileId: "player-one-provider:default", billing: "Included", chatPlace: "routable", held: false },
    ]);
    expect(plan.warnings).toEqual([
      "player-one-provider:default bills as Included and is used automatically for chat: the moved references bill there",
    ]);
    const held = await planRetarget(
      {
        ...install.stores,
        targetAccounts: () => [
          { profileId: "player-one-provider:default", billing: "Pay per use", chatPlace: "not_routable", held: true },
        ],
      },
      MOVE,
    );
    expect(held.warnings[0]).toContain("bills as Pay per use and is only when picked for chat");
    expect(held.warnings[0]).toContain("failover skips it");
    expect(held.fingerprint).not.toBe(plan.fingerprint);
  });

  it("is blocked when the target is not connected", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, { from: "1p-provider", to: "not-connected" });
    expect(plan.blockers.join(" ")).toContain("not-connected is not connected");
    expect(plan.references).toEqual([]);
  });
});

describe("providers.retarget apply", () => {
  it("refuses an apply with no dry run's fingerprint, and writes nothing", async () => {
    const install = await maiShapedInstall();
    const result = await applyRetarget(install.stores, MOVE);
    expect(result).toMatchObject({ ok: false, error: "dry_run_required" });
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
    expect(defaultModels()).toContain("1p-provider/claude-sonnet-5-5[high]");
  });

  it("writes nothing when the references changed since the dry run", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    install.changeConfig((config) => {
      (config.agents as { defaults: { model: { primary: string } } }).defaults.model.primary =
        "1p-provider/claude-sonnet-5-5";
    });
    const result = await applyRetarget(install.stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, error: "plan_changed" });
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
    expect(readHarnessPoolValue("claude")).toMatchObject({ out: ["1p-provider:default"] });
  });

  it("moves every reference the dry run listed, and then nothing names the old connection", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const result = await applyRetarget(install.stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result.ok).toBe(true);

    const table = readRoutingTable();
    expect(defaultModels()).toEqual([
      "anthropic/claude-sonnet-5-5[xhigh]",
      "player-one-provider/claude-sonnet-5-5[high]",
      "openai-codex/gpt-6.2-sol",
    ]);
    expect(table.providerOrder?.[1]).toBe("player-one-provider");
    expect(readHarnessPoolValue("claude")).toEqual({
      accounts: [{ profileId: "anthropic:acct-a" }, { profileId: "anthropic:default" }],
      out: ["player-one-provider:default"],
    });
    expect(routeModels(CHAT_ROUTE)?.[0]).toBe("player-one-provider/claude-opus-5-5");
    expect(readKindOrder("chat")).toContain("player-one-provider/claude-opus-5-5");
    expect(readModelSwitches("chat").blocked).toEqual(["player-one-provider/claude-sonnet-5-5"]);
    expect(readModelSwitches("image-description").allowed).toEqual(["1p-provider/claude-opus-5-5"]);
    expect(readKindSeed("image-description")).toBe("player-one-provider/claude-opus-5-5");
    expect([...readOperatorIgnoredModelKeys()]).toEqual(["player-one-provider/claude-haiku-5-5"]);
    expect(hasModelPinGrant("1p-provider/claude-haiku-5-5")).toBe(true);

    expect(install.session(PINNED)).toMatchObject({
      providerOverride: "player-one-provider",
      modelOverride: "claude-opus-5-5",
      authProfileOverride: "player-one-provider:default",
      authProfileOverrideSource: "user",
      modelProvider: "player-one-provider",
    });
    expect(install.session(LAST_RUN)).toMatchObject({
      providerOverride: "anthropic",
      modelProvider: "player-one-provider",
    });
    expect(install.session(AUTO_CHOICE).autoModelChoice?.model).toBe("player-one-provider/claude-sonnet-5-5");
    expect(install.session(HARNESS_CHAT).harnessAccounts).toEqual({});
    expect(install.session(UNRELATED)).toMatchObject({ providerOverride: "anthropic" });
    // A harness agent's models are listed for its own settings, never written here.
    expect(install.harnessAgent("coder")).toMatchObject({ model: "1p-provider/claude-opus-5-5" });

    const config = install.config() as {
      agents: { defaults: { model: { fallbacks: string[] }; models: Record<string, unknown> } };
      tools: {
        byProvider: Record<string, unknown>;
        media: { image: { models: Array<{ provider: string; model: string }> } };
        web: { search: { provider: string } };
      };
      talk: { provider: string };
      models: { providers: Record<string, unknown> };
      auth: { profiles: Record<string, unknown> };
    };
    expect(config.agents.defaults.model.fallbacks[0]).toBe("player-one-provider/claude-opus-5-5");
    expect(Object.keys(config.agents.defaults.models).toSorted()).toEqual([
      "anthropic/claude-opus-5-5",
      "player-one-provider/claude-opus-5-5",
      "player-one-provider/claude-sonnet-5-5",
    ]);
    expect(Object.keys(config.tools.byProvider)).toEqual(["player-one-provider"]);
    expect(config.tools.media.image.models[0]).toEqual({ provider: "player-one-provider", model: "claude-opus-5-5" });
    expect(config.tools.web.search.provider).toBe("player-one-provider");
    expect(config.talk.provider).toBe("player-one-provider");
    // The connection and its account stay for Remove.
    expect(config.models.providers["1p-provider"]).toBeDefined();
    expect(config.auth.profiles["1p-provider:default"]).toBeDefined();

    // A second dry run finds nothing left to move.
    const after = await planRetarget(install.stores, MOVE);
    expect(after.references).toEqual([]);
    expect(result.ok && result.applied.length).toBe(plan.references.length);
  });

  it("says what had moved when a pass fails part-way, and a second dry run lists only the rest", async () => {
    const install = await maiShapedInstall();
    const stores = {
      ...install.stores,
      writeSession: async () => {
        throw new Error("disk full");
      },
    };
    const plan = await planRetarget(stores, MOVE);
    const result = await applyRetarget(stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, error: "partial" });
    expect(result.ok ? "" : result.message).toContain("the chats pass failed (disk full)");
    const moved = result.applied.map((ref) => ref.kind);
    expect(moved).toContain("routing-rule");
    expect(moved).toContain("config-model-key");
    expect(moved.some((kind) => kind.startsWith("chat-") && kind !== "chat-route")).toBe(false);
    const left = await planRetarget(install.stores, MOVE);
    expect(new Set(left.references.map((ref) => ref.kind.split("-")[0]))).toEqual(new Set(["chat"]));
  });

  it("moves nothing in the routing store when it changed between the dry run's check and its write", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const stores: RetargetStores = {
      ...install.stores,
      routing: async (rewrite, opts) => {
        if (opts.apply) {
          writeHarnessPoolValue("codex", { accounts: [], out: ["1p-provider:default"] });
        }
        return install.stores.routing(rewrite, opts);
      },
    };
    const result = await applyRetarget(stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, error: "partial", applied: [] });
    expect(result.ok ? "" : result.message).toContain("the routing store changed since the dry run");
    expect(defaultModels()).toContain("1p-provider/claude-sonnet-5-5[high]");
    expect(readHarnessPoolValue("claude")).toMatchObject({ out: ["1p-provider:default"] });
    expect(install.writes).toEqual({ config: 0, sessions: 0 });
  });

  it("moves nothing in 1p.json when it changed between the dry run's check and its write", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const stores: RetargetStores = {
      ...install.stores,
      writeConfig: async (mutate) =>
        install.stores.writeConfig((current) => {
          const changed = structuredClone(current);
          changed.heartbeat = { model: "1p-provider/claude-haiku-5-5" };
          return mutate(changed);
        }),
    };
    const result = await applyRetarget(stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, error: "partial" });
    expect(result.ok ? "" : result.message).toContain("1p.json changed since the dry run");
    expect(install.writes.config).toBe(0);
    expect(install.writes.sessions).toBe(0);
    // Routing had moved before 1p.json's pass stopped, and the answer says so.
    expect(result.applied.some((ref) => ref.kind === "routing-rule")).toBe(true);
    expect(result.applied.some((ref) => ref.kind.startsWith("config-"))).toBe(false);
  });

  it("keeps the operator's ignore when the moved model already had a row for another reason", async () => {
    const install = await maiShapedInstall();
    flagModelUnavailable({
      modelKey: "player-one-provider/claude-haiku-5-5",
      reason: "model_not_found",
      catalogSignature: "sig",
    });
    const plan = await planRetarget(install.stores, MOVE);
    const result = await applyRetarget(install.stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result.ok).toBe(true);
    expect([...readOperatorIgnoredModelKeys()]).toEqual(["player-one-provider/claude-haiku-5-5"]);
  });

  it("moves nothing in a chat that changed between the dry run's check and its write", async () => {
    const install = await maiShapedInstall();
    const plan = await planRetarget(install.stores, MOVE);
    const stores = {
      ...install.stores,
      writeSession: async (
        storePath: string,
        sessionKey: string,
        mutate: Parameters<typeof install.stores.writeSession>[2],
      ) =>
        install.stores.writeSession(storePath, sessionKey, (entry) =>
          sessionKey === PINNED ? mutate({ ...entry, authProfileOverride: "1p-provider:other" }) : mutate(entry),
        ),
    };
    const result = await applyRetarget(stores, { ...MOVE, fingerprint: plan.fingerprint });
    expect(result).toMatchObject({ ok: false, error: "partial" });
    expect(result.ok ? "" : result.message).toContain(PINNED);
    expect(install.session(PINNED).providerOverride).toBe("1p-provider");
  });

  it("moves a chat pinned to a connection that is already gone (1p-provider-openai)", async () => {
    const install = await maiShapedInstall();
    const move = { from: "1p-provider-openai", to: "cliproxy" };
    const plan = await planRetarget(install.stores, move);
    expect(plan.blockers).toEqual([]);
    expect(plan.kept).toEqual([]);
    expect(plan.unmatchedModels).toEqual([]);
    const result = await applyRetarget(install.stores, { ...move, fingerprint: plan.fingerprint });
    expect(result.ok).toBe(true);
    expect(install.session(PINNED_OPENAI)).toMatchObject({
      providerOverride: "cliproxy",
      modelOverride: "gemini-4-neon-xhigh",
      authProfileOverride: "cliproxy:default",
      modelProvider: "cliproxy",
    });
  });
});
