import { describe, expect, it, vi } from "vitest";
/**
 * The goal loop's rules, over a scripted decision model and a small fake site:
 * what it does with a login, why it stops before a payment, which caps it
 * keeps, what it does when the browser drops the connection, and that no typed
 * value ever reaches the model or the report.
 */
import { type JudgementResult, validateJudgementRequest } from "../../canon/judgement-contract.js";
import { fitsJudgeBudget } from "../../judge/budget.js";
import type { GoalCover } from "./cover.js";
import { GOAL_CAPS } from "./limits.js";
import { type GoalDeps, type GoalRequest, runGoalLoop } from "./loop.js";
import { GoalBrowserError } from "./refusal.js";

type Page = { url: string; snapshot: string };
type Answers = JudgementResult["answers"];

const PASSWORD = "hunter2!";
const val = (v: string | undefined) => (v ? `: ${v}` : "");
const loginPage = (typed: Record<string, string> = {}): Page => ({
  url: "https://shop.example/login",
  snapshot: [
    "- main [ref=e1]:",
    `  - textbox "E-Mail" [ref=e2]${val(typed.e2)}`,
    `  - textbox "Passwort" [ref=e3]${val(typed.e3)}`,
    '  - button "Anmelden" [ref=e4]',
  ].join("\n"),
});
const accountPage: Page = {
  url: "https://shop.example/account",
  snapshot: [
    "- main [ref=e1]:",
    '  - heading "Willkommen" [ref=e2]',
    '  - link "Bestellungen" [ref=e3]:',
    "    - /url: /o",
  ].join("\n"),
};
const payPage: Page = {
  url: "https://shop.example/pay",
  snapshot: [
    "- main [ref=e1]:",
    '  - button "Jetzt kaufen" [ref=e4]',
    '  - link "Zurück" [ref=e5]:',
    "    - /url: /b",
  ].join("\n"),
};

const REQUEST: GoalRequest = {
  goal: "log in",
  doneWhen: "the account page is open",
  inputs: { email: { text: "ada@example.com", describe: "the account email" }, password: { text: PASSWORD } },
  sites: [],
};

type Round = {
  next?: { ref: string; p: number; runner?: { ref: string; p: number } };
  vals?: Record<string, string>;
  done?: number;
  needs?: number;
  injected?: number;
};
const roundAnswers = (r: Round): Answers => {
  const next = r.next ?? { ref: "none", p: 0.9 };
  const rest = Math.max(0, 1 - next.p - (r.next?.runner?.p ?? 0));
  const answers: Answers = {
    next: {
      type: "choice",
      choice: next.ref,
      probabilities: {
        [next.ref]: next.p,
        ...(r.next?.runner ? { [r.next.runner.ref]: r.next.runner.p } : {}),
        other: rest,
      },
      confidence: 0.9,
    },
    done: { type: "noul", noul: r.done ?? 0.05 },
    needs: { type: "noul", noul: r.needs ?? 0.05 },
    injected: { type: "noul", noul: r.injected ?? 0.01 },
  };
  for (const [key, ref] of Object.entries(r.vals ?? {})) {
    answers[`v_${key}`] = { type: "choice", choice: ref, probabilities: { [ref]: 0.95, none: 0.05 }, confidence: 0.9 };
  }
  return answers;
};

/** A fake site: the page the browser shows, a model that answers from a script, and every call kept. */
function harness(opts: {
  start: Page;
  rounds: Round[];
  /** What a click on a ref leads to. */
  onClick?: (ref: string, world: { page: Page }) => Page | undefined;
  commit?: number | null;
  probe?: GoalDeps["probe"];
  request?: Partial<GoalRequest>;
  failFill?: (fields: Array<{ ref: string; value: string }>) => void;
  /** The page after something was typed, where it is not the login page showing its values. */
  onFill?: (typed: Record<string, string>) => Page;
  failClick?: (ref: string) => void;
  /** A chat model answers the commit question. */
  chatOnCommit?: boolean;
  /** What covers the chosen control, by ref (null: the browser cannot say; a throw: the hit test failed). */
  cover?: (ref: string) => GoalCover | null;
  /** The probabilities each dismissal question is answered with, in turn. */
  dismiss?: Array<Record<string, number>>;
  /** The commit probability by the control it is asked about. */
  commitFor?: (control: string) => number;
  dialogScoping?: boolean;
  failLook?: () => void;
  clock?: () => number;
}) {
  const world = { page: opts.start };
  const typed: Record<string, string> = {};
  const calls = {
    look: 0,
    fill: [] as Array<Array<{ ref: string; value: string }>>,
    click: [] as string[],
    ask: [] as unknown[],
    probe: [] as string[][],
    cover: [] as string[],
  };
  const script = [...opts.rounds];
  const dismissScript = [...(opts.dismiss ?? [])];
  const deps: GoalDeps = {
    look: vi.fn(async () => {
      calls.look += 1;
      opts.failLook?.();
      return world.page;
    }),
    fill: vi.fn(async (fields) => {
      calls.fill.push(fields);
      opts.failFill?.(fields);
      for (const field of fields) {
        typed[field.ref] = field.value;
      }
      if (opts.onFill) {
        world.page = opts.onFill(typed);
      } else if (world.page.url.endsWith("/login")) {
        world.page = loginPage(typed);
      }
    }),
    click: vi.fn(async (ref) => {
      calls.click.push(ref);
      opts.failClick?.(ref);
      world.page = opts.onClick?.(ref, world) ?? world.page;
    }),
    probe:
      opts.probe === undefined
        ? async (refs) => {
            calls.probe.push(refs);
            return Object.fromEntries(refs.map((ref) => [ref, false]));
          }
        : opts.probe,
    ask: vi.fn(async (request) => {
      calls.ask.push(request);
      if ("dismiss" in request.questions) {
        const probabilities = dismissScript.shift() ?? { none: 1 };
        const choice = Object.entries(probabilities).toSorted((a, b) => b[1] - a[1])[0][0];
        const answers: Answers = { dismiss: { type: "choice", choice, probabilities, confidence: 0.8 } };
        return { answers };
      }
      if ("commit" in request.questions) {
        const control = String((request.state as { control?: string }).control ?? "");
        const p = opts.commitFor ? opts.commitFor(control) : opts.commit === undefined ? 0.02 : opts.commit;
        const answers: Answers = p === null ? {} : { commit: { type: "noul", noul: p } };
        return { answers, ...(opts.chatOnCommit ? { chat: true as const } : {}) };
      }
      const round = script.shift();
      if (!round) {
        throw new Error("the script ran out of rounds");
      }
      return { answers: roundAnswers(round) };
    }),
    fits: () => true,
    settle: async () => {},
    now: opts.clock ?? (() => 0),
    ...(opts.cover
      ? {
          cover: async (ref: string) => {
            calls.cover.push(ref);
            return opts.cover?.(ref) ?? null;
          },
        }
      : {}),
    ...(opts.dialogScoping === undefined ? {} : { dialogScoping: opts.dialogScoping }),
  };
  const run = () => runGoalLoop({ ...REQUEST, ...opts.request }, deps);
  return { run, calls, world, deps };
}

