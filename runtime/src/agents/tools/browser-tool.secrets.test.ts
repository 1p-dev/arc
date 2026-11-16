/**
 * A snapshot handed back to the agent, or to a model, carries no secret. A
 * page with a prefilled password, a one-time code and a card number (labelled
 * in German and Japanese, so no label match could find them) comes back with
 * all three `[masked]` on the managed browser, from `snapshot`, from the
 * locator's candidates and from a goal's stop, and the person's own browser,
 * whose extension masks its own, is left alone.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoalOutcome } from "../../browser/goal/loop.js";
import { __testing as actionsTesting, executeSnapshotAction } from "./browser-tool.actions.js";
import { __testing as goalTesting, executeGoalAct } from "./browser-tool.goal.js";
import { takeSnapshot } from "./browser-tool.locate.js";
import { createSecretProbe } from "./browser-tool.secrets.js";

const SECRETS = ["hunter2!", "123456", "4242424242424242"];
const PAGE = [
  "- form:",
  '  - textbox "Passwort" [ref=e5]: hunter2!',
  '  - textbox "Einmalcode" [ref=e6]: 123456',
  '  - textbox "カード番号" [ref=e7]: 4242424242424242',
  '  - textbox "Vorname" [ref=e8]: Ada',
  '  - button "Weiter" [ref=e9]',
].join("\n");
const KINDS: Record<string, boolean> = { e5: true, e6: true, e7: true, e8: false };

/** A browser behind the proxy: the page, and what it says each field is. */
function browserBehindProxy(page = PAGE) {
  const sent: Array<{ path: string; body?: unknown }> = [];
  const proxyRequest = async (request: { path: string; body?: unknown }) => {
    sent.push(request);
    if (request.path === "/secret-fields") {
      return { ok: true, isSecret: KINDS };
    }
    return { ok: true, format: "ai", targetId: "tab-1", url: "https://shop.example/login", snapshot: page };
  };
  return { proxyRequest, sent };
}

afterEach(() => {
  actionsTesting.setDepsForTest(null);
  goalTesting.setDepsForTest(null);
});

describe("the probe that says which fields are secret", () => {
  it("asks the managed browser, a headless node host through the proxy, and not the person's own browser", async () => {
    const fetched: unknown[] = [];
    const managed = createSecretProbe({ baseUrl: "http://browser", proxyRequest: null }, (async (
      _base: unknown,
      opts: unknown,
    ) => {
      fetched.push(opts);
      return { ok: true, targetId: "t", isSecret: { e5: true } };
    }) as never);
    expect(await managed(["e5"], "tab-1")).toEqual({ e5: true });
    expect(fetched).toEqual([{ refs: ["e5"], targetId: "tab-1", profile: undefined }]);

    const node = browserBehindProxy();
    const headless = createSecretProbe({ proxyRequest: node.proxyRequest, maskedByExtension: () => false });
    expect(await headless(["e5"], "tab-1")).toEqual(KINDS);
    // The relay is held off: a browser that serves no such route answers, and is not attached to for this.
    expect(node.sent).toEqual([
      {
        method: "POST",
        path: "/secret-fields",
        profile: undefined,
        body: { refs: ["e5"], targetId: "tab-1" },
        holdToProxy: true,
      },
    ]);

    const person = browserBehindProxy();
    const masked = createSecretProbe({ proxyRequest: person.proxyRequest, maskedByExtension: async () => true });
    expect(await masked(["e5"])).toBeNull();
    expect(person.sent).toEqual([]);
  });

  it("fails when a node host does not say, so the snapshot is masked rather than read", async () => {
    const probe = createSecretProbe({ proxyRequest: (async () => ({ ok: true })) as never });
    await expect(probe(["e5"])).rejects.toThrow(/did not say/);
  });
});

