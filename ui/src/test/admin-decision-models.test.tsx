/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelPurposes, PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { fixtureModelPurposes, kindLists, listRow } from "@/test/helpers/model-purposes";
import {
  hasRow,
  keysIn,
  lowerList,
  moveDown,
  moveEarlier,
  moveUp,
  openOptions,
  openTurnedOff,
  rightNow,
  rowOf,
  turnedOffTrigger,
  turnOff,
  upperList,
} from "@/test/helpers/kind-page";

/**
 * Admin > Decision Models: the models the decide tool answers with when a call
 * names none, on the routing list (the routing experience, section 05). The
 * rows are models.purposes' `judgement.lists`; a drag writes the order
 * (routing.kind.order.set) and no switch, and a move across the line writes
 * one model's switch (routing.model.setSwitch).
 */

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    request: vi.fn(),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  },
  purposes: null as unknown,
  // What `judge.probe` answers: the page's Test button.
  probe: null as unknown,
  // The write the runtime would make: the answer the page reads back.
  onOrder: null as null | ((params: { order: string[] }) => void),
}));

vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(state.gateway) };
});
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
// A toast is a function with its kinds on it: a plain one says a row was turned off, with Undo.
const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

import { DecisionModelsSection } from "@/components/settings/DecisionModelsSection";
import { expectOpensOnGroup } from "@/test/helpers/add-account";

const LEAD = listRow({ key: "fixture-media/judge-a", provider: "fixture-media", id: "judge-a", name: "Judge A", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
const SECOND = listRow({ key: "fixture-media/judge-b", provider: "fixture-media", id: "judge-b", name: "Judge B", accountKind: "api", billing: "pay_per_use", decidedBy: "nothing" });
const LIMITED = listRow({ key: "fixture-media/judge-c", provider: "fixture-media", id: "judge-c", name: "Judge C", accountKind: "api", billing: "pay_per_use", decidedBy: "blocked", switch: "never" });

function setLists(lists: PurposeLists | undefined) {
  (state.purposes as ModelPurposes).purposes.judgement.lists = lists;
}

function calls(method: string): Array<Record<string, unknown>> {
  return state.gateway.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params as Record<string, unknown>);
}

function renderPage() {
  return render(
    <MemoryRouter>
      <DecisionModelsSection />
    </MemoryRouter>,
  );
}

const routable = () => upperList();

beforeEach(() => {
  state.purposes = fixtureModelPurposes();
  setLists(kindLists([LEAD, SECOND], [LIMITED]));
  state.probe = { ok: false, error: { message: "unexpected probe" } };
  state.onOrder = null;
  state.gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    switch (method) {
      case "models.purposes":
        return { ok: true, payload: state.purposes };
      case "routing.kind.order.set":
        state.onOrder?.(params as { order: string[] });
        return { ok: true, payload: { ok: true } };
      case "routing.model.setSwitch":
      case "routing.kind.reset":
      case "providers.setAccountPlace":
        return { ok: true, payload: { ok: true } };
      case "judge.probe":
        return state.probe;
      default:
        return { ok: false, error: { message: `unexpected ${method}` } };
    }
  });
});

afterEach(() => {
  cleanup();
});