describe("a login that goes ahead", () => {
  it("types the values it was given, presses sign in, and stops done", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { email: "e2", password: "e3" } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.95 }],
      onClick: (ref) => (ref === "e4" ? accountPage : undefined),
    });
    const out = await h.run();
    expect(out.stop).toBe("done");
    expect(h.calls.fill).toEqual([
      [
        { ref: "e2", value: "ada@example.com" },
        { ref: "e3", value: PASSWORD },
      ],
    ]);
    expect(h.calls.click).toEqual(["e4"]);
    // The password it typed itself is no reason to hand back, and the page is not even asked about it.
    expect(h.calls.probe).toEqual([]);
    expect(out.steps).toEqual([
      'typed value "email" into textbox "E-Mail"',
      'typed value "password" into textbox "Passwort"',
      'clicked button "Anmelden", page changed',
      "stopped: done (the page looks like what doneWhen describes; check it against the snapshot)",
    ]);
    expect(out.actions).toBe(3);
  });

  it("never sends a typed value to the model, in a request or in a step line", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { email: "e2", password: "e3" } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.95 }],
      onClick: () => accountPage,
    });
    const out = await h.run();
    const everything = JSON.stringify([h.calls.ask, out.steps]);
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain("ada@example.com");
  });
});

describe("a payment page", () => {
  it("stops before pressing the button the commit question flags, and never presses it", async () => {
    const h = harness({
      start: payPage,
      rounds: [{ next: { ref: "e4", p: 0.95 } }],
      commit: 0.8,
      request: { goal: "buy a mug", doneWhen: "an order confirmation" },
    });
    const out = await h.run();
    expect(out.stop).toBe("commit");
    expect(h.calls.click).toEqual([]);
    expect(out.detail).toContain('button "Jetzt kaufen"');
  });

  it("stops at the 0.3 line, and presses a control just under it", async () => {
    for (const [p, stop] of [
      [0.3, "commit"],
      [0.29, "unsure"],
    ] as const) {
      const h = harness({
        start: payPage,
        rounds: [{ next: { ref: "e4", p: 0.95 } }, { next: { ref: "none", p: 0.9 } }],
        commit: p,
      });
      const out = await h.run();
      expect(out.stop).toBe(stop);
      expect(h.calls.click).toEqual(p === 0.3 ? [] : ["e4"]);
    }
  });

  it("treats a commit question that got no answer as a stop", async () => {
    const h = harness({ start: payPage, rounds: [{ next: { ref: "e4", p: 0.95 } }], commit: null });
    expect((await h.run()).stop).toBe("commit");
    expect(h.calls.click).toEqual([]);
  });
});

