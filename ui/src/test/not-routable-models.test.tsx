/** @vitest-environment jsdom */

// What Player One may use by itself on Agent Models (the routing experience,
// section 05): the Default tab's order and "Also used automatically" beside it,
// each model in one place with its one switch, the yes asked once for a model
// that can bill, a rule chain's refusal, the marks in both pickers, the
// model-pin card and Simulate's wording. Fixture providers and models only.

import { fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const gateway = vi.hoisted(() => ({
  request: vi.fn(async () => ({ ok: true, payload: { request: {} } }) as { ok: boolean; payload?: unknown }),
  on: () => () => {},
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => gateway, useGatewayStatus: () => ({ status: "disconnected" }) }));

import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { ModelRow } from "@/components/chat/model-picker/ModelRow";
import { modelRowFacts } from "@/components/chat/model-picker/pickerRows";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { AgentModelsDefault } from "@/components/settings/AgentModelsDefault";
import { SimulateBox } from "@/components/settings/RoutingSection";
import { useRoutingApi } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";
import { chatModelBilling, type ChatModelRow, type ChatModelSwitch, type ChatSwitches } from "@/lib/chatModelSwitches";
import type { ModelChoice, ProviderMeta } from "@/monitors/hooks";
import { fixtureModel } from "@/test/helpers/models";

const keyOf = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`;
// A key whose account is kept out for chat: it bills per use.
const FLAGSHIP = { ...fixtureModel("api-flagship"), billing: "pay_per_use" } as ModelChoice;
const MINI = { ...fixtureModel("api-mini"), billing: "pay_per_use" } as ModelChoice;
const THINKER = { ...fixtureModel("api-thinker"), billing: "pay_per_use" } as ModelChoice;
// Plans, used automatically.
const PLAN = { ...fixtureModel("plan-default"), billing: "in_your_plan" } as ModelChoice;
const ALWAYS = { ...fixtureModel("always-default"), billing: "in_your_plan" } as ModelChoice;
const MODELS = [FLAGSHIP, MINI, THINKER, PLAN, ALWAYS];
// onboard.status rows carry each account's verdict for chat.
const ACCOUNTS: Array<ProviderMeta & { routable: boolean }> = [
  { id: `${FLAGSHIP.provider}:default`, provider: FLAGSHIP.provider, source: "profile", routable: false },
  { id: `${PLAN.provider}:default`, provider: PLAN.provider, source: "profile", routable: true },
  { id: `${ALWAYS.provider}:default`, provider: ALWAYS.provider, source: "profile", routable: true },
];
// The same, with the key used automatically for chat too.
const KEY_ON = ACCOUNTS.map((row) => ({ ...row, routable: true }));
const NONE: ChatSwitches = { allowed: new Set(), blocked: new Set() };

// The older names the rule-chain tests use.
const FIRST = FLAGSHIP;
const KEPT = MINI;

class TestPointerEvent extends MouseEvent {
  readonly pointerId = 1;
  readonly pointerType = "touch";
}

beforeEach(() => {
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  gateway.request.mockReset();
  gateway.request.mockImplementation(async () => ({ ok: true, payload: { request: {} } }));
});

/** The Default tab as the page holds it: the chain and the switches in state, written by the callbacks. */
function renderDefault(params: { chain?: string[]; switches?: ChatSwitches; accounts?: ProviderMeta[]; models?: ModelChoice[] } = {}) {
  const onChainChange = vi.fn();
  const onSetSwitch = vi.fn(async (_key: string, _value: ChatModelSwitch) => true);
  const onSetAccountChat = vi.fn(async (_provider: string, _on: boolean) => true);
  render(
    <AgentModelsDefault
      autoPick={false}
      onAutoPick={vi.fn()}
      autoNote=""
      onAutoNote={vi.fn()}
      chain={params.chain ?? [keyOf(ALWAYS)]}
      onChainChange={onChainChange}
      connectedModels={params.models ?? MODELS}
      connectedProviders={params.accounts ?? ACCOUNTS}
      switches={params.switches ?? NONE}
      onSetSwitch={onSetSwitch}
      onSetAccountChat={onSetAccountChat}
    />,
  );
  return { onChainChange, onSetSwitch, onSetAccountChat };
}

const group = (provider: string) => document.querySelector(`[data-chat-group="${provider}"]`) as HTMLElement;
const openGroup = (provider: string) => fireEvent.click(within(group(provider)).getAllByRole("button")[0]);
const switchFor = (model: ModelChoice) => screen.getByRole("switch", { name: new RegExp(`^${model.name}`) });
const accountSwitch = (provider: string) => within(group(provider)).getByRole("switch", { name: /for chat by itself$/ });

// JSDOM has no layout: the order's rows are 40 px from y = 100, its list from y = 80, and the groups from y = 400.
function layout() {
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => true);
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const rect = (top: number, bottom: number) =>
      ({ top, bottom, left: 0, right: 500, width: 500, height: bottom - top, x: 0, y: top, toJSON() {} }) as DOMRect;
    const rows = [...document.querySelectorAll("[data-routing-row]")];
    if (this.matches("[data-routing-row]")) return rect(100 + 40 * rows.indexOf(this), 140 + 40 * rows.indexOf(this));
    if (this.matches('[data-list="routable"]')) return rect(80, 140 + 40 * rows.length);
    if (this.matches("[data-reorder-zone]")) return rect(100, 100 + 40 * Math.max(rows.length, 1));
    if (this.matches("[data-also-automatic]")) return rect(400, 800);
    return rect(0, 0);
  };
}

function dragTo(handle: HTMLElement, from: number, to: number) {
  fireEvent.pointerDown(handle, { pointerId: 1, clientX: 20, clientY: from, button: 0 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 20, clientY: from + 20 });
  fireEvent.pointerMove(handle, { pointerId: 1, clientX: 20, clientY: to });
  fireEvent.pointerUp(handle, { pointerId: 1, clientX: 20, clientY: to });
}

describe("Agent Models' Default tab", () => {
  it("draws each model once: the order's models are not in the groups below", () => {
    renderDefault();
    expect(screen.getAllByText(ALWAYS.name)).toHaveLength(1);
    expect(document.querySelector(`[data-chat-model="${keyOf(ALWAYS)}"]`)).toBeNull();
    expect(document.querySelector(`[data-routing-row="${keyOf(ALWAYS)}"]`)).toBeTruthy();
    expect(document.querySelector('[data-list="notRoutable"]')).toBeNull();
    expect(screen.queryByText("Not routable")).toBeNull();
  });

  it("counts what may also be used automatically, in all and for each account, the account used only when picked last", () => {
    renderDefault({ switches: { allowed: new Set([keyOf(MINI)]), blocked: new Set() } });
    expect(document.querySelector("[data-also-count]")).toHaveTextContent("2 of 2 models");
    const groups = [...document.querySelectorAll("[data-chat-group]")].map((el) => el.getAttribute("data-chat-group"));
    expect(groups).toEqual([PLAN.provider, FLAGSHIP.provider]);
    expect(within(group(PLAN.provider)).getByText("1 of 1 model")).toBeTruthy();
    expect(group(FLAGSHIP.provider).querySelector("[data-group-count]")).toHaveTextContent(
      `Only when picked, but allowed by you: ${MINI.name}.`,
    );
    expect(within(group(FLAGSHIP.provider)).getByText("Pay per use")).toBeTruthy();
  });

  it("shows an account used only when picked as one row: its switch off, no count and no list of its models", () => {
    renderDefault();
    const kept = group(FLAGSHIP.provider);
    expect(kept.querySelector("[data-group-count]")).toHaveTextContent(/^Only when picked$/);
    expect(kept.textContent).not.toMatch(/of \d+ model/);
    expect(kept.querySelector("[aria-expanded]")).toBeNull();
    expect(kept.querySelector("[data-chat-model]")).toBeNull();
    expect(accountSwitch(FLAGSHIP.provider)).toHaveAttribute("aria-checked", "false");
    expect(accountSwitch(PLAN.provider)).toHaveAttribute("aria-checked", "true");
  });

  it("the account's switch, on, asks first when it bills per use, then writes its place for chat; Cancel writes nothing", async () => {
    const { onSetAccountChat, onSetSwitch } = renderDefault();
    fireEvent.click(accountSwitch(FLAGSHIP.provider));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /Keep it/ }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onSetAccountChat).not.toHaveBeenCalled();

    fireEvent.click(accountSwitch(FLAGSHIP.provider));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("3 models for chat");
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));
    await waitFor(() => expect(onSetAccountChat).toHaveBeenCalledWith(FLAGSHIP.provider, true, { shown: "pay_per_use" }));
    expect(onSetSwitch).not.toHaveBeenCalled();
    // Written, the account's group shows at once as used automatically, with its count.
    await waitFor(() => expect(group(FLAGSHIP.provider).querySelector("[data-group-count]")).toHaveTextContent("3 of 3 models"));
  });

  it("switching an account off writes its place at once, without asking", async () => {
    const { onSetAccountChat } = renderDefault();
    fireEvent.click(accountSwitch(PLAN.provider));
    await waitFor(() => expect(onSetAccountChat).toHaveBeenCalledWith(PLAN.provider, false, undefined));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("switching a model off on an account used automatically writes its one switch, never", async () => {
    const { onSetSwitch } = renderDefault();
    fireEvent.click(switchFor(PLAN));
    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(keyOf(PLAN), "never"));
    expect(onSetSwitch).toHaveBeenCalledTimes(1);
  });

  it("a blocked model says so, and switching it on writes the one switch away", async () => {
    const { onSetSwitch } = renderDefault({ switches: { allowed: new Set(), blocked: new Set([keyOf(PLAN)]) } });
    expect(within(group(PLAN.provider)).getByText("Only when you pick it (set by you)")).toBeTruthy();
    expect(switchFor(PLAN)).toHaveAttribute("aria-checked", "false");
    fireEvent.click(switchFor(PLAN));
    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(keyOf(PLAN), null));
  });

  it("switching a blocked pay-per-use model back on asks once, then writes the switch away", async () => {
    const { onSetSwitch } = renderDefault({ accounts: KEY_ON, switches: { allowed: new Set(), blocked: new Set([keyOf(MINI)]) } });
    fireEvent.click(switchFor(MINI));
    expect(onSetSwitch).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(`${MINI.name} for chat`);
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));
    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(keyOf(MINI), null));
    expect(onSetSwitch).toHaveBeenCalledTimes(1);
  });

  it("reads how a model bills as models.list sends it: a pay-per-use model wears its chip, asks before it is switched on, and Cancel writes nothing", async () => {
    const { onSetSwitch } = renderDefault({ accounts: KEY_ON, switches: { allowed: new Set(), blocked: new Set([keyOf(THINKER)]) } });
    // The model's own row, not its group: the open group's header and every row in it each wear a chip (A-1129-01).
    const row = document.querySelector(`[data-chat-model="${keyOf(THINKER)}"]`) as HTMLElement;
    expect(within(row).getByText("Pay per use")).toHaveAttribute("data-billing", "pay_per_use");
    fireEvent.click(switchFor(THINKER));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Pay per use");
    fireEvent.click(within(dialog).getByRole("button", { name: /Keep it/ }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(onSetSwitch).not.toHaveBeenCalled();
  });

  it("asks before switching on a model whose phrase this build does not know, and reads no phrase from it", async () => {
    const odd = { ...MINI, billing: "per_use" } as ChatModelRow;
    const { onSetSwitch } = renderDefault({
      accounts: KEY_ON,
      models: MODELS.map((model) => (model === MINI ? odd : model)),
      switches: { allowed: new Set(), blocked: new Set([keyOf(MINI)]) },
    });
    // A phrase this build does not know is no phrase: no chip is drawn from it.
    expect(chatModelBilling(odd)).toBeUndefined();
    fireEvent.click(switchFor(odd));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    expect(onSetSwitch).not.toHaveBeenCalled();
  });

  // Frank, 2026-11-16: nothing that can bill is used automatically until the operator said yes for that use. A model
  // allowed on a key never allowed for chat must not vanish into "Only when picked": it says it needs the OK, with Allow.
  it("shows a model allowed on a kept-out key that bills as Needs your OK, and Allow asks, then writes its switch again", async () => {
    const held = {
      ...MINI,
      decidedBy: "account",
      notRoutable: { level: "account", reason: "placed_not_routable", needsOk: true, needsOkAccount: `${MINI.provider}:default` },
    } as ModelChoice;
    const { onSetSwitch } = renderDefault({
      models: [FLAGSHIP, held, THINKER, PLAN, ALWAYS],
      switches: { allowed: new Set([keyOf(MINI)]), blocked: new Set() },
    });
    expect(group(FLAGSHIP.provider).querySelector("[data-group-count]")).toHaveTextContent(`Needs your OK: ${MINI.name}.`);
    openGroup(FLAGSHIP.provider);
    const row = document.querySelector(`[data-chat-model="${keyOf(MINI)}"]`) as HTMLElement;
    expect(within(row).getByText("Needs your OK")).toBeTruthy();
    expect(within(row).getByText(/its account is not allowed for chat yet, and it bills/)).toBeTruthy();
    expect(switchFor(MINI)).toHaveAttribute("aria-checked", "false");
    fireEvent.click(within(row).getByRole("button", { name: "Allow" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(onSetSwitch).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));
    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(keyOf(MINI), "always"));
  });

  it.each([
    ["on the account that is on", "switch"],
    ["held after it was allowed", "Allow"],
  ])("asks as Pay per use for a model that waits for its own yes, %s, and passes on the accounts it asked about", async (_what, by) => {
    const allowAccounts = [{ id: `${MINI.provider}:on`, label: "Studio", setAt: "2026-12-01T00:00:00.000Z" }];
    const waits = {
      ...MINI,
      billing: "in_your_plan",
      decidedBy: "account",
      allowAccounts,
      notRoutable: { level: "account", reason: "placed_not_routable", ...(by === "Allow" ? { needsOk: true } : {}) },
    } as ModelChoice;
    const { onSetSwitch } = renderDefault({
      accounts: KEY_ON,
      models: [FLAGSHIP, waits, THINKER, PLAN, ALWAYS],
      switches: { allowed: new Set(by === "Allow" ? [keyOf(MINI)] : []), blocked: new Set() },
    });
    if (!document.querySelector(`[data-chat-model="${keyOf(MINI)}"]`)) openGroup(FLAGSHIP.provider);
    expect(switchFor(MINI)).toHaveAttribute("aria-checked", "false");
    const row = document.querySelector(`[data-chat-model="${keyOf(MINI)}"]`) as HTMLElement;
    if (by === "Allow") {
      expect(within(row).getByText(/this model can add to your bill, so it needs an OK of its own for chat\./)).toBeTruthy();
    }
    fireEvent.click(by === "Allow" ? within(row).getByRole("button", { name: "Allow" }) : switchFor(MINI));
    const dialog = await screen.findByRole("alertdialog");
    expect(onSetSwitch).not.toHaveBeenCalled();
    expect(within(dialog).getByText("Pay per use")).toBeTruthy();
    expect(within(dialog).getByText(`This covers one account: Studio · ${MINI.provider}:on.`)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));
    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(keyOf(MINI), "always", allowAccounts));
  });

  it("taking an allow away writes no switch, without asking", async () => {
    const { onSetSwitch } = renderDefault({ switches: { allowed: new Set([keyOf(MINI)]), blocked: new Set() } });
    openGroup(FLAGSHIP.provider);
    expect(within(group(FLAGSHIP.provider)).getByText("Allowed by you")).toBeTruthy();
    fireEvent.click(switchFor(MINI));
    await waitFor(() => expect(onSetSwitch).toHaveBeenCalledWith(keyOf(MINI), null));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("adding a kept-out account's model to the order asks once, then writes the switch and then the chain", async () => {
    const { onChainChange, onSetSwitch } = renderDefault();
    fireEvent.click(screen.getAllByRole("button", { name: "Add a model" })[0]);
    fireEvent.click(screen.getByRole("button", { name: `Use ${MINI.name}` }));
    expect(onChainChange).not.toHaveBeenCalled();
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Allow for chat" }));
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([keyOf(ALWAYS), keyOf(MINI)]));
    expect(onSetSwitch).toHaveBeenCalledTimes(1);
    expect(onSetSwitch).toHaveBeenCalledWith(keyOf(MINI), "always");
    expect(onSetSwitch.mock.invocationCallOrder[0]).toBeLessThan(onChainChange.mock.invocationCallOrder[0]);
  });

  it("adding a blocked model to the order takes the block away first, without asking", async () => {
    const { onChainChange, onSetSwitch } = renderDefault({ switches: { allowed: new Set(), blocked: new Set([keyOf(PLAN)]) } });
    fireEvent.click(screen.getAllByRole("button", { name: "Add a model" })[0]);
    fireEvent.click(screen.getByRole("button", { name: `Use ${PLAN.name}` }));
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([keyOf(ALWAYS), keyOf(PLAN)]));
    expect(onSetSwitch).toHaveBeenCalledWith(keyOf(PLAN), null);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("adding a model used automatically already writes the chain alone", () => {
    const { onChainChange, onSetSwitch } = renderDefault();
    fireEvent.click(screen.getAllByRole("button", { name: "Add a model" })[0]);
    fireEvent.click(screen.getByRole("button", { name: `Use ${PLAN.name}` }));
    expect(onChainChange).toHaveBeenCalledWith([keyOf(ALWAYS), keyOf(PLAN)]);
    expect(onSetSwitch).not.toHaveBeenCalled();
  });

  it("names what comes before the default order: a chat's own pick, an agent's own models and the rules", () => {
    renderDefault();
    expect(document.querySelector("[data-list-scope-note='default-order']")?.textContent).toBe(
      "A chat's own pick, an agent's own models and the rules in Advanced Routing all come before the default order.",
    );
  });

  it("puts Add a model under the order, as its last action, and not in its heading", () => {
    renderDefault();
    const add = screen.getByRole("button", { name: "Add a model" });
    const list = document.querySelector('[data-list="routable"]') as HTMLElement;
    expect(list.contains(add)).toBe(false);
    expect(list.compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("dragging between the default order and the groups", () => {
  const measure = Element.prototype.getBoundingClientRect;
  beforeEach(() => layout());
  afterEach(() => {
    Element.prototype.getBoundingClientRect = measure;
  });

  it("a model dragged up from its group lands in the order where it is dropped", async () => {
    const { onChainChange, onSetSwitch } = renderDefault();
    dragTo(screen.getByRole("button", { name: `Move ${PLAN.name}, or press for options` }), 500, 105);
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([keyOf(PLAN), keyOf(ALWAYS)]));
    expect(onSetSwitch).not.toHaveBeenCalled();
  });

  it("a pay-per-use model dragged up asks once first, then writes its switch and then the chain", async () => {
    const { onChainChange, onSetSwitch } = renderDefault({ accounts: KEY_ON, switches: { allowed: new Set(), blocked: new Set([keyOf(THINKER)]) } });
    dragTo(screen.getByRole("button", { name: `Move ${THINKER.name}, or press for options` }), 500, 150);
    const dialog = await screen.findByRole("alertdialog");
    expect(onChainChange).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Allow for chat" }));
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([keyOf(ALWAYS), keyOf(THINKER)]));
    expect(onSetSwitch).toHaveBeenCalledWith(keyOf(THINKER), null);
    expect(onSetSwitch.mock.invocationCallOrder[0]).toBeLessThan(onChainChange.mock.invocationCallOrder[0]);
  });

  it("a drop off the order adds nothing", () => {
    const { onChainChange } = renderDefault();
    dragTo(screen.getByRole("button", { name: `Move ${PLAN.name}, or press for options` }), 500, 600);
    expect(onChainChange).not.toHaveBeenCalled();
  });

  it("a row dragged out of the order onto the groups leaves the chain, and its switch is not written", async () => {
    const { onChainChange, onSetSwitch } = renderDefault({ chain: [keyOf(ALWAYS), keyOf(PLAN)] });
    dragTo(screen.getByLabelText(`Reorder ${PLAN.name}, or press for options`), 145, 500);
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([keyOf(ALWAYS)]));
    expect(onChainChange).toHaveBeenCalledTimes(1);
    expect(onSetSwitch).not.toHaveBeenCalled();
  });

  it("a tap on a model's grip opens its menu, and Add to the default order adds it at the end", async () => {
    const { onChainChange } = renderDefault();
    const grip = screen.getByRole("button", { name: `Move ${PLAN.name}, or press for options` });
    fireEvent.pointerDown(grip, { pointerId: 1, clientX: 20, clientY: 500, button: 0 });
    fireEvent.pointerUp(grip, { pointerId: 1, clientX: 20, clientY: 500 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add to the default order" }));
    await waitFor(() => expect(onChainChange).toHaveBeenCalledWith([keyOf(ALWAYS), keyOf(PLAN)]));
  });
});

describe("the chain editor's refusal of a blocked model", () => {
  function add(name: string) {
    fireEvent.click(screen.getAllByRole("button", { name: /add model/i })[0]);
    fireEvent.click(screen.getByRole("button", { name: `Use ${name}` }));
  }
  const blocked = { ...KEPT, notRoutable: { level: "model" as const, reason: "model_placed_not_routable" } };

  it("a rule's chain lets it lead and refuses it as a fallback, offering to use it automatically", async () => {
    const onChange = vi.fn();
    const onSetSwitch = vi.fn(async () => true);
    const { rerender } = render(
      <ModelRoutingEditor label="" subtitle="" modelList={[]} onChange={onChange} connectedModels={[FIRST, blocked]} onSetSwitch={onSetSwitch} />,
    );
    add(KEPT.name);
    expect(onChange).toHaveBeenLastCalledWith([keyOf(KEPT)]);
    onChange.mockClear();
    rerender(
      <ModelRoutingEditor
        label=""
        subtitle=""
        modelList={[keyOf(FIRST)]}
        onChange={onChange}
        connectedModels={[FIRST, blocked]}
        onSetSwitch={onSetSwitch}
      />,
    );
    add(KEPT.name);
    expect(onChange).not.toHaveBeenCalled();
    const notice = (await waitFor(() => {
      const found = document.querySelector("[data-chain-refusal]");
      expect(found).toBeTruthy();
      return found;
    })) as HTMLElement;
    expect(notice.textContent).toContain("lead a rule but not follow it");
    fireEvent.click(within(notice).getByRole("button", { name: "Use it automatically" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith([keyOf(FIRST), keyOf(KEPT)]));
    expect(onSetSwitch).toHaveBeenCalledWith(keyOf(KEPT), null);
  });

  it("a rule's chain refuses a keyboard move that would make a blocked lead a fallback, from the models.list mark alone", async () => {
    const onChange = vi.fn();
    render(
      <ModelRoutingEditor label="" subtitle="" modelList={[keyOf(KEPT), keyOf(FIRST)]} onChange={onChange} connectedModels={[FIRST, blocked]} />,
    );
    fireEvent.keyDown(screen.getByLabelText(`Reorder ${KEPT.name}, or press for options`), { key: "ArrowDown", altKey: true });
    expect(onChange).not.toHaveBeenCalled();
    await waitFor(() => expect(document.querySelector("[data-chain-refusal]")).toBeTruthy());
  });
});

describe("the marks in the pickers", () => {
  it("the full-screen picker marks a model-level and an account-level one, and both stay selectable", () => {
    const onSelect = vi.fn();
    render(
      <ModelPickerModal
        models={[
          { ...FIRST, notRoutable: { level: "model", reason: "model_placed_not_routable" } },
          { ...PLAN, notRoutable: { level: "account", reason: "placed_not_routable" } },
          KEPT,
        ]}
        onSelect={onSelect}
        onClose={vi.fn()}
      />,
    );
    const chips = screen.getAllByText("Only when picked");
    expect(chips).toHaveLength(2);
    expect(chips.map((chip) => chip.getAttribute("title")).slice().sort()).toEqual([
      "Arc does not use it by itself: its account is used for chat only when you pick it.",
      "Arc does not use it by itself: you switched it off for automatic use. It still works when you pick it.",
    ]);
    fireEvent.click(screen.getByRole("button", { name: `Use ${FIRST.name}` }));
    expect(onSelect).toHaveBeenCalledWith(keyOf(FIRST));
  });

  it("the chat picker's row wears the mark, and a plain row does not", () => {
    const row = (model: typeof FIRST) =>
      render(
        <ModelRow
          model={model}
          facts={modelRowFacts(model, {
            effectiveModel: null,
            activeModel: null,
            routingModel: null,
            currentRow: null,
            now: Date.now(),
          })}
          accountKind={undefined}
          expanded={false}
          onToggleExpanded={vi.fn()}
          highlighted={false}
          onPick={vi.fn()}
          onApply={vi.fn()}
          onMoreDetails={vi.fn()}
          tabStop
          onFocusItem={vi.fn()}
        />,
      );
    const { unmount } = row({ ...FIRST, notRoutable: { level: "model", reason: "model_placed_not_routable" } });
    expect(screen.getByText("Only when picked").getAttribute("title")).toBe(
      "Arc does not use it by itself: you switched it off for automatic use. It still works when you pick it.",
    );
    unmount();
    row(FIRST);
    expect(screen.queryByText("Only when picked")).toBeNull();
  });
});

describe("the model-pin approval card", () => {
  it("names the model, its provider and account kind, says what approving does, and answers through permission.request.resolve", async () => {
    const { container } = render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "permission-request",
            severity: "info",
            data: {
              source: "permission-request",
              event: "requested",
              requestId: "req-9",
              requesterId: "helper",
              requesterName: "Helper",
              targetId: "helper",
              targetName: "Helper",
              question: `Helper asks to use ${KEPT.name}, which is kept out of automatic use`,
              asked: `use ${KEPT.name}`,
              change: { kind: "model-pin", provider: KEPT.provider, model: KEPT.id, label: KEPT.name, accountKind: "api" },
              reason: "It needs the cheapest model for a bulk job",
              expiresAtMs: Date.now() + 30 * 60 * 1000,
            },
          }}
          text="Helper asks."
        />
      </MemoryRouter>,
    );
    expect(container.querySelector(`[data-permission-request-model="${keyOf(KEPT)}"]`)?.textContent).toBe(KEPT.name);
    expect(container.querySelector("[data-account-kind]")?.textContent).toBe("API");
    expect(container.querySelector("[data-permission-request-pin-note]")?.textContent).toContain("once, within 30 minutes");
    expect(container.querySelector("[data-permission-request-permissions-link]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /approve/i }));
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("permission.request.resolve", { id: "req-9", decision: "approve" }),
    );
  });
});

describe("Simulate", () => {
  it("words a model passed over because the operator keeps it out of automatic use", async () => {
    const gw = {
      status: "connected",
      on: () => () => {},
      request: async () => ({
        ok: true,
        payload: {
          route: {
            primary: { provider: FIRST.provider, model: FIRST.id },
            fallbacks: [],
            source: "default",
            dropped: [{ ref: keyOf(KEPT), reason: "model_not_routable" }],
          },
        },
      }),
    };
    render(
      <GatewayContext.Provider value={gw as never}>
        <SimulateBox agents={[]} accountKindOf={() => undefined} />
      </GatewayContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /run simulation/i }));
    await waitFor(() => expect(screen.getByText(`${keyOf(KEPT)} (Only when you pick it (set by you))`)).toBeTruthy());
  });
});

describe("the routing client's switches", () => {
  const apiWith = (request: ReturnType<typeof vi.fn>) =>
    renderHook(() => useRoutingApi(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <GatewayContext.Provider value={{ request } as never}>{children}</GatewayContext.Provider>
      ),
    }).result.current;

  it("reads the blocked and the allowed models from routing.get, and an answer without them as none", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { table: {}, notRoutableModels: [keyOf(KEPT)], allowedModels: [keyOf(FIRST)] } })
      .mockResolvedValueOnce({ ok: true, payload: { table: {} } });
    const api = apiWith(request);
    await expect(api.getRouting()).resolves.toMatchObject({ notRoutableModels: [keyOf(KEPT)], allowedModels: [keyOf(FIRST)] });
    await expect(api.getRouting()).resolves.toMatchObject({ notRoutableModels: [], allowedModels: [] });
  });

  it("writes one model's switch for chat through routing.model.setSwitch and throws the runtime's refusal", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { ok: true } })
      .mockResolvedValueOnce({ ok: true, payload: { ok: true } })
      .mockResolvedValueOnce({ ok: false, error: { message: "routing store unavailable" } });
    const api = apiWith(request);
    await api.setModelSwitch(keyOf(KEPT), "never");
    expect(request).toHaveBeenLastCalledWith("routing.model.setSwitch", { kind: "chat", modelKey: keyOf(KEPT), switch: "never" });
    await api.setModelSwitch(keyOf(KEPT), null);
    expect(request).toHaveBeenLastCalledWith("routing.model.setSwitch", { kind: "chat", modelKey: keyOf(KEPT), switch: null });
    const asked = [{ id: "fixture:one", label: "Studio", setAt: "2026-12-01T00:00:00.000Z" }];
    await expect(api.setModelSwitch(keyOf(KEPT), "always", "chat", asked)).rejects.toThrow("routing store unavailable");
    expect(request).toHaveBeenLastCalledWith("routing.model.setSwitch", {
      kind: "chat",
      modelKey: keyOf(KEPT),
      switch: "always",
      accounts: [{ id: "fixture:one", setAt: "2026-12-01T00:00:00.000Z" }],
    });
  });
});
