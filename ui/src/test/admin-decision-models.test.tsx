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
const toast = vi.hoisted(() => {
  let nextId = 1;
  return Object.assign(
    vi.fn((..._args: unknown[]) => `toast-${nextId++}`),
    { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
  );
});
vi.mock("sonner", () => ({ toast }));

import { DecisionModelsSection } from "@/components/settings/DecisionModelsSection";
import { KindLists } from "@/components/settings/model-lists/KindLists";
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
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "fixture-media:key", kind: "judgement", place: "routable", shown: "pay_per_use" },
      ]),
    );
    expect(calls("routing.model.setSwitch")).toEqual([]);
  });

  describe("a model that bills on the account that is on, while the row shows another account's plan", () => {
    const COVERED = [{ id: "fixture-media:one", label: "Studio router", setAt: "2026-12-01T00:00:00.000Z" }];
    const HELD = listRow({ ...SECOND, key: "fixture-media/judge-h", id: "judge-h", name: "Judge H", billing: "in_your_plan", decidedBy: "account", allowAccounts: COVERED });
    const written = [{ kind: "judgement", modelKey: HELD.key, switch: "always", accounts: [{ id: COVERED[0].id, setAt: COVERED[0].setAt }] }];
    const answer = async (button: string) => {
      const dialog = await screen.findByRole("alertdialog");
      expect(calls("routing.model.setSwitch").filter((call) => call.switch === "always")).toEqual([]);
      expect(within(dialog).getByText("Pay per use")).toBeTruthy();
      expect(within(dialog).getByText("This covers one account: Studio router · fixture-media:one.")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: button }));
      await waitFor(() => expect(calls("routing.model.setSwitch").filter((call) => call.switch === "always")).toEqual(written));
    };

    it("moved up, asks as Pay per use and sends the accounts it asked about", async () => {
      setLists(kindLists([LEAD], [HELD]));
      renderPage();
      await waitFor(() => routable());
      moveUp(HELD.key, HELD.name);
      await answer("Use it automatically");
    });

    it("Allow on a held row does too", async () => {
      setLists(kindLists([LEAD], [{ ...HELD, switch: "always", needsOk: true, needsOkAccount: COVERED[0].id }]));
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(rowOf(HELD.key)).getByRole("button", { name: "Allow" }));
      await answer("Use for decisions");
      expect(calls("providers.setAccountPlace")).toEqual([]);
    });

    it("sends the accounts as they were when it asked, though the row has another by the time of the answer", async () => {
      const held = { ...HELD, switch: "always" as const, needsOk: true as const, needsOkAccount: COVERED[0].id };
      setLists(kindLists([LEAD], [held]));
      const page = renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(rowOf(HELD.key)).getByRole("button", { name: "Allow" }));
      await screen.findByRole("alertdialog");
      const later = { id: "fixture-media:two", label: "Travel router", setAt: "2026-12-02T00:00:00.000Z" };
      setLists(kindLists([LEAD], [{ ...held, allowAccounts: [...COVERED, later] }]));
      page.rerender(
        <MemoryRouter>
          <DecisionModelsSection />
        </MemoryRouter>,
      );
      await answer("Use for decisions");
    });

    it("Turn back on does too", async () => {
      setLists(kindLists([LEAD], [LIMITED], true, [{ ...HELD, switch: "off", offFrom: "always" }]));
      renderPage();
      await waitFor(() => routable());
      fireEvent.click(within(openTurnedOff("decisions")).getByRole("button", { name: "Turn back on: Judge H" }));
      await answer("Use it automatically");
    });

    it("Undo does too", async () => {
      const allowed = { ...HELD, decidedBy: "allowed" as const, switch: "always" as const };
      setLists(kindLists([LEAD, allowed], [LIMITED]));
      renderPage();
      await waitFor(() => routable());
      turnOff(HELD.key, HELD.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
      options.action.onClick();
      await answer("Use it automatically");
    });
  });

  it("reopens the Allow question with the current phrase and asking-again line when the runtime refuses for billing_changed", async () => {
    const HELD = listRow({
      ...SECOND,
      key: "fixture-media/judge-h",
      id: "judge-h",
      name: "Judge H",
      decidedBy: "account",
      switch: "always",
      needsOk: true,
      needsOkAccount: "fixture-media:key",
    });
    setLists(kindLists([LEAD], [HELD, LIMITED]));
    let attempt = 0;
    const baseImpl = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "providers.setAccountPlace") {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            error: {
              message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
              details: { reason: "billing_changed", kind: "judgement", phrase: "plan_can_cost_extra" },
            },
          };
        }
        return { ok: true, payload: { ok: true } };
      }
      return baseImpl ? baseImpl(method, params) : { ok: false };
    });

    renderPage();
    await waitFor(() => routable());
    fireEvent.click(within(rowOf(HELD.key)).getByRole("button", { name: "Allow" }));
    const dialog1 = await screen.findByRole("alertdialog");
    expect(dialog1.textContent).not.toContain("This bills differently from what the last question said, so Arc is asking again.");
    fireEvent.click(within(dialog1).getByRole("button", { name: "Use for decisions" }));

    // Refused -> dialog reopens at once with asking-again lead, Plan, can cost extra, focus on No, and 500ms Allow pause.
    const dialog2 = await waitFor(() => {
      const found = screen.getByRole("alertdialog");
      expect(found.textContent).toContain(
        "This bills differently from what the last question said, so Arc is asking again.",
      );
      return found;
    });
    expect(within(dialog2).getByText("Plan, can cost extra")).toBeTruthy();
    const cancel2 = within(dialog2).getByRole("button", { name: "Keep it for when I pick it" });
    const allow2 = within(dialog2).getByRole("button", { name: "Use for decisions" });
    expect(document.activeElement).toBe(cancel2);

    // An immediate click within 500ms does nothing and keeps the reopened dialog open.
    fireEvent.click(allow2);
    expect(screen.getByRole("alertdialog")).toBe(dialog2);
    expect(calls("providers.setAccountPlace")).toHaveLength(1);

    // After 500ms, Allow works and writes with the current phrase.
    await waitFor(() => expect(allow2).not.toBeDisabled(), { timeout: 1500 });
    fireEvent.click(allow2);
    await waitFor(() =>
      expect(calls("providers.setAccountPlace")).toEqual([
        { profileId: "fixture-media:key", kind: "judgement", place: "routable", shown: "pay_per_use" },
        { profileId: "fixture-media:key", kind: "judgement", place: "routable", shown: "plan_can_cost_extra" },
      ]),
    );
  });

  it("shows the refusal sentence and reloads lists when billing_changed carries an unknown phrase", async () => {
    const HELD = listRow({
      ...SECOND,
      key: "fixture-media/judge-h",
      id: "judge-h",
      name: "Judge H",
      decidedBy: "account",
      switch: "always",
      needsOk: true,
      needsOkAccount: "fixture-media:key",
    });
    setLists(kindLists([LEAD], [HELD, LIMITED]));
    const baseImpl = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "providers.setAccountPlace") {
        return {
          ok: false,
          error: {
            message: "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
            details: { reason: "billing_changed", kind: "judgement", phrase: "future_phrase" },
          },
        };
      }
      return baseImpl ? baseImpl(method, params) : { ok: false };
    });

    renderPage();
    await waitFor(() => routable());
    const readsBefore = calls("models.purposes").length;

    fireEvent.click(within(rowOf(HELD.key)).getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Use for decisions" }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "This use bills differently now, so it wasn't switched on. Reload the page and try again.",
      ),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(calls("models.purposes").length).toBeGreaterThan(readsBefore));
    expect(within(rowOf(HELD.key)).getByRole("button", { name: "Allow" })).toBeTruthy();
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
    expect(within(row).getByText("You've ignored Judge A. Ask your main assistant to stop ignoring it.")).toBeTruthy();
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
      toast.dismiss.mockClear();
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
      const allowed = listRow({ ...SECOND, billing: "free", decidedBy: "off", usable: false, reason: "unavailable", switch: "always", placed: true });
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

    // Roll 60 on mai, 2026-11-15: Turn back on puts back the switch the row had before.
    it.each([
      ["no switch, so it follows its account again", undefined, null],
      ["a block", "never", "never"],
    ] as const)("Turn back on puts back the switch the row had before without asking: %s", async (_what, offFrom, written) => {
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

    it("Turn back on writes always at once when the row cannot add to a bill", async () => {
      const freeOff = listRow({ ...OFF, billing: "free", offFrom: "always" });
      setLists(kindLists([LEAD, SECOND], [LIMITED], true, [freeOff]));
      renderPage();
      await waitFor(() => routable());
      const list = openTurnedOff("decisions");
      fireEvent.click(within(list).getByRole("button", { name: "Turn back on: Judge D" }));
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: freeOff.key, switch: "always" }]),
      );
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("Turn back on asks before restoring always on a row that can bill, with Leave it turned off as No, and writes always on Yes", async () => {
      const billableOff = listRow({ ...OFF, billing: "pay_per_use", offFrom: "always" });
      setLists(kindLists([LEAD, SECOND], [LIMITED], true, [billableOff]));
      renderPage();
      await waitFor(() => routable());
      const list = openTurnedOff("decisions");
      fireEvent.click(within(list).getByRole("button", { name: "Turn back on: Judge D" }));
      const dialog = await screen.findByRole("alertdialog");
      expect(calls("routing.model.setSwitch")).toEqual([]);
      expect(within(dialog).getByRole("button", { name: "Leave it turned off" })).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Keep it for when I pick it" })).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Use it automatically" }));
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([{ kind: "judgement", modelKey: billableOff.key, switch: "always" }]),
      );
    });

    it("Turn back on writes nothing and keeps the row under Turned off when answered No or closed", async () => {
      const billableOff = listRow({ ...OFF, billing: "plan_can_cost_extra", offFrom: "always" });
      setLists(kindLists([LEAD, SECOND], [LIMITED], true, [billableOff]));
      renderPage();
      await waitFor(() => routable());
      const list = openTurnedOff("decisions");

      // Answer No ("Leave it turned off").
      fireEvent.click(within(list).getByRole("button", { name: "Turn back on: Judge D" }));
      const dialog1 = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialog1).getByRole("button", { name: "Leave it turned off" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls("routing.model.setSwitch")).toEqual([]);
      expect(within(list).getByText("Judge D")).toBeTruthy();

      // Close via Escape.
      fireEvent.click(within(list).getByRole("button", { name: "Turn back on: Judge D" }));
      const dialog2 = await screen.findByRole("alertdialog");
      fireEvent.keyDown(dialog2, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls("routing.model.setSwitch")).toEqual([]);
      expect(within(list).getByText("Judge D")).toBeTruthy();
    });

    it("Undo asks before restoring always on a row that can bill, with Leave it turned off, writing on Yes and nothing on No", async () => {
      const allowedBillable = listRow({ ...SECOND, billing: "pay_per_use", switch: "always" });
      setLists(kindLists([LEAD, allowedBillable], [LIMITED]));
      renderPage();
      await waitFor(() => routable());

      turnOff(allowedBillable.key, allowedBillable.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];

      // Answer No -> nothing written beyond the initial off.
      options.action.onClick();
      const dialogNo = await screen.findByRole("alertdialog");
      expect(calls("routing.model.setSwitch")).toHaveLength(1);
      expect(within(dialogNo).getByRole("button", { name: "Leave it turned off" })).toBeTruthy();
      fireEvent.click(within(dialogNo).getByRole("button", { name: "Leave it turned off" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
      expect(calls("routing.model.setSwitch")).toHaveLength(1);

      // Answer Yes -> restores always.
      options.action.onClick();
      const dialogYes = await screen.findByRole("alertdialog");
      fireEvent.click(within(dialogYes).getByRole("button", { name: "Use it automatically" }));
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([
          { kind: "judgement", modelKey: allowedBillable.key, switch: "off" },
          { kind: "judgement", modelKey: allowedBillable.key, switch: "always" },
        ]),
      );
    });

    it("Undo writes always in one click when the row cannot bill", async () => {
      const allowedFree = listRow({ ...SECOND, billing: "in_your_plan", switch: "always" });
      setLists(kindLists([LEAD, allowedFree], [LIMITED]));
      renderPage();
      await waitFor(() => routable());
      turnOff(allowedFree.key, allowedFree.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
      options.action.onClick();
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([
          { kind: "judgement", modelKey: allowedFree.key, switch: "off" },
          { kind: "judgement", modelKey: allowedFree.key, switch: "always" },
        ]),
      );
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("Undo judges by the row's current billing after a turn-off rather than the billing captured at turn-off", async () => {
      const row = listRow({ ...SECOND, billing: "in_your_plan", switch: "always" });
      setLists(kindLists([LEAD, row], [LIMITED]));
      renderPage();
      await waitFor(() => routable());

      // Update the server answer so after the turn-off refresh the row now bills per use under Turned off.
      const billedNow = listRow({ ...row, billing: "pay_per_use", decidedBy: "off", offFrom: "always", switch: "off" });
      setLists(kindLists([LEAD], [LIMITED], true, [billedNow]));
      turnOff(row.key, row.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(turnedOffTrigger()?.textContent).toBe("Turned off (1)"));

      const [, options] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
      options.action.onClick();
      const dialog = await screen.findByRole("alertdialog");
      expect(within(dialog).getByText("Pay per use")).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: "Leave it turned off" })).toBeTruthy();
      expect(calls("routing.model.setSwitch")).toHaveLength(1);
    });

    it("closes an Undo message on unmount or kind change when Undo would ask, and keeps one that would not", async () => {
      // 1. Billable allowed row -> Undo would ask -> message dismissed when page unmounts.
      const billable = listRow({ ...SECOND, billing: "pay_per_use", switch: "always" });
      setLists(kindLists([LEAD, billable], [LIMITED]));
      const first = renderPage();
      await waitFor(() => routable());
      turnOff(billable.key, billable.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const billableToastId = toast.mock.results[0].value;
      first.unmount();
      expect(toast.dismiss).toHaveBeenCalledWith(billableToastId);

      // 2. Non-billable allowed row -> Undo would not ask -> message stays on unmount.
      toast.mockClear();
      toast.dismiss.mockClear();
      const nonBillable = listRow({ ...SECOND, billing: "in_your_plan", switch: "always" });
      setLists(kindLists([LEAD, nonBillable], [LIMITED]));
      const second = renderPage();
      await waitFor(() => routable());
      turnOff(nonBillable.key, nonBillable.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      second.unmount();
      expect(toast.dismiss).not.toHaveBeenCalled();

      // 3. Kind prop changes without unmounting -> dismisses billable Undo toast using the old kind's rows even if the new kind has a non-billable row with the same key.
      toast.mockClear();
      toast.dismiss.mockClear();
      const listsWithBillable = kindLists([LEAD, billable], [LIMITED]);
      const sameKeyNonBillable = listRow({ ...billable, billing: "in_your_plan" });
      const third = render(
        <MemoryRouter>
          <KindLists
            kind="live-voice"
            lists={listsWithBillable}
            refresh={async () => undefined}
            what="the live call providers"
            use="Live calls"
            label="Live call providers"
          />
        </MemoryRouter>,
      );
      await waitFor(() => routable());
      turnOff(billable.key, billable.name, "live calls");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const tabToastId = toast.mock.results[0].value;
      third.rerender(
        <MemoryRouter>
          <KindLists
            kind="spoken-replies"
            lists={kindLists([LEAD, sameKeyNonBillable], [LIMITED])}
            refresh={async () => undefined}
            what="the speech providers"
            use="Spoken replies"
            label="Speech providers"
          />
        </MemoryRouter>,
      );
      expect(toast.dismiss).toHaveBeenCalledWith(tabToastId);
      third.unmount();
    });

    it("shows the turn-off message without Undo when leaving the page while the turn-off save is still in flight", async () => {
      const billable = listRow({ ...SECOND, billing: "pay_per_use", switch: "always" });
      setLists(kindLists([LEAD, billable], [LIMITED]));

      let resolveSwitch!: (value: { ok: boolean; payload: Record<string, unknown> }) => void;
      const baseImpl = state.gateway.request.getMockImplementation();
      state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
        if (method === "routing.model.setSwitch") {
          return await new Promise((resolve) => {
            resolveSwitch = resolve;
          });
        }
        return baseImpl ? baseImpl(method, params) : { ok: true, payload: {} };
      });

      const view = renderPage();
      await waitFor(() => routable());

      turnOff(billable.key, billable.name, "decisions");
      await waitFor(() => expect(calls("routing.model.setSwitch")).toHaveLength(1));

      // Leave the page while the turn-off write is still in flight.
      view.unmount();
      resolveSwitch({ ok: true, payload: { ok: true, kind: "judgement", changed: true } });

      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [message, options] = toast.mock.calls[0] as [string, { action?: unknown } | undefined];
      expect(message).toBe("Judge B is turned off for decisions");
      expect(options?.action).toBeUndefined();
    });

    it("guards off-page Undo against billable writes and refreshes lists after a non-billable off-page Undo", async () => {
      // 1. Billable row whose Undo callback fires after unmount writes nothing.
      const billable = listRow({ ...SECOND, billing: "pay_per_use", switch: "always" });
      setLists(kindLists([LEAD, billable], [LIMITED]));
      const first = renderPage();
      await waitFor(() => routable());
      turnOff(billable.key, billable.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [, billableOptions] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
      first.unmount();
      billableOptions.action.onClick();
      await new Promise((r) => setTimeout(r, 20));
      expect(calls("routing.model.setSwitch")).toHaveLength(1);

      // 2. Non-billable row whose Undo fires after unmount still writes always and refreshes lists.
      toast.mockClear();
      state.gateway.request.mockClear();
      const nonBillable = listRow({ ...SECOND, billing: "in_your_plan", switch: "always" });
      const refresh = vi.fn(async () => undefined);
      const second = render(
        <MemoryRouter>
          <KindLists
            kind="judgement"
            lists={kindLists([LEAD, nonBillable], [LIMITED])}
            refresh={refresh}
            what="the decision models"
            use="Decisions"
            label="Decision models"
          />
        </MemoryRouter>,
      );
      await waitFor(() => routable());
      turnOff(nonBillable.key, nonBillable.name, "decisions");
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
      const [, freeOptions] = toast.mock.calls[0] as [string, { action: { onClick: () => void } }];
      second.unmount();
      refresh.mockClear();

      freeOptions.action.onClick();
      await waitFor(() =>
        expect(calls("routing.model.setSwitch")).toEqual([
          { kind: "judgement", modelKey: nonBillable.key, switch: "off" },
          { kind: "judgement", modelKey: nonBillable.key, switch: "always" },
        ]),
      );
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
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