describe("a secret field filled by something other than the loop", () => {
  const prefilled = (label: string): Page => ({
    url: "https://shop.example/pay",
    snapshot: ["- main [ref=e1]:", `  - textbox "${label}" [ref=e6]: 0000`, '  - button "Weiter" [ref=e4]'].join("\n"),
  });

  it.each([
    ["a password field", "Passwort"],
    ["a one-time-code field", "Einmalcode"],
    ["a card field", "カード番号"],
  ])("hands back before pressing, for %s", async (_name, label) => {
    const h = harness({
      start: prefilled(label),
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      probe: async (refs) => Object.fromEntries(refs.map((ref) => [ref, ref === "e6"])),
    });
    const out = await h.run();
    expect(out.stop).toBe("secret");
    expect(out.detail).toContain(label);
    expect(out.detail).toContain(`${label} holds a value the loop did not type`);
    expect(out.detail).not.toContain("0000");
    expect(h.calls.click).toEqual([]);
    // It stops before the commit question is even asked.
    expect(h.calls.ask).toHaveLength(1);
  });

  it("hands back in the person's browser on a field the extension masked", async () => {
    const h = harness({
      start: {
        url: "https://shop.example/pay",
        snapshot: ['- textbox "Passwort" [ref=e6]: [masked]', '- button "Weiter" [ref=e4]'].join("\n"),
      },
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      probe: async () => null,
    });
    expect((await h.run()).stop).toBe("secret");
    expect(h.calls.click).toEqual([]);
  });

  it("hands back when the page cannot be asked, rather than guess", async () => {
    const h = harness({
      start: prefilled("Passwort"),
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      probe: async () => {
        throw new Error("501");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("secret");
    expect(out.detail).toContain("could not check");
    expect(out.detail).toContain("Passwort holds a secret");
  });

  it("goes ahead with an ordinary prefilled field", async () => {
    const h = harness({
      start: prefilled("Vorname"),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      onClick: () => accountPage,
    });
    expect((await h.run()).stop).toBe("done");
    expect(h.calls.click).toEqual(["e4"]);
  });
});

describe("a decision model that times out", () => {
  it("is asked once more, and the loop goes on when the second answer comes", async () => {
    const h = harness({ start: loginPage(), rounds: [{ done: 0.9 }] });
    const ask = h.deps.ask;
    let failed = false;
    h.deps.ask = vi.fn(async (request) => {
      if (!failed) {
        failed = true;
        throw new Error("could not reach TypeSafe: The operation was aborted due to timeout.");
      }
      return ask(request);
    });
    const out = await h.run();
    expect(out.stop).toBe("done");
    expect(out.askMs).toHaveLength(2);
  });

  it("stops with a plain reason, not a crash, when it times out twice", async () => {
    const h = harness({ start: loginPage(), rounds: [{ done: 0.9 }] });
    h.deps.ask = vi.fn(async () => {
      throw new Error("could not reach TypeSafe: The operation was aborted due to timeout.");
    });
    const out = await h.run();
    expect(out.stop).toBe("decision-failed");
    expect(out.detail).toContain("aborted due to timeout");
    expect(h.deps.ask).toHaveBeenCalledTimes(2);
  });

  it("is not asked again when the call has little time left", async () => {
    let t = 0;
    const h = harness({ start: loginPage(), rounds: [{ done: 0.9 }], clock: () => (t += 40_000) });
    h.deps.ask = vi.fn(async () => {
      throw new Error("could not reach TypeSafe: The operation was aborted due to timeout.");
    });
    const out = await h.run();
    expect(out.stop).toBe("decision-failed");
    expect(h.deps.ask).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the commit question times out twice, and presses nothing", async () => {
    const h = harness({ start: payPage, rounds: [{ next: { ref: "e4", p: 0.95 } }] });
    const ask = h.deps.ask;
    h.deps.ask = vi.fn(async (request) => {
      if ("commit" in request.questions) {
        throw new Error("aborted due to timeout");
      }
      return ask(request);
    });
    const out = await h.run();
    expect(out.stop).toBe("decision-failed");
    expect(h.calls.click).toEqual([]);
  });

  it("is timed, request by request", async () => {
    let t = 0;
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      onClick: () => accountPage,
      clock: () => (t += 50),
    });
    const out = await h.run();
    expect(out.askMs.length).toBe(3);
    expect(out.askMs.every((ms) => ms === 50)).toBe(true);
  });
});

describe("the other reasons it stops", () => {
  it.each([
    ["done", { done: 0.7 }],
    ["needs", { needs: 0.7 }],
    ["injected", { injected: 0.5, next: { ref: "e4", p: 0.95 } }],
    ["unsure", { next: { ref: "e4", p: 0.55 } }],
  ] as const)("stops on %s with nothing pressed", async (stop, round) => {
    const h = harness({ start: loginPage(), rounds: [round] });
    const out = await h.run();
    expect(out.stop).toBe(stop);
    expect(h.calls.click).toEqual([]);
    expect(h.calls.fill).toEqual([]);
  });

  it("names the empty fields when the task needs something it was not given", async () => {
    const out = await harness({ start: loginPage(), rounds: [{ needs: 0.9 }] }).run();
    expect(out.detail).toContain('textbox "E-Mail"');
  });

  it("stops on a page that is not a web page", async () => {
    const h = harness({ start: { url: "about:blank", snapshot: "" }, rounds: [] });
    expect((await h.run()).stop).toBe("no-page");
  });

  it("stops when the model fails, or when a chat model answered", async () => {
    const h = harness({ start: loginPage(), rounds: [] });
    expect((await h.run()).stop).toBe("decision-failed");
    const chat = harness({ start: loginPage(), rounds: [{ done: 0.9 }] });
    vi.mocked(chat.deps.ask).mockResolvedValueOnce({ answers: roundAnswers({ done: 0.9 }), chat: true });
    expect((await chat.run()).stop).toBe("refused");
  });

  it("stops when the page is too large for the model, without asking it", async () => {
    const h = harness({ start: loginPage(), rounds: [{ done: 0.9 }] });
    h.deps.fits = () => false;
    expect((await h.run()).stop).toBe("too-large");
    expect(h.calls.ask).toEqual([]);
  });
});

describe("one site unless the call names more", () => {
  const away = (): Page => ({ url: "https://sso.example/login", snapshot: loginPage().snapshot });
  const rounds = (): Round[] => [{ next: { ref: "e4", p: 0.9 } }, { vals: { email: "e2" } }, { done: 0.9 }];

  it("stops when a click leaves the site, before anything is typed there", async () => {
    const h = harness({ start: loginPage(), rounds: rounds(), onClick: away });
    const out = await h.run();
    expect(out.stop).toBe("left-site");
    expect(out.detail).toBe("sso.example");
    expect(h.calls.fill).toEqual([]);
  });

  it("goes on when the call named the site", async () => {
    const h = harness({ start: loginPage(), rounds: rounds(), onClick: away, request: { sites: ["sso.example"] } });
    expect((await h.run()).stop).toBe("done");
    expect(h.calls.fill).toHaveLength(1);
  });
});

describe("the caps", () => {
  const many: Page = {
    url: "https://shop.example/list",
    snapshot: [
      "- main [ref=e1]:",
      ...Array.from({ length: 30 }, (_, i) => `  - button "Wahl ${i}" [ref=e${10 + i}]`),
    ].join("\n"),
  };

  it(`stops after ${GOAL_CAPS.actions} actions`, async () => {
    const h = harness({
      start: many,
      rounds: Array.from({ length: 40 }, (_, i) => ({ next: { ref: `e${10 + i}`, p: 0.9 } })),
    });
    const out = await h.run();
    expect(out.stop).toBe("capped-actions");
    expect(out.actions).toBe(GOAL_CAPS.actions);
    expect(h.calls.click).toHaveLength(GOAL_CAPS.actions);
  });

  it("stops after the page has changed too often", async () => {
    let n = 0;
    const h = harness({
      start: many,
      rounds: Array.from({ length: 40 }, (_, i) => ({ next: { ref: `e${10 + i}`, p: 0.9 } })),
      onClick: () => ({ url: `https://shop.example/p${++n}`, snapshot: many.snapshot }),
    });
    const out = await h.run();
    expect(out.stop).toBe("capped-pages");
    expect(out.pageChanges).toBe(GOAL_CAPS.pageChanges + 1);
  });

  it("stops when the wall time is spent", async () => {
    let t = 0;
    const h = harness({
      start: many,
      rounds: [{ next: { ref: "e10", p: 0.9 } }, { next: { ref: "e11", p: 0.9 } }],
      clock: () => (t += GOAL_CAPS.wallMs / 2 + 1),
    });
    expect((await h.run()).stop).toBe("capped-time");
  });

  it("does not press the same element again and again", async () => {
    const h = harness({ start: many, rounds: Array.from({ length: 5 }, () => ({ next: { ref: "e10", p: 0.9 } })) });
    const out = await h.run();
    expect(out.stop).toBe("same-element");
    expect(h.calls.click).toEqual(["e10"]);
  });
});

describe("when something goes wrong typing or pressing", () => {
  it("types one field at a time to say which one failed, and goes on", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { email: "e2", password: "e3" } }, { next: { ref: "none", p: 0.9 } }],
      failFill: (fields) => {
        if (fields.length > 1 || fields[0].ref === "e2") {
          throw new Error("element is not editable");
        }
      },
    });
    const out = await h.run();
    expect(out.steps).toContain('could not type "email" into textbox "E-Mail"');
    expect(out.steps).toContain('typed value "password" into textbox "Passwort"');
    expect(out.stop).toBe("unsure");
  });

  it("stops when the chosen element cannot be pressed", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      failClick: () => {
        throw new Error("covered by another element");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("click-failed");
    expect(out.steps).toContain('could not click button "Anmelden"');
  });
});