describe("Admin > Decision Models", () => {
  it("draws the models used automatically in the order a call picks in, the others below, each with its account kind and billing", async () => {
    renderPage();
    await waitFor(() => routable());
    expect(keysIn(routable())).toEqual([LEAD.key, SECOND.key]);
    expect(keysIn(lowerList())).toEqual([LIMITED.key]);
    expect(within(rowOf(LEAD.key)).getByText("API")).toBeTruthy();
    expect(within(rowOf(LEAD.key)).getByText("Pay per use")).toBeTruthy();
    // There are no arrows: a row moves by its grip, its menu, or its options across the line.
    expect(screen.queryByRole("button", { name: /^Move up/ })).toBeNull();
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes, for that use. mai had a
  // model allowed for a kind on a key never allowed for it; the runtime holds it out of the routable list (`needsOk`).
  it("draws a row allowed on a key never allowed for decisions as Needs your OK, below the line, and Allow asks then writes the key's place", async () => {
    const HELD = listRow({ ...SECOND, key: "fixture-media/judge-h", id: "judge-h", name: "Judge H", decidedBy: "account", switch: "always", needsOk: true, needsOkAccount: "fixture-media:key" });
    setLists(kindLists([LEAD], [HELD, LIMITED]));
    renderPage();
    await waitFor(() => routable());
    expect(keysIn(routable())).toEqual([LEAD.key]);
    expect(keysIn(lowerList())).toContain(HELD.key);
    const held = rowOf(HELD.key);
    expect(within(held).getByText("Needs your OK")).toBeTruthy();
    expect(within(held).getByText(/its account is not allowed for decisions yet, and it bills/)).toBeTruthy();
    expect(within(rightNow()).queryByText(/Judge H/)).toBeNull();
    fireEvent.click(within(held).getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(calls("providers.setAccountPlace")).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Use for decisions" }));
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([{ profileId: "fixture-media:key", kind: "judgement", place: "routable" }]),
    );
    expect(calls("routing.model.setSwitch")).toEqual([]);
  });

  it("writes nothing when the operator keeps a held row for when they pick it", async () => {
    const HELD = listRow({ ...SECOND, key: "fixture-media/judge-h", id: "judge-h", name: "Judge H", decidedBy: "account", switch: "always", needsOk: true, needsOkAccount: "fixture-media:key" });
    setLists(kindLists([LEAD], [HELD]));
    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(HELD.key)).getByRole("button", { name: "Allow" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /Keep it/ }));
    expect(calls("providers.setAccountPlace")).toEqual([]);
  });

  it("says what answers right now, and what takes over when it cannot", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "switched-off" }), SECOND, listRow({ ...LEAD, key: "fixture-media/judge-d", id: "judge-d", name: "Judge D" })], [LIMITED]));
    renderPage();
    const now = await waitFor(() => rightNow());
    // The first row cannot serve, so the second answers; the third takes over.
    expect(now.getAttribute("data-right-now")).toBe(SECOND.key);
    expect(within(now).getByText(/Judge B/)).toBeTruthy();
    expect(within(now).getByText(/pay per use/)).toBeTruthy();
    expect(within(now).getByText(/If it cannot serve: Judge D/)).toBeTruthy();
  });

  it("says a call that names its model, and a rule for a helper job, come before the list", async () => {
    renderPage();
    await waitFor(() => rightNow());
    const line = document.querySelector<HTMLElement>("[data-list-scope-note='decision-models']");
    expect(line?.textContent).toContain("A call that names its own model uses that model");
    expect(line?.textContent).toContain("a rule in Advanced Routing for a helper job runs that job on the rule's model");
  });

  it("says nothing answers when no row used automatically can serve", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "unavailable" })], [LIMITED]));
    renderPage();
    const now = await waitFor(() => rightNow());
    expect(within(now).getByText(/^Nothing answers\b/)).toBeTruthy();
  });

  it("writes the order and no switch when a row is dragged up", async () => {
    renderPage();
    await waitFor(() => routable());
    moveEarlier(SECOND.key, "Judge B");
    await waitFor(() => expect(calls("routing.kind.order.set")).toEqual([{ kind: "judgement", order: [SECOND.key, LEAD.key] }]));
    expect(calls("routing.model.setSwitch")).toEqual([]);
    expect(calls("routing.kind.set")).toEqual([]);
  });

  it("writes one switch, and no order, when a row is moved below the line", async () => {
    renderPage();
    await waitFor(() => routable());
    moveDown(LEAD.key, "Judge A");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: LEAD.key, switch: "never" }]),
    );
    expect(calls("routing.kind.order.set")).toEqual([]);
  });

  it("asks before a row that bills is used automatically, and writes nothing on No", async () => {
    renderPage();
    await waitFor(() => routable());
    moveUp(LIMITED.key, "Judge C");
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    expect(within(dialog).getByText("Pay per use")).toBeTruthy();
    expect(within(dialog).getByText(/Judge C, for decisions/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it for when I pick it" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(calls("routing.model.setSwitch")).toEqual([]);
    expect(keysIn(lowerList())).toEqual([LIMITED.key]);
  });

  it("lifts the operator's own block with one switch on Yes, then writes where it landed", async () => {
    renderPage();
    await waitFor(() => routable());
    moveUp(LIMITED.key, "Judge C");
    const dialog = await waitFor(() => screen.getByRole("alertdialog"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Use it automatically" }));
    // Only the block kept it down, so the switch is taken away rather than set to "always".
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: LIMITED.key, switch: null }]),
    );
    await waitFor(() =>
      expect(calls("routing.kind.order.set")).toEqual([{ kind: "judgement", order: [LEAD.key, SECOND.key, LIMITED.key] }]),
    );
  });

  it("allows a model whose account is kept out with one switch, and says why it was below the line", async () => {
    const kept = listRow({ ...LIMITED, decidedBy: "account", switch: undefined, billing: "free", accountKind: undefined });
    setLists(kindLists([LEAD, SECOND], [kept]));
    renderPage();
    await waitFor(() => routable());
    const row = rowOf(kept.key);
    expect(within(row).getByText(/Its account is used only when you pick it\./)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Change it on Accounts" }).getAttribute("href")).toBe("/admin/accounts");
    // Free: nothing can bill, so nothing asks.
    moveUp(kept.key, "Judge C");
    await waitFor(() =>
      expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: kept.key, switch: "always" }]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks again after a write, so the page shows what the runtime answered", async () => {
    state.onOrder = ({ order }) => {
      const byKey = new Map([LEAD, SECOND, LIMITED].map((row) => [row.key, row]));
      setLists(kindLists(order.map((key) => byKey.get(key)!), [LIMITED], true));
    };
    renderPage();
    await waitFor(() => routable());
    moveEarlier(SECOND.key, "Judge B");
    await waitFor(() => expect(keysIn(routable())).toEqual([SECOND.key, LEAD.key]));
    expect(calls("models.purposes").length).toBeGreaterThan(1);
  });

  it("offers Reset the order only when the operator has placed something, and resets through the runtime", async () => {
    const first = renderPage();
    await waitFor(() => routable());
    expect(screen.queryByRole("button", { name: "Reset the order" })).toBeNull();
    first.unmount();

    setLists(kindLists([LEAD, SECOND], [LIMITED], true));
    renderPage();
    const reset = await waitFor(() => screen.getByRole("button", { name: "Reset the order" }));
    fireEvent.click(reset);
    await waitFor(() => expect(calls("routing.kind.reset")).toEqual([{ kind: "judgement" }]));
  });

  it("draws no row for a provider that was never connected, and offers to add one under the list", async () => {
    const never = listRow({ ...SECOND, key: "fixture-other/judge-x", provider: "fixture-other", name: "Judge X", usable: false, reason: "not-connected", placed: true });
    setLists(kindLists([LEAD, never], [LIMITED], true));
    renderPage();
    await waitFor(() => routable());
    expect(hasRow(never.key)).toBe(false);
    expect(screen.queryByText("Judge X")).toBeNull();
    await expectOpensOnGroup(screen.getByRole("button", { name: "Add a decision provider" }), "decisions");
  });

  it("keeps a signed-out account's row, greyed with its fix and the way to Providers; the row still moves", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "unavailable" }), SECOND], [LIMITED]));
    renderPage();
    await waitFor(() => routable());
    const row = rowOf(LEAD.key);
    expect(within(row).getByText(/Its accounts can't be used right now\./)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Open Accounts" }).getAttribute("href")).toBe("/admin/accounts");
    expect(row.className).toContain("text-muted-foreground");
    expect((within(row).getByRole("button", { name: "Options: Judge A" }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(rowOf(SECOND.key)).queryByText(/can't be used/)).toBeNull();
    // Nothing was left out, so nothing offers to add a provider.
    expect(screen.queryByRole("button", { name: "Add a decision provider" })).toBeNull();
  });

  it.each([
    ["switched-off", /Switched off\./],
    ["unavailable", /Its accounts can't be used right now\./],
    ["needs-api-key", /Connected by a sign-in\. Add an API key to it on the Accounts page\./],
  ] as const)("says %s in the Accounts page's words", async (reason, text) => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, reason })], []));
    renderPage();
    await waitFor(() => routable());
    expect(within(rowOf(LEAD.key)).getByText(text)).toBeTruthy();
  });

  it("marks an ignored model as ignored, without blaming its provider", async () => {
    setLists(kindLists([listRow({ ...LEAD, usable: false, ignored: true, decidedBy: "off" }), SECOND], []));
    renderPage();
    await waitFor(() => routable());
    const row = rowOf(LEAD.key);
    expect(within(row).getByText(/^You've ignored Judge A\./)).toBeTruthy();
    expect(within(row).queryByRole("link", { name: "Open Accounts" })).toBeNull();
  });

  // Frank, 2026-11-15: "lets remove 'use automatically' and put it ... in an options dropdown like have on accounts",
  // then "'open account' is not what i meant, i want the ability to switch it off from there".
  describe("A row's options", () => {
    const options = (panel: HTMLElement) => within(panel).getAllByRole("button").map((button) => button.getAttribute("aria-label"));

    it("hold the move across the line beside Turn off for the kind, no way to Accounts, and no button across the line", async () => {
      renderPage();
      await waitFor(() => routable());
      expect(screen.queryByRole("button", { name: /^Use automatically: / })).toBeNull();
      expect(screen.queryByRole("button", { name: /^Only when I pick it: / })).toBeNull();
      expect(options(openOptions(rowOf(LEAD.key), "Judge A"))).toEqual(["Stop using automatically", "Turn off for decisions"]);
      expect(options(openOptions(rowOf(LIMITED.key), "Judge C"))).toEqual(["Use automatically", "Turn off for decisions"]);
    });

    it("offer the same two for a provider that needs no account", async () => {
      const keyless = listRow({ ...LIMITED, key: "fixture-local/judge-l", provider: "fixture-local", id: "judge-l", name: "Judge L", accountKind: undefined, billing: "free" });
      setLists(kindLists([LEAD, SECOND], [keyless]));
      renderPage();
      await waitFor(() => routable());
      expect(options(openOptions(rowOf(keyless.key), "Judge L"))).toEqual(["Use automatically", "Turn off for decisions"]);
    });
  });

  // Frank, 2026-11-15: "we need to have a 'turn off' or something - so you can stop it being in the 'only when you pick
  // it' list, which right now requires going to 'accounts' page".
  describe("Turn off for a kind", () => {
    const OFF = listRow({ key: "fixture-media/judge-d", provider: "fixture-media", id: "judge-d", name: "Judge D", accountKind: "api", billing: "pay_per_use", decidedBy: "off", usable: false, placed: true });

    beforeEach(() => {
      toast.mockClear();
    });

    it("writes the one off switch for the kind, no order, and asks nothing, even for a row that bills", async () => {
      renderPage();
      await waitFor(() => routable());
      turnOff(LIMITED.key, "Judge C", "decisions");
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: LIMITED.key, switch: "off" }]),
      );
      expect(calls("routing.kind.order.set")).toEqual([]);
      expect(screen.queryByRole("alertdialog")).toBeNull();
      // Asked again, so the page draws what the runtime answered.
      expect(calls("models.purposes").length).toBeGreaterThan(1);
    });

    it("says it was turned off, and Undo puts back the switch the row had", async () => {
      renderPage();
      await waitFor(() => routable());
      turnOff(LIMITED.key, "Judge C", "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [message, options] = toast.mock.calls[0] as [string, { action: { label: string; onClick: () => void } }];
      expect(message).toBe("Judge C is turned off for decisions");
      expect(options.action.label).toBe("Undo");
      options.action.onClick();
      // Judge C was blocked: Undo blocks it again, below the line, and never makes it automatic.
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([
          { kind: "judgement", modelKey: LIMITED.key, switch: "off" },
          { kind: "judgement", modelKey: LIMITED.key, switch: "never" },
        ]),
      );
    });

    // The review of Turn off, 2026-11-15: Undo guessed the switch from decidedBy, which names the level that won, not
    // the switch. Undo now puts back the row's own switch, as the runtime sends it.
    async function undoTurnOff(row: PurposeListRow, upper: PurposeListRow[], lower: PurposeListRow[]) {
      setLists(kindLists(upper, lower));
      renderPage();
      await waitFor(() => routable());
      turnOff(row.key, row.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
      options.action.onClick();
      await waitFor(() => expect(calls("routing.model.setSwitch")).toHaveLength(2));
      return calls("routing.model.setSwitch")[1];
    }

    it("Undo blocks again a row blocked on an account kept out of the kind, which the account decided", async () => {
      const blocked = listRow({ ...LIMITED, decidedBy: "account", switch: "never" });
      expect(await undoTurnOff(blocked, [LEAD, SECOND], [blocked])).toEqual({ kind: "judgement", modelKey: blocked.key, switch: "never" });
    });

    it("Undo allows again an allowed row whose provider cannot serve, which reads as off", async () => {
      const allowed = listRow({ ...SECOND, decidedBy: "off", usable: false, reason: "unavailable", switch: "always", placed: true });
      expect(await undoTurnOff(allowed, [LEAD, allowed], [LIMITED])).toEqual({ kind: "judgement", modelKey: allowed.key, switch: "always" });
    });

    it("Undo writes no switch for a row that had none, so it follows its account again", async () => {
      expect(await undoTurnOff(SECOND, [LEAD, SECOND], [LIMITED])).toEqual({ kind: "judgement", modelKey: SECOND.key, switch: null });
    });

    it("draws no Turned off section while nothing is turned off", async () => {
      renderPage();
      await waitFor(() => routable());
      expect(turnedOffTrigger()).toBeNull();
    });

    it("keeps the rows turned off out of both lists, in a collapsed Turned off with their count", async () => {
      setLists(kindLists([LEAD, SECOND], [LIMITED], true, [OFF]));
      renderPage();
      await waitFor(() => routable());
      expect(hasRow(OFF.key)).toBe(false);
      expect(keysIn(upperList())).toEqual([LEAD.key, SECOND.key]);
      expect(keysIn(lowerList())).toEqual([LIMITED.key]);
      const trigger = turnedOffTrigger();
      expect(trigger?.textContent).toBe("Turned off (1)");
      expect(trigger?.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("list", { name: "Turned off for decisions" })).toBeNull();
      const list = openTurnedOff("decisions");
      expect(within(list).getByText("Judge D")).toBeTruthy();
    });

    // Roll 60 on mai, 2026-11-15: Turn back on wrote "never" over a row that had no switch, so it came back blocked,
    // ninth to third below the line, and no longer followed its account. It puts back the switch the row had.
    it.each([
      ["no switch, so it follows its account again", undefined, null],
      ["an allow", "always", "always"],
      ["a block", "never", "never"],
    ] as const)("Turn back on puts back the switch the row had before: %s", async (_what, offFrom, written) => {
      setLists(kindLists([LEAD, SECOND], [LIMITED], true, [listRow({ ...OFF, ...(offFrom ? { offFrom } : {}) })]));
      renderPage();
      await waitFor(() => routable());
      const list = openTurnedOff("decisions");
      fireEvent.click(within(list).getByRole("button", { name: "Turn back on: Judge D" }));
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: OFF.key, switch: written }]),
      );
      expect(calls("routing.kind.order.set")).toEqual([]);
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
  });

  describe("Test button", () => {
    function testButtons(): HTMLButtonElement[] {
      return screen.getAllByRole("button", { name: /^Test / }) as HTMLButtonElement[];
    }
    /** The row's status line, under its name, where a test's answer goes. */
    const resultOf = (key: string) => rowOf(key).querySelector<HTMLElement>("[data-row-status] [data-model-test-result]");

    it("puts a quiet Test in each row's own controls, in either list, and nothing under the row", async () => {
      renderPage();
      await waitFor(() => routable());
      expect(testButtons()).toHaveLength(3);
      const button = within(rowOf(LIMITED.key)).getByRole("button", { name: /^Test Judge C,/ });
      expect(button).toHaveTextContent("Test");
      // Beside the row's other controls, before the billing chip: the row stays one line.
      expect(button.closest(".ml-auto")?.querySelector("[data-billing]")).toBeTruthy();
      expect(rowOf(LIMITED.key).querySelector("[data-row-status]")).toBeNull();
    });

    it("sends one probe for the model and shows its time and its answer, without moving it", async () => {
      state.probe = {
        ok: true,
        payload: { result: { ok: true, provider: LEAD.provider, model: LEAD.id, latencyMs: 212, yes: 0.98 } },
      };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(rowOf(LEAD.key)).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(resultOf(LEAD.key)?.textContent).toMatch(/212ms/));
      expect(resultOf(LEAD.key)?.textContent).toMatch(/Said yes \(98%\)/);
      expect(resultOf(LEAD.key)?.getAttribute("data-model-test-result")).toBe("ok");
      expect(state.gateway.request).toHaveBeenCalledWith("judge.probe", { provider: LEAD.provider, model: LEAD.id });
      expect(calls("judge.probe")).toHaveLength(1);
      // A test checks a model; it does not change the lists.
      expect(calls("routing.kind.order.set")).toEqual([]);
      expect(calls("routing.model.setSwitch")).toEqual([]);
    });

    it("says why a model failed, in words, with the provider's message", async () => {
      state.probe = {
        ok: true,
        payload: {
          result: { ok: false, provider: LEAD.provider, model: LEAD.id, kind: "auth", message: "Incorrect API key provided.", latencyMs: 88 },
        },
      };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(rowOf(LEAD.key)).getByRole("button", { name: /^Test / }));
      await waitFor(() => expect(resultOf(LEAD.key)?.getAttribute("data-model-test-result")).toBe("fail"));
      expect(within(resultOf(LEAD.key)!).getByText("The key was refused")).toBeTruthy();
      expect(resultOf(LEAD.key)?.textContent).toMatch(/Incorrect API key provided\./);
      expect(resultOf(LEAD.key)?.textContent).not.toMatch(/Said yes/);
    });

    it("shows a refused call as a failed test, not as a silent button", async () => {
      state.probe = { ok: false, error: { message: "missing scope: operator.write" } };
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(testButtons()[0]);
      await waitFor(() => expect(resultOf(LEAD.key)?.textContent).toMatch(/The test could not run/));
      expect(resultOf(LEAD.key)?.textContent).toMatch(/missing scope: operator\.write/);
    });

    it("shows no Test on a row whose account cannot serve, whose status line already says why", async () => {
      setLists(kindLists([listRow({ ...LEAD, usable: false, reason: "unavailable" }), SECOND], []));
      renderPage();
      await waitFor(() => routable());
      expect(within(rowOf(LEAD.key)).queryByRole("button", { name: /^Test / })).toBeNull();
      expect(within(rowOf(LEAD.key)).getByText(/Its accounts can't be used right now\./)).toBeTruthy();
      expect(testButtons()).toHaveLength(1);
      expect(calls("judge.probe")).toEqual([]);
    });
  });
});
