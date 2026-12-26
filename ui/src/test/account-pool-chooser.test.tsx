/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountPoolChooser } from "@/components/pools/AccountPoolChooser";
import type { AccountPool } from "@/gateway/accountPools";
import type { ActivePoolInfo, ProjectPoolPolicy } from "@/gateway/poolContext";

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

// The pools of mai, by name: Default Pool, G1 and Claude Code.
function pool(id: string, name: string, extra: Partial<AccountPool> = {}): AccountPool {
  return { id, name, isDefault: id === "default", accountOrder: [], strategy: { kind: "inherit" }, accountCount: 1, readyCount: 1, ...extra };
}
const POOLS = [
  pool("default", "Default Pool", { accountCount: 19, readyCount: 19 }),
  pool("g1", "G1"),
  pool("claude-code", "Claude Code", { accountCount: 5, readyCount: 5 }),
];
const ONLY_DEFAULT: ProjectPoolPolicy = {
  projectId: "p1",
  projectName: "Example Org",
  defaultPoolId: null,
  allowedPools: [],
  effectiveAllowedPools: ["default"],
};
const G1_IN_FORCE: ActivePoolInfo = {
  id: "g1",
  name: "G1",
  source: "session_explicit",
  exists: true,
  payerSummary: "G1 (g1)",
  inheritedFallback: { id: "default", name: "Default Pool", source: "default" },
};

function renderChooser(props: Partial<React.ComponentProps<typeof AccountPoolChooser>> = {}) {
  const onChange = vi.fn();
  const view = render(
    <MemoryRouter>
      <AccountPoolChooser
        variant="inline"
        label="Account pool for this chat"
        pools={POOLS}
        value="g1"
        onChange={onChange}
        allowInherit
        inheritTarget={{ id: "default", name: "Default Pool", source: "default" }}
        active={G1_IN_FORCE}
        policy={ONLY_DEFAULT}
        {...props}
      />
    </MemoryRouter>,
  );
  return { onChange, ...view };
}

afterEach(cleanup);

