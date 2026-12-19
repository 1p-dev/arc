/**
 * `input_steps` on fake node calls: the steps run in order with a window listing before each one after the
 * first, and the list stops, before anything more is sent, at the first failure, before a click that commits
 * unless it is last, at a window of the same app in front or newly opened, and on the person taking control.
 */
import { describe, expect, it, vi } from "vitest";
import type { LocateCandidate } from "../../browser/locate/candidates.js";
import type { LocateOutcome } from "../../browser/locate/locate.runtime.js";
import type { LocatePage, LocateStep } from "../../browser/locate/questions.js";
import { SIDEKICK_INPUT_PATH_CAP, SIDEKICK_INPUT_REPLACE_CAP } from "../../infra/sidekick-contract.js";
import { readInputSteps } from "./nodes-input.read.js";
import { olderSidekickText, type SidekickFeatures } from "./nodes-sidekick-older.js";
import { type InputStepsDeps, runInputSteps } from "./nodes-steps.js";
import { type CommitAnswer, SidekickSnapshotMemory } from "./nodes-steps.locate.js";
import { windowInFront } from "./nodes-steps.windows.js";

const FORM = { id: 100, title: "Customer - CRM", process: "Crm.exe", pid: 7 };
const DIALOG = { id: 200, title: "Session expiring", process: "Crm.exe", pid: 7 };
const OTHER_APP = { id: 300, title: "Inbox - Mail", process: "Mail.exe", pid: 9 };

const listing = (...rows: object[]) => ({ windows: rows });

/** A Sidekick 1.1.0 on Windows advertises every feature; one from before 1.1.0 advertises none. */
const EVERY_FEATURE: SidekickFeatures = {
  path: true,
  replace: true,
  batched: true,
  windowOwners: true,
  captureShape: true,
  captureInput: true,
};
const NO_FEATURE: SidekickFeatures = {
  path: false,
  replace: false,
  batched: false,
  windowOwners: false,
  captureShape: false,
  captureInput: false,
};

/** A drag along a path, which a Sidekick from before 1.1.0 does not take. */
const TWO_POINTS = [
  { x: 1, y: 2 },
  { x: 3, y: 4 },
];

/** How `windowInFront` reads a listing: with the owner fields, or by the same-app rule alone. */
const OWNERS = { owners: true };
const SAME_APP = { owners: false };

const FORM_SNAPSHOT = {
  window: { id: 100, title: "Customer - CRM", process: "Crm.exe" },
  snapshotId: "s1",
  elements: [
    { token: "s1:1", index: 1, role: "Pane", label: "Customer" },
    { token: "s1:2", index: 2, role: "Edit", label: "First name", parentIndex: 1 },
    { token: "s1:3", index: 3, role: "Edit", label: "Email", parentIndex: 1 },
    { token: "s1:4", index: 4, role: "Button", label: "Save", parentIndex: 1 },
    { token: "s1:5", index: 5, role: "Button", label: "Send invoice", parentIndex: 1 },
  ],
  totalElementCount: 5,
};

/** The same window read again, after something changed it: the same controls under a newer snapshot's tokens. */
const relooked = (id: string) => ({
  ...FORM_SNAPSHOT,
  snapshotId: id,
  elements: FORM_SNAPSHOT.elements.map((element) => ({ ...element, token: element.token.replace("s1", id) })), // secret-scan-ok: fake tokens
});

const DIALOG_SNAPSHOT = {
  window: { id: 200, title: "Session expiring", process: "Crm.exe" },
  snapshotId: "s9",
  elements: [{ token: "s9:1", index: 1, role: "Button", label: "Stay signed in" }],
};

const acted = (action: string, effect = "unverifiable") => ({
  action,
  effect,
  route: "accessibility",
  mode: "background",
  target: { kind: "window", id: 100, title: "Customer - CRM" },
});

const refused = (code: string, text: string) => Object.assign(new Error(text), { code });

type Respond = (command: string, params: Record<string, unknown>, served: number) => unknown;

/**
 * A computer that answers from `respond`, given how many times that command was served before, and records
 * every call. The locator and the commit question are stubs a test fills in.
 */
function computer(respond: Respond) {
  const calls: Array<{ command: string; params: Record<string, unknown>; leg: string }> = [];
  const served = new Map<string, number>();
  const memory = new SidekickSnapshotMemory();
  const locate = vi.fn(
    async (_steps: LocateStep[], _candidates: LocateCandidate[], _page: LocatePage): Promise<LocateOutcome> => ({
      decisions: [],
      route: "none",
      candidateCount: 0,
      calls: 0,
    }),
  );
  const commits = vi.fn(async (_page: unknown, _control: LocateCandidate): Promise<CommitAnswer> => null);
  const deps: InputStepsDeps = {
    call: async (command, params, leg) => {
      calls.push({ command, params, leg });
      const count = served.get(command) ?? 0;
      served.set(command, count + 1);
      const payload = await respond(command, params, count);
      return { payload, timing: { leg, gatewayMs: 4 } };
    },
    undeclared: () => null,
    features: EVERY_FEATURE,
    refusal: (err) => {
      const code = (err as { code?: string }).code;
      return { text: err instanceof Error ? err.message : String(err), ...(code ? { code } : {}) };
    },
    locate,
    commits,
    memory,
    nodeId: "pc-1",
    now: () => 0,
  };
  return { deps, calls, locate, commits, memory };
}

/** A form behind which nothing else of the app is open, where every action is delivered. */
const quietForm: Respond = (command) => {
  if (command === "windows.list") {
    return listing(FORM, OTHER_APP);
  }
  if (command === "ui.snapshot") {
    return FORM_SNAPSHOT;
  }
  return acted(command);
};

const steps = (list: object[]) => readInputSteps({ steps: list });

const FILL_AND_SAVE = [
  { kind: "type", element: "s1:2", text: "Ada" },
  { kind: "type", element: "s1:3", text: "ada@example.com" },
  { kind: "click", element: "s1:4" },
];

