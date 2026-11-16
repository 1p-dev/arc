import { describe, expect, it } from "vitest";
import { SIDEKICK_VERBS_BY_TOOL } from "../../infra/sidekick-contract.js";
import {
  appendSidekickNotes,
  clickParams,
  describeSidekickAction,
  describeSidekickStep,
  describeSidekickVerify,
  describeElementFind,
  describeFoundElement,
  describeUiSnapshot,
  dragParams,
  findElementMatches,
  INPUT_CLICK_COMMAND,
  INPUT_DRAG_COMMAND,
  INPUT_KEY_COMMAND,
  INPUT_SCROLL_COMMAND,
  INPUT_TYPE_COMMAND,
  isSidekickStaleElementRefusal,
  isWindowId,
  keyParams,
  MAX_FIND_CANDIDATE_ROWS,
  MAX_SNAPSHOT_ROWS,
  parseSidekickActionPayload,
  parseSidekickVerifyPayload,
  parseUiSnapshotPayload,
  pickFoundElement,
  readDragEnd,
  readDragPath,
  readDragStroke,
  readElementFind,
  readNodeTookMs,
  readVerifyMatch,
  SIDEKICK_CONTROL_CAPABILITY_LABEL,
  SIDEKICK_CONTROL_MODE_NEEDED,
  SIDEKICK_CONTROL_UNDECLARED_MESSAGE,
  SIDEKICK_FIND_MAX_ELEMENTS,
  SIDEKICK_SLOW_LEG_MS,
  SNAPSHOT_ROWS_CEILING,
  snapshotRowsFor,
  sidekickControlFailureText,
  sidekickControlMessageFailure,
  sidekickControlPayloadFailure,
  type SidekickElement,
  sidekickFindNoMatchText,
  sidekickFindSeveralText,
  sidekickLegTiming,
  sidekickUndeliveredActionText,
  scrollParams,
  slowLegSentence,
  typeParams,
  UI_SNAPSHOT_COMMAND,
  UI_VERIFY_COMMAND,
  uiSnapshotParams,
  verifyParams,
  verifyPredicate,
  windowParam,
} from "./nodes-control.js";
import {
  nameUndeclaredComputers,
  sidekickScreenFailureText,
  UNDECLARED_COMPUTER_PREFIX,
} from "./nodes-screen-capture.js";

const NOTEPAD = { id: "331942", title: "Untitled - Notepad", process: "Notepad.exe", focused: true };

const SNAPSHOT_PAYLOAD = {
  window: { ...NOTEPAD, pid: 8123, bounds: { x: 0, y: 0, w: 1440, h: 900 }, display: "1" },
  snapshotId: "snap-9f2",
  elements: [
    { token: "e0", index: 0, role: "Window", label: "Untitled - Notepad", depth: 0 },
    {
      token: "e1",
      index: 1,
      role: "Document",
      label: "Text editor",
      value: "hello",
      enabled: true,
      frame: { x: 1, y: 75, w: 1430, h: 678 },
      depth: 2,
      parentIndex: 0,
    },
    { token: "e2", index: 4, role: "Button", label: "Add New Tab", enabled: true, depth: 3, parentIndex: 0 },
  ],
  totalElementCount: 32,
  returnedElementCount: 3,
  capturedAtMs: 1_757_000_000_000,
};

describe("element verbs", () => {
  it("are the contract's, not a second spelling of them", () => {
    expect([...SIDEKICK_VERBS_BY_TOOL.act].toSorted()).toEqual(
      [INPUT_CLICK_COMMAND, INPUT_TYPE_COMMAND, INPUT_KEY_COMMAND, INPUT_SCROLL_COMMAND, INPUT_DRAG_COMMAND].toSorted(),
    );
    // Reading a window is seeing, not acting (ruling 2026-09-07), so these two
    // sit with the screenshots even though they are parsed here.
    expect(SIDEKICK_VERBS_BY_TOOL.screen).toContain(UI_SNAPSHOT_COMMAND);
    expect(SIDEKICK_VERBS_BY_TOOL.screen).toContain(UI_VERIFY_COMMAND);
  });

  it("needs Change things to act and Observe only to look, and names a capability", () => {
    for (const verb of SIDEKICK_VERBS_BY_TOOL.act) {
      expect(SIDEKICK_CONTROL_MODE_NEEDED[verb], `${verb} changes what is on screen`).toBe("Change things");
      expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[verb]).toBeTruthy();
    }
    for (const verb of [UI_SNAPSHOT_COMMAND, UI_VERIFY_COMMAND]) {
      expect(SIDEKICK_CONTROL_MODE_NEEDED[verb], `${verb} reads and changes nothing`).toBe("Observe only");
      expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[verb]).toBeTruthy();
    }
    expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[INPUT_CLICK_COMMAND]).toBe("clicking, typing and scrolling");
  });

  // Every companion shipping today serves the other four input verbs and not
  // this one, so its refusal is the one an owner actually meets. Under the
  // click's label it would read as "cannot click" on a computer that clicks.
  it("names dragging as its own capability, not as clicking", () => {
    expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[INPUT_DRAG_COMMAND]).toBe("dragging and drawing");
    expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[INPUT_DRAG_COMMAND]).not.toBe(
      SIDEKICK_CONTROL_CAPABILITY_LABEL[INPUT_CLICK_COMMAND],
    );
  });

  // A companion can ship ui.snapshot and not ui.verify, so the two refusals land
  // seconds apart on the same computer. Sharing one label made the second read as
  // a contradiction of the first ("cannot read the elements of a window" about a
  // window just read), which is the probe that found this.
  it("does not tell a computer that just answered ui.snapshot that it cannot read a window", () => {
    expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[UI_SNAPSHOT_COMMAND]).toBe("reading the elements of a window");
    expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[UI_VERIFY_COMMAND]).toBe("checking what a window shows");
    expect(SIDEKICK_CONTROL_CAPABILITY_LABEL[UI_VERIFY_COMMAND]).not.toBe(
      SIDEKICK_CONTROL_CAPABILITY_LABEL[UI_SNAPSHOT_COMMAND],
    );
  });

  // `pickSidekickComputer` says these same sentences about a computer the caller
  // did not name, by replacing this head with the computer's name. An override
  // written with a head of its own would reach that reader with two of them.
  it("keeps the shared head, so the picker can name the computer instead", () => {
    for (const message of Object.values(SIDEKICK_CONTROL_UNDECLARED_MESSAGE)) {
      expect(message.startsWith(UNDECLARED_COMPUTER_PREFIX)).toBe(true);
    }
    expect(nameUndeclaredComputers(SIDEKICK_CONTROL_UNDECLARED_MESSAGE[UI_VERIFY_COMMAND], ["Frank's PC"])).toBe(
      "Frank's PC is connected but does not offer checking what a window shows (ui.verify); " +
        "it may be an older Sidekick; confirm with ui_snapshot or screen_capture instead",
    );
  });

  it("names the wire verb and the way round for a missing ui.verify", () => {
    expect(SIDEKICK_CONTROL_UNDECLARED_MESSAGE[UI_VERIFY_COMMAND]).toBe(
      "this computer does not offer checking what a window shows (ui.verify); " +
        "it may be an older Sidekick; confirm with ui_snapshot or screen_capture instead",
    );
  });

  // The override is for the one verb whose absence has a next move. Every other
  // verb keeps the generic sentence, so a new entry here is a deliberate act
  // rather than something a label change drags in.
  it("overrides the whole sentence for ui.verify only", () => {
    expect(Object.keys(SIDEKICK_CONTROL_UNDECLARED_MESSAGE)).toEqual([UI_VERIFY_COMMAND]);
  });
});