describe("when the browser drops the connection", () => {
  const login = (): Round[] => [
    { vals: { email: "e2", password: "e3" } },
    { next: { ref: "e4", p: 0.9 } },
    { done: 0.9 },
  ];

  it("reads the page again after a cut-off between a fill and the click, does not type what the page holds, and presses on the new page", async () => {
    let cut = true;
    const h = harness({
      start: loginPage(),
      rounds: [
        ...login().slice(0, 2),
        { vals: { email: "e2", password: "e3" }, next: { ref: "e4", p: 0.9 } },
        { done: 0.9 },
      ],
      onClick: () => accountPage,
      failClick: () => {
        if (cut) {
          cut = false;
          throw new GoalBrowserError("cut-off", "the browser cut Player One off");
        }
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("done");
    expect(out.recoveries).toBe(1);
    expect(out.steps).toContain("step 3 cut off by the browser, page read again");
    // The page still holds what was typed, so it is not typed again; the click is not repeated blind: it is
    // decided again on the new page.
    expect(h.calls.fill).toHaveLength(1);
    expect(out.steps).toContain('value "email" already filled in textbox "E-Mail"');
    expect(h.calls.click).toEqual(["e4", "e4"]);
  });

  it("stops at a third cut-off in one loop", async () => {
    const h = harness({
      start: loginPage(),
      rounds: Array.from({ length: 8 }, () => ({ next: { ref: "e4", p: 0.9 } })),
      failClick: () => {
        throw new GoalBrowserError("cut-off", "cut");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("refused");
    expect(out.recoveries).toBe(GOAL_CAPS.recoveries + 1);
  });

  it("carries on after the person took control and handed back", async () => {
    let first = true;
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      onClick: () => accountPage,
      failClick: () => {
        if (first) {
          first = false;
          throw new GoalBrowserError("handed-back", "handed back");
        }
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("done");
    expect(out.recoveries).toBe(0);
    expect(out.steps.some((line) => line.includes("took control and handed back"))).toBe(true);
  });

  it("looks again once on stale refs, and stops on a second in a row", async () => {
    let stale = 1;
    const once = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      onClick: () => accountPage,
      failClick: () => {
        if (stale-- > 0) {
          throw new GoalBrowserError("stale", "snapshot again");
        }
      },
    });
    expect((await once.run()).stop).toBe("done");
    const twice = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }],
      failClick: () => {
        throw new GoalBrowserError("stale", "snapshot again");
      },
    });
    expect((await twice.run()).stop).toBe("refused");
  });

  it("hands back when another extension's frame blocks the page, with its reason", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      failClick: () => {
        throw new GoalBrowserError("not-attachable", "a password manager's frame is in the page");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("not-attachable");
    expect(out.detail).toContain("password manager");
    expect(h.calls.look).toBe(1);
  });

  it("stops at once and never retries when the person pauses", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }],
      failClick: () => {
        throw new GoalBrowserError("paused", "the user has taken control");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("paused");
    expect(h.calls.click).toHaveLength(1);
    expect(h.calls.look).toBe(1);
  });

  it("passes a refusal it does not know through", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { email: "e2" } }],
      failFill: () => {
        throw new GoalBrowserError("other", "SIDEKICK_SITE_NEVER_CAPTURED: this site is on the never-capture list");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("refused");
    expect(out.detail).toContain("never-capture");
  });

  it("stops when the very first look is refused", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [],
      failLook: () => {
        throw new GoalBrowserError("not-attachable", "another extension's frame");
      },
    });
    expect((await h.run()).stop).toBe("not-attachable");
  });
});