describe("input_steps", () => {
  it("runs the steps in order, watching the windows before each one after the first and not after the last", async () => {
    const { deps, calls } = computer(quietForm);
    const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

    expect(calls.map((call) => `${call.leg} ${call.command}`)).toEqual([
      "windows windows.list",
      "action input.type",
      "windows windows.list",
      "action input.type",
      "windows windows.list",
      "action input.click",
    ]);
    // Every step but the last is sent batched: another follows at once.
    expect(calls[1].params).toEqual({ window: 100, text: "Ada", element: "s1:2", batched: true });
    expect(calls[3].params).toMatchObject({ batched: true });
    expect(calls[5].params).toEqual({ window: 100, element: "s1:4" });
    expect(result.details.ok).toBe(true);
    expect(result.text).toContain("1. input.type delivered via accessibility (unverifiable)");
    expect(result.text).toContain("3. input.click delivered");
    expect(result.text).toContain("verify with ui_verify or ui_snapshot before relying on it");
    // Every listing is a timed leg, named for the step it ran before.
    expect(result.details.timings).toEqual([
      { leg: "windows", gatewayMs: 4 },
      { leg: "action", gatewayMs: 4, step: 1 },
      { leg: "windows", gatewayMs: 4, step: 2 },
      { leg: "action", gatewayMs: 4, step: 2 },
      { leg: "windows", gatewayMs: 4, step: 3 },
      { leg: "action", gatewayMs: 4, step: 3 },
    ]);
  });

  it("stops at the first step that fails and sends nothing after it", async () => {
    const { deps, calls } = computer((command, params, served) => {
      if (command === "input.type" && served === 1) {
        throw refused("SIDEKICK_ACTION_FAILED", "the action failed before anything was delivered");
      }
      return quietForm(command, params, served);
    });
    const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

    expect(calls.filter((call) => call.command === "input.click")).toEqual([]);
    expect(result.details.ok).toBe(false);
    expect(result.text).toContain("2. type s1:3: failed, the action failed before anything was delivered");
    expect(result.text).toContain("3. click s1:4: not run.");
    expect(result.text).toContain(
      "Stopped at step 2. 1 step did not run. Look at the window again before acting, and send only what is still to do, never the whole list again.",
    );
  });

  it("stops on an action the computer could not confirm was delivered", async () => {
    const { deps, calls } = computer((command, params, served) =>
      command === "input.type" ? acted("input.type", "suspected_noop") : quietForm(command, params, served),
    );
    const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

    expect(calls.filter((call) => call.leg === "action")).toHaveLength(1);
    expect(result.text).toContain("1. type s1:2: failed, Sidekick could not confirm the action took effect");
  });

  it("sends a replace and a drag along a path as the companion takes them, batched but for the last", async () => {
    const path = [
      { x: 10, y: 10 },
      { x: 90, y: 10 },
      { x: 90, y: 90 },
    ];
    const { deps, calls } = computer(quietForm);
    const result = await runInputSteps(deps, {
      window: "100",
      steps: steps([
        { kind: "type", element: "s1:2", text: "", replace: true },
        { kind: "drag", dragPath: path, durationMs: 900 },
      ]),
    });

    const actions = calls.filter((call) => call.leg === "action");
    expect(actions.map((call) => call.params)).toEqual([
      { window: 100, text: "", replace: true, element: "s1:2", batched: true },
      { window: 100, path, durationMs: 900, background: false, takeover: true },
    ]);
    expect(result.details.ok).toBe(true);
  });

  // A Sidekick from before 1.1.0 advertises no feature caps, and would type a replace's text after the field's old
  // value: a list with a replace or a path step is answered before anything at all is sent to it.
  it("sends nothing at all for a list with a step the computer's Sidekick is too old for", async () => {
    for (const [older, param, cap] of [
      [{ kind: "type", element: "s1:2", text: "Ada", replace: true }, "replace", SIDEKICK_INPUT_REPLACE_CAP],
      [{ kind: "drag", dragPath: TWO_POINTS }, "dragPath", SIDEKICK_INPUT_PATH_CAP],
    ] as const) {
      const { deps, calls } = computer(quietForm);
      deps.features = NO_FEATURE;
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([{ kind: "click", element: "s1:4" }, older]),
      });

      expect(calls).toEqual([]);
      expect(result.text).toBe(olderSidekickText(param));
      expect(result.text).toMatch(/^update Sidekick \(1\.1\.0 or later\)/);
      expect(result.text).toContain(cap);
      expect(result.details).toMatchObject({ status: "unsupported", step: 2, param, cap });
    }
  });

  it("reads each feature on its own: a computer with replace and not path is sent the one and refused the other", async () => {
    const { deps, calls } = computer(quietForm);
    deps.features = { ...NO_FEATURE, replace: true };
    const replaced = await runInputSteps(deps, {
      window: "100",
      steps: steps([{ kind: "type", element: "s1:2", text: "Ada", replace: true }]),
    });
    expect(calls.filter((call) => call.leg === "action").map((call) => call.params)).toEqual([
      { window: 100, text: "Ada", replace: true, element: "s1:2" },
    ]);
    expect(replaced.details.ok).toBe(true);

    calls.length = 0;
    const drawn = await runInputSteps(deps, {
      window: "100",
      steps: steps([{ kind: "drag", dragPath: TWO_POINTS }]),
    });
    expect(calls).toEqual([]);
    expect(drawn.text).toBe(olderSidekickText("dragPath"));
  });

  it("runs everything else on a Sidekick older than 1.1.0, unbatched, by the same-app rule", async () => {
    const { deps, calls } = computer(quietForm);
    deps.features = NO_FEATURE;
    const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

    expect(result.details.ok).toBe(true);
    for (const call of calls.filter((leg) => leg.leg === "action")) {
      expect(call.params).not.toHaveProperty("batched");
    }

    // Owner fields from a computer that does not advertise them are not read: a window of the app in front stops
    // the list as it would on a Mac, where the advertised fields would have let it run.
    const fields = (command: string, params: Record<string, unknown>, served: number) =>
      command === "windows.list"
        ? listing({ ...DIALOG, enabled: true }, { ...FORM, enabled: true })
        : quietForm(command, params, served);
    const older = computer(fields);
    older.deps.features = NO_FEATURE;
    const stopped = await runInputSteps(older.deps, { window: "100", steps: steps(FILL_AND_SAVE) });
    expect(older.calls.filter((call) => call.leg === "action")).toEqual([]);
    expect(stopped.text).toContain(
      '1. type s1:2: not sent, another window of this app, "Session expiring" (window 200)',
    );
    const newer = computer(fields);
    expect((await runInputSteps(newer.deps, { window: "100", steps: steps(FILL_AND_SAVE) })).details.ok).toBe(true);
  });

  it("names a replace as one in its line", async () => {
    const { deps } = computer((command, params, served) => {
      if (command === "input.type") {
        throw refused("SIDEKICK_ACTION_FAILED", "that element is disabled, so nothing was delivered");
      }
      return quietForm(command, params, served);
    });
    const result = await runInputSteps(deps, {
      window: "100",
      steps: steps([{ kind: "type", element: "s1:2", text: "Ada", replace: true }]),
    });
    expect(result.text).toContain("1. replace s1:2: failed, that element is disabled, so nothing was delivered");
  });

  it.each([
    ["SIDEKICK_PAUSED_BY_USER", "the user has taken control; wait for them to hand back"],
    ["SIDEKICK_TAKEOVER_REQUIRED", "this action needs the foreground; ask the user to allow it once"],
    ["SIDEKICK_REOBSERVE_REQUIRED", "snapshot the window again before acting"],
  ])("ends on %s, says why, and asks the computer nothing more", async (code, said) => {
    const { deps, calls } = computer((command, params, served) => {
      if (command === "input.type" && served === 1) {
        throw refused(code, said);
      }
      return quietForm(command, params, served);
    });
    const result = await runInputSteps(deps, {
      window: "100",
      steps: steps(FILL_AND_SAVE),
      snapshot: {},
    });

    expect(result.text).toContain(`2. type s1:3: failed, ${said}`);
    // The snapshot it asked for is not taken while the person holds the computer.
    expect(calls.map((call) => call.command).slice(-1)).toEqual(["input.type"]);
    expect(result.details.snapshot).toBeUndefined();
  });

  it("finds a step named by find once more after a stale token, and never retries a token it was given", async () => {
    const byFind = computer((command, params, served) => {
      if (command === "input.click" && served === 0) {
        throw refused("SIDEKICK_STALE_ELEMENT", "snapshot again, the element token is stale");
      }
      if (command === "ui.snapshot") {
        return served === 0 ? FORM_SNAPSHOT : relooked("s2");
      }
      return quietForm(command, params, served);
    });
    const found = await runInputSteps(byFind.deps, {
      window: "100",
      steps: steps([{ kind: "click", find: { role: "Button", label: "Save" } }]),
    });
    expect(byFind.calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
      "s1:4",
      "s2:4",
    ]);
    expect(found.details.ok).toBe(true);

    const heldElement = computer((command, params, served) => {
      if (command === "input.click") {
        throw refused("SIDEKICK_STALE_ELEMENT", "snapshot again, the element token is stale");
      }
      return quietForm(command, params, served);
    });
    const held = await runInputSteps(heldElement.deps, {
      window: "100",
      steps: steps([{ kind: "click", element: "s1:4" }]),
    });
    expect(heldElement.calls.filter((call) => call.leg === "action")).toHaveLength(1);
    expect(held.text).toContain("1. click s1:4: failed, snapshot again, the element token is stale");
  });

  describe("a click that commits", () => {
    const send = [
      { kind: "click", find: { label: "Send invoice" } },
      { kind: "type", element: "s1:2", text: "Ada" },
    ];

    it("is not pressed before the last step, and nothing after it runs", async () => {
      const { deps, calls, commits } = computer(quietForm);
      commits.mockResolvedValue({
        commits: 'Button "Send invoice" would commit (pay, subscribe, sign up or start a trial)',
      });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: readInputSteps({ steps: [send[0], { kind: "key", keys: "tab" }] }),
      });

      expect(calls.filter((call) => call.leg === "action")).toEqual([]);
      expect(commits).toHaveBeenCalledWith(
        { title: "Customer - CRM", url: "" },
        expect.objectContaining({ ref: "s1:5", role: "Button", label: "Send invoice", section: 'Pane "Customer"' }),
      );
      expect(result.text).toContain(
        '1. click "Send invoice": not sent, Button "Send invoice" would commit (pay, subscribe, sign up or start a trial), so it was not pressed. A step that may commit runs only as the last step of a list: send it on its own, or last.',
      );
      expect(result.text).toContain("2. key tab: not run.");
    });

    it("is not pressed before the last step when nothing can tell whether it commits", async () => {
      const { deps, calls, commits } = computer(quietForm);
      commits.mockResolvedValue({ unchecked: "no decision model is connected to ask" });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: readInputSteps({ steps: [send[0], { kind: "key", keys: "tab" }] }),
      });
      expect(calls.filter((call) => call.leg === "action")).toEqual([]);
      expect(result.text).toContain(
        "it could not be checked that it does not commit (no decision model is connected to ask), so it was not pressed",
      );
    });

    it("is not asked of a click on a point, which has no element to read: it is sent as given", async () => {
      // A canvas: pick a spot, then draw, in one list. The commit question is for elements.
      const { deps, calls, commits } = computer(quietForm);
      const result = await runInputSteps(deps, {
        window: "100",
        steps: readInputSteps({
          capture: "cap-17",
          steps: [
            { kind: "click", x: 600, y: 288 },
            { kind: "drag", dragPath: TWO_POINTS },
          ],
        }),
      });
      expect(commits).not.toHaveBeenCalled();
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params)).toEqual([
        { window: 100, x: 600, y: 288, capture: "cap-17", batched: true },
        expect.objectContaining({ window: 100, path: TWO_POINTS, capture: "cap-17" }),
      ]);
      expect(result.text.split("\n")[0]).toMatch(/^1\. input\.click delivered/);
      expect(result.details.ok).toBe(true);
    });

    it("runs as the last step without asking", async () => {
      const { deps, commits } = computer(quietForm);
      commits.mockResolvedValue({ commits: "would commit" });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([send[1], { kind: "click", element: "s1:5" }]),
      });
      expect(commits).not.toHaveBeenCalled();
      expect(result.details.ok).toBe(true);
    });

    it("is asked about a token by the words of the snapshot the run read it from, and stopped when there is none", async () => {
      const unknown = computer(quietForm);
      const stopped = await runInputSteps(unknown.deps, {
        window: "100",
        steps: steps([{ kind: "click", element: "s1:5" }, send[1]]),
      });
      expect(unknown.commits).not.toHaveBeenCalled();
      expect(stopped.text).toContain(
        "1. click s1:5: not sent, element s1:5 is in no snapshot this run has read, so it could not be checked that it does not commit",
      );

      const seen = computer(quietForm);
      // The computer names a window by a string, so the snapshot a run remembers does.
      seen.memory.remember("pc-1", { ...FORM_SNAPSHOT, window: { ...FORM_SNAPSHOT.window, id: "100" } } as never);
      await runInputSteps(seen.deps, { window: "100", steps: steps([{ kind: "click", element: "s1:5" }, send[1]]) });
      expect(seen.commits).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ref: "s1:5", label: "Send invoice" }),
      );
    });
  });

  describe("the window guard", () => {
    it("refuses before step 1 while a window of the same app is in front, and shows it", async () => {
      const { deps, calls } = computer((command, params) => {
        if (command === "windows.list") {
          return listing(DIALOG, FORM);
        }
        if (command === "ui.snapshot") {
          return params.window === 200 ? DIALOG_SNAPSHOT : FORM_SNAPSHOT;
        }
        return acted(command);
      });
      const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE), snapshot: {} });

      expect(calls.map((call) => `${call.leg} ${call.command} ${JSON.stringify(call.params.window ?? "")}`)).toEqual([
        'windows windows.list ""',
        "dialog ui.snapshot 200",
      ]);
      expect(result.text).toContain(
        '1. type s1:2: not sent, another window of this app, "Session expiring" (window 200), is in front of this one, so nothing was sent. If it is a dialog, answer it first; if it is only a tool window, close it or send these steps to that window.',
      );
      expect(result.text).toContain('"Session expiring" (window 200), the window the steps stopped for:');
      expect(result.text).toContain("Stay signed in");
      expect(result.details.dialog).toEqual({ id: "200", title: "Session expiring" });
    });

    it("lets a list act on the window in front itself", async () => {
      const { deps, calls } = computer((command) =>
        command === "windows.list" ? listing(DIALOG, FORM) : acted(command),
      );
      const result = await runInputSteps(deps, {
        window: "200",
        steps: steps([{ kind: "click", element: "s9:1" }]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.map((call) => call.command)).toEqual(["windows.list", "input.click"]);
    });

    it("is not stopped by a window of the same app behind it, or another app's in front", async () => {
      for (const order of [listing(FORM, DIALOG), listing(OTHER_APP, FORM)]) {
        const { deps } = computer((command) => (command === "windows.list" ? order : acted(command)));
        const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });
        expect(result.details.ok).toBe(true);
      }
    });

    it("stops before the next step when the app opens a window, and shows it", async () => {
      const { deps, calls } = computer((command, params, served) => {
        if (command === "windows.list") {
          // A dialog that opens behind would not be in front, and still stops the list.
          return served === 0 ? listing(FORM) : listing(FORM, DIALOG);
        }
        if (command === "ui.snapshot") {
          return DIALOG_SNAPSHOT;
        }
        return acted(command);
      });
      const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

      expect(calls.filter((call) => call.leg === "action")).toHaveLength(1);
      expect(result.text).toContain(
        '2. type s1:3: not sent, a new window of this app appeared, "Session expiring" (window 200): deal with it first.',
      );
      expect(result.text).toContain("Stay signed in");
    });

    it("stops when the window it acts on has closed", async () => {
      const { deps } = computer((command, _params, served) =>
        command === "windows.list" ? (served === 0 ? listing(FORM) : listing(OTHER_APP)) : acted(command),
      );
      const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });
      expect(result.text).toContain("2. type s1:3: not sent, window 100 closed after step 1.");
    });

    it("is one function of the list and the target: same app in front of it, nothing else", () => {
      const rows = [
        { id: "200", pid: 7 },
        { id: "100", pid: 7 },
        { id: "300", pid: 9 },
      ];
      expect(windowInFront(rows, "100", SAME_APP)).toEqual({ kind: "same-app", window: { id: "200", pid: 7 } });
      expect(windowInFront(rows, "200", SAME_APP)).toBeNull();
      expect(windowInFront(rows, "300", SAME_APP)).toBeNull();
      expect(windowInFront(rows, "999", SAME_APP)).toBeNull();
      // A listing without the owner fields reads the same however the computer advertised.
      expect(windowInFront(rows, "100", OWNERS)).toEqual({ kind: "same-app", window: { id: "200", pid: 7 } });
      // Without process ids, the program's name says which app a window is.
      expect(
        windowInFront(
          [
            { id: "2", process: "crm.exe" },
            { id: "1", process: "Crm.exe" },
          ],
          "1",
          SAME_APP,
        ),
      ).toEqual({ kind: "same-app", window: { id: "2", process: "crm.exe" } });
    });

    // Windows on Sidekick 1.1.0, which advertises `sidekick.windows:owner`: each window's enabled state and owner,
    // which say exactly when a window is under a dialog. Only that stops a list there; macOS and an older companion
    // keep the same-app rule above.
    describe("with each window's owner and enabled state", () => {
      it("stops for a dialog the target owns, through a chain of owners, and for an owned window in front", () => {
        const dialog = { id: "200", pid: 7, enabled: true, owner: "100" };
        expect(windowInFront([dialog, { id: "100", pid: 7, enabled: false }], "100", OWNERS)).toEqual({
          kind: "dialog",
          window: dialog,
        });
        // A prompt opened by the dialog the form opened is still the form's.
        const prompt = { id: "250", pid: 7, enabled: true, owner: "200" };
        expect(
          windowInFront([prompt, { ...dialog, enabled: false }, { id: "100", pid: 7, enabled: false }], "100", OWNERS),
        ).toEqual({ kind: "dialog", window: prompt });
        const palette = { id: "300", pid: 7, enabled: true, owner: "100" };
        expect(windowInFront([palette, { id: "100", pid: 7, enabled: true }], "100", OWNERS)).toEqual({
          kind: "owned",
          window: palette,
        });
      });

      it("stops for a target that takes no input even when its dialog is not listed", () => {
        expect(windowInFront([{ id: "100", pid: 7, enabled: false }], "100", OWNERS)).toEqual({ kind: "disabled" });
        // Not advertised, the same row is judged by the same-app rule, which finds nothing in front.
        expect(windowInFront([{ id: "100", pid: 7, enabled: false }], "100", SAME_APP)).toBeNull();
        // A modal shown with no owner is named as the companion names it: an enabled window of the app in front.
        const unowned = { id: "200", pid: 7, enabled: true };
        expect(windowInFront([unowned, { id: "100", pid: 7, enabled: false }], "100", OWNERS)).toEqual({
          kind: "dialog",
          window: unowned,
        });
      });

      it("is not stopped by another window of the same app that the target does not own", () => {
        const secondDocument = { id: "200", pid: 7, enabled: true };
        expect(windowInFront([secondDocument, { id: "100", pid: 7, enabled: true }], "100", OWNERS)).toBeNull();
        expect(windowInFront([secondDocument, { id: "100", pid: 7, enabled: true }], "100", SAME_APP)).toEqual({
          kind: "same-app",
          window: secondDocument,
        });
        // An owner chain that loops is read once round, not for ever.
        expect(
          windowInFront(
            [
              { id: "400", pid: 7, enabled: true, owner: "500" },
              { id: "500", pid: 7, enabled: true, owner: "400" },
              { id: "100", pid: 7, enabled: true },
            ],
            "100",
            OWNERS,
          ),
        ).toBeNull();
      });

      it("reads both fields off the listing, and stops a list for a dialog with the dialog's own words", async () => {
        const { deps, calls } = computer((command, params) => {
          if (command === "windows.list") {
            return listing({ ...DIALOG, enabled: true, owner: 100 }, { ...FORM, enabled: false });
          }
          if (command === "ui.snapshot") {
            return params.window === 200 ? DIALOG_SNAPSHOT : FORM_SNAPSHOT;
          }
          return acted(command);
        });
        const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

        expect(calls.filter((call) => call.leg === "action")).toEqual([]);
        expect(result.text).toContain(
          '1. type s1:2: not sent, a dialog, "Session expiring" (window 200), is open over this window, so nothing was sent: answer it first. It is shown below.',
        );
        expect(result.text).toContain("Stay signed in");
      });

      it("says to look at the screen when the window takes no input and no dialog is listed", async () => {
        const { deps, calls } = computer((command) =>
          command === "windows.list" ? listing({ ...FORM, enabled: false }) : acted(command),
        );
        const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });

        expect(calls.map((call) => call.command)).toEqual(["windows.list"]);
        expect(result.text).toContain(
          "1. type s1:2: not sent, this window takes no input right now, which is how Windows marks a window under a dialog, so nothing was sent. The dialog is not in the window list (it may have no title): take a screen_capture to see it, and answer it first.",
        );
        expect(result.details.dialog).toBeUndefined();
      });

      it("acts on its window with a second window of the same app in front that it does not own", async () => {
        const { deps } = computer((command) =>
          command === "windows.list"
            ? listing({ ...DIALOG, enabled: true }, { ...FORM, enabled: true })
            : acted(command),
        );
        const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE) });
        expect(result.details.ok).toBe(true);
      });
    });
  });

  describe("find in words", () => {
    const words = [
      { kind: "type", find: "the first name field", text: "Ada" },
      { kind: "type", find: "the email field", text: "ada@example.com" },
      { kind: "click", find: "the Save button" },
    ];

    /** A locator that picks by the label a test names for each phrase, whatever snapshot the tokens are from. */
    function locator(decide: (step: LocateStep) => string | null) {
      return async (wanted: LocateStep[], candidates: LocateCandidate[]): Promise<LocateOutcome> => ({
        decisions: wanted.map((step) => {
          const label = decide(step);
          const candidate = candidates.find((entry) => entry.label === label);
          return candidate
            ? { kind: "act" as const, candidate, p: 0.9, via: "judgement" as const }
            : {
                kind: "unsure" as const,
                options: candidates.slice(0, 2).map((option) => ({ candidate: option, p: 0.4 })),
              };
        }),
        route: "judgement",
        model: "typesafe/jev-1.13.0",
        candidateCount: candidates.length,
        calls: 1,
      });
    }

    const byWords = (step: LocateStep): string | null =>
      step.find.includes("first")
        ? "First name"
        : step.find.includes("email")
          ? "Email"
          : step.find.includes("Save")
            ? "Save"
            : null;

    it("locates every find of one look at once, and keeps the look while confirmed typing changes nothing else", async () => {
      const { deps, calls, locate } = computer((command, params, served) =>
        command === "input.type" ? acted("input.type", "confirmed") : quietForm(command, params, served),
      );
      locate.mockImplementation(locator(byWords));
      const result = await runInputSteps(deps, { window: "100", steps: steps(words) });

      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(1);
      expect(locate).toHaveBeenCalledTimes(1);
      const [asked, candidates, page] = locate.mock.calls[0];
      expect(asked).toEqual([
        { kind: "type", find: "the first name field" },
        { kind: "type", find: "the email field" },
        { kind: "click", find: "the Save button" },
      ]);
      // The window's own controls, not the window, with their labelled parent as the section.
      expect(candidates.map((candidate) => candidate.ref)).toEqual(["s1:1", "s1:2", "s1:3", "s1:4", "s1:5"]);
      expect(page).toEqual({
        title: "Customer - CRM",
        url: "",
        content: 'Pane "Customer"\nEdit "First name"\nEdit "Email"\nButton "Save"\nButton "Send invoice"',
      });
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s1:3",
        "s1:4",
      ]);
      expect(result.text).toContain(
        '1. found Edit "First name" (s1:2) for "the first name field" (typesafe/jev-1.13.0, 0.90); input.type confirmed',
      );
    });

    it("reads the window again after a step that may have changed it, so a later page's controls are found", async () => {
      const { deps, calls, locate } = computer((command, params, served) => {
        if (command === "ui.snapshot") {
          return served === 0 ? FORM_SNAPSHOT : relooked("s2");
        }
        return quietForm(command, params, served);
      });
      locate.mockImplementation(locator(byWords));
      await runInputSteps(deps, { window: "100", steps: steps(words) });

      // Unconfirmed typing may have gone anywhere: each step after it is found in a fresh look.
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(3);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s2:3",
        "s2:4",
      ]);
    });

    it("refuses a step no one element clearly answers, names the closest, and stops", async () => {
      const { deps, calls, locate } = computer(quietForm);
      locate.mockImplementation(locator(() => null));
      const result = await runInputSteps(deps, { window: "100", steps: steps(words) });

      expect(calls.filter((call) => call.leg === "action")).toEqual([]);
      expect(result.text).toContain(
        '1. type "the first name field": not sent, no one element clearly matches "the first name field", so nothing was sent. Closest: Pane "Customer" (s1:1) 0.40; Edit "First name" (s1:2) 0.40. Pass the one you mean as element, or name it in the window\'s own words.',
      );
      expect(result.text).toContain('3. click "the Save button": not run.');
    });
  });

  describe("a read kept across a replace", () => {
    const replaceWords = [
      { kind: "type", find: "the first name field", text: "Ada", replace: true },
      { kind: "type", find: "the email field", text: "ada@example.com", replace: true },
      { kind: "click", find: "the Save button" },
    ];

    /** A locator that picks by label, whatever snapshot the tokens are from. */
    const byLabel = async (wanted: LocateStep[], candidates: LocateCandidate[]): Promise<LocateOutcome> => ({
      decisions: wanted.map((step) => {
        const label = step.find.includes("first") ? "First name" : step.find.includes("email") ? "Email" : "Save";
        const candidate = candidates.find((entry) => entry.label === label);
        return candidate
          ? { kind: "act" as const, candidate, p: 0.9, via: "judgement" as const }
          : { kind: "unsure" as const, options: [] };
      }),
      route: "judgement",
      candidateCount: candidates.length,
      calls: 1,
    });

    /** Reads of the form: the first as `s1`, each later one under newer tokens. */
    const rereads: Respond = (command, params, served) =>
      command === "ui.snapshot"
        ? served === 0
          ? FORM_SNAPSHOT
          : relooked(`s${served + 1}`)
        : quietForm(command, params, served);

    it("serves each field after an unverifiable replace written to a text field, re-reads for the click", async () => {
      const { deps, calls, locate } = computer(rereads);
      locate.mockImplementation(byLabel);
      const result = await runInputSteps(deps, { window: "100", steps: steps(replaceWords) });

      expect(result.details.ok).toBe(true);
      // One read and one locate serve both fields; the click is found in a read of its own.
      expect(calls.map((call) => `${call.leg} ${call.command}`)).toEqual([
        "windows windows.list",
        "find ui.snapshot",
        "action input.type",
        "windows windows.list",
        "action input.type",
        "windows windows.list",
        "find ui.snapshot",
        "action input.click",
      ]);
      expect(locate).toHaveBeenCalledTimes(2);
      expect(locate.mock.calls[1][0]).toEqual([{ kind: "click", find: "the Save button" }]);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s1:3",
        "s2:4",
      ]);
      // The step still says it could not be read back: keeping the read claims nothing about the value.
      expect(result.text).toContain("input.type delivered via accessibility (unverifiable)");
    });

    it("serves {role, label} fields from one whole read, and reads again for the click", async () => {
      const { deps, calls } = computer(rereads);
      await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
          { kind: "click", find: { label: "Save" } },
        ]),
      });
      const reads = calls.filter((call) => call.command === "ui.snapshot");
      expect(reads).toHaveLength(2);
      // The first is whole, since later steps are found in it; the last step's own may be scoped.
      expect(reads[0].params.query).toBeUndefined();
      expect(reads[1].params.query).toBe("Save");
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s1:3",
        "s2:4",
      ]);
    });

    /** A read of the window under newer tokens: the same controls, as a later read after a redraw names them. */
    const retoken = (snapshot: typeof FORM_SNAPSHOT, id: string) => ({
      ...snapshot,
      snapshotId: id,
      elements: snapshot.elements.map((element) => ({ ...element, token: element.token.replace("s1", id) })), // secret-scan-ok: fake tokens
    });

    /** The form with one more field, "Country text", under the given parents, outermost first. */
    const nested = (parents: readonly string[], fieldRole: string): typeof FORM_SNAPSHOT => ({
      ...FORM_SNAPSHOT,
      elements: [
        ...FORM_SNAPSHOT.elements,
        ...parents.map((role, at) => ({
          token: `s1:${10 + at}`,
          index: 10 + at,
          role,
          label: "Country",
          parentIndex: at === 0 ? 1 : 9 + at,
        })),
        {
          token: "s1:7",
          index: 7,
          role: fieldRole,
          label: "Country text",
          parentIndex: parents.length > 0 ? 9 + parents.length : 1,
        },
      ],
    });

    const FIELD_CASES: Array<[parents: string[], role: string, reads: number]> = [
      // A choice anywhere above the field, or the field itself, may be chosen by the write: read again.
      [["ComboBox"], "Edit", 2],
      [["ComboBox", "Group"], "Edit", 2],
      [["ComboBox", "Pane", "Custom"], "Edit", 2],
      [["List"], "Edit", 2],
      [["Spinner"], "Edit", 2],
      [["Menu"], "Edit", 2],
      [["DatePicker"], "Edit", 2],
      [["AXComboBox", "AXGroup"], "AXTextField", 2],
      [["AXPopUpButton"], "AXTextField", 2],
      [["AXIncrementor"], "AXTextField", 2],
      [[], "ComboBox", 2],
      [[], "AXDateField", 2],
      // A plain text field under plain containers leaves the window as read.
      [["Group"], "Edit", 1],
      [["AXGroup", "AXScrollArea"], "AXTextArea", 1],
      [[], "Document", 1],
    ];

    it.each(FIELD_CASES)("replace under %j into %s: %i read(s)", async (parents, role, reads) => {
      const form = nested(parents, role);
      const { deps, calls } = computer((command, params, served) => {
        if (command === "ui.snapshot") {
          return served === 0 ? form : retoken(form, `s${served + 1}`);
        }
        return command === "input.type" ? acted("input.type", "confirmed") : quietForm(command, params, served);
      });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role, label: "Country text" }, text: "US", replace: true },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(reads);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:7",
        reads === 1 ? "s1:3" : "s2:3",
      ]);
    });

    it("finds a click that is not the last step in a fresh whole read and asks about it there", async () => {
      const { deps, calls, commits } = computer(rereads);
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
          { kind: "click", find: { label: "Save" } },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(true);
      // A replace straight before a click is not widened: no replace follows it in a run.
      expect(calls.filter((call) => call.command === "ui.snapshot").map((call) => call.params.query)).toEqual([
        "First name",
        undefined,
        "Email",
      ]);
      expect(commits).toHaveBeenCalledTimes(1);
      expect(commits).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ ref: "s2:4", section: 'Pane "Customer"' }),
      );
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s2:4",
        "s3:3",
      ]);
    });

    it("reads only a slice for typed keys, though a replace follows", async () => {
      const { deps, calls } = computer(rereads);
      await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada" },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(calls.filter((call) => call.command === "ui.snapshot").map((call) => call.params.query)).toEqual([
        "First name",
        "Email",
      ]);
    });

    it("asks about a click after confirmed typing in a fresh whole read, though a replace follows", async () => {
      const { deps, calls, commits } = computer((command, params, served) =>
        command === "input.type" ? acted("input.type", "confirmed") : rereads(command, params, served),
      );
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada" },
          { kind: "click", find: { label: "Save" } },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(true);
      const reads = calls.filter((call) => call.command === "ui.snapshot");
      expect(reads[0].params.query).toBe("First name");
      expect(reads[1].params.query).toBeUndefined();
      expect(commits).toHaveBeenCalledTimes(1);
      expect(commits).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ref: "s2:4" }));
    });

    it("finds a click named in words after confirmed typing in a fresh read, and asks about it there", async () => {
      const { deps, calls, commits, locate } = computer((command, params, served) =>
        command === "input.type" ? acted("input.type", "confirmed") : rereads(command, params, served),
      );
      locate.mockImplementation(byLabel);
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: "the first name field", text: "Ada" },
          { kind: "click", find: "the Save button" },
          { kind: "type", find: "the email field", text: "ada@example.com" },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(3);
      expect(commits).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ref: "s2:4" }));
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s2:4",
        "s3:3",
      ]);
    });

    it("reads only a slice for typing no replace follows, so a click it is asked about is read afresh", async () => {
      const { deps, calls, commits } = computer((command, params, served) =>
        command === "input.type" ? acted("input.type", "confirmed") : rereads(command, params, served),
      );
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada" },
          { kind: "click", find: { label: "Save" } },
          { kind: "key", keys: "tab" },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot").map((call) => call.params.query)).toEqual([
        "First name",
        undefined,
      ]);
      expect(commits).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ref: "s2:4" }));
    });

    it("reads again for typed keys after a replace kept the read", async () => {
      const { deps, calls, locate } = computer(rereads);
      locate.mockImplementation(byLabel);
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: "the first name field", text: "Ada", replace: true },
          { kind: "type", find: "the email field", text: "ada@example.com" },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(2);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s2:3",
      ]);
    });

    it("reads a big window's slice before refusing a field its whole read did not reach", async () => {
      const capped = {
        ...FORM_SNAPSHOT,
        elements: FORM_SNAPSHOT.elements.filter((element) => element.label !== "First name"),
        totalElementCount: 900,
      };
      const { deps, calls } = computer((command, params, served) => {
        if (command === "ui.snapshot") {
          return served === 0 ? capped : retoken(FORM_SNAPSHOT, `s${served + 1}`);
        }
        return quietForm(command, params, served);
      });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot").map((call) => call.params.query)).toEqual([
        undefined,
        "First name",
        "Email",
      ]);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s2:2",
        "s3:3",
      ]);
    });

    it("reads again after a replace the computer delivered only in part", async () => {
      const { deps, calls } = computer((command, params, served) =>
        command === "input.type" ? acted("input.type", "partial") : rereads(command, params, served),
      );
      await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(2);
    });

    it("reads again before refusing a find the kept read answers with no element or several", async () => {
      const withoutEmail = {
        ...FORM_SNAPSHOT,
        elements: FORM_SNAPSHOT.elements.filter((element) => element.label !== "Email"),
      };
      const twoEmails = {
        ...FORM_SNAPSHOT,
        elements: [
          ...FORM_SNAPSHOT.elements,
          { token: "s1:8", index: 8, role: "Edit", label: "Email", parentIndex: 1 },
        ],
      };
      for (const first of [withoutEmail, twoEmails]) {
        const { deps, calls } = computer((command, params, served) =>
          command === "ui.snapshot" ? (served === 0 ? first : relooked("s2")) : quietForm(command, params, served),
        );
        const result = await runInputSteps(deps, {
          window: "100",
          steps: steps([
            { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
            { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
          ]),
        });
        // The write may have shown or renamed the field: it is found in a fresh read, not refused on the kept one.
        expect(result.details.ok).toBe(true);
        expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(2);
        expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
          "s1:2",
          "s2:3",
        ]);
      }
    });

    it("reads again before refusing words the kept read answers with several elements", async () => {
      const { deps, calls, locate } = computer(rereads);
      locate.mockImplementation(async (wanted, candidates) => {
        const outcome = await byLabel(wanted, candidates);
        if (!candidates[0]?.ref.startsWith("s1:")) {
          return outcome;
        }
        // On the first read the email field is a close call between two; on the next it is clear.
        return {
          ...outcome,
          decisions: outcome.decisions.map((decision, at) =>
            wanted[at].find.includes("email") ? { kind: "unsure" as const, options: [] } : decision,
          ),
        };
      });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: "the first name field", text: "Ada", replace: true },
          { kind: "type", find: "the email field", text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(locate).toHaveBeenCalledTimes(2);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s2:3",
      ]);
    });

    const STALE_CASES: Array<[when: string, stale: string[], ok: boolean]> = [
      ["once", ["s1:3"], true],
      ["again on the fresh read", ["s1:3", "s2:3"], false],
    ];

    it.each(STALE_CASES)("finds words again when a kept token goes stale %s, once", async (_when, stale, ok) => {
      const { deps, calls, locate } = computer((command, params, served) => {
        if (command === "input.type" && stale.includes(String(params.element))) {
          throw refused("SIDEKICK_STALE_ELEMENT", "that element is from an older snapshot");
        }
        return rereads(command, params, served);
      });
      locate.mockImplementation(byLabel);
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: "the first name field", text: "Ada", replace: true },
          { kind: "type", find: "the email field", text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(ok);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s1:3",
        "s2:3",
      ]);
      if (!ok) {
        expect(result.text).toContain("that element is from an older snapshot");
      }
    });

    it("finds a field again when the kept read's token went stale, and never resends that token", async () => {
      const { deps, calls } = computer((command, params, served) => {
        // The first write redrew the form: the computer refuses the old token before delivering anything.
        if (command === "input.type" && params.element === "s1:3") {
          throw refused("SIDEKICK_STALE_ELEMENT", "that element is from an older snapshot");
        }
        return rereads(command, params, served);
      });
      const result = await runInputSteps(deps, {
        window: "100",
        steps: steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
          { kind: "type", find: { role: "Edit", label: "Email" }, text: "ada@example.com", replace: true },
        ]),
      });
      expect(result.details.ok).toBe(true);
      expect(calls.filter((call) => call.command === "ui.snapshot")).toHaveLength(2);
      expect(calls.filter((call) => call.leg === "action").map((call) => call.params.element)).toEqual([
        "s1:2",
        "s1:3",
        "s2:3",
      ]);
    });

    it("refuses an agent's token after a step found by name, before anything is sent", () => {
      // A step by find reads the window again, which may drop every token of the agent's own snapshot.
      expect(() =>
        steps([
          { kind: "type", find: { role: "Edit", label: "First name" }, text: "Ada", replace: true },
          { kind: "type", element: "s1:3", text: "ada@example.com", replace: true },
        ]),
      ).toThrow("input_steps steps[1]: a token from your last ui_snapshot is stale once steps[0]'s find reads");
    });
  });

  describe("the check and the snapshot after the last step", () => {
    const ask = {
      check: { predicate: { kind: "element_exists" as const, label: "Saved" } },
      snapshot: { query: "Save" },
    };

    it("run in that order once every step was delivered", async () => {
      const { deps, calls } = computer((command, params, served) =>
        command === "ui.verify" ? { status: "satisfied" } : quietForm(command, params, served),
      );
      const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE), ...ask });

      expect(calls.slice(-2).map((call) => `${call.leg} ${call.command}`)).toEqual([
        "check ui.verify",
        "snapshot ui.snapshot",
      ]);
      expect(calls.at(-1)?.params).toEqual({ window: 100, query: "Save" });
      expect(result.text).toContain('Check satisfied: "Saved" is there.');
      expect(result.text).toContain('window 100 "Customer - CRM" (Crm.exe), snapshot s1: 5 elements.');
    });

    it("skip the check and keep the snapshot when the list stopped after delivering something", async () => {
      const { deps, calls } = computer((command, params, served) => {
        if (command === "input.click") {
          throw refused("SIDEKICK_ACTION_FAILED", "the action failed before anything was delivered");
        }
        return quietForm(command, params, served);
      });
      const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE), ...ask });

      expect(calls.some((call) => call.command === "ui.verify")).toBe(false);
      expect(calls.at(-1)?.command).toBe("ui.snapshot");
      expect(result.text).toContain("Did not check, because not every step ran.");
    });

    it("never fail the call when they cannot be run", async () => {
      const { deps } = computer((command, params, served) => {
        if (command === "ui.verify" || command === "ui.snapshot") {
          throw new Error("the window is gone");
        }
        return quietForm(command, params, served);
      });
      const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE), ...ask });
      expect(result.details.ok).toBe(true);
      expect(result.text).toContain(
        "the check could not be run (the window is gone) and the snapshot could not be taken (the window is gone); what was delivered stands, so look again rather than sending it a second time.",
      );
    });
  });

  it("sends nothing more once the run was stopped, a commit click included", async () => {
    const stop = new AbortController();
    const { deps, calls } = computer((command, params, served) => {
      if (command === "input.type" && served === 0) {
        // The person presses Stop while the first step is being delivered.
        stop.abort();
      }
      return quietForm(command, params, served);
    });
    const result = await runInputSteps(deps, { window: "100", steps: steps(FILL_AND_SAVE), signal: stop.signal });

    expect(calls.filter((call) => call.leg === "action").map((call) => call.command)).toEqual(["input.type"]);
    expect(result.details.ok).toBe(false);
    expect(result.text).toContain("2. type s1:3: not sent, the run was stopped, so nothing more was sent.");
    expect(result.text).toContain("3. click s1:4: not run.");
  });

  it("does not take a token from another window's snapshot as the control it is about to press", async () => {
    const { deps, calls, commits, memory } = computer(quietForm);
    // The same token text in the dialog's snapshot is a different control: it is not the one in window 100.
    memory.remember("pc-1", {
      window: { id: "200", title: "Session expiring" },
      snapshotId: "s1",
      elements: [{ token: "s1:5", index: 1, role: "Button", label: "Stay signed in" }],
    } as never);
    const result = await runInputSteps(deps, {
      window: "100",
      steps: steps([
        { kind: "click", element: "s1:5" },
        { kind: "key", keys: "tab" },
      ]),
    });
    expect(commits).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.leg === "action")).toEqual([]);
    expect(result.text).toContain("element s1:5 is in no snapshot this run has read");
  });

  it("reads the whole window, not a query's slice, for a click it must ask about", async () => {
    const { deps, calls, commits } = computer(quietForm);
    await runInputSteps(deps, {
      window: "100",
      steps: steps([
        { kind: "click", find: { label: "Save" } },
        { kind: "key", keys: "tab" },
      ]),
    });
    const reads = calls.filter((call) => call.command === "ui.snapshot");
    expect(reads).toHaveLength(1);
    expect(reads[0].params.query).toBeUndefined();
    expect(commits).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ref: "s1:4", section: 'Pane "Customer"' }),
    );
  });

  it("answers a computer that does not offer a verb before anything is sent", async () => {
    const { deps, calls } = computer(quietForm);
    deps.undeclared = (command) => (command === "input.key" ? "this computer does not offer clicking" : null);
    const result = await runInputSteps(deps, { window: "100", steps: steps([{ kind: "key", keys: "tab" }]) });
    expect(result.text).toBe("this computer does not offer clicking");
    expect(calls).toEqual([]);
  });
});