describe("parseUiSnapshotPayload", () => {
  it("reads the window, the snapshot id and every element that carries a token", () => {
    const snapshot = parseUiSnapshotPayload(SNAPSHOT_PAYLOAD);
    expect(snapshot.window).toEqual(NOTEPAD);
    expect(snapshot.snapshotId).toBe("snap-9f2");
    expect(snapshot.totalElementCount).toBe(32);
    expect(snapshot.elements[1]).toEqual({
      token: "e1",
      index: 1,
      role: "Document",
      label: "Text editor",
      value: "hello",
      enabled: true,
      depth: 2,
      parentIndex: 0,
    });
  });

  it("keeps a numeric window id as text", () => {
    const snapshot = parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, window: { id: 331_942 } });
    expect(snapshot.window).toEqual({ id: "331942" });
  });

  it("drops a row with no token rather than listing one nothing can act on", () => {
    const snapshot = parseUiSnapshotPayload({
      ...SNAPSHOT_PAYLOAD,
      elements: [{ index: 0, role: "Window" }, SNAPSHOT_PAYLOAD.elements[2]],
    });
    expect(snapshot.elements.map((element) => element.token)).toEqual(["e2"]);
  });

  it("refuses a payload with no window, no snapshot id or no elements", () => {
    expect(() => parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, window: {} })).toThrow("invalid ui.snapshot payload");
    expect(() => parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, snapshotId: "" })).toThrow(
      "invalid ui.snapshot payload",
    );
    expect(() => parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, elements: undefined })).toThrow(
      "invalid ui.snapshot payload",
    );
  });
});

describe("describeUiSnapshot", () => {
  it("names the window and lays the elements out as a table", () => {
    expect(describeUiSnapshot(parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, totalElementCount: 3 }))).toBe(
      [
        'window 331942 "Untitled - Notepad" (Notepad.exe), snapshot snap-9f2: 3 elements.',
        "",
        "index  role      label               value  token",
        "0      Window    Untitled - Notepad         e0",
        "1      Document  Text editor         hello  e1",
        "4      Button    Add New Tab                e2",
      ].join("\n"),
    );
  });

  it("says the computer sent only part of the window, and how to ask for more", () => {
    const text = describeUiSnapshot(parseUiSnapshotPayload(SNAPSHOT_PAYLOAD));
    expect(text.split("\n")[0]).toBe(
      'window 331942 "Untitled - Notepad" (Notepad.exe), snapshot snap-9f2: showing 3 of 32 elements; pass query to narrow it, or maxElements (up to 300) to see more.',
    );
  });

  it("tells the agent to take a new capture when the window changed size since the one its points are in", () => {
    const text = sidekickControlFailureText({
      code: "SIDEKICK_ACTION_FAILED",
      message: "capture_stale: window 6699 is 1200 x 700 now and was 1432 x 786",
    });
    expect(text).toBe(
      "the window has changed size since that capture, so its pixels no longer map onto it and nothing was sent (capture_stale: window 6699 is 1200 x 700 now and was 1432 x 786); take a new screen_capture of the window and act with its new capture id",
    );
  });

  it("shows as many rows as maxElements asks for, up to 300, and offers maxElements only below that", () => {
    const many = (count: number) => ({
      ...SNAPSHOT_PAYLOAD,
      totalElementCount: 400,
      elements: Array.from({ length: count }, (_, index) => ({ token: `e${index}`, index, role: "Button" })),
    });
    // 200 asked and sent: all 200 are shown, where the old cap printed 60 whatever was asked.
    const asked = describeUiSnapshot(parseUiSnapshotPayload(many(200)), snapshotRowsFor(200));
    expect(asked.split("\n")[0]).toContain("showing 200 of 400 elements; pass query to narrow it, or maxElements");
    expect(asked).toContain("e199");
    // 500 asked: held to 300, and the hint no longer offers what it cannot give.
    expect(snapshotRowsFor(500)).toBe(SNAPSHOT_ROWS_CEILING);
    const ceiling = describeUiSnapshot(parseUiSnapshotPayload(many(400)), snapshotRowsFor(500));
    expect(ceiling.split("\n")[0]).toMatch(/showing 300 of 400 elements; pass query to narrow it\.$/);
    expect(ceiling).toContain("e299");
    expect(ceiling).not.toContain("e300");
    // None asked: the 60 it always showed.
    expect(snapshotRowsFor(undefined)).toBe(MAX_SNAPSHOT_ROWS);
  });

  it("caps the rows it prints and says it capped them", () => {
    const many = {
      ...SNAPSHOT_PAYLOAD,
      totalElementCount: 5,
      elements: Array.from({ length: 5 }, (_, index) => ({ token: `e${index}`, index, role: "Button" })),
    };
    const text = describeUiSnapshot(parseUiSnapshotPayload(many), 2);
    expect(text.split("\n")[0]).toContain("showing 2 of 5 elements; pass query to narrow it");
    expect(text).toContain("e1");
    expect(text).not.toContain("e2");
  });

  it("counts a long value instead of printing the document into the transcript", () => {
    const text = describeUiSnapshot(
      parseUiSnapshotPayload({
        ...SNAPSHOT_PAYLOAD,
        totalElementCount: 1,
        elements: [{ token: "e1", index: 0, role: "Document", label: "Text editor", value: "x".repeat(4000) }],
      }),
    );
    expect(text).toContain("(4000 chars)");
    expect(text).not.toContain("xxxxxxxxxx");
  });

  it("flattens a label onto one line so it cannot break the table", () => {
    const text = describeUiSnapshot(
      parseUiSnapshotPayload({
        ...SNAPSHOT_PAYLOAD,
        totalElementCount: 1,
        elements: [{ token: "e1", index: 0, role: "Text", label: "Save\n  changes?" }],
      }),
    );
    expect(text).toContain("Save changes?");
    expect(text.split("\n")).toHaveLength(4);
  });

  it("says nothing matched rather than printing an empty table", () => {
    const text = describeUiSnapshot(parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, elements: [] }));
    expect(text).toContain("Nothing matched.");
  });
});

describe("input action documents", () => {
  const confirmed = {
    action: "input.type",
    effect: "confirmed",
    route: "accessibility",
    mode: "background",
    target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e1" },
    evidence: "value_readback",
    pointerMoved: false,
  };

  it("reads the whole document and keeps a numeric target id as text", () => {
    expect(parseSidekickActionPayload(confirmed)).toEqual({
      action: "input.type",
      effect: "confirmed",
      route: "accessibility",
      mode: "background",
      target: { kind: "window", id: "331942", title: "Untitled - Notepad", element: "e1" },
      evidence: "value_readback",
      pointerMoved: false,
    });
  });

  it("refuses a document with no action or no effect", () => {
    expect(() => parseSidekickActionPayload({ action: "input.click" })).toThrow("invalid input action payload");
    expect(() => parseSidekickActionPayload({ effect: "confirmed" })).toThrow("invalid input action payload");
  });

  it("reports a confirmed action as done", () => {
    expect(describeSidekickAction(parseSidekickActionPayload(confirmed))).toBe(
      'input.type confirmed via accessibility on window 331942 "Untitled - Notepad" (element e1), background, the pointer did not move, evidence value_readback.',
    );
  });

  it("reports an unverifiable action as delivered, and names what settles it", () => {
    expect(
      describeSidekickAction(
        parseSidekickActionPayload({
          action: "input.click",
          effect: "unverifiable",
          route: "global_input",
          mode: "foreground",
          target: { kind: "window", id: 331_942, element: "e2" },
          pointerMoved: true,
          acquired: true,
        }),
      ),
    ).toBe(
      "input.click delivered via global_input (unverifiable) on window 331942 (element e2), foreground, the pointer moved, took the foreground; verify with ui_verify or ui_snapshot before relying on it.",
    );
  });

  it("does not guess whether the pointer moved", () => {
    const text = describeSidekickAction(parseSidekickActionPayload({ action: "input.key", effect: "confirmed" }));
    expect(text).toBe("input.key confirmed on the window.");
    expect(text).not.toContain("pointer");
  });

  it("passes confirmed, unverifiable and partial through as delivered", () => {
    for (const effect of ["confirmed", "unverifiable", "partial"]) {
      expect(sidekickUndeliveredActionText({ action: "input.click", effect })).toBeNull();
    }
  });

  it("refuses to report a suspected_noop or a refusal as an action that happened", () => {
    expect(
      sidekickUndeliveredActionText({ action: "input.click", effect: "suspected_noop", route: "synthetic_events" }),
    ).toBe(
      "Sidekick could not confirm the action took effect (suspected_noop, over synthetic_events); take a screenshot or snapshot to check before retrying",
    );
    expect(sidekickUndeliveredActionText({ action: "input.click", effect: "refused" })).toContain(
      "could not confirm the action took effect",
    );
  });
});