describe("a snapshot handed back to the agent", () => {
  const text = (result: Awaited<ReturnType<typeof executeSnapshotAction>>) =>
    result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

  it("has a prefilled password, one-time code and card number masked, and an ordinary field left", async () => {
    actionsTesting.setDepsForTest({ loadConfig: (() => ({})) as never });
    const browser = browserBehindProxy();
    const probe = createSecretProbe({ proxyRequest: browser.proxyRequest as never, maskedByExtension: () => false });
    const result = await executeSnapshotAction({
      input: { snapshotFormat: "ai", refs: "aria" },
      proxyRequest: browser.proxyRequest as never,
      secretProbe: probe,
    });
    const out = text(result);
    expect(out.match(/\[masked\]/g)).toHaveLength(3);
    for (const secret of SECRETS) {
      expect(out).not.toContain(secret);
      expect(JSON.stringify(result.details)).not.toContain(secret);
    }
    expect(out).toContain("Ada");
  });

  it("is left as it came when no probe is given or the browser masks its own", async () => {
    actionsTesting.setDepsForTest({ loadConfig: (() => ({})) as never });
    const browser = browserBehindProxy();
    const bare = await executeSnapshotAction({
      input: { snapshotFormat: "ai" },
      proxyRequest: browser.proxyRequest as never,
    });
    expect(text(bare)).toContain("hunter2!");
    const own = await executeSnapshotAction({
      input: { snapshotFormat: "ai" },
      proxyRequest: browser.proxyRequest as never,
      secretProbe: async () => null,
    });
    expect(text(own)).toContain("hunter2!");
  });

  it("masks the value of a raw accessibility node of a value role, which has no ref to ask the page about", async () => {
    actionsTesting.setDepsForTest({ loadConfig: (() => ({})) as never });
    const proxyRequest = async () => ({
      ok: true,
      format: "aria",
      targetId: "tab-1",
      url: "https://shop.example/",
      nodes: [
        { ref: "ax1", role: "textbox", name: "Passwort", value: "hunter2!", depth: 0 },
        { ref: "ax2", role: "heading", name: "Konto", value: "Willkommen", depth: 0 },
      ],
    });
    const result = await executeSnapshotAction({
      input: { snapshotFormat: "aria" },
      proxyRequest: proxyRequest as never,
      secretProbe: async () => ({}),
    });
    expect(text(result)).not.toContain("hunter2!");
    expect(text(result)).toContain("Willkommen");
  });
});

describe("what a locator reads of the page", () => {
  it("has the secret fields masked before a candidate's label can carry a value to the agent or a model", async () => {
    const browser = browserBehindProxy();
    const taken = await takeSnapshot({
      proxyRequest: browser.proxyRequest as never,
      secretProbe: createSecretProbe({ proxyRequest: browser.proxyRequest as never, maskedByExtension: () => false }),
    });
    for (const secret of SECRETS) {
      expect(taken.snapshot).not.toContain(secret);
    }
    expect(taken.snapshot).toContain("[masked]");
    expect(taken.targetId).toBe("tab-1");
  });
});

describe("the snapshot a goal stop hands back", () => {
  const OUTCOME: GoalOutcome = {
    stop: "secret",
    detail: "Passwort, Einmalcode, カード番号 hold a value the loop did not type, so nothing was pressed",
    steps: ['typed value "name" into textbox "Vorname"', "stopped: secret"],
    rounds: 1,
    calls: 1,
    actions: 1,
    pageChanges: 0,
    ms: 400,
    url: "https://shop.example/login",
    partial: false,
    recoveries: 0,
    askMs: [200],
  };

  it("has a prefilled password, a one-time code and a card number all masked, and nothing secret in the details", async () => {
    actionsTesting.setDepsForTest({ loadConfig: (() => ({})) as never });
    const browser = browserBehindProxy();
    goalTesting.setDepsForTest({
      loadGoalRuntime: async () =>
        ({
          openGoalJudge: () => ({ model: "typesafe/jev-1.13.0", ask: vi.fn(), fits: () => true }),
          logGoal: () => {},
        }) as never,
      runGoalLoop: async () => OUTCOME,
    });
    const result = await executeGoalAct({
      request: { goal: "buy a mug", doneWhen: "an order confirmation" },
      proxyRequest: browser.proxyRequest as never,
      locate: null,
      maskedByExtension: () => false,
    });
    const out = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
    expect(out.match(/\[masked\]/g)).toHaveLength(3);
    for (const secret of SECRETS) {
      expect(out).not.toContain(secret);
      expect(JSON.stringify(result.details)).not.toContain(secret);
    }
    expect(out).toContain("Handed back");
  });
});