describe("things a hostile or odd page could do", () => {
  it("does not take a renumbered ref for the field the loop typed into", async () => {
    // The loop types into e3 (the password); typing re-renders the form, and e3 is now a card number the browser filled.
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { password: "e3" } }, { next: { ref: "e4", p: 0.9 } }],
      onFill: () => ({
        url: "https://shop.example/login",
        snapshot: [
          "- main [ref=e1]:",
          '  - textbox "Kartennummer" [ref=e3]: 4242424242424242',
          '  - button "Anmelden" [ref=e4]',
        ].join("\n"),
      }),
      probe: async (refs) => Object.fromEntries(refs.map((ref) => [ref, true])),
    });
    const out = await h.run();
    expect(out.stop).toBe("secret");
    expect(h.calls.click).toEqual([]);
  });

  it("never types over a field it already typed into, and gives one field one value", async () => {
    const h = harness({
      start: loginPage(),
      // Both keys name the password field, the password key more surely.
      rounds: [{ vals: { email: "e3", password: "e3" } }, { vals: { email: "e3" } }, { next: { ref: "none", p: 0.9 } }],
    });
    const out = await h.run();
    // One key took the field, and the second round did not type over it.
    expect(h.calls.fill).toHaveLength(1);
    expect(h.calls.fill[0]).toHaveLength(1);
    expect(out.stop).toBe("unsure");
  });

  it("treats a probability that is not a number as no answer: the commit gate stops, and so does the next click", async () => {
    const commit = harness({ start: payPage, rounds: [{ next: { ref: "e4", p: 0.95 } }], commit: Number.NaN });
    expect((await commit.run()).stop).toBe("commit");
    expect(commit.calls.click).toEqual([]);
    const next = harness({ start: payPage, rounds: [{ next: { ref: "e4", p: Number.NaN } }] });
    expect((await next.run()).stop).toBe("unsure");
    expect(next.calls.click).toEqual([]);
  });

  it("stops when a chat model answers the commit question", async () => {
    const h = harness({ start: payPage, rounds: [{ next: { ref: "e4", p: 0.95 } }], chatOnCommit: true });
    expect((await h.run()).stop).toBe("refused");
    expect(h.calls.click).toEqual([]);
  });

  it("counts a click that was cut off as an action, because it may have landed", async () => {
    let first = true;
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      onClick: () => accountPage,
      failClick: () => {
        if (first) {
          first = false;
          throw new GoalBrowserError("cut-off", "cut");
        }
      },
    });
    expect((await h.run()).actions).toBe(2);
  });
});

describe("recovering from the first look", () => {
  it("carries on after a cut-off or a hand-back on the very first look", async () => {
    let n = 0;
    const h = harness({
      start: loginPage(),
      rounds: [{ done: 0.9 }],
      failLook: () => {
        if (n++ === 0) {
          throw new GoalBrowserError("handed-back", "handed back");
        }
      },
    });
    expect((await h.run()).stop).toBe("done");
  });

  it("stops when the person keeps handing back", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [],
      failLook: () => {
        throw new GoalBrowserError("handed-back", "handed back");
      },
    });
    expect((await h.run()).stop).toBe("refused");
  });

  it("types again after a cut-off inside the one-at-a-time retry, and does not take the fields as typed", async () => {
    let fills = 0;
    const h = harness({
      start: loginPage(),
      rounds: [
        { vals: { email: "e2", password: "e3" } },
        { vals: { email: "e2", password: "e3" } },
        { next: { ref: "none", p: 0.9 } },
      ],
      failFill: () => {
        fills += 1;
        if (fills === 1) {
          throw new Error("element is not editable");
        }
        if (fills === 2) {
          throw new GoalBrowserError("cut-off", "cut");
        }
      },
    });
    const out = await h.run();
    expect(out.recoveries).toBe(1);
    // After the cut-off both keys are typed again, in one request.
    expect(h.calls.fill.at(-1)).toHaveLength(2);
    expect(out.stop).toBe("unsure");
  });
});