describe("ui.verify", () => {
  it("builds a predicate from the one parameter that was asked", () => {
    expect(verifyPredicate({ exists: { role: "Button", label: "Save" } })).toEqual({
      kind: "element_exists",
      role: "Button",
      label: "Save",
    });
    expect(verifyPredicate({ valueEquals: { label: "Text editor", value: "hello" } })).toEqual({
      kind: "element_value_equals",
      label: "Text editor",
      value: "hello",
    });
    expect(verifyPredicate({ enabled: { label: "Save" } })).toEqual({ kind: "element_enabled", label: "Save" });
    expect(verifyPredicate({ selected: { label: "Inbox" } })).toEqual({ kind: "element_selected", label: "Inbox" });
  });

  it("asks whether the window is open when nothing else was asked", () => {
    expect(verifyPredicate({})).toEqual({ kind: "window_exists" });
  });

  it("refuses two predicates in one call, and a predicate naming no element", () => {
    expect(() => verifyPredicate({ exists: { label: "Save" }, enabled: { label: "Save" } })).toThrow(
      "ui_verify takes one of exists, valueEquals, enabled or selected, not several",
    );
    expect(() => verifyPredicate({ exists: {} })).toThrow("ui_verify needs role or label");
    expect(() => verifyPredicate({ valueEquals: { label: "Text editor" } })).toThrow(
      "ui_verify valueEquals needs the value to compare against",
    );
  });

  it("compares against an empty string when that is what was asked", () => {
    expect(verifyPredicate({ valueEquals: { label: "Text editor", value: "" } })).toEqual({
      kind: "element_value_equals",
      label: "Text editor",
      value: "",
    });
  });

  it("takes the predicate parameters as objects and names a wrong shape", () => {
    expect(readVerifyMatch({ exists: { role: "Button", label: " Save " } }, "exists")).toEqual({
      role: "Button",
      label: "Save",
    });
    expect(readVerifyMatch({}, "exists")).toBeUndefined();
    expect(() => readVerifyMatch({ exists: "Save" }, "exists")).toThrow("ui_verify exists takes an object");
  });

  it("sends the predicate and only the timeout that was set", () => {
    expect(verifyParams({ predicate: { kind: "window_exists" } })).toEqual({ predicate: { kind: "window_exists" } });
    expect(verifyParams({ predicate: { kind: "window_exists" }, timeoutMs: 2000 })).toEqual({
      predicate: { kind: "window_exists" },
      timeoutMs: 2000,
    });
  });

  it("reads the three statuses and refuses anything else", () => {
    expect(parseSidekickVerifyPayload({ status: "satisfied" })).toEqual({ status: "satisfied" });
    expect(parseSidekickVerifyPayload({ status: "unknown", reason: "the window went away" })).toEqual({
      status: "unknown",
      reason: "the window went away",
    });
    expect(() => parseSidekickVerifyPayload({ status: "probably" })).toThrow("invalid ui.verify payload");
    expect(() => parseSidekickVerifyPayload({})).toThrow("invalid ui.verify payload");
  });

  it("says what was asked, and sends the model to look when the answer is not yes", () => {
    const predicate = { kind: "element_value_equals", label: "Text editor", value: "hello" } as const;
    expect(describeSidekickVerify({ status: "satisfied" }, predicate)).toBe('satisfied: "Text editor" reads "hello".');
    expect(describeSidekickVerify({ status: "unsatisfied", reason: 'reads ""' }, predicate)).toBe(
      'not satisfied: "Text editor" reads "hello" (reads ""); the action has not taken effect, snapshot the window to see what is there.',
    );
    expect(describeSidekickVerify({ status: "unknown" }, { kind: "window_exists" })).toBe(
      "could not tell whether the window is open; snapshot the window and read it yourself.",
    );
  });

  // A selector that matches nothing is `unsatisfied` for `element_exists` and `unknown` / `target_missing` for
  // the rest (the companion's contract), and both say so rather than that the action did nothing.
  it("says a check matched nothing, in both of the answers that mean it", () => {
    expect(
      describeSidekickVerify({ status: "unsatisfied" }, { kind: "element_exists", role: "Button", label: "Saved" }),
    ).toBe(
      'not satisfied: nothing in the window matches Button "Saved"; the action has not taken effect or it is named differently, snapshot the window to see what is there.',
    );
    const value = { kind: "element_value_equals", label: "Zoom", value: "150" } as const;
    expect(describeSidekickVerify({ status: "unknown", reason: "target_missing" }, value)).toBe(
      'could not tell whether "Zoom" reads "150": nothing in the window matches "Zoom" (target_missing), so it is named differently, gone, or the window is; snapshot the window to see what is there.',
    );
    expect(
      describeSidekickVerify({ status: "unknown", reason: "target_missing" }, value, { snapshotFollows: true }),
    ).toContain("; the snapshot below is what is there.");
    // Any other reason keeps the plain "could not tell".
    expect(describeSidekickVerify({ status: "unknown", reason: "multi_match" }, value)).toBe(
      'could not tell whether "Zoom" reads "150" (multi_match); snapshot the window and read it yourself.',
    );
  });
});

