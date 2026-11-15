/**
 * Getting past what covers a click (live, 2026-11-14: the password manager's save prompt sat on
 * "Add to cart"). The browser and the decision model are fakes. What is pinned: the prompt is dismissed by the
 * goal loop's own question, a control that would commit is never pressed, a browser without /cover leaves the
 * covered error as it was, and a secret field this call did not fill stops the press.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GoalJudge } from "../../browser/goal/goal.runtime.js";
import { refSignatures } from "../../browser/goal/view.js";
import type { JudgementQuestions } from "../../canon/judgement-contract.js";
import { type BrowserEffects, forgetNodesWithoutCover } from "./browser-tool.goal.browser.js";
import { dismissCover } from "./browser-tool.locate.cover.js";

const PAGE = [
  "- main [ref=e8]:",
  '  - textbox "Username" [ref=e10]: standard_user',
  '  - button "Add to cart" [ref=e48]',
].join("\n");
const PAGE_WITH_PASSWORD = [PAGE, '  - textbox "Password" [ref=e11]: hunter2'].join("\n");
const PROMPT = [
  '- dialog "Save password?" [ref=e90]:',
  '  - button "Save" [ref=e91]',
  '  - button "Not now" [ref=e92]',
  '  - button "Never" [ref=e93]',
].join("\n");

type Scenario = {
  page?: string;
  /** What /cover answers: covered by the prompt, nothing, or a thrown error. */
  cover?: "covered" | "clear" | Error;
  /** The control the decision model picks to dismiss it, and the probability a press commits. */
  dismiss?: string;
  commit?: number | null;
  injected?: number;
  chat?: boolean;
  noJudge?: boolean;
  clickFails?: boolean;
};

function scenario(options: Scenario = {}) {
  const pressed: string[] = [];
  const asked: JudgementQuestions[] = [];
  let looks = 0;
  const effects: BrowserEffects = {
    takeSnapshot: (async () => {
      looks += 1;
      return { snapshot: options.page ?? PAGE, url: "https://shop.example/inventory", targetId: "tab-1" };
    }) as never,
    executeActAction: (async ({ request }: { request: { kind: string; ref: string } }) => {
      if (options.clickFails) {
        throw new Error("click went nowhere");
      }
      pressed.push(request.ref);
      return { content: [], details: { ok: true } };
    }) as never,
    // Only the password field (e11) is a secret one.
    browserSecretFields: (async (_base: unknown, opts: { refs: string[] }) => {
      const answers = Object.fromEntries(opts.refs.map((ref) => [ref, ref === "e11"]));
      return { ok: true, isSecret: answers };
    }) as never,
    browserCover: (async () => {
      if (options.cover instanceof Error) {
        throw options.cover;
      }
      return options.cover === "clear"
        ? { ok: true, targetId: "tab-1", covered: false }
        : { ok: true, targetId: "tab-1", covered: true, dialog: true, snapshot: PROMPT };
    }) as never,
    browserQuiet: (async () => ({})) as never,
    pause: async () => {},
  };
  const judge: GoalJudge = {
    model: "typesafe/jev",
    fits: () => true,
    ask: async (request) => {
      asked.push(request.questions);
      if ("dismiss" in request.questions) {
        const ref = options.dismiss ?? "e92";
        return {
          chat: options.chat,
          answers: {
            dismiss: { type: "choice", choice: ref, probabilities: { [ref]: 0.9, none: 0.1 }, confidence: 0.9 },
            injected: { type: "noul", noul: options.injected ?? 0.01 },
          },
        } as never;
      }
      return {
        chat: options.chat,
        answers: options.commit === null ? {} : { commit: { type: "noul", noul: options.commit ?? 0.02 } },
      } as never;
    },
  };
  return {
    pressed,
    asked,
    looks: () => looks,
    run: (extra: Partial<Parameters<typeof dismissCover>[0]> = {}) =>
      dismissCover(
        {
          ref: "e48",
          place: { baseUrl: "http://browser", profile: "player-one", targetId: "tab-1", proxyRequest: null },
          effects,
          locate: null,
          typed: new Map(),
          ...extra,
        },
        { openJudge: async () => (options.noJudge ? { refused: "no model" } : judge) },
      ),
  };
}

afterEach(() => forgetNodesWithoutCover());