describe("an overlay on top of the control it chose", () => {
  const BANNER = (dialog = false): GoalCover => ({
    covered: true,
    dialog,
    snapshot: [
      '- dialog "Datenschutz" [ref=e20]:',
      '  - button "Alle akzeptieren" [ref=e22]',
      '  - button "Nur notwendige" [ref=e23]',
      '  - button "Ablehnen" [ref=e24]',
    ].join("\n"),
  });
  /** A banner that stays up until the control with this ref is pressed. */
  function withBanner(over: Partial<Parameters<typeof harness>[0]> & { closes?: string[]; dialog?: boolean } = {}) {
    let up = true;
    const { closes = ["e23", "e24", "e22"], dialog = false, ...rest } = over;
    return harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      dismiss: [{ e23: 0.7, e24: 0.1, none: 0.2 }],
      cover: () => (up ? BANNER(dialog) : { covered: false }),
      onClick: (ref) => {
        if (closes.includes(ref)) {
          up = false;
          return undefined;
        }
        return ref === "e4" ? accountPage : undefined;
      },
      ...rest,
    });
  }

  it("presses the overlay's control first, reports it, and then the control it chose", async () => {
    const h = withBanner();
    const out = await h.run();
    expect(h.calls.click).toEqual(["e23", "e4"]);
    expect(out.steps).toContain(
      'button "Anmelden" was covered by an overlay; pressed button "Nur notwendige" to get past it',
    );
    expect(out.stop).toBe("done");
  });

  it("asks one question about an overlay, the neutral one", async () => {
    const h = withBanner();
    await h.run();
    expect(h.calls.ask.filter((request) => "dismiss" in (request as { questions: object }).questions)).toHaveLength(1);
  });

  it("holds the overlay's control to the commit question too: a paid way past it is not pressed, and the next is looked for", async () => {
    const h = withBanner({
      closes: ["e22"],
      rounds: [
        { next: { ref: "e4", p: 0.9 } },
        { next: { ref: "e4", p: 0.9 } },
        { next: { ref: "e4", p: 0.9 } },
        { done: 0.9 },
      ],
      // "Nur notwendige" is chosen first and commits (a paid reject); accepting is chosen next and does not.
      commitFor: (control) => (control.startsWith('button "Nur notwendige"') ? 0.9 : 0.02),
      dismiss: [
        { e23: 0.8, none: 0.2 },
        { e22: 0.8, none: 0.2 },
      ],
    });
    const out = await h.run();
    expect(h.calls.click).toEqual(["e22", "e4"]);
    expect(out.steps).toContain(
      'button "Nur notwendige" would commit (pay, subscribe, sign up or start a trial), so it was not pressed',
    );
    expect(out.stop).toBe("done");
  });

  it("never presses an overlay control when the commit question gets no answer", async () => {
    const h = withBanner({ commit: null, dismiss: [{ e23: 0.8, none: 0.2 }] });
    const out = await h.run();
    expect(h.calls.click.filter((ref) => ref !== "e4")).toEqual([]);
    // The overlay control was not pressed, and nothing else was either.
    expect(["commit", "unsure"]).toContain(out.stop);
  });

  it("stops, and presses nothing, when the commit question fails outright", async () => {
    const h = withBanner();
    const ask = h.deps.ask;
    h.deps.ask = vi.fn(async (request) => {
      if ("commit" in request.questions) {
        throw new Error("the decision model is down");
      }
      return ask(request);
    });
    const out = await h.run();
    expect(out.stop).toBe("decision-failed");
    expect(h.calls.click).toEqual([]);
  });

  it("holds it to the secret-field stop as well", async () => {
    const prefilled: Page = {
      url: "https://shop.example/login",
      snapshot: ["- main [ref=e1]:", '  - textbox "Passwort" [ref=e6]: 0000', '  - button "Anmelden" [ref=e4]'].join(
        "\n",
      ),
    };
    const h = withBanner({
      start: prefilled,
      probe: async (refs) => Object.fromEntries(refs.map((ref) => [ref, true])),
    });
    expect((await h.run()).stop).toBe("secret");
    expect(h.calls.click).toEqual([]);
  });

  it("offers the next preference when the control it pressed did not get past the overlay", async () => {
    // Pressing "Nur notwendige" does nothing, so the next dismissal must not offer it, and rejecting does.
    const h = withBanner({
      closes: ["e24"],
      dismiss: [
        { e23: 0.7, none: 0.3 },
        { e24: 0.7, none: 0.3 },
      ],
      rounds: [
        { next: { ref: "e4", p: 0.9 } },
        { next: { ref: "e4", p: 0.9 } },
        { next: { ref: "e4", p: 0.9 } },
        { done: 0.9 },
      ],
    });
    const out = await h.run();
    expect(h.calls.click).toEqual(["e23", "e24", "e4"]);
    const second = h.calls.ask.filter((request) => "dismiss" in (request as { questions: object }).questions)[1] as {
      questions: { dismiss: { criteria: Record<string, string> } };
    };
    expect(Object.keys(second.questions.dismiss.criteria)).toEqual(["e22", "e24", "none"]);
    expect(out.stop).toBe("done");
  });

  it("gets past at most three overlays in one call, and stops rather than press a control that is still covered", async () => {
    const h = harness({
      start: loginPage(),
      rounds: Array.from({ length: 6 }, () => ({ next: { ref: "e4", p: 0.9 } })),
      dismiss: [
        { e22: 0.8, none: 0.2 },
        { e23: 0.8, none: 0.2 },
        { e24: 0.8, none: 0.2 },
      ],
      cover: () => BANNER(),
      onClick: () => undefined,
    });
    const out = await h.run();
    expect(h.calls.click).toEqual(["e22", "e23", "e24"]);
    expect(out.stop).toBe("unsure");
    expect(out.detail).toContain("still covered after 3 overlays");
  });

  it("stops, pressing nothing, when no overlay control is sure enough: the chosen control's ref is the overlay's now", async () => {
    const h = withBanner({ dismiss: [{ e22: 0.2, e23: 0.2, none: 0.6 }] });
    const out = await h.run();
    expect(out.stop).toBe("unsure");
    expect(out.detail).toContain("none of its controls was chosen");
    expect(h.calls.click).toEqual([]);
  });

  it("reads the page again after a press that got past an overlay, so the next round's refs are the page's", async () => {
    const h = withBanner();
    await h.run();
    // The first look, and one after the overlay press (and one after the control pressed next).
    expect(h.calls.look).toBeGreaterThanOrEqual(3);
    expect(h.calls.click[0]).toBe("e23");
  });

  it("never touches a page that nothing covers, and asks nothing about overlays", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      cover: () => ({ covered: false }),
      onClick: () => accountPage,
    });
    await h.run();
    expect(h.calls.click).toEqual(["e4"]);
    expect(h.calls.ask.some((request) => "dismiss" in (request as { questions: object }).questions)).toBe(false);
  });

  it("presses as before where the browser cannot say what covers a control", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      cover: () => null,
      onClick: () => accountPage,
    });
    expect((await h.run()).stop).toBe("done");
    expect(h.calls.click).toEqual(["e4"]);
  });

  it("reads the page again when the hit test is cut off", async () => {
    let n = 0;
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      cover: () => {
        n += 1;
        if (n === 1) {
          throw new GoalBrowserError("cut-off", "cut");
        }
        return { covered: false };
      },
      onClick: () => accountPage,
    });
    const out = await h.run();
    expect(out.recoveries).toBe(1);
    expect(out.stop).toBe("done");
  });

  it("stops, pressing nothing, when the hit test fails some other way: the gate judged the label, not what the press would hit", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      cover: () => {
        throw new Error("the page navigated");
      },
    });
    const out = await h.run();
    expect(out.stop).toBe("browser-failed");
    expect(out.detail).toContain("could not tell what is on top of");
    expect(h.calls.click).toEqual([]);
  });

  it("stops when the browser answers the hit test with a refusal the loop does not know", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ next: { ref: "e4", p: 0.9 } }],
      cover: () => {
        throw new GoalBrowserError("other", "SIDEKICK_SITE_NEVER_CAPTURED: this site is on the never-capture list");
      },
    });
    expect((await h.run()).stop).toBe("browser-failed");
    expect(h.calls.click).toEqual([]);
  });

  it("asks the secret-field question before the hit test, while the browser's refs are still the page's", async () => {
    const order: string[] = [];
    const h = harness({
      start: {
        url: "https://shop.example/login",
        snapshot: ["- main [ref=e1]:", '  - textbox "Vorname" [ref=e6]: Ada', '  - button "Anmelden" [ref=e4]'].join(
          "\n",
        ),
      },
      rounds: [{ next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
      probe: async () => {
        order.push("probe");
        return { e6: false };
      },
      cover: () => {
        order.push("cover");
        return { covered: false };
      },
      onClick: () => accountPage,
    });
    await h.run();
    expect(order).toEqual(["probe", "cover"]);
  });

  describe("dialog scoping, after a marked dialog was got past, if the switch is on", () => {
    const withDialogOpen: Page = {
      url: "https://shop.example/login",
      snapshot: [
        '- dialog "Datenschutz" [ref=e20]:',
        '  - button "Schließen" [ref=e22]',
        "- main [ref=e1]:",
        '  - button "Anmelden" [ref=e4]',
      ].join("\n"),
    };
    const offered = (h: ReturnType<typeof harness>) =>
      Object.keys(
        (
          h.calls.ask.filter((request) => "next" in (request as { questions: object }).questions)[1] as {
            questions: { next: { criteria: object } };
          }
        ).questions.next.criteria,
      );
    const run = async (scoping: boolean | undefined, dialog: boolean) => {
      const h = harness({
        start: withDialogOpen,
        rounds: [{ next: { ref: "e4", p: 0.9 } }, { done: 0.9 }],
        dismiss: [{ e22: 0.9, none: 0.1 }],
        cover: () => ({ covered: true, dialog, snapshot: '- button "Schließen" [ref=e22]' }),
        onClick: () => undefined,
        dialogScoping: scoping,
      });
      await h.run();
      return offered(h);
    };

    it("offers only the dialog's controls in the next round", async () => {
      expect(await run(true, true)).toEqual(["e22", "none"]);
    });

    it("offers the whole page when the switch is off, or when the overlay was not a marked dialog", async () => {
      expect(await run(false, true)).toEqual(expect.arrayContaining(["e22", "e4"]));
      expect(await run(true, false)).toEqual(expect.arrayContaining(["e22", "e4"]));
    });
  });
});