describe("input params", () => {
  it("clicks by element token or by window pixels, never by both and never by half a point", () => {
    expect(clickParams({ element: "e2" })).toEqual({ element: "e2" });
    expect(clickParams({ x: 40, y: 12, button: "right" })).toEqual({ x: 40, y: 12, button: "right" });
    expect(() => clickParams({ element: "e2", x: 40, y: 12 })).toThrow("pass element or x and y, not both");
    expect(() => clickParams({})).toThrow("input_click needs element (a token from ui_snapshot) or x and y");
    expect(() => clickParams({ x: 40 })).toThrow("input_click by coordinates needs both x and y");
  });

  it("takes a click at the origin as a click, not as a missing coordinate", () => {
    expect(clickParams({ x: 0, y: 0 })).toEqual({ x: 0, y: 0 });
  });

  it("needs something to type and something to press", () => {
    expect(typeParams({ text: "hello", element: "e1" })).toEqual({ text: "hello", element: "e1" });
    expect(() => typeParams({})).toThrow("input_type needs text");
    expect(keyParams({ keys: "ctrl+s" })).toEqual({ keys: "ctrl+s" });
    expect(() => keyParams({ keys: "  " })).toThrow('input_key needs keys, like "return" or "ctrl+s"');
  });

  it("replaces a field's value through its element, an empty text clearing it, and never in the foreground", () => {
    expect(typeParams({ text: "150", element: "e1", replace: true })).toEqual({
      text: "150",
      replace: true,
      element: "e1",
    });
    expect(typeParams({ text: "", element: "e1", replace: true })).toEqual({ text: "", replace: true, element: "e1" });
    // A find resolves to the element once the lookup answers, so it names the field as well as a token does.
    expect(typeParams({ text: "", find: { label: "Zoom" }, replace: true })).toEqual({ text: "", replace: true });
    expect(() => typeParams({ text: "150", replace: true })).toThrow(
      "input_type replace sets the value of one field, so it needs element (a token from ui_snapshot) or find",
    );
    expect(() => typeParams({ text: "150", element: "e1", replace: true, foreground: true })).toThrow(
      "input_type replace writes the value through the element and never needs the foreground; leave foreground out",
    );
    expect(() => typeParams({ element: "e1", replace: true })).toThrow(
      'input_type replace needs text: the field\'s new value, or "" to clear it',
    );
    // Without replace an empty text is still nothing to type.
    expect(() => typeParams({ text: "", element: "e1" })).toThrow("input_type needs text");
  });

  it("scrolls one axis per call", () => {
    expect(scrollParams({ dy: 3 })).toEqual({ dy: 3 });
    expect(scrollParams({ dx: -2 })).toEqual({ dx: -2 });
    expect(() => scrollParams({ dx: 1, dy: 1 })).toThrow("input_scroll takes dx or dy, one axis per call");
    expect(() => scrollParams({})).toThrow("input_scroll needs dx or dy");
  });

  it("turns foreground into the takeover pair, and sends neither otherwise", () => {
    expect(clickParams({ element: "e2", foreground: true })).toEqual({
      element: "e2",
      background: false,
      takeover: true,
    });
    expect(typeParams({ text: "hi", foreground: false })).toEqual({ text: "hi" });
    expect(keyParams({ keys: "return", foreground: true })).toMatchObject({ background: false, takeover: true });
    expect(scrollParams({ dy: 1, foreground: true })).toMatchObject({ background: false, takeover: true });
  });

  it("sends only the snapshot options that were set", () => {
    expect(uiSnapshotParams({})).toEqual({});
    expect(uiSnapshotParams({ query: "Save", maxElements: 200 })).toEqual({ query: "Save", maxElements: 200 });
  });

  it("takes a bare number as a window id and anything else as a title", () => {
    expect(isWindowId("331942")).toBe(true);
    expect(isWindowId("-1")).toBe(true);
    expect(isWindowId("invoices")).toBe(false);
    expect(windowParam("331942")).toBe(331_942);
    expect(windowParam("invoices")).toBe("invoices");
  });
});

describe("input_drag params", () => {
  const TAKEOVER = { background: false, takeover: true };

  it("drags point to point, element to element, and one to the other", () => {
    expect(
      dragParams({
        from: readDragEnd({ from: { x: 40, y: 12 } }, "from"),
        to: readDragEnd({ to: { x: 90, y: 60 } }, "to"),
      }),
    ).toEqual({ from: { x: 40, y: 12 }, to: { x: 90, y: 60 }, ...TAKEOVER });
    expect(
      dragParams({
        from: readDragEnd({ fromElement: "e2" }, "from"),
        to: readDragEnd({ toElement: "e5" }, "to"),
      }),
    ).toEqual({ from: { element: "e2" }, to: { element: "e5" }, ...TAKEOVER });
    // A file dragged onto a folder: a point at one end, an element at the other.
    expect(
      dragParams({ from: readDragEnd({ from: { x: 40, y: 12 } }, "from"), to: readDragEnd({ toElement: "e5" }, "to") }),
    ).toEqual({ from: { x: 40, y: 12 }, to: { element: "e5" }, ...TAKEOVER });
  });

  it("takes a drag from the window's origin as a point, not as a missing one", () => {
    expect(readDragEnd({ from: { x: 0, y: 0 } }, "from")).toEqual({ x: 0, y: 0 });
  });

  it("names the end that is wrong rather than the verb", () => {
    expect(() => readDragEnd({}, "from")).toThrow(
      "input_drag needs from (a point {x, y} in window pixels) or fromElement (a token from ui_snapshot)",
    );
    expect(() => readDragEnd({ from: { x: 40, y: 12 } }, "to")).toThrow("input_drag needs to (a point {x, y}");
    expect(() => readDragEnd({ to: { x: 1, y: 2 }, toElement: "e5" }, "to")).toThrow("pass to or toElement, not both");
  });

  it("refuses half a point and a point that is not one", () => {
    expect(() => readDragEnd({ from: { x: 40 } }, "from")).toThrow("input_drag from needs both x and y");
    expect(() => readDragEnd({ to: { y: 12 } }, "to")).toThrow("input_drag to needs both x and y");
    expect(() => readDragEnd({ from: "e2" }, "from")).toThrow("input_drag from takes an object, like {x: 40, y: 12}");
    expect(() => readDragEnd({ from: [40, 12] }, "from")).toThrow("input_drag from takes an object");
  });

  it("reads a path of 2 to 500 points as the whole stroke, and no path from an empty list", () => {
    expect(readDragPath({})).toBeUndefined();
    expect(readDragPath({ dragPath: null })).toBeUndefined();
    expect(readDragPath({ dragPath: [] })).toBeUndefined();
    const square = [
      { x: 10, y: 10 },
      { x: 90, y: 10 },
      { x: 90, y: 90 },
    ];
    expect(readDragPath({ dragPath: square })).toEqual(square);
    expect(readDragPath({ dragPath: Array.from({ length: 500 }, (_, x) => ({ x, y: 1 })) })).toHaveLength(500);
  });

  it("refuses a path out of bounds, and one that is not points, before anything is sent", () => {
    expect(() => readDragPath({ dragPath: { x: 5, y: 6 } })).toThrow("input_drag dragPath takes a list of points");
    expect(() => readDragPath({ dragPath: [{ x: 5, y: 6 }] })).toThrow(
      "input_drag dragPath takes 2 to 500 points in window pixels, not 1",
    );
    expect(() => readDragPath({ dragPath: Array.from({ length: 501 }, (_, x) => ({ x, y: 1 })) })).toThrow(
      "input_drag dragPath takes 2 to 500 points in window pixels, not 501",
    );
    // The index is one-based so the message names the point the model wrote,
    // counting the way the list reads rather than the way the array indexes.
    expect(() => readDragPath({ dragPath: [{ x: 5, y: 6 }, { x: 9 }] })).toThrow(
      "input_drag dragPath point 2 needs both x and y",
    );
    // Numbers only: the companion reads each coordinate as a number.
    expect(() =>
      readDragPath({
        dragPath: [
          { x: 5, y: 6 },
          { x: "9", y: 1 },
        ],
      }),
    ).toThrow("input_drag dragPath point 2 needs both x and y");
    expect(() => readDragPath({ dragPath: [{ x: 5, y: 6 }, { element: "e2" }] })).toThrow(
      "input_drag dragPath point 2 needs both x and y",
    );
  });

  it("takes a path or two ends, never both", () => {
    const path = [
      { x: 1, y: 2 },
      { x: 3, y: 4 },
    ];
    expect(readDragStroke({ dragPath: path })).toEqual({ path });
    expect(readDragStroke({ dragPath: [], from: { x: 1, y: 2 }, to: { x: 3, y: 4 } })).toEqual({
      from: { x: 1, y: 2 },
      to: { x: 3, y: 4 },
    });
    expect(() => readDragStroke({ dragPath: path, from: { x: 1, y: 2 } })).toThrow(
      "input_drag takes dragPath or from and to, not both: a path is the whole stroke, pressed at its first point and released at its last, so leave from out",
    );
    expect(() => readDragStroke({ dragPath: path, fromElement: "e2", toElement: "e5" })).toThrow(
      "so leave fromElement and toElement out",
    );
  });

  it("sends a path in place of the ends, with the button and the duration only when they were set", () => {
    const path = [
      { x: 5, y: 6 },
      { x: 7, y: 8 },
    ];
    expect(dragParams({ path, button: "right", durationMs: 1200 })).toEqual({
      path,
      button: "right",
      durationMs: 1200,
      ...TAKEOVER,
    });
    const ends = { from: readDragEnd({ fromElement: "e2" }, "from"), to: readDragEnd({ toElement: "e5" }, "to") };
    const straight = dragParams(ends);
    expect(straight).toEqual({ from: { element: "e2" }, to: { element: "e5" }, ...TAKEOVER });
    expect(straight).not.toHaveProperty("path");
  });

  it("refuses a duration that cannot be a duration or runs past the whole stroke's cap, and sends whole milliseconds", () => {
    const ends = { from: readDragEnd({ fromElement: "e2" }, "from"), to: readDragEnd({ toElement: "e5" }, "to") };
    for (const durationMs of [0, -1, Number.NaN, 10_001]) {
      expect(() => dragParams({ ...ends, durationMs })).toThrow(
        "input_drag durationMs is how long the whole stroke takes: above zero and at most 10000",
      );
    }
    expect(dragParams({ ...ends, durationMs: 10_000 })).toMatchObject({ durationMs: 10_000 });
    expect(dragParams({ ...ends, durationMs: 0.4 })).toMatchObject({ durationMs: 1 });
    expect(dragParams({ ...ends, durationMs: 412.6 })).toMatchObject({ durationMs: 413 });
  });

  // The whole reason this verb is not shaped like the other four: a drawing has
  // no accessibility route, so there is no background drag to ask for and no
  // `foreground` to leave out. Sending the pair every time is what makes the
  // description's promise -- the user is asked once -- true of every call.
  it("always sends the takeover pair, with nobody having asked for it", () => {
    const params = dragParams({
      from: readDragEnd({ from: { x: 1, y: 2 } }, "from"),
      to: readDragEnd({ to: { x: 3, y: 4 } }, "to"),
    });
    expect(params).toMatchObject({ background: false, takeover: true });
    expect(params).not.toHaveProperty("foreground");
  });
});