describe("AccountPoolChooser, inline", () => {
  it("names the pool in force and why, marks it, and says what is outside the project", () => {
    const { container } = renderChooser();
    const summary = container.querySelector("[data-pool-summary]")!;
    expect(summary.textContent).toContain("Account pool in force");
    expect(summary.querySelector("[data-pool-summary-name]")?.textContent).toBe("G1");
    expect(summary.querySelector('[data-pool-chip="source"]')?.textContent).toBe("This chat");
    expect(summary.querySelector('[data-pool-chip="outside-project"]')?.textContent).toBe("Outside project");

    const g1 = container.querySelector('[data-pool-option="g1"]')!;
    expect(g1.getAttribute("aria-selected")).toBe("true");
    expect(within(g1 as HTMLElement).getByText("In force")).toBeTruthy();
    expect(g1.textContent).toContain("1 ready · Outside project");
    const def = container.querySelector('[data-pool-option="default"]')!;
    expect(def.getAttribute("aria-selected")).toBe("false");
    expect(def.textContent).toContain("19 ready · Allowed by project");
    expect(def.textContent).not.toContain("In force");
  });

  it("offers Inherit, always naming where it lands", () => {
    const { container, rerender } = renderChooser({ value: null, active: { ...G1_IN_FORCE, id: "default", name: "Default Pool", source: "default" } });
    const inherit = container.querySelector('[data-pool-option="inherit"]')!;
    expect(inherit.getAttribute("aria-selected")).toBe("true");
    expect(inherit.textContent).toContain("Inherit");
    expect(inherit.textContent).toContain("Default Pool");
    expect(inherit.textContent).toContain("Set no pool here · Default Pool");
    // Inheriting Default Pool: the Default Pool row carries the In force mark, without a check of its own.
    expect(within(container.querySelector('[data-pool-option="default"]') as HTMLElement).getByText("In force")).toBeTruthy();

    // When a pool is set, Inherit stays in the list with the same "Set no pool here · <pool>" line.
    rerender(
      <MemoryRouter>
        <AccountPoolChooser
          variant="inline"
          label="Account pool for this chat"
          pools={POOLS}
          value="g1"
          onChange={vi.fn()}
          allowInherit
          inheritTarget={{ id: "default", name: "Default Pool", source: "default" }}
          active={G1_IN_FORCE}
          policy={ONLY_DEFAULT}
        />
      </MemoryRouter>,
    );
    const inheritWhenSet = container.querySelector('[data-pool-option="inherit"]')!;
    expect(inheritWhenSet.getAttribute("aria-selected")).toBe("false");
    expect(inheritWhenSet.textContent).toContain("Set no pool here · Default Pool");
  });

  it("hands the pick to the caller and writes nothing itself", () => {
    const { container, onChange } = renderChooser();
    fireEvent.click(container.querySelector('[data-pool-option="claude-code"]')!);
    expect(onChange).toHaveBeenCalledWith("claude-code");
    fireEvent.click(container.querySelector('[data-pool-option="inherit"]')!);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("moves between the rows with the arrow keys, from the chosen row, and ends with Home and End", () => {
    const { container } = renderChooser();
    const list = container.querySelector("[data-pool-list]")!;
    const rows = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'));
    expect(rows.map((row) => row.getAttribute("tabindex"))).toEqual(["-1", "-1", "0", "-1"]);
    rows[2].focus();
    fireEvent.keyDown(rows[2], { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[3]);
    fireEvent.keyDown(rows[3], { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[2]);
    fireEvent.keyDown(rows[2], { key: "Home" });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0], { key: "End" });
    expect(document.activeElement).toBe(rows[3]);
  });

  it("does not list a pool with Chat switched off at all", () => {
    const off = pool("voice", "Voice only", { disabledKinds: { chat: true } });
    const { container } = renderChooser({ pools: [...POOLS, off] });
    expect(container.querySelector('[data-pool-option="voice"]')).toBeNull();
    expect(container.textContent).not.toContain("Voice only");
    expect(container.querySelectorAll('[role="option"]').length).toBe(4);
  });

  it("keeps a Chat-off pool the chat is on, with the reason, and will not pick it again", () => {
    const off = pool("voice", "Voice only", { disabledKinds: { chat: true } });
    const { container, onChange } = renderChooser({
      pools: [...POOLS, off],
      value: "voice",
      active: { ...G1_IN_FORCE, id: "voice", name: "Voice only" },
    });
    const row = container.querySelector('[data-pool-option="voice"]')!;
    expect(row.textContent).toContain("Chat is off in this pool");
    expect(row.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(row);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("says so plainly when the Default Pool is the only one on offer", () => {
    const off = pool("voice", "Voice only", { disabledKinds: { chat: true } });
    const { container } = renderChooser({ pools: [POOLS[0], off], value: null, active: undefined, policy: undefined });
    expect(container.querySelectorAll('[role="option"]').length).toBe(2);
    const note = container.querySelector("[data-pool-only-default]")!;
    expect(note.textContent).toContain("Only the Default Pool is available for chat");
    expect(within(note as HTMLElement).getByRole("link", { name: "Accounts & Pools" }).getAttribute("href")).toBe("/admin/accounts");
    cleanup();
    const more = renderChooser();
    expect(more.container.querySelector("[data-pool-only-default]")).toBeNull();
  });

  it("does not offer Inherit when what it lands on has Chat off, and says so", () => {
    const off = pool("tts", "Voice only", { disabledKinds: { chat: true } });
    const { container, onChange } = renderChooser({
      pools: [...POOLS, off],
      inheritTarget: { id: "tts", name: "Voice only", source: "agent" },
    });
    const inherit = container.querySelector('[data-pool-option="inherit"]')!;
    expect(inherit.textContent).toContain("Voice only · Chat is off in it");
    expect(inherit.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(inherit);
    expect(onChange).not.toHaveBeenCalled();
    // Chosen already (nothing is set), it stays a plain, selected row: there is nothing to clear.
    cleanup();
    const chosen = renderChooser({
      pools: [...POOLS, off],
      value: null,
      active: undefined,
      inheritTarget: { id: "tts", name: "Voice only", source: "agent" },
    });
    expect(chosen.container.querySelector('[data-pool-option="inherit"]')?.getAttribute("aria-selected")).toBe("true");
  });

  it("names the pool with Chat off where Inherit names two", () => {
    const off = pool("tts", "Voice only", { disabledKinds: { chat: true } });
    const { container } = renderChooser({
      pools: [...POOLS, off],
      inheritTarget: { id: "tts", name: "Claude Code's pool, or Default Pool on Arc", source: "default" },
    });
    const inherit = container.querySelector('[data-pool-option="inherit"]')!;
    expect(inherit.textContent).toContain(
      "Claude Code's pool, or Default Pool on Arc · Chat is off in Voice only",
    );
    expect(inherit.getAttribute("aria-disabled")).toBe("true");
  });

  it("says plainly when the pool set here no longer exists, and never reads it as the Default Pool", () => {
    const { container } = renderChooser({
      value: "gone",
      active: { ...G1_IN_FORCE, id: "gone", name: "gone", exists: false },
    });
    expect(container.querySelector("[data-pool-dangling]")?.textContent).toContain("gone");
    expect(container.querySelector('[data-pool-option="default"]')?.getAttribute("aria-selected")).toBe("false");
  });

  it("shows the unreadable notice and Unavailable summary in cases A, B and C, omitting the Default-only line", () => {
    const sentenceA =
      "The account pool settings couldn't be read, so this chat can't use your connected accounts until that's fixed. Accounts that need no sign-in still work.";
    const sentenceBC =
      "The account pool settings couldn't be read, so this chat is paused until that's fixed.";

    // Case A with only Default Pool in list
    const viewA = renderChooser({
      pools: [POOLS[0]],
      value: null,
      active: {
        id: "default",
        name: "Default Pool",
        source: "default",
        exists: true,
        storeUnavailableFenced: true,
        payerSummary: null,
        inheritedFallback: null,
      },
    });
    expect(viewA.container.querySelector("[data-pool-summary-name]")?.textContent).toBe("Account pools");
    expect(viewA.container.querySelector('[data-pool-chip="source"]')?.textContent).toBe("Unavailable");
    expect(viewA.container.querySelector("[data-pool-unreadable]")?.textContent).toContain(
      `${sentenceA} You can't change the pool until then.`,
    );
    expect(viewA.container.querySelector("[data-pool-dangling]")).toBeNull();
    expect(viewA.container.querySelector("[data-pool-only-default]")).toBeNull();
    for (const optionId of ["inherit", "default"]) {
      const row = viewA.container.querySelector<HTMLButtonElement>(`[data-pool-option="${optionId}"]`)!;
      expect(row.getAttribute("aria-disabled")).toBe("true");
      expect(row.className).toContain("cursor-not-allowed");
      expect(row.className).not.toContain("hover:bg-accent");
      fireEvent.click(row);
    }
    expect(viewA.onChange).not.toHaveBeenCalled();
    cleanup();

    // Case B: __unreadable__ sentinel without flag
    const viewB = renderChooser({
      pools: [POOLS[0]],
      value: null,
      active: {
        id: "__unreadable__",
        name: "__unreadable__",
        source: "default",
        exists: false,
        payerSummary: null,
        inheritedFallback: null,
      },
    });
    expect(viewB.container.querySelector("[data-pool-summary-name]")?.textContent).toBe("Account pools");
    expect(viewB.container.querySelector('[data-pool-chip="source"]')?.textContent).toBe("Unavailable");
    expect(viewB.container.querySelector("[data-pool-unreadable]")?.textContent).toContain(
      `${sentenceBC} You can't change the pool until then.`,
    );
    expect(viewB.container.querySelector("[data-pool-dangling]")).toBeNull();
    expect(viewB.container.textContent).not.toContain("was deleted");
    fireEvent.click(viewB.container.querySelector('[data-pool-option="default"]')!);
    expect(viewB.onChange).not.toHaveBeenCalled();
    cleanup();

    // Case C: chat's own pool id with exists: false and storeUnavailableFenced: true
    const viewC = renderChooser({
      pools: [POOLS[0]],
      value: "g1",
      active: {
        id: "g1",
        name: "g1",
        source: "session_explicit",
        exists: false,
        storeUnavailableFenced: true,
        payerSummary: null,
        inheritedFallback: null,
      },
    });
    expect(viewC.container.querySelector("[data-pool-unreadable]")?.textContent).toContain(
      `${sentenceBC} You can't change the pool until then.`,
    );
    expect(viewC.container.querySelector("[data-pool-dangling]")).toBeNull();
    expect(viewC.container.textContent).not.toContain("was deleted");
    fireEvent.click(viewC.container.querySelector('[data-pool-option="inherit"]')!);
    expect(viewC.onChange).not.toHaveBeenCalled();
  });

  it("shows the helpers switch, and cannot turn it on with no pool of its own", () => {
    const change = vi.fn();
    const { container, rerender } = renderChooser({ coversChildren: { value: true, onChange: change } });
    const row = container.querySelector("[data-pool-covers-children]")!;
    expect(row.textContent).toContain("Helpers inherit this pool");
    const toggle = within(row as HTMLElement).getByRole("switch");
    fireEvent.click(toggle);
    expect(change).toHaveBeenCalledWith(false);
    rerender(
      <MemoryRouter>
        <AccountPoolChooser
          variant="inline"
          label="Account pool for this chat"
          pools={POOLS}
          value={null}
          allowInherit
          onChange={vi.fn()}
          coversChildren={{ value: true, onChange: change }}
        />
      </MemoryRouter>,
    );
    expect(within(container.querySelector("[data-pool-covers-children]") as HTMLElement).getByRole("switch")).toHaveProperty(
      "disabled",
      true,
    );
  });
});

describe("AccountPoolChooser, dropdown", () => {
  it("reads as Inherit with the pool it lands on, opens a list of the same rows, and closes on a pick", () => {
    const { onChange } = renderChooser({
      variant: "dropdown",
      value: null,
      active: undefined,
      policy: undefined,
      triggerData: { "data-agent-pool-select": true },
    });
    const trigger = screen.getByRole("button", { name: /Account pool for this chat: Inherit/ });
    expect(trigger.getAttribute("data-agent-pool-select")).not.toBeNull();
    expect(trigger.textContent).toContain("Default Pool");
    fireEvent.click(trigger);
    const option = screen.getByRole("option", { name: /^G1/ });
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledWith("g1");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("cuts a long name for where Inherit lands inside the field, keeps Inherit whole, and says it all on hover", () => {
    const longName = "each project's pool, or Claude Code's pool";
    renderChooser({
      variant: "dropdown",
      value: null,
      active: undefined,
      inheritTarget: { id: "", name: longName, source: "default" },
    });
    const trigger = screen.getByRole("button", { name: /Account pool for this chat: Inherit/ });
    const chip = trigger.querySelector<HTMLElement>('[data-pool-chip="inherit-target"]')!;
    expect(chip.textContent).toBe(longName);
    expect(chip.classList.contains("shrink-0")).toBe(false);
    expect(chip.classList.contains("min-w-0")).toBe(true);
    expect(chip.firstElementChild?.classList.contains("truncate")).toBe(true);
    expect(within(trigger).getByText("Inherit").classList.contains("shrink-0")).toBe(true);
    expect(trigger.title).toBe(`Inherit · ${longName}`);
  });

  it("cuts a long pool name rather than its count, and says it all on hover", () => {
    const longName = "Client accounts for the northern region";
    renderChooser({ variant: "dropdown", value: "long", pools: [...POOLS, pool("long", longName)] });
    const trigger = screen.getByRole("button", { name: `Account pool for this chat: ${longName}` });
    expect(within(trigger).getByText(longName).classList.contains("truncate")).toBe(true);
    expect(within(trigger).getByText("1 ready").classList.contains("shrink-0")).toBe(true);
    expect(trigger.title).toBe(`${longName} · 1 ready`);
  });

  it("adds a Create pool row when asked, and uses it without picking", () => {
    const create = vi.fn();
    const { onChange } = renderChooser({ variant: "dropdown", value: "default", allowInherit: false, onCreatePool: create });
    fireEvent.click(screen.getByRole("button", { name: /Account pool for this chat: Default Pool/ }));
    fireEvent.click(screen.getByText("Create pool…"));
    expect(create).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("warns on the field when the pool it holds is gone", () => {
    renderChooser({ variant: "dropdown", value: "gone", danglingPoolId: "gone", allowInherit: false });
    const trigger = screen.getByRole("button", { name: /Account pool for this chat: Choose a pool/ });
    fireEvent.click(trigger);
    expect(document.querySelector("[data-pool-dangling]")).toBeTruthy();
  });

  it("renders a block-level flex trigger and caps its open list to available viewport height", () => {
    renderChooser({ variant: "dropdown", value: "default", allowInherit: true });
    const trigger = screen.getByRole("button", { name: /Account pool for this chat: Default Pool/ });
    expect(trigger.className.split(/\s+/)).toContain("flex");
    expect(trigger.className.split(/\s+/)).not.toContain("inline-flex");
    fireEvent.click(trigger);
    const list = screen.getByRole("listbox", { name: "Account pool for this chat" });
    const popover = list.parentElement?.closest<HTMLElement>('[aria-label="Account pool for this chat"]');
    expect(popover?.className).toContain("--radix-popover-content-available-height");
    const scroll = popover?.querySelector<HTMLElement>("[data-pool-scroll]");
    expect(scroll?.className).toContain("overflow-y-auto");
    expect(scroll?.contains(list)).toBe(true);
  });
});

describe("AccountPoolChooser, read-only link", () => {
  it("names the pool and links to where it is set, with no choice", () => {
    const { container } = renderChooser({
      variant: "readonly-link",
      value: "claude-code",
      linkTo: "/admin/harnesses",
      linkLabel: "Set on Admin › Harnesses",
    });
    expect(container.querySelector("[data-pool-readonly-name]")?.textContent).toBe("Claude Code");
    expect(screen.getByRole("link", { name: /Set on Admin/ }).getAttribute("href")).toBe("/admin/harnesses");
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });
});