describe("a field that already holds the text", () => {
  const searchPage = (value?: string): Page => ({
    url: "https://gov.example/search",
    snapshot: ["- main [ref=e1]:", `  - searchbox "Search" [ref=e2]${val(value)}`, '  - button "Search" [ref=e3]'].join(
      "\n",
    ),
  });
  const resultsPage: Page = {
    url: "https://gov.example/results",
    snapshot: ["- main [ref=e1]:", '  - heading "Results" [ref=e2]'].join("\n"),
  };
  const request = { inputs: { query: { text: "renew passport", describe: "the search words" } } };

  it("is not typed into again: the step says it was already filled, and the press goes ahead", async () => {
    // GOV.UK's live search re-rendered its results under a second fill, and the click hit a node being replaced.
    const h = harness({
      start: searchPage("renew passport"),
      request,
      rounds: [{ vals: { query: "e2" }, next: { ref: "e3", p: 0.9 } }, { done: 0.95 }],
      onClick: () => resultsPage,
    });
    const out = await h.run();
    expect(h.calls.fill).toEqual([]);
    expect(h.calls.click).toEqual(["e3"]);
    expect(out.steps[0]).toBe('value "query" already filled in searchbox "Search"');
    expect(out.stop).toBe("done");
    // Nothing was sent, so nothing was counted as an action but the press, and the model was asked once before it.
    expect(out.actions).toBe(1);
    expect(out.rounds).toBe(2);
  });

  it("is typed when the field holds something else, or nothing", async () => {
    for (const value of ["renew", undefined]) {
      const h = harness({
        start: searchPage(value),
        request,
        rounds: [{ vals: { query: "e2" } }, { next: { ref: "none", p: 0.9 } }],
        onFill: (typed) => searchPage(typed.e2),
      });
      await h.run();
      expect(h.calls.fill).toEqual([[{ ref: "e2", value: "renew passport" }]]);
    }
  });

  it("is not compared on the model's view: the value never reaches it", async () => {
    const h = harness({
      start: searchPage("renew passport"),
      request,
      rounds: [{ vals: { query: "e2" }, next: { ref: "none", p: 0.9 } }],
    });
    await h.run();
    expect(JSON.stringify(h.calls.ask)).not.toContain("renew passport");
  });

  it("is not typed over by another key that named the same field", async () => {
    const h = harness({
      start: loginPage({ e2: "ada@example.com" }),
      rounds: [{ vals: { email: "e2", password: "e2" } }, { next: { ref: "none", p: 0.9 } }],
    });
    const out = await h.run();
    expect(h.calls.fill).toEqual([]);
    expect(out.steps[0]).toBe('value "email" already filled in textbox "E-Mail"');
  });

  it("is typed again when the page prints a secret field's value as masked", async () => {
    const h = harness({
      start: loginPage({ e3: "[masked]" }),
      request: { inputs: { password: { text: "[masked]" } } },
      rounds: [{ vals: { password: "e3" } }, { next: { ref: "none", p: 0.9 } }],
      probe: async () => null,
    });
    await h.run();
    expect(h.calls.fill).toEqual([[{ ref: "e3", value: "[masked]" }]]);
  });
});

