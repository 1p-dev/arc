/**
 * `act` with a goal, as the agent meets it: what it may send, what it gets
 * back, the refusals, and how the browser's refusals read by code. The browser
 * and the decision model are fakes; the loop's own rules are in
 * browser/goal/loop.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoalOutcome } from "../../browser/goal/loop.js";
import { GoalBrowserError } from "../../browser/goal/refusal.js";
import {
  COVER_UNSERVED_MS,
  createGoalBrowser,
  forgetNodesWithoutCover,
  type GoalBrowser,
  toGoalError,
} from "./browser-tool.goal.browser.js";
import { __testing, executeGoalAct, isGoalRequest, readGoalRequest } from "./browser-tool.goal.js";

const GOAL = { goal: "log in", doneWhen: "the account page is open" };

describe("what a goal request may carry", () => {
  it("is a request with a goal", () => {
    expect(isGoalRequest({ goal: "log in" })).toBe(true);
    expect(isGoalRequest({ kind: "click", find: "x" })).toBe(false);
  });

  it("needs a goal and what done looks like", () => {
    expect(() => readGoalRequest({ goal: "log in" })).toThrow(/doneWhen/);
    expect(() => readGoalRequest({ goal: "  ", doneWhen: "x" })).toThrow(/goal is the task/);
    expect(() => readGoalRequest({ ...GOAL, goal: "x".repeat(501) })).toThrow(/at most 500/);
  });

  it("stands on its own, beside no find, steps, ref or expect", () => {
    for (const other of ["find", "steps", "ref", "expect"]) {
      expect(() => readGoalRequest({ ...GOAL, [other]: "x" })).toThrow(new RegExp(`not with ${other}`));
    }
  });

  it("reads the inputs by key, with short keys and a text each", () => {
    expect(
      readGoalRequest({ ...GOAL, inputs: { email: { text: "ada@example.com", describe: " the account email " } } })
        .inputs,
    ).toEqual({ email: { text: "ada@example.com", describe: "the account email" } });
    expect(() => readGoalRequest({ ...GOAL, inputs: { "bad key": { text: "x" } } })).toThrow(/short key/);
    expect(() => readGoalRequest({ ...GOAL, inputs: { email: "ada@example.com" } })).toThrow(/needs a short key/);
    expect(() => readGoalRequest({ ...GOAL, inputs: { email: { text: "x".repeat(501) } } })).toThrow(/at most 500/);
    const many = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [`k${i}`, { text: "x" }]));
    expect(() => readGoalRequest({ ...GOAL, inputs: many })).toThrow(/up to 12 keys/);
  });

  it("reads the sites as hosts", () => {
    expect(readGoalRequest({ ...GOAL, sites: ["https://Login.Shop.example/path", "pay.example"] }).sites).toEqual([
      "login.shop.example",
      "pay.example",
    ]);
    expect(() => readGoalRequest({ ...GOAL, sites: [""] })).toThrow(/site names/);
    expect(() => readGoalRequest({ ...GOAL, sites: Array(6).fill("a.example") })).toThrow(/up to 5/);
  });
});

const OUTCOME: GoalOutcome = {
  stop: "commit",
  detail: 'button "Pay now" would commit (pay, order, send, delete or publish), so it was not pressed',
  steps: ['typed value "name" into textbox "Name"', 'clicked button "Continue", page changed', "stopped: commit"],
  rounds: 3,
  calls: 6,
  actions: 2,
  pageChanges: 1,
  ms: 1200,
  url: "https://shop.example/pay",
  partial: false,
  recoveries: 0,
  askMs: [210, 195],
};

function fakes(over: { outcome?: GoalOutcome; judge?: unknown; snapshot?: () => Promise<unknown> } = {}) {
  const calls = { loop: 0, snapshot: [] as unknown[], logged: [] as unknown[] };
  __testing.setDepsForTest({
    loadGoalRuntime: async () =>
      ({
        openGoalJudge: () => over.judge ?? { model: "typesafe/jev-1.13.0", ask: vi.fn(), fits: () => true },
        logGoal: (_ctx: unknown, outcome: unknown) => calls.logged.push(outcome),
      }) as never,
    runGoalLoop: async () => {
      calls.loop += 1;
      return over.outcome ?? OUTCOME;
    },
    executeSnapshotAction: (async (params: { input: unknown }) => {
      calls.snapshot.push(params.input);
      if (over.snapshot) {
        return (await over.snapshot()) as never;
      }
      return { content: [{ type: "text", text: "SNAPSHOT-TEXT" }], details: {} };
    }) as never,
  });
  return calls;
}
const run = (request: Record<string, unknown> = GOAL) =>
  executeGoalAct({ request, baseUrl: "http://browser", profile: "player-one", proxyRequest: null, locate: null });
const textOf = (result: Awaited<ReturnType<typeof run>>) =>
  result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

afterEach(() => {
  __testing.setDepsForTest(null);
  forgetNodesWithoutCover();
});

describe("what the agent gets back", () => {
  it("is the stop and what to do about it, every step, and the page's current snapshot", async () => {
    const calls = fakes();
    const result = await run();
    const text = textOf(result);
    expect(text).toContain("Stopped before a committing press");
    expect(text).toContain("press it yourself");
    expect(text).toContain('1. typed value "name" into textbox "Name"');
    expect(text).toContain('2. clicked button "Continue", page changed');
    expect(text).toContain("The page is at https://shop.example/pay.");
    expect(text).toContain("SNAPSHOT-TEXT");
    expect(calls.snapshot).toHaveLength(1);
    expect(result.details).toMatchObject({ ok: false, stop: "commit", actions: 2, rounds: 3, snapshot: true });
  });

  it("marks the report as page content, because element names come from the page", async () => {
    fakes();
    expect(textOf(await run())).toMatch(/Source: Browser/);
  });

  it("logs the outcome once, and calls a done stop ok", async () => {
    const calls = fakes({ outcome: { ...OUTCOME, stop: "done", detail: undefined } });
    const result = await run();
    expect(calls.logged).toHaveLength(1);
    expect(result.details).toMatchObject({ ok: true, stop: "done" });
    expect(textOf(result)).toContain("Probably done");
  });

  it.each(["paused", "not-attachable"] as const)("takes no snapshot after %s, and says so", async (stop) => {
    const calls = fakes({ outcome: { ...OUTCOME, stop, detail: "reason" } });
    const result = await run();
    expect(calls.snapshot).toEqual([]);
    expect(result.details).toMatchObject({ snapshot: false });
  });

  it("says why when the snapshot cannot be taken", async () => {
    fakes({
      snapshot: async () => {
        throw new Error("tab gone");
      },
    });
    const result = await run();
    expect(textOf(result)).toContain("No snapshot could be taken: tab gone");
    expect(result.details).toMatchObject({ snapshot: false });
  });
});

describe("with no decision model", () => {
  it("refuses, points to steps, and runs nothing", async () => {
    const calls = fakes({ judge: { refused: "No decision model is connected here. Use act with steps instead." } });
    const result = await run();
    expect(textOf(result)).toContain("Use act with steps instead");
    expect(result.details).toMatchObject({ ok: false, refused: true });
    expect(calls.loop).toBe(0);
    expect(calls.snapshot).toEqual([]);
  });
});

describe("the browser's refusals, read by code and never by wording", () => {
  const refusal = (code: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(`${code}: some words that may change`), { details: { nodeError: { code, ...extra } } });
  const kind = (error: unknown) => (toGoalError(error) as GoalBrowserError).kind;

  it("reads a re-observe with a tab as a cut-off, and without as the person handing back", () => {
    expect(kind(refusal("SIDEKICK_REOBSERVE_REQUIRED", { details: { tabId: 7 } }))).toBe("cut-off");
    expect(kind(refusal("SIDEKICK_REOBSERVE_REQUIRED"))).toBe("handed-back");
  });

  it("reads an explicit cause first, once the extension sends one", () => {
    expect(kind(refusal("SIDEKICK_REOBSERVE_REQUIRED", { details: { cause: "cut-off" } }))).toBe("cut-off");
    expect(kind(refusal("SIDEKICK_REOBSERVE_REQUIRED", { details: { tabId: 7, cause: "handed-back" } }))).toBe(
      "handed-back",
    );
  });

  it.each([
    ["SIDEKICK_PAGE_NOT_ATTACHABLE", "not-attachable"],
    ["SIDEKICK_PAUSED_BY_USER", "paused"],
    ["SIDEKICK_STALE_ELEMENT", "stale"],
    ["SIDEKICK_TARGET_NOT_FOUND", "other"],
    ["SIDEKICK_SITE_NEVER_CAPTURED", "other"],
    ["SIDEKICK_SOMETHING_NEW", "other"],
  ])("reads %s as %s", (code, expected) => {
    expect(kind(refusal(code))).toBe(expected);
  });

  it("reads a code in a flattened message the same way", () => {
    expect(kind(new Error("SIDEKICK_PAUSED_BY_USER: the user has taken control"))).toBe("paused");
  });

  it("passes anything that is not a Sidekick refusal through as it was", () => {
    const plain = new Error("element is covered");
    expect(toGoalError(plain)).toBe(plain);
  });
});

describe("the loop's hands", () => {
  const snapshotOf = (snapshot: string) => ({ snapshot, url: "https://shop.example/login", targetId: "tab-1" });
  function browser(proxy: boolean, over: Partial<Parameters<typeof createGoalBrowser>[1]> = {}) {
    const acts: unknown[] = [];
    const asked: unknown[] = [];
    const goalBrowser: GoalBrowser = createGoalBrowser(
      { baseUrl: "http://browser", profile: "player-one", proxyRequest: proxy ? async () => ({}) : null },
      {
        takeSnapshot: (async () => snapshotOf('- button "Go" [ref=e1]')) as never,
        executeActAction: (async ({ request }: { request: unknown }) => {
          acts.push(request);
          return { content: [], details: {} };
        }) as never,
        browserSecretFields: (async (_base: unknown, opts: unknown) => {
          asked.push(opts);
          return { ok: true, targetId: "tab-1", isSecret: { e5: true } };
        }) as never,
        browserCover: (async (_base: unknown, opts: unknown) => {
          asked.push(opts);
          return { ok: true, targetId: "tab-1", covered: true, dialog: true, snapshot: '- button "OK" [ref=e9]' };
        }) as never,
        browserQuiet: (async (_base: unknown, opts: unknown) => {
          asked.push(opts);
          return { ok: true, targetId: "tab-1", quiet: true, waitedMs: 320 };
        }) as never,
        pause: async () => {},
        ...over,
      },
    );
    return { goalBrowser, acts, asked };
  }

  it("fills with the keys' texts in one request and clicks by ref, on the tab it looked at", async () => {
    const { goalBrowser, acts } = browser(false);
    await goalBrowser.look();
    await goalBrowser.fill([{ ref: "e2", value: "ada@example.com" }]);
    await goalBrowser.click("e4");
    expect(acts).toEqual([
      { kind: "fill", fields: [{ ref: "e2", type: "text", value: "ada@example.com" }], targetId: "tab-1" },
      { kind: "click", ref: "e4", targetId: "tab-1" },
    ]);
  });

  it("asks the managed browser which fields are secret", async () => {
    const managed = browser(false);
    expect(await managed.goalBrowser.probe(["e5"])).toEqual({ e5: true });
    expect(managed.asked).toEqual([{ refs: ["e5"], targetId: undefined, profile: "player-one" }]);
  });

  it("asks a headless node host and a relayed browser through the proxy, and the person's own browser nothing", async () => {
    const sent: unknown[] = [];
    const proxied = (masked: boolean) =>
      createGoalBrowser(
        {
          baseUrl: undefined,
          profile: "player-one",
          proxyRequest: async (request) => {
            sent.push(request);
            return { ok: true, isSecret: { e5: true } };
          },
          maskedByExtension: () => masked,
        },
        {
          takeSnapshot: (async () => snapshotOf("")) as never,
          executeActAction: (async () => ({})) as never,
          browserSecretFields: (async () => ({})) as never,
          browserCover: (async () => ({})) as never,
          browserQuiet: (async () => ({})) as never,
          pause: async () => {},
        },
      );
    expect(await proxied(false).probe(["e5"])).toEqual({ e5: true });
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/secret-fields",
        profile: "player-one",
        body: { refs: ["e5"], targetId: undefined },
        holdToProxy: true,
      },
    ]);
    // The extension masks its own snapshot: it answers null, and nothing is sent.
    sent.length = 0;
    expect(await proxied(true).probe(["e5"])).toBeNull();
    expect(sent).toEqual([]);
  });

  it("asks what covers a control in every browser: the managed one, a node host, and the person's own", async () => {
    const managed = browser(false);
    expect(await managed.goalBrowser.cover?.("e4")).toEqual({
      covered: true,
      dialog: true,
      snapshot: '- button "OK" [ref=e9]',
    });
    expect(managed.asked).toEqual([{ ref: "e4", targetId: undefined, profile: "player-one" }]);
    const sent: unknown[] = [];
    const proxied = (masked: boolean) =>
      createGoalBrowser(
        {
          profile: "player-one",
          proxyRequest: async (request) => {
            sent.push(request);
            return { ok: true, targetId: "tab-1", covered: false };
          },
          maskedByExtension: () => masked,
        },
        {
          takeSnapshot: (async () => snapshotOf("")) as never,
          executeActAction: (async () => ({})) as never,
          browserSecretFields: (async () => ({})) as never,
          browserCover: (async () => ({})) as never,
          browserQuiet: (async () => ({})) as never,
          pause: async () => {},
        },
      );
    for (const masked of [false, true]) {
      sent.length = 0;
      expect(await proxied(masked).cover?.("e4")).toEqual({ covered: false });
      // The relay is held off for it: an extension that serves no /cover is not attached to for this.
      expect(sent).toEqual([
        {
          method: "POST",
          path: "/cover",
          profile: "player-one",
          body: { ref: "e4", targetId: undefined },
          holdToProxy: true,
        },
      ]);
    }
  });

  describe("toward an extension that does not serve /cover yet", () => {
    const unknown = Object.assign(new Error("SIDEKICK_UNKNOWN_COMMAND: no such command"), {
      code: "SIDEKICK_UNKNOWN_COMMAND",
    });
    const make = (nodeId: string, sent: unknown[], error: unknown = unknown) =>
      createGoalBrowser(
        {
          profile: "player-one",
          nodeId,
          // The real check reads the code off the error, which the guard has already turned into the loop's own.
          isUnknownCommand: (e) => (e instanceof Error ? e.message : "").startsWith("SIDEKICK_UNKNOWN_COMMAND"),
          proxyRequest: async (request) => {
            sent.push(request);
            throw error;
          },
          maskedByExtension: () => true,
        },
        {
          takeSnapshot: (async () => snapshotOf("")) as never,
          executeActAction: (async () => ({})) as never,
          browserSecretFields: (async () => ({})) as never,
          browserCover: (async () => ({})) as never,
          browserQuiet: (async () => ({})) as never,
          pause: async () => {},
        },
      );

    it("answers null, so the control is pressed as before, and remembers it for the node", async () => {
      const sent: unknown[] = [];
      expect(await make("node-1", sent).cover?.("e4")).toBeNull();
      expect(sent).toHaveLength(1);
      expect(await make("node-1", sent).cover?.("e4")).toBeNull();
      expect(sent).toHaveLength(1);
      await make("node-2", sent).cover?.("e4");
      expect(sent).toHaveLength(2);
    });

    it("asks again after a few minutes, in case the extension was updated", async () => {
      const sent: unknown[] = [];
      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      expect(await make("node-4", sent).cover?.("e4")).toBeNull();
      now.mockReturnValue(1_000_000 + COVER_UNSERVED_MS - 1);
      await make("node-4", sent).cover?.("e4");
      expect(sent).toHaveLength(1);
      now.mockReturnValue(1_000_000 + COVER_UNSERVED_MS + 1);
      await make("node-4", sent).cover?.("e4");
      expect(sent).toHaveLength(2);
      now.mockRestore();
    });

    it("lets any other failure through, and remembers nothing", async () => {
      const sent: unknown[] = [];
      await expect(make("node-3", sent, new Error("the computer is asleep")).cover?.("e4")).rejects.toThrow("asleep");
      await expect(make("node-3", sent, new Error("the computer is asleep")).cover?.("e4")).rejects.toThrow("asleep");
      expect(sent).toHaveLength(2);
    });
  });

  describe("after typing: the page's DOM quiet, with the fixed wait as the fallback", () => {
    it("asks the managed browser to wait for 300 ms of quiet, at most 2 s, instead of pausing", async () => {
      const pause = vi.fn(async () => {});
      const { goalBrowser, asked } = browser(false, { pause });
      await goalBrowser.settleFill?.();
      expect(asked).toEqual([{ targetId: undefined, quietMs: 300, maxMs: 2000, profile: "player-one" }]);
      expect(pause).not.toHaveBeenCalled();
    });

    it("asks a node host or the person's browser through the proxy, held to the extension's own routes", async () => {
      const sent: Array<Record<string, unknown>> = [];
      const pause = vi.fn(async () => {});
      const node = createGoalBrowser(
        {
          profile: "player-one",
          nodeId: "node-q0",
          proxyRequest: async (request) => {
            sent.push(request);
            return { ok: true, quiet: true, waitedMs: 310 };
          },
        },
        {
          takeSnapshot: (async () => snapshotOf("")) as never,
          executeActAction: (async () => ({})) as never,
          browserSecretFields: (async () => ({})) as never,
          browserCover: (async () => ({})) as never,
          browserQuiet: (async () => ({})) as never,
          pause,
        },
      );
      await node.settleFill?.();
      expect(sent).toMatchObject([
        { method: "POST", path: "/quiet", holdToProxy: true, body: { quietMs: 300, maxMs: 2000 } },
      ]);
      expect(pause).not.toHaveBeenCalled();
    });

    const unknown = Object.assign(new Error("SIDEKICK_UNKNOWN_COMMAND: no such command"), {
      code: "SIDEKICK_UNKNOWN_COMMAND",
    });
    const make = (nodeId: string, sent: unknown[], pause: () => Promise<void>, error: unknown) =>
      createGoalBrowser(
        {
          profile: "player-one",
          nodeId,
          isUnknownCommand: (e) => (e instanceof Error ? e.message : "").startsWith("SIDEKICK_UNKNOWN_COMMAND"),
          proxyRequest: async (request) => {
            sent.push(request);
            throw error;
          },
        },
        {
          takeSnapshot: (async () => snapshotOf("")) as never,
          executeActAction: (async () => ({})) as never,
          browserSecretFields: (async () => ({})) as never,
          browserCover: (async () => ({})) as never,
          browserQuiet: (async () => ({})) as never,
          pause,
        },
      );

    it("waits the fixed 250 ms when the extension serves no /quiet, and does not ask that node again", async () => {
      const sent: unknown[] = [];
      const pause = vi.fn(async () => {});
      await make("node-q1", sent, pause, unknown).settleFill?.();
      await make("node-q1", sent, pause, unknown).settleFill?.();
      expect(sent).toHaveLength(1);
      expect(pause).toHaveBeenCalledTimes(2);
      expect(pause).toHaveBeenCalledWith(250);
    });

    it("waits the fixed time on any other failure too, and asks again next time", async () => {
      const sent: unknown[] = [];
      const pause = vi.fn(async () => {});
      await make("node-q2", sent, pause, new Error("the computer is asleep")).settleFill?.();
      await make("node-q2", sent, pause, new Error("the computer is asleep")).settleFill?.();
      expect(sent).toHaveLength(2);
      expect(pause).toHaveBeenCalledTimes(2);
    });
  });

  it("fails closed when a node host does not answer the question", async () => {
    const node = createGoalBrowser(
      { proxyRequest: async () => ({ ok: true }), maskedByExtension: () => false },
      {
        takeSnapshot: (async () => snapshotOf("")) as never,
        executeActAction: (async () => ({})) as never,
        browserSecretFields: (async () => ({})) as never,
        browserCover: (async () => ({})) as never,
        browserQuiet: (async () => ({})) as never,
        pause: async () => {},
      },
    );
    await expect(node.probe(["e5"])).rejects.toThrow(/did not say/);
  });

  it("looks again once at a page that showed no elements, which is a tab not yet attached", async () => {
    let looks = 0;
    const pause = vi.fn(async () => {});
    const { goalBrowser } = browser(false, {
      takeSnapshot: (async () => snapshotOf(++looks === 1 ? "" : '- button "Go" [ref=e1]')) as never,
      pause,
    });
    expect((await goalBrowser.look()).snapshot).toContain("Go");
    expect(pause).toHaveBeenCalledWith(800);
  });

  it("turns a Sidekick refusal into the loop's own error, in every call", async () => {
    const cut = Object.assign(new Error("SIDEKICK_REOBSERVE_REQUIRED"), { details: { tabId: 3 } });
    const { goalBrowser } = browser(false, {
      executeActAction: (async () => {
        throw cut;
      }) as never,
    });
    await expect(goalBrowser.click("e4")).rejects.toMatchObject({ kind: "cut-off" });
  });
});

describe("a goal call through the tool", () => {
  it("is not an act the tool mistakes for a ref-less click", () => {
    expect(isGoalRequest({ ...GOAL })).toBe(true);
  });
});
