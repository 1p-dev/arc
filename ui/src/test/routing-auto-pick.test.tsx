/**
 * Auto pick in the routing UI: a rule, the default and an agent's route can be
 * an Auto pick, whose listed models narrow the choice. The helpers keep the
 * flag through model edits, a pick with no models still routes, and the
 * toggle is offered only while a decision model is ready (or the route already
 * is one, so it can be turned off).
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { catalogueRouteLabel, listRefModels } from "@/gateway/routingDisplay";
import { withAgentRule, withAutoNote, withDefaultAutoPick, withDefaultChain, withAutoPick } from "@/gateway/routing";

const purposes = vi.hoisted(() => ({ ready: true, autoRoutable: undefined as boolean | undefined }));
vi.mock("@/gateway/modelPurposesApi", () => ({
  useModelPurposes: () => ({
    purposes: {
      revision: 1,
      purposes: {
        judgement: { providers: purposes.ready ? [{ provider: "typesafe", usable: true, default: { id: "jev" } }] : [] },
      },
      ...(purposes.autoRoutable === undefined ? {} : { auto: { routable: purposes.autoRoutable } }),
    },
    loading: false,
    error: null,
    refresh: async () => {},
  }),
}));

import { AutoNoteField } from "@/components/settings/AutoNoteField";
import { AutoPickToggle } from "@/components/settings/AutoPickToggle";

afterEach(() => {
  cleanup();
  purposes.ready = true;
  purposes.autoRoutable = undefined;
});

describe("Auto pick routes", () => {
  it("names a pick with no models and lists a narrowed pick's models", () => {
    expect(catalogueRouteLabel({ auto: true })).toBe("Auto pick");
    expect(listRefModels({}, { auto: true })).toEqual([]);
    expect(listRefModels({}, { auto: true, models: ["p/a"] })).toEqual(["p/a"]);
    expect(catalogueRouteLabel({ auto: true, models: ["p/a"] })).toBeUndefined();
  });

  it("keeps the flag through model edits, and turns back into a chain", () => {
    expect(withAutoPick(["p/a"], true)).toEqual({ auto: true, models: ["p/a"] });
    expect(withAutoPick([], true)).toEqual({ auto: true });
    expect(withAutoPick(["p/a"], false)).toEqual({ models: ["p/a"] });
  });

  it("keeps an Auto pick default when its models are edited or emptied", () => {
    const table = { default: { auto: true as const, models: ["p/a"] } };
    expect(withDefaultChain(table, ["p/b"]).default).toEqual({ auto: true, models: ["p/b"] });
    expect(withDefaultChain(table, []).default).toEqual({ auto: true });
  });

  it("turns the default into an Auto pick and back, keeping its models", () => {
    const on = withDefaultAutoPick({ default: { models: ["p/a"] } }, true);
    expect(on.default).toEqual({ auto: true, models: ["p/a"] });
    expect(withDefaultAutoPick(on, false).default).toEqual({ models: ["p/a"] });
    expect(withDefaultAutoPick({ default: { auto: true } }, false)).not.toHaveProperty("default");
  });

  it("writes an agent's route as an Auto pick, which routes with no models", () => {
    const table = withAgentRule({}, "coder", [], { auto: true });
    expect(table.rules).toEqual([
      { id: expect.any(String), enabled: undefined, when: [{ provider: "agent", value: "coder" }], role: undefined, use: { auto: true } },
    ]);
    expect(withAgentRule(table, "coder", []).rules).toEqual([]);
  });
});

describe("AutoPickToggle", () => {
  it("is offered while a decision model is ready, and reports the switch", async () => {
    const onChange = vi.fn();
    render(<AutoPickToggle on={false} onChange={onChange} />);
    fireEvent.click(await screen.findByRole("checkbox"));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("says scheduled jobs do not ask Auto, now that channel chats do (Frank, 2026-11-16)", async () => {
    const { container } = render(<AutoPickToggle on={false} onChange={vi.fn()} />);
    await screen.findByRole("checkbox");
    expect(container.textContent).toContain("Scheduled jobs don't ask it.");
    expect(container.textContent).not.toContain("messaging channels");
  });

  it("cannot be turned on while no model is used automatically, and says why; a route on Auto can still be turned off", async () => {
    purposes.autoRoutable = false;
    const onChange = vi.fn();
    const { container, rerender } = render(<AutoPickToggle on={false} onChange={onChange} />);
    const box = await screen.findByRole("checkbox");
    expect(box).toBeDisabled();
    expect(container.querySelector("[data-auto-pick-unavailable]")).not.toBeNull();
    expect(container.textContent).toContain("No model is used automatically, so Auto has nothing to pick from.");
    fireEvent.click(box);
    expect(onChange).not.toHaveBeenCalled();
    rerender(<AutoPickToggle on onChange={onChange} />);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("is hidden with no decision model, unless the route already is an Auto pick", async () => {
    purposes.ready = false;
    const { container, rerender } = render(<AutoPickToggle on={false} onChange={() => {}} />);
    expect(container.querySelector("[data-auto-pick-toggle]")).toBeNull();
    rerender(<AutoPickToggle on onChange={() => {}} />);
    await waitFor(() => expect(container.querySelector("[data-auto-pick-toggle]")).not.toBeNull());
    expect(container.textContent).toContain("No decision model is ready");
  });
});

describe("the operator's note for Auto", () => {
  it("sets the note on the table, and an empty one clears it", () => {
    const table = { default: { auto: true as const } };
    expect(withAutoNote(table, "Prefer Claude")).toEqual({ default: { auto: true }, autoNote: "Prefer Claude" });
    expect(withAutoNote({ ...table, autoNote: "Prefer Claude" }, "")).toEqual(table);
  });

  it("reports what is typed", () => {
    const onChange = vi.fn();
    render(<AutoNoteField note="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Guidance for Auto"), { target: { value: "Prefer Claude" } });
    expect(onChange).toHaveBeenCalledWith("Prefer Claude");
  });

  it("opens inside the Auto pick panel while the switch is on, and is inert while it is off", async () => {
    const { container, rerender } = render(
      <AutoPickToggle on={false} onChange={() => {}}>
        <AutoNoteField note="Prefer Claude" onChange={() => {}} />
      </AutoPickToggle>,
    );
    const more = await waitFor(() => {
      const node = container.querySelector("[data-auto-pick-panel] [data-auto-pick-more]");
      expect(node).not.toBeNull();
      return node as HTMLElement;
    });
    expect(more.hasAttribute("inert")).toBe(true);
    expect(more.getAttribute("aria-hidden")).toBe("true");
    rerender(
      <AutoPickToggle on onChange={() => {}}>
        <AutoNoteField note="Prefer Claude" onChange={() => {}} />
      </AutoPickToggle>,
    );
    await waitFor(() => expect(more.hasAttribute("inert")).toBe(false));
    expect(more.hasAttribute("aria-hidden")).toBe(false);
    expect(screen.getByLabelText("Guidance for Auto")).toHaveValue("Prefer Claude");
  });
});