describe("find an element by name", () => {
  const row = (token: string, role: string, label: string): SidekickElement => ({ token, role, label });
  const SAVE = row("s2:4", "Button", "Save");
  const SAVE_AS = row("s2:7", "Button", "Save as");
  // The companion's `query` sends the matching elements AND their ancestors, so
  // the window a dialog lives in arrives whenever its title matched too.
  const DIALOG = row("s2:0", "Window", "Save changes?");

  it("reads the parameter and refuses a shape it cannot act on", () => {
    expect(readElementFind({ find: { role: " Button ", label: " Save " } }, INPUT_CLICK_COMMAND)).toEqual({
      role: "Button",
      label: "Save",
    });
    expect(readElementFind({ find: { label: "Save" } }, INPUT_TYPE_COMMAND)).toEqual({ label: "Save" });
    expect(readElementFind({}, INPUT_CLICK_COMMAND)).toBeUndefined();
    expect(() => readElementFind({ find: "Save" }, INPUT_CLICK_COMMAND)).toThrow("find takes an object");
  });

  // A Mac text area's label IS its text -- TextEdit's AXTextArea reports label
  // and value both "finding two" -- so there is nothing stable to name it by,
  // and the role, which is the only one of its kind in that window, is the
  // whole find. Only a find naming neither is refused.
  it("takes a role on its own, and refuses the find that names neither", () => {
    expect(readElementFind({ find: { role: " AXTextArea " } }, INPUT_CLICK_COMMAND)).toEqual({ role: "AXTextArea" });
    expect(readElementFind({ find: { role: "AXTextArea", label: "  " } }, INPUT_TYPE_COMMAND)).toEqual({
      role: "AXTextArea",
    });
    for (const find of [{}, { label: "  " }]) {
      expect(() => readElementFind({ find }, INPUT_CLICK_COMMAND)).toThrow(
        "find needs a label, a role, or both: the words on the element as the window shows them, or its kind",
      );
    }
  });

  // Naming the parameter wrong costs a turn to guess again; naming what the
  // verb addresses costs none.
  it("tells the three verbs that cannot take it what they take instead", () => {
    expect(() => readElementFind({ find: { label: "Save" } }, INPUT_KEY_COMMAND)).toThrow(
      "input_key presses keys at the window, so there is no element to find; pass keys instead",
    );
    expect(() => readElementFind({ find: { label: "Save" } }, INPUT_SCROLL_COMMAND)).toThrow(
      "input_scroll scrolls the window, so there is no element to find; pass dx or dy instead",
    );
    expect(() => readElementFind({ find: { label: "Save" } }, INPUT_DRAG_COMMAND)).toThrow(
      "input_drag has two ends, which one label cannot name; pass from and to in window pixels",
    );
  });

  it("matches a label as a case-insensitive substring and a role whole", () => {
    expect(findElementMatches([SAVE, SAVE_AS], { label: "sav" }).map((e) => e.token)).toEqual(["s2:4", "s2:7"]);
    expect(findElementMatches([SAVE, row("s2:9", "MenuItem", "Save")], { role: "button", label: "Save" })).toEqual([
      SAVE,
    ]);
    expect(findElementMatches([row("s2:1", "ButtonBar", "Save")], { role: "Button", label: "Save" })).toEqual([]);
  });

  it("does not mistake the ancestors the query returned for matches", () => {
    // Every row here contains "Save", so only the exact rule and the role tell
    // the button from the window it sits in.
    expect(pickFoundElement(findElementMatches([DIALOG, SAVE_AS, SAVE], { label: "Save" }), { label: "Save" })).toBe(
      SAVE,
    );
    expect(findElementMatches([DIALOG, SAVE], { role: "Button", label: "Save" })).toEqual([SAVE]);
  });

  it("lets an exact label beat a substring, and takes a lone substring", () => {
    expect(pickFoundElement([SAVE, SAVE_AS], { label: "save" })).toBe(SAVE);
    expect(pickFoundElement([SAVE_AS], { label: "Save" })).toBe(SAVE_AS);
  });

  it("picks nothing when nothing matched, or when several did", () => {
    expect(pickFoundElement([], { label: "Save" })).toBeUndefined();
    expect(pickFoundElement([SAVE_AS, row("s2:9", "MenuItem", "Save all")], { label: "Save" })).toBeUndefined();
    // Two exact matches under different roles is still two, not a coin toss.
    expect(pickFoundElement([SAVE, row("s2:9", "MenuItem", "Save")], { label: "Save" })).toBeUndefined();
  });

  // The Mac text area again: the label moves with the typing, so the role is
  // all there is to ask by, and whether it is unique is the whole answer.
  it("matches every row of the role when the find carries no label", () => {
    const EDITOR = row("s2:2", "AXTextArea", "finding two");
    const SECOND_EDITOR = row("s2:3", "AXTextArea", "finding three");
    const matches = findElementMatches([DIALOG, SAVE, EDITOR], { role: "axtextarea" });
    expect(matches).toEqual([EDITOR]);
    expect(pickFoundElement(matches, { role: "axtextarea" })).toBe(EDITOR);
    // No label is nothing to be exact about, so two of the role stay two.
    expect(pickFoundElement([EDITOR, SECOND_EDITOR], { role: "AXTextArea" })).toBeUndefined();
  });

  it("shows what the lookup did return when nothing matched", () => {
    const text = sidekickFindNoMatchText({
      find: { role: "Button", label: "Save" },
      snapshot: parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, totalElementCount: 3 }),
    });
    expect(text).toBe(
      [
        'nothing matched find Button "Save" in window 331942 "Untitled - Notepad" (Notepad.exe), so nothing was sent.' +
          " The lookup returned 3 elements:",
        "",
        "role      label               token",
        "Window    Untitled - Notepad  e0",
        "Document  Text editor         e1",
        "Button    Add New Tab         e2",
        "",
        "Act by element with one of those tokens, or ui_snapshot the window to read the rest.",
      ].join("\n"),
    );
  });

  it("says so when the lookup returned nothing at all", () => {
    const text = sidekickFindNoMatchText({
      find: { label: "Save" },
      snapshot: parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, elements: [], totalElementCount: 0 }),
    });
    expect(text).toContain('nothing matched find "Save"');
    expect(text).toContain("The lookup returned no elements at all");
  });

  // A control that WAS on the screen and arrived past the cap would otherwise
  // read as one that is not there, which is the one wrong answer here.
  it("names the cap when the computer sent as much as the lookup asked for", () => {
    const capped = {
      ...SNAPSHOT_PAYLOAD,
      elements: Array.from({ length: SIDEKICK_FIND_MAX_ELEMENTS }, (_, index) => ({
        token: `e${index}`,
        role: "Button",
        label: `Button ${index}`,
      })),
      totalElementCount: SIDEKICK_FIND_MAX_ELEMENTS + 40,
    };
    const text = sidekickFindNoMatchText({ find: { label: "Save" }, snapshot: parseUiSnapshotPayload(capped) });
    expect(text).toContain(
      `The computer sent the ${SIDEKICK_FIND_MAX_ELEMENTS} elements this lookup asks for and stopped`,
    );
    expect(text).toContain(`of which these ${MAX_FIND_CANDIDATE_ROWS}`);
    expect(text).not.toContain("Button 10 ");
  });

  it("lists the candidates with their tokens when several matched", () => {
    const text = sidekickFindSeveralText({
      find: { label: "Save" },
      matches: [SAVE_AS, row("s2:9", "MenuItem", "Save all")],
    });
    expect(text).toBe(
      [
        'find "Save" matched 2 elements, so nothing was sent. Pass element with the token of the one you mean:',
        "",
        "role      label     token",
        "Button    Save as   s2:7",
        "MenuItem  Save all  s2:9",
      ].join("\n"),
    );
  });

  // Both refusals name the find the way the caller wrote it, and the advice
  // cannot ask for a longer label where there was never a label at all.
  it("reads as itself when the find named only a role", () => {
    const rows = Array.from({ length: MAX_FIND_CANDIDATE_ROWS + 2 }, (_, index) =>
      row(`s2:${index}`, "AXTextArea", `finding ${index}`),
    );
    expect(sidekickFindSeveralText({ find: { role: "AXTextArea" }, matches: rows })).toContain(
      "find AXTextArea matched 12 elements, so nothing was sent.",
    );
    expect(sidekickFindSeveralText({ find: { role: "AXTextArea" }, matches: rows })).toContain(
      "2 more matched; a label narrows it.",
    );
    expect(
      sidekickFindNoMatchText({
        find: { role: "AXTextArea" },
        snapshot: parseUiSnapshotPayload({ ...SNAPSHOT_PAYLOAD, totalElementCount: 3 }),
      }),
    ).toContain('nothing matched find AXTextArea in window 331942 "Untitled - Notepad" (Notepad.exe)');
  });

  it("counts the candidates past the cap and says how to narrow them", () => {
    const many = Array.from({ length: MAX_FIND_CANDIDATE_ROWS + 3 }, (_, index) =>
      row(`s2:${index}`, "Button", `Save ${index}`),
    );
    const text = sidekickFindSeveralText({ find: { label: "Save" }, matches: many });
    expect(text).toContain(`matched ${many.length} elements`);
    expect(text).toContain("3 more matched; a longer label, or a role, narrows it.");
    expect(text).not.toContain("s2:10");
  });

  it("names the find and the element it resolved to", () => {
    expect(describeElementFind({ role: "Button", label: "Save" })).toBe('Button "Save"');
    expect(describeElementFind({ label: "Save" })).toBe('"Save"');
    expect(describeElementFind({ role: "AXTextArea" })).toBe("AXTextArea");
    expect(describeFoundElement(SAVE)).toBe('found Button "Save" (s2:4)');
    expect(describeFoundElement({ token: "s2:5" })).toBe("found the element (s2:5)");
  });

  // The companion checks a token before it delivers anything, so this one
  // refusal means nothing happened and a fresh token is the whole fix. It
  // reaches the tool two ways, and both have to read as the same refusal.
  it("recognises the stale-token refusal from the payload path and the gateway path", () => {
    expect(isSidekickStaleElementRefusal(sidekickControlFailureText({ code: "SIDEKICK_STALE_ELEMENT" }) ?? "")).toBe(
      true,
    );
    expect(isSidekickStaleElementRefusal("node.invoke failed: SIDEKICK_STALE_ELEMENT")).toBe(true);
    expect(isSidekickStaleElementRefusal(sidekickControlFailureText({ code: "SIDEKICK_PAUSED_BY_USER" }) ?? "")).toBe(
      false,
    );
    expect(isSidekickStaleElementRefusal("this action needs the foreground")).toBe(false);
  });

  it("refuses a click or a type that names its target two ways", () => {
    const find = { label: "Save" };
    expect(() => clickParams({ find, element: "e2" })).toThrow(
      "pass find, element or x and y: one way of naming what to click",
    );
    expect(() => clickParams({ find, x: 40, y: 12 })).toThrow("pass find, element or x and y");
    expect(() => typeParams({ text: "hi", find, element: "e1" })).toThrow(
      "pass find or element: one way of naming what to type into",
    );
  });

  // The element is merged in once the lookup answers, so the builder leaves it
  // out; everything else about the call is still settled before anything is
  // sent, which is why a type with no text is refused here.
  it("leaves the element to the lookup and still checks the rest", () => {
    const find = { label: "Save" };
    expect(clickParams({ find, button: "right" })).toEqual({ button: "right" });
    expect(clickParams({ find, foreground: true })).toEqual({ background: false, takeover: true });
    expect(typeParams({ find, text: "March" })).toEqual({ text: "March" });
    expect(() => typeParams({ find })).toThrow("input_type needs text");
  });

  it("still names find as a way in when a click addresses nothing at all", () => {
    expect(() => clickParams({})).toThrow(
      "input_click needs element (a token from ui_snapshot) or x and y in window pixels, or find to name the element",
    );
  });
});