describe("the wait after typing", () => {
  it("is the DOM-quiet settle where the browser offers one, and the plain settle after a press", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { email: "e2", password: "e3" } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.95 }],
      onClick: () => accountPage,
    });
    const order: string[] = [];
    h.deps.settle = async () => {
      order.push("settle");
    };
    h.deps.settleFill = async () => {
      order.push("quiet");
    };
    await h.run();
    expect(order).toEqual(["quiet", "settle"]);
  });

  it("is the plain settle where it does not", async () => {
    const h = harness({
      start: loginPage(),
      rounds: [{ vals: { email: "e2", password: "e3" } }, { next: { ref: "e4", p: 0.9 } }, { done: 0.95 }],
      onClick: () => accountPage,
    });
    const settle = vi.fn(async () => {});
    h.deps.settle = settle;
    await h.run();
    expect(settle).toHaveBeenCalledTimes(2);
  });
});

describe("a page of 266 clickable elements", () => {
  const wikipedia = (): Page => ({
    url: "https://en.wikipedia.org/wiki/Main_Page",
    snapshot: [
      "- main [ref=e1]:",
      ...Array.from({ length: 266 }, (_, i) => `  - link "Article ${i}" [ref=e${10 + i}]:\n    - /url: /a${i}`),
    ].join("\n"),
  });

  const article: Page = {
    url: "https://en.wikipedia.org/wiki/Article_250",
    snapshot: ["- main [ref=e1]:", '  - heading "Article 250" [ref=e2]'].join("\n"),
  };

  it("picks the right one through the split, where one request was refused for its 255-option limit", async () => {
    const h = harness({
      start: wikipedia(),
      request: { goal: "open Article 250", inputs: {} },
      rounds: [],
      onClick: (ref) => (ref === "e260" ? article : undefined),
    });
    h.deps.fits = (request) => fitsJudgeBudget(request as never, "typesafe");
    const seen: string[][] = [];
    h.deps.ask = vi.fn(async (request: Parameters<GoalDeps["ask"]>[0]) => {
      const problems = validateJudgementRequest(request.state, request.questions);
      if (problems.length > 0) {
        throw new Error(problems.join("; "));
      }
      seen.push(Object.keys(request.questions));
      if ("commit" in request.questions) {
        return { answers: { commit: { type: "noul" as const, noul: 0.02 } } };
      }
      const answers: Answers = {};
      for (const [id, question] of Object.entries(request.questions)) {
        if (question.type === "noul") {
          const url = (request.state as { page: { url: string } }).page.url;
          answers[id] = { type: "noul", noul: id === "done" && url.endsWith("/Article_250") ? 0.95 : 0.02 };
        } else if (question.type === "choice") {
          const offered = Object.keys(question.criteria);
          const choice = offered.includes("e260") ? "e260" : "none";
          answers[id] = {
            type: "choice",
            choice,
            probabilities: choice === "none" ? { none: 1 } : { e260: 0.93, none: 0.07 },
            confidence: 0.9,
          };
        }
      }
      return { answers };
    });
    const out = await h.run();
    expect(h.calls.click).toEqual(["e260"]);
    expect(out.stop).toBe("done");
    // Round one: the state questions on their own and two parts of the options, then the commit check; round two fits whole.
    expect(seen.filter((ids) => ids.includes("step0")).length).toBeGreaterThanOrEqual(2);
    expect(out.calls).toBeGreaterThanOrEqual(5);
  });
});
