/**
 * `input_steps` reads the whole list before anything is sent: a malformed step, a step with nothing named, and a
 * token that a find before it would make stale are refused with nothing delivered.
 */
import { describe, expect, it } from "vitest";
import { INPUT_STEPS_MAX, readInputSteps } from "./nodes-input.read.js";

const read =
  (steps: unknown, extra: Record<string, unknown> = {}) =>
  () =>
    readInputSteps({ action: "input_steps", window: "100", steps, ...extra });

describe("input_steps validation", () => {
  it("takes 1 to 16 steps, Frank's cap of actions a call", () => {
    expect(INPUT_STEPS_MAX).toBe(16);
    expect(read([])).toThrow("input_steps: steps takes 1 to 16 steps");
    expect(read(Array.from({ length: 17 }, () => ({ kind: "key", keys: "tab" })))).toThrow("1 to 16 steps");
    expect(read(undefined)).toThrow("1 to 16 steps");
    expect(read(Array.from({ length: 16 }, () => ({ kind: "key", keys: "tab" })))()).toHaveLength(16);
  });

  it("names the step and what is wrong with it", () => {
    expect(read([{ kind: "key", keys: "tab" }, { kind: "press" }])).toThrow(
      "input_steps steps[1]: kind is click, type, key, scroll or drag",
    );
    expect(read(["click Save"])).toThrow("input_steps steps[0]: give an object with kind, and find or element");
    expect(read([{ kind: "type", element: "s1:2" }])).toThrow("input_steps steps[0]: input_type needs text");
    expect(read([{ kind: "key" }])).toThrow("input_steps steps[0]: input_key needs keys");
    expect(read([{ kind: "scroll", dx: 1, dy: 2 }])).toThrow("input_steps steps[0]: input_scroll takes dx or dy");
  });

  it("holds an Enter key, or typed text with a line break, to the last step like a committing click", () => {
    const text = "input_steps steps[0]:";
    for (const keys of [
      "enter",
      "Return",
      "ctrl+enter",
      "cmd+Enter",
      "ctrl + enter",
      "ctrl-enter",
      "numpad enter",
      "NumpadEnter",
      "numpad_enter",
      "kp_enter",
      "KP_Return",
    ]) {
      expect(
        read([
          { kind: "key", keys },
          { kind: "key", keys: "tab" },
        ]),
      ).toThrow(`${text} this Enter key can submit the window, so it may only be the last step`);
      expect(
        read([
          { kind: "key", keys: "tab" },
          { kind: "key", keys },
        ])(),
      ).toHaveLength(2);
      expect(read([{ kind: "key", keys }])()).toHaveLength(1);
    }
    expect(
      read([
        { kind: "type", element: "s1:2", text: "Ada\n" },
        { kind: "key", keys: "tab" },
      ]),
    ).toThrow(`${text} typing a line break can submit the window, so it may only be the last step`);
    expect(read([{ kind: "type", element: "s1:2", text: "Ada\r\nLovelace" }])()).toHaveLength(1);
    // Other keys and ordinary text before the last step are not held back.
    const quiet = read([
      { kind: "key", keys: "ctrl+s" },
      { kind: "key", keys: "tab" },
      { kind: "type", element: "s1:2", text: "Ada Lovelace" },
      { kind: "key", keys: "enter" },
    ])();
    expect(quiet).toHaveLength(4);
  });

  it("holds a replace whose text has a line break to the last step too", () => {
    expect(
      read([
        { kind: "type", element: "s1:2", text: "Ada\n", replace: true },
        { kind: "key", keys: "tab" },
      ]),
    ).toThrow("input_steps steps[0]: typing a line break can submit the window, so it may only be the last step");
    expect(read([{ kind: "type", element: "s1:2", text: "Ada\n", replace: true }])()).toHaveLength(1);
  });

  it("takes replace on a type step only, with its element named and no foreground of its own", () => {
    // Token steps first: a find reads the window again, which makes the tokens after it stale.
    const [byToken, clearing, byFind] = readInputSteps({
      foreground: true,
      steps: [
        { kind: "type", element: "s1:2", text: "150", replace: true },
        { kind: "type", element: "s1:3", text: "", replace: true },
        { kind: "type", find: "the zoom field", text: "150", replace: true },
      ],
    });
    // The call's foreground does not reach a replace, which never takes it.
    expect(byToken.verbParams).toEqual({ text: "150", replace: true, element: "s1:2" });
    expect(byToken.foreground).toBe(false);
    expect(byFind.verbParams).toEqual({ text: "150", replace: true });
    expect(clearing.verbParams).toEqual({ text: "", replace: true, element: "s1:3" });
    expect(read([{ kind: "type", element: "s1:2", text: "150", replace: true, foreground: true }])).toThrow(
      "input_steps steps[0]: input_type replace writes the value through the element and never needs the foreground",
    );
    expect(read([{ kind: "click", element: "s1:4", replace: true }])).toThrow(
      "input_steps steps[0]: replace is only for typing (input_type, or a type step), not input_click",
    );
    expect(read([{ kind: "key", keys: "tab" }], { replace: true })).toThrow(
      "input_steps: replace goes inside each step, not beside steps",
    );
  });

  it("checks a drag step's path before anything is sent", () => {
    const path = [
      { x: 1, y: 2 },
      { x: 30, y: 2 },
    ];
    const [drag] = readInputSteps({ steps: [{ kind: "drag", dragPath: path }] });
    expect(drag.verbParams).toEqual({ path, background: false, takeover: true });
    expect(read([{ kind: "drag", dragPath: [{ x: 1, y: 2 }] }])).toThrow(
      "input_steps steps[0]: input_drag dragPath takes 2 to 500 points in window pixels, not 1",
    );
    expect(read([{ kind: "drag", dragPath: path, from: { x: 1, y: 2 } }])).toThrow(
      "input_steps steps[0]: input_drag takes dragPath or from and to, not both",
    );
    expect(read([{ kind: "drag", dragPath: path, durationMs: 20_000 }])).toThrow(
      "input_steps steps[0]: input_drag durationMs is how long the whole stroke takes: above zero and at most 10000",
    );
  });

  it("takes an element named one way only", () => {
    expect(read([{ kind: "click", find: "Save", element: "s1:4" }])).toThrow(
      "input_steps steps[0]: give find or element, not both",
    );
  });

  it("never types or clicks at nothing in particular", () => {
    // Typing aimed at no element goes to the field with the keyboard, which behind a dialog is the wrong one.
    expect(read([{ kind: "type", text: "grace@example.com" }])).toThrow(
      "input_steps steps[0]: say what to act on: find, in your own words, or element, a token from ui_snapshot",
    );
    expect(read([{ kind: "click" }])).toThrow("say what to act on");
    expect(read([{ kind: "click", x: 10 }])).toThrow("input_click by coordinates needs both x and y");
    expect(read([{ kind: "click", element: "e2", x: 10, y: 20 }])).toThrow(
      "input_steps steps[0]: a click names its element with find or element, or a point with x and y: one of them",
    );
  });

  it("takes points on a click or drag step, in window pixels or a capture's", () => {
    const [click, drag, byElement] = readInputSteps({
      capture: "cap-17",
      steps: [
        { kind: "click", x: 600, y: 288 },
        {
          kind: "drag",
          dragPath: [
            { x: 1, y: 2 },
            { x: 3, y: 4 },
          ],
          capture: "cap-18",
        },
        { kind: "click", element: "e2" },
      ],
    });
    // The call's capture is every pointed step's; a step names its own; a step by element takes none.
    expect(click).toMatchObject({ target: { by: "window" }, verbParams: { x: 600, y: 288, capture: "cap-17" } });
    expect(drag.verbParams).toMatchObject({ capture: "cap-18" });
    expect(byElement.verbParams).toEqual({ element: "e2" });
    // Without a capture the point is window pixels, as on a single input_click.
    expect(readInputSteps({ steps: [{ kind: "click", x: 5, y: 6 }] })[0].verbParams).toEqual({ x: 5, y: 6 });
    // A capture on a step that has no point is refused, naming why.
    expect(read([{ kind: "click", element: "e2", capture: "cap-17" }])).toThrow(
      "capture goes with x and y in that capture's image pixels, not with an element",
    );
    expect(read([{ kind: "key", keys: "tab", capture: "cap-17" }])).toThrow(
      "capture is for points, which only a click or a drag takes, not input_key",
    );
  });

  it("refuses an element on a step that acts on the window", () => {
    expect(read([{ kind: "key", keys: "return", find: "Save" }])).toThrow(
      "input_steps steps[0]: input_key presses keys at the window, so there is no element to find",
    );
    expect(read([{ kind: "scroll", dy: 3, element: "s1:2" }])).toThrow("input_scroll scrolls the window");
    expect(read([{ kind: "drag", from: { x: 1, y: 1 }, to: { x: 9, y: 9 }, find: "slider" }])).toThrow(
      "input_drag has two ends",
    );
  });

  it("refuses a token after a find, whose lookup makes it stale", () => {
    expect(
      read([
        { kind: "type", find: "the email field", text: "ada@example.com" },
        { kind: "click", element: "s3:9" },
      ]),
    ).toThrow(
      "input_steps steps[1]: a token from your last ui_snapshot is stale once steps[0]'s find reads the window again",
    );
    expect(
      read([
        { kind: "type", find: "the email field", text: "ada@example.com" },
        { kind: "drag", fromElement: "s3:2", to: { x: 5, y: 5 } },
      ]),
    ).toThrow("steps[1]: a token from your last ui_snapshot is stale");
    // Before the first find the token is still the agent's current one.
    expect(
      read([
        { kind: "type", element: "s3:2", text: "Ada" },
        { kind: "click", find: "Save" },
      ])(),
    ).toHaveLength(2);
  });

  it("keeps each step's fields inside its step", () => {
    expect(read([{ kind: "key", keys: "tab" }], { element: "s1:2" })).toThrow(
      "input_steps: element goes inside each step, not beside steps",
    );
  });

  it("reads find as words, as {role, label}, or as that object sent as text", () => {
    const [words, label, sentAsText] = readInputSteps({
      steps: [
        { kind: "click", find: "  the Save button  " },
        { kind: "click", find: { role: "Button", label: "Save" } },
        { kind: "type", find: '{"label": "Email"}', text: "ada@example.com" },
      ],
    });
    const [token] = readInputSteps({ steps: [{ kind: "type", element: "s1:2", text: " twice" }] });
    expect(words.target).toEqual({ by: "words", words: "the Save button" });
    expect(label.target).toEqual({ by: "label", find: { role: "Button", label: "Save" } });
    expect(sentAsText.target).toEqual({ by: "label", find: { label: "Email" } });
    expect(token.target).toEqual({ by: "token", token: "s1:2" });
    // The element a find resolves to is merged in when the step runs; a token is already there, and typed text
    // keeps its edges.
    expect(words.verbParams).toEqual({});
    expect(token.verbParams).toEqual({ text: " twice", element: "s1:2" });
    expect(read([{ kind: "click", find: "x".repeat(301) }])).toThrow("find is at most 300 characters");
    expect(read([{ kind: "click", find: "   " }])).toThrow("find says what to act on, in your own words");
    expect(read([{ kind: "click", find: 7 }])).toThrow('find takes words, like "the Save button", or {role, label}');
  });

  it("takes the foreground per step, or for every step from the call", () => {
    const [byCall, ownBackground] = readInputSteps({
      foreground: true,
      steps: [
        { kind: "key", keys: "ctrl+s" },
        { kind: "scroll", dy: 3, foreground: false },
      ],
    });
    expect(byCall.verbParams).toEqual({ keys: "ctrl+s", background: false, takeover: true });
    expect(byCall.foreground).toBe(true);
    expect(ownBackground.verbParams).toEqual({ dy: 3 });
    // A drag is a takeover by construction, as a single input_drag is.
    const [drag] = readInputSteps({ steps: [{ kind: "drag", from: { x: 1, y: 2 }, to: { x: 30, y: 2 } }] });
    expect(drag.verbParams).toMatchObject({ from: { x: 1, y: 2 }, to: { x: 30, y: 2 }, background: false });
  });
});