describe("control refusals", () => {
  it("tells the model to ask for the foreground rather than to retry", () => {
    expect(sidekickControlFailureText({ code: "SIDEKICK_TAKEOVER_REQUIRED" })).toBe(
      "this action needs the foreground; ask the user to allow it once in Sidekick (or turn on auto takeover), then retry with foreground: true",
    );
    expect(sidekickControlFailureText({ code: "SIDEKICK_TAKEOVER_REQUIRED", message: "the user denied it" })).toContain(
      "(the user denied it)",
    );
  });

  it("tells the model to wait when the user has taken control", () => {
    expect(sidekickControlFailureText({ code: "SIDEKICK_PAUSED_BY_USER" })).toBe(
      "the user has taken control; wait for them to hand back",
    );
  });

  it("sends the model back to a snapshot after a hand-back and for a stale token", () => {
    expect(sidekickControlFailureText({ code: "SIDEKICK_REOBSERVE_REQUIRED" })).toBe(
      "snapshot the window again before acting",
    );
    expect(sidekickControlFailureText({ code: "SIDEKICK_STALE_ELEMENT" })).toBe(
      "snapshot again, the element token is stale",
    );
  });

  it("keeps the older companion's unverified refusal, with Cua's detail", () => {
    expect(sidekickControlFailureText({ code: "SIDEKICK_ACTION_UNVERIFIED", message: "delivery_failed" })).toBe(
      "Sidekick could not confirm the action took effect (delivery_failed); take a screenshot or snapshot to check before retrying",
    );
  });

  it("gives the two delivery refusals their own next move", () => {
    expect(sidekickControlFailureText({ code: "SIDEKICK_BACKGROUND_UNAVAILABLE" })).toContain(
      "retry with foreground: true, which asks the user to allow it once",
    );
    // Already in the foreground: the same offer again would be a loop.
    expect(sidekickControlFailureText({ code: "SIDEKICK_BACKGROUND_UNAVAILABLE", foreground: true })).toBe(
      "this window did not take that input even in the foreground; click the element or open the menu it lives in instead",
    );
    expect(sidekickControlFailureText({ code: "SIDEKICK_ACTION_FAILED", message: "no accelerator" })).toBe(
      "the action failed before anything was delivered (no accelerator); snapshot the window again and check the target before retrying",
    );
  });

  // Since the Cua upgrade the companion puts the driver's code first in the message (`<code>: <detail>`), with
  // none of Cua's "Next:" advice after it, and three of those codes have a next move of their own.
  it("words a disabled element, a covered drag and a missing option for what each needs next", () => {
    expect(
      sidekickControlFailureText({
        code: "SIDEKICK_ACTION_FAILED",
        message: "element_disabled: the element is disabled",
      }),
    ).toBe(
      "that element is disabled, so nothing was delivered (element_disabled: the element is disabled); something else in the window has to happen first, such as a required field or a choice: snapshot the window to see what, and act on it only once it reads enabled",
    );
    expect(
      sidekickControlMessageFailure(
        "SIDEKICK_ACTION_FAILED: foreground_unavailable: another window covers the drag's start point",
      ),
    ).toBe(
      "the window could not be brought to the front, or another window covers where the drag starts, so nothing was drawn (foreground_unavailable: another window covers the drag's start point); take a screen_capture to see what is in the way, close or move it (or ask the user to), then drag again",
    );
    expect(
      sidekickControlFailureText({
        code: "SIDEKICK_ACTION_FAILED",
        message: 'option_not_found: no option "Huge"; the options are Small, Medium, Large',
      }),
    ).toBe(
      'no option in that list has that text, so nothing was chosen (option_not_found: no option "Huge"; the options are Small, Medium, Large); replace with one of the options named there',
    );
  });

  it("names Change things in a mode refusal, in the seeing half's own words", () => {
    expect(
      sidekickControlFailureText({ code: "SIDEKICK_MODE_REFUSED", mode: "Observe only", needs: "Change things" }),
    ).toBe(
      "the user's Sidekick is in Observe only; this needs Change things or higher; ask the user to raise it, do not retry",
    );
  });

  it("reads a missing operating-system permission in the seeing half's words", () => {
    // The element verbs are where AXIsProcessTrusted() answers no, and an
    // input_* on the same untrusted process meets it too, so the refusal falls
    // through rather than being written twice. Two spellings of one refusal is
    // how an agent learns to retry one of them.
    const said =
      "Sidekick needs the Accessibility permission to read this window. Grant it in System Settings > Privacy & Security > Accessibility, then try again.";
    expect(sidekickControlFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED", message: said })).toBe(
      sidekickScreenFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED", message: said }),
    );
    expect(sidekickControlFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED", message: said })).toContain(
      "do not retry until the user says they have granted it",
    );
    expect(sidekickControlFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED" })).toBe(
      sidekickScreenFailureText({ code: "SIDEKICK_PERMISSION_REQUIRED" }),
    );
  });

  it("passes an unrecognised SIDEKICK_ code through and ignores anything else", () => {
    expect(sidekickControlFailureText({ code: "SIDEKICK_SOMETHING_NEW", message: "nope" })).toBe("nope");
    expect(sidekickControlFailureText({ code: "ETIMEDOUT" })).toBeNull();
  });

  it("hands a Linux node's platform on to the shared refusals, on both paths", () => {
    const code = "SIDEKICK_MODE_REFUSED";
    const fromPayload = sidekickControlPayloadFailure(
      { ok: false, error: { code } },
      "Off",
      "Change things",
      false,
      "linux",
    );
    const fromMessage = sidekickControlMessageFailure(
      `node.invoke failed: ${code}`,
      "Off",
      "Change things",
      false,
      "linux",
    );
    for (const text of [fromPayload, fromMessage]) {
      expect(text).toContain(`"sudo sidekick access change"`);
      expect(text).not.toContain("ask the user to raise it");
    }
    expect(sidekickControlPayloadFailure({ ok: false, error: { code } }, "Off", "Change things")).toContain(
      "ask the user to raise it",
    );
  });

  it("reads a refusal out of the payload and out of a thrown gateway message", () => {
    expect(sidekickControlPayloadFailure({ ok: false, error: { code: "SIDEKICK_PAUSED_BY_USER" } })).toBe(
      "the user has taken control; wait for them to hand back",
    );
    expect(sidekickControlPayloadFailure({ status: "satisfied" })).toBeNull();
    expect(sidekickControlMessageFailure("node.invoke failed: SIDEKICK_STALE_ELEMENT")).toContain(
      "the element token is stale",
    );
    const foregroundKey = sidekickControlMessageFailure(
      "node.invoke failed: SIDEKICK_BACKGROUND_UNAVAILABLE: no accelerator",
      "control",
      undefined,
      true,
    );
    expect(foregroundKey).toContain("did not take that input even in the foreground");
    expect(foregroundKey).toContain("no accelerator");
    expect(foregroundKey).not.toContain("retry with foreground");
    expect(sidekickControlMessageFailure("connection closed")).toBeNull();
  });
});