describe("a click covered by a prompt", () => {
  it("presses the control the neutral question picks, reads the page again, and says so", async () => {
    const s = scenario();
    const got = await s.run();
    expect(s.pressed).toEqual(["e92"]);
    expect(got.retry).toBe(true);
    expect(got.pressed).toBe('button "Not now"');
    // Only what was pressed: what the click then did is the caller's to say, after this.
    expect(got.lines).toEqual(['The element was covered: pressed button "Not now" to get past it.']);
    expect(got.page?.url).toBe("https://shop.example/inventory");
    // The page read before the hit test and the page read after the press.
    expect(s.looks()).toBe(2);
    expect(s.asked.map((q) => Object.keys(q).toSorted().join(","))).toEqual(["dismiss,injected", "commit"]);
  });

  it("retries the click as it was when nothing covers the element any more, pressing nothing", async () => {
    const s = scenario({ cover: "clear" });
    const got = await s.run();
    expect(got).toMatchObject({ retry: true, lines: [] });
    expect(s.pressed).toEqual([]);
  });
});

describe("what is never pressed", () => {
  it("a control the commit question says would commit, and says why", async () => {
    const s = scenario({ dismiss: "e91", commit: 0.9 });
    const got = await s.run();
    expect(s.pressed).toEqual([]);
    expect(got.retry).toBe(false);
    expect(got.lines.join(" ")).toMatch(/Nothing was pressed.*would commit/);
  });

  it("anything when the commit question has no answer", async () => {
    const s = scenario({ commit: null });
    expect((await s.run()).retry).toBe(false);
    expect(s.pressed).toEqual([]);
  });

  it("anything chosen by a chat model, whose probabilities are not calibrated", async () => {
    const s = scenario({ chat: true });
    expect((await s.run()).retry).toBe(false);
    expect(s.pressed).toEqual([]);
  });

  it("anything when no decision model is connected", async () => {
    const s = scenario({ noJudge: true });
    const got = await s.run();
    expect(got.retry).toBe(false);
    expect(got.lines.join(" ")).toMatch(/no decision model/);
    expect(s.pressed).toEqual([]);
  });

  it("anything on an overlay with text aimed at automated readers", async () => {
    const s = scenario({ injected: 0.9 });
    expect((await s.run()).retry).toBe(false);
    expect(s.pressed).toEqual([]);
  });

  it("anything while a secret field holds a value this call did not type, and not even the question is asked", async () => {
    const s = scenario({ page: PAGE_WITH_PASSWORD });
    const got = await s.run();
    expect(got.retry).toBe(false);
    expect(got.lines.join(" ")).toMatch(/secret field holds a value that was not typed here/);
    expect(s.pressed).toEqual([]);
    expect(s.asked).toEqual([]);
  });

  it("goes ahead when this call typed the secret field itself, on the line it was typed into", async () => {
    const s = scenario({ page: PAGE_WITH_PASSWORD });
    const typed = new Map([["e11", refSignatures(PAGE_WITH_PASSWORD).get("e11") ?? ""]]);
    expect((await s.run({ typed })).retry).toBe(true);
  });

  it("a press that fails is reported and not retried", async () => {
    const s = scenario({ clickFails: true });
    const got = await s.run();
    expect(got.retry).toBe(false);
    expect(got.lines.join(" ")).toMatch(/could not be pressed/);
  });
});

describe("a browser that cannot say what covers an element", () => {
  const unknown = Object.assign(new Error("SIDEKICK_UNKNOWN_COMMAND: no such command"), {
    code: "SIDEKICK_UNKNOWN_COMMAND",
  });

  it("leaves the covered error as it was: nothing is asked of the model and nothing is pressed", async () => {
    const s = scenario();
    const sent: unknown[] = [];
    const got = await s.run({
      place: {
        profile: "player-one",
        nodeId: "node-1",
        isUnknownCommand: (error) =>
          (error instanceof Error ? error.message : "").startsWith("SIDEKICK_UNKNOWN_COMMAND"),
        proxyRequest: vi.fn(async (request: { path: string }) => {
          sent.push(request.path);
          if (request.path === "/cover") {
            throw unknown;
          }
          return { ok: true, format: "ai", targetId: "tab-1", url: "u", snapshot: PAGE };
        }) as never,
        maskedByExtension: () => true,
      },
    });
    expect(got).toMatchObject({ retry: false });
    expect(got.lines.join(" ")).toMatch(/cannot say what covers/);
    expect(s.pressed).toEqual([]);
    expect(s.asked).toEqual([]);
    expect(sent).toContain("/cover");
  });
});