describe("leg timings", () => {
  it("reads the computer's own numbers and treats an absent one as absent", () => {
    expect(readNodeTookMs({ tookMs: 180 })).toBe(180);
    expect(readNodeTookMs({})).toBeUndefined();
    expect(readNodeTookMs({ tookMs: "180" })).toBeUndefined();
    expect(readNodeTookMs({ tookMs: -1 })).toBeUndefined();
    expect(sidekickLegTiming("action", 412, { tookMs: 180 })).toEqual({
      leg: "action",
      gatewayMs: 412,
      companionMs: 180,
    });
    // Every companion in the field today answers without it, which is why the
    // timing carries the gateway's number alone rather than a substituted zero.
    expect(sidekickLegTiming("action", 412, {})).toEqual({ leg: "action", gatewayMs: 412 });
    expect(sidekickLegTiming("action", 21_400, { tookMs: 21_200, waitedForPersonMs: 20_000 })).toEqual({
      leg: "action",
      gatewayMs: 21_400,
      companionMs: 21_200,
      waitedForPersonMs: 20_000,
    });
  });

  it("says nothing below the threshold and one sentence at it", () => {
    expect(slowLegSentence({ leg: "snapshot", gatewayMs: SIDEKICK_SLOW_LEG_MS - 1 })).toBeNull();
    expect(slowLegSentence({ leg: "snapshot", gatewayMs: SIDEKICK_SLOW_LEG_MS })).toBe(
      "the snapshot took 3.0 s end to end; pass query to narrow it.",
    );
  });

  it("quotes the computer's own number when it sent one, and the gateway's when it did not", () => {
    expect(slowLegSentence({ leg: "snapshot", gatewayMs: 6400, companionMs: 6200 })).toBe(
      "the snapshot took 6.2 s on that computer; pass query to narrow it.",
    );
    expect(slowLegSentence({ leg: "snapshot", gatewayMs: 6400 })).toBe(
      "the snapshot took 6.4 s end to end; pass query to narrow it.",
    );
    // A quick computer on a slow link is the network's problem, and narrowing
    // the query is not the answer to it.
    expect(slowLegSentence({ leg: "snapshot", gatewayMs: 6400, companionMs: 200 })).toBeNull();
  });

  it("asks for a narrower query when there already was one", () => {
    expect(slowLegSentence({ leg: "snapshot", gatewayMs: 4000 }, { hadQuery: true })).toBe(
      "the snapshot took 4.0 s end to end; narrow query further.",
    );
  });

  it("names the verb that was slow to act", () => {
    expect(slowLegSentence({ leg: "action", gatewayMs: 4100, companionMs: 4000 }, { action: "input.click" })).toBe(
      "input.click took 4.0 s on that computer; that computer is slow to act, so carry the check and snapshotAfter on the same call rather than making three.",
    );
  });

  // The takeover prompt on mai stood while somebody read it. That is the
  // person's time, not the computer's, and calling it slow would send an agent
  // working round a machine that answered in a fifth of a second.
  it("takes the person's own wait off before deciding an action was slow", () => {
    expect(
      slowLegSentence({ leg: "action", gatewayMs: 20_400, companionMs: 20_200, waitedForPersonMs: 20_000 }),
    ).toBeNull();
    expect(
      slowLegSentence(
        { leg: "action", gatewayMs: 24_400, companionMs: 24_200, waitedForPersonMs: 20_000 },
        { action: "input.click" },
      ),
    ).toBe(
      "input.click took 4.2 s on that computer; that computer is slow to act, so carry the check and snapshotAfter on the same call rather than making three.",
    );
  });

  it("offers the two cheaper ways of addressing when the lookup was slow", () => {
    expect(slowLegSentence({ leg: "find", gatewayMs: 4300, companionMs: 4200 })).toBe(
      "finding the element took 4.2 s on that computer; a more specific label costs less, and element costs nothing when a token is already in hand.",
    );
  });

  it("calls a check that did not come true a wait, not a slowness", () => {
    expect(slowLegSentence({ leg: "check", gatewayMs: 5000 }, { checkSatisfied: false })).toBe(
      "the check waited 5.0 s end to end; lower verifyTimeoutMs when a shorter wait would do.",
    );
    expect(slowLegSentence({ leg: "check", gatewayMs: 5000 }, { checkSatisfied: true })).toBe(
      "the check took 5.0 s end to end; allow for that in verifyTimeoutMs when you ask again.",
    );
  });

  it("leaves a result alone when no leg had anything to say", () => {
    expect(appendSidekickNotes("the table", [])).toBe("the table");
    expect(
      appendSidekickNotes("the table", ["the snapshot took 6.2 s on that computer; pass query to narrow it."]),
    ).toBe("the table\n\nthe snapshot took 6.2 s on that computer; pass query to narrow it.");
  });
});

describe("describeSidekickStep", () => {
  const CLICK = parseSidekickActionPayload({
    action: "input.click",
    effect: "unverifiable",
    route: "accessibility",
    mode: "background",
    target: { kind: "window", id: 331_942, title: "Untitled - Notepad", element: "e2" },
  });
  const SAVED = { kind: "element_exists", role: "Button", label: "Save" } as const;
  const snapshot = () => parseUiSnapshotPayload(SNAPSHOT_PAYLOAD);

  it("is the action's own line, hint included, when neither was asked for", () => {
    expect(describeSidekickStep({ action: CLICK })).toBe(describeSidekickAction(CLICK));
    expect(describeSidekickStep({ action: CLICK })).toContain(
      "verify with ui_verify or ui_snapshot before relying on it",
    );
  });

  it("carries a satisfied check on the action's own line and drops the hint", () => {
    const text = describeSidekickStep({ action: CLICK, check: { result: { status: "satisfied" }, predicate: SAVED } });
    expect(text).toBe(
      'input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background; check satisfied: Button "Save" is there.',
    );
    // The looking is what just happened, so telling it to go and look is
    // telling it to pay for the round trip twice.
    expect(text).not.toContain("verify with ui_verify");
  });

  it("points an unsatisfied check at the table it is already holding", () => {
    const text = describeSidekickStep({
      action: CLICK,
      check: { result: { status: "unsatisfied" }, predicate: SAVED },
      snapshot: snapshot(),
    });
    expect(text).toContain(
      'check not satisfied: nothing in the window matches Button "Save"; the action has not taken effect or it is named differently, the snapshot below is what is there.',
    );
    expect(text).toContain("index  role      label");
    expect(text).not.toContain("try again");
  });

  it("keeps unknown a third answer, and sends it to look rather than to press", () => {
    const text = describeSidekickStep({
      action: CLICK,
      check: { result: { status: "unknown", reason: "the window went away" }, predicate: SAVED },
    });
    expect(text).toContain(
      'check could not tell whether Button "Save" is there (the window went away); snapshot the window and read it yourself.',
    );
    expect(text).not.toContain("try again");
  });

  // Save closed the window, so the snapshot after it had nothing to read. The
  // action landed; an error here would invite a second press on a button that
  // already worked.
  it("never fails the call for a follow-up that could not be run", () => {
    const text = describeSidekickStep({
      action: CLICK,
      snapshotUnrun: "that display or window is not there any more; list displays or windows again",
    });
    expect(text).toBe(
      [
        'input.click delivered via accessibility (unverifiable) on window 331942 "Untitled - Notepad" (element e2), background.',
        "",
        "the snapshot could not be taken (that display or window is not there any more; list displays or windows again); the action was delivered, so look again rather than sending it a second time.",
      ].join("\n"),
    );
    expect(text).not.toContain("try again");
  });

  it("says both legs when both could not be run", () => {
    const text = describeSidekickStep({
      action: CLICK,
      checkUnrun: "this computer does not offer checking what a window shows (ui.verify)",
      snapshotUnrun: "the user has taken control; wait for them to hand back",
    });
    expect(text).toContain(
      "the check could not be run (this computer does not offer checking what a window shows (ui.verify)) and the snapshot could not be taken (the user has taken control; wait for them to hand back); the action was delivered, so look again rather than sending it a second time.",
    );
  });

  // The token is what the next step needs, and it is the one thing a find does
  // not leave the agent holding unless the line says it.
  it("names what a find found, with its token, before the action's own line", () => {
    const text = describeSidekickStep({
      action: CLICK,
      found: { token: "s00000002:4", role: "Button", label: "Save" },
      check: { result: { status: "satisfied" }, predicate: SAVED },
    });
    expect(text).toBe(
      'found Button "Save" (s00000002:4); input.click delivered via accessibility (unverifiable) on window 331942 ' +
        '"Untitled - Notepad" (element e2), background; check satisfied: Button "Save" is there.',
    );
  });

  it("puts what was slow at the end, after the table", () => {
    const text = describeSidekickStep({
      action: CLICK,
      snapshot: snapshot(),
      notes: ["the snapshot took 6.2 s on that computer; pass query to narrow it."],
    });
    expect(text.endsWith("the snapshot took 6.2 s on that computer; pass query to narrow it.")).toBe(true);
  });
});
