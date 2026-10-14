/** @vitest-environment jsdom */
// The binding over the engine's node layer, drawing S8 components through the
// real engine: bindings resolve and follow the data model, template children
// expand per item, a press reaches the host with its context resolved, an
// input writes back through `onChange`, an undeclared event reaches the host
// as the component sent it, the host's bindings reach every component, and an
// unknown component is reported, never thrown.
import { Children, StrictMode, isValidElement, useLayoutEffect, type ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ComponentProps, UiEvent } from "../components/contract";
import { HostProvider, SurfaceView, type HostBindings } from "./binding";
import { A2UI_VERSION, Engine, type A2uiMessage, type UiAction, type UiError, type WireComponent } from "./engine";
import { buildViews, type Catalogue } from "./registry";

const catalogue: Catalogue = {
  Text: { props: { text: { kind: "string", required: true, bindable: true } }, children: "none" },
  Column: { props: { children: { kind: "children", required: true } }, children: "list" },
  Button: { props: { child: { kind: "child" }, label: { kind: "string", bindable: true }, action: { kind: "action", required: true } }, children: "single" },
  Field: { props: { value: { kind: "string", bindable: true } }, children: "none" },
  Probe: { props: {}, children: "none" },
  CardStack: { props: { children: { kind: "children", required: true }, back: { kind: "children" }, value: { kind: "object", bindable: true } }, children: "list" },
};

const Text = ({ text }: ComponentProps<{ text?: string }>) => <p data-view="Text">{typeof text === "string" ? text : ""}</p>;
const Column = ({ children }: ComponentProps<Record<string, never>>) => <div data-view="Column">{children}</div>;
const Button = ({ child, label, action, onAction }: ComponentProps<{ child?: React.ReactNode; label?: string; action?: { event: UiEvent } }>) => (
  <button type="button" onClick={() => action && onAction(action.event)}>
    {label ?? child}
  </button>
);
const Field = ({ value, onChange, readOnly }: ComponentProps<{ value?: string }>) => (
  <input aria-label="field" value={typeof value === "string" ? value : ""} readOnly={readOnly} onChange={(e) => onChange?.(e.target.value)} />
);
/** Reports what the host lent it, and sends an event the card never declared. */
const Probe = ({ id, readOnly, density, live, onAction }: ComponentProps<Record<string, never>>) => (
  <button type="button" data-view="Probe" data-id={id} data-read-only={readOnly} data-density={density} data-live={live} onClick={() => onAction({ name: "synthesised", context: { from: id, who: { path: "/name" } } })}>
    probe
  </button>
);

/** A deck that reports the marks it was handed, by its cards' keys, and marks every card with one press. */
const Deck = ({ children, value, onChange }: ComponentProps<{ value?: unknown }>) => {
  const keys = Children.toArray(children).map((child) => (isValidElement(child) ? String(child.key).replace(/^\.\$/, "") : ""));
  return (
    <button type="button" data-view="Deck" data-keys={keys.join("|")} data-value={JSON.stringify(value)} onClick={() => onChange?.(Object.fromEntries(keys.map((key, i) => [key, i === 0 ? "not-yet" : "knew"])))}>
      deck
    </button>
  );
};

const views = buildViews(catalogue, { Text, Column, Button, Field, Probe, CardStack: Deck });
const SURFACE = "s";

function messages(components: WireComponent[], data: Record<string, unknown>): A2uiMessage[] {
  return [
    { version: A2UI_VERSION, createSurface: { surfaceId: SURFACE, catalogId: "player-one-chat" } },
    { version: A2UI_VERSION, updateComponents: { surfaceId: SURFACE, components } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId: SURFACE, path: "/", value: data } },
  ];
}

function mount(components: WireComponent[], data: Record<string, unknown>, host?: Partial<HostBindings>) {
  const onAction = vi.fn<(action: UiAction) => void>();
  const onError = vi.fn<(error: UiError) => void>();
  const hostAction = vi.fn<(event: UiEvent) => void>();
  const engine = new Engine({ catalogueId: "player-one-chat", views, onAction, onError });
  const result = engine.process(messages(components, data));
  const surface = engine.surface(SURFACE);
  const bindings: HostBindings = { onAction: hostAction, readOnly: false, density: "comfortable", live: true, ...host };
  const view = surface
    ? render(
        <HostProvider value={bindings}>
          <SurfaceView surface={surface} />
        </HostProvider>,
      )
    : undefined;
  return { engine, result, surface, view, onAction, onError, hostAction };
}

const setData = (engine: Engine, path: string, value: unknown) =>
  act(() => {
    engine.process([{ version: A2UI_VERSION, updateDataModel: { surfaceId: SURFACE, path, value } }]);
  });

describe("the binding over the node layer", () => {
  it("resolves a data binding and follows the data model", () => {
    const { engine, result } = mount(
      [
        { id: "root", component: "Column", children: ["greeting"] },
        { id: "greeting", component: "Text", text: { path: "/name" } },
      ],
      { name: "Ada" },
    );
    expect(result).toEqual({ ok: true });
    expect(screen.getByText("Ada")).toBeInTheDocument();

    setData(engine, "/name", "Grace");
    expect(screen.getByText("Grace")).toBeInTheDocument();
    expect(screen.queryByText("Ada")).toBeNull();
  });

  it("expands a template child list, one node per item, scoped to the item", () => {
    const { engine } = mount(
      [
        { id: "root", component: "Column", children: { componentId: "item", path: "/items" } },
        { id: "item", component: "Text", text: { path: "label" } },
      ],
      { items: [{ label: "one" }, { label: "two" }, { label: "three" }] },
    );
    expect(screen.getAllByText(/^(one|two|three)$/).map((p) => p.textContent)).toEqual(["one", "two", "three"]);

    setData(engine, "/items", [{ label: "uno" }, { label: "dos" }]);
    expect(screen.getAllByText(/^(uno|dos)$/).map((p) => p.textContent)).toEqual(["uno", "dos"]);
    expect(screen.queryByText("three")).toBeNull();
  });

  it("hands a component the action the card declared, and a press reaches the engine with its context resolved", async () => {
    const { onAction, hostAction } = mount(
      [
        { id: "root", component: "Column", children: ["ok"] },
        {
          id: "ok",
          component: "Button",
          child: "label",
          action: { event: { name: "confirm", context: { name: { path: "/name" }, fixed: "yes" } } },
        },
        { id: "label", component: "Text", text: "Confirm" },
      ],
      { name: "Ada" },
    );
    // The single child reference arrived rendered under its own prop name.
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0][0]).toEqual({
      name: "confirm",
      context: { name: "Ada", fixed: "yes" },
      surfaceId: SURFACE,
      sourceComponentId: "ok",
    });
    // A declared event goes through the engine, never straight to the host.
    expect(hostAction).not.toHaveBeenCalled();
  });

  it("hands an event the card did not declare to the host as the component sent it, with its bindings resolved", async () => {
    const { onAction, hostAction } = mount(
      [
        { id: "root", component: "Column", children: ["p"] },
        { id: "p", component: "Probe" },
      ],
      { name: "Ada" },
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "probe" }));
    });
    expect(hostAction).toHaveBeenCalledWith({ name: "synthesised", context: { from: "p", who: "Ada" } });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("hands a component-built event that adds to the declared context to the host with the selection it carries", async () => {
    // A selection footer builds `{ ...declared, value }` rather than handing the declared event back.
    const Footer = ({ action, onAction }: ComponentProps<{ action?: { event: UiEvent } }>) => (
      <button type="button" onClick={() => action && onAction({ name: action.event.name, context: { ...(action.event.context ?? {}), value: ["a", "b"] } })}>
        choose
      </button>
    );
    const footerViews = buildViews({ ...catalogue, Footer: { props: { action: { kind: "action", required: true } }, children: "none" } }, { Text, Column, Button, Field, Probe, Footer });
    const hostAction = vi.fn<(event: UiEvent) => void>();
    const engineAction = vi.fn<(action: UiAction) => void>();
    const engine = new Engine({ catalogueId: "player-one-chat", views: footerViews, onAction: engineAction });
    engine.process(messages([{ id: "root", component: "Footer", action: { event: { name: "choose", context: { label: { path: "/label" } } } } }], { label: "Pick" }));
    render(
      <HostProvider value={{ onAction: hostAction, readOnly: false, density: "comfortable", live: true }}>
        <SurfaceView surface={engine.surface(SURFACE)!} />
      </HostProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "choose" }));
    });
    expect(hostAction).toHaveBeenCalledWith({ name: "choose", context: { label: "Pick", value: ["a", "b"] } });
    expect(engineAction).not.toHaveBeenCalled();
  });

  it("writes a field's value back through onChange, and a sibling bound to the same path follows", () => {
    const { surface } = mount(
      [
        { id: "root", component: "Column", children: ["field", "echo"] },
        { id: "field", component: "Field", value: { path: "/name" } },
        { id: "echo", component: "Text", text: { path: "/name" } },
      ],
      { name: "Ada" },
    );
    act(() => {
      fireEvent.change(screen.getByLabelText("field"), { target: { value: "Grace" } });
    });
    expect(surface?.dataModel.get("/name")).toBe("Grace");
    expect(screen.getByText("Grace")).toBeInTheDocument();
    expect((screen.getByLabelText("field") as HTMLInputElement).value).toBe("Grace");
  });

  it("maps a deck's marks from its cards' instances to their values and back, key by key (DECISIONS 88)", () => {
    const { surface } = mount(
      [
        { id: "root", component: "CardStack", children: { componentId: "face", path: "/cards" }, back: { componentId: "face", path: "/cards" }, value: { path: "/marks" } },
        { id: "face", component: "Text", text: { path: "value" } },
      ],
      { cards: [{ value: "manzana" }, { value: "pan" }], marks: { pan: "knew" } },
    );
    const deck = document.querySelector<HTMLElement>('[data-view="Deck"]') as HTMLElement;
    const [first, second] = (deck.getAttribute("data-keys") ?? "").split("|");
    expect(first).not.toBe("manzana");
    // In: the data model's record, keyed by each card's value, reaches the deck keyed by the card it drew.
    expect(JSON.parse(deck.getAttribute("data-value") ?? "null")).toEqual({ [second]: "knew" });
    // Out: the deck's record, keyed by the cards it drew, is written keyed by each card's value.
    act(() => {
      fireEvent.click(deck);
    });
    expect(surface?.dataModel.get("/marks")).toEqual({ manzana: "not-yet", pan: "knew" });
    expect(JSON.parse(deck.getAttribute("data-value") ?? "null")).toEqual({ [first]: "not-yet", [second]: "knew" });
  });

  it("gives a literal value no onChange: the field draws read-only and the data model stays untouched", () => {
    const { surface } = mount(
      [
        { id: "root", component: "Column", children: ["field"] },
        { id: "field", component: "Field", value: "fixed" },
      ],
      { name: "Ada" },
    );
    const field = screen.getByLabelText("field") as HTMLInputElement;
    expect(field.value).toBe("fixed");
    act(() => {
      fireEvent.change(field, { target: { value: "Grace" } });
    });
    expect(field.value).toBe("fixed");
    expect(surface?.dataModel.get("/name")).toBe("Ada");
  });

  it("lends every component the host's bindings and the component id", () => {
    mount(
      [
        { id: "root", component: "Column", children: ["p"] },
        { id: "p", component: "Probe" },
      ],
      {},
      { readOnly: true, density: "compact", live: false },
    );
    const probe = screen.getByRole("button", { name: "probe" });
    expect(probe).toHaveAttribute("data-id", "p");
    expect(probe).toHaveAttribute("data-read-only", "true");
    expect(probe).toHaveAttribute("data-density", "compact");
    expect(probe).toHaveAttribute("data-live", "false");
  });

  it("reports a referenced unknown component by name, draws a diagnostic in its place and keeps its siblings", () => {
    // The engine's default validation admits an unknown type (payload-validator
    // allows unknown elements when no config is given); the resolver then reports
    // UNKNOWN_COMPONENT_TYPE once and hands the binding a node to draw.
    const { result, onError } = mount(
      [
        { id: "root", component: "Column", children: ["greeting", "odd"] },
        { id: "greeting", component: "Text", text: "hello" },
        { id: "odd", component: "Nope", text: "x" },
      ],
      {},
    );
    expect(result).toEqual({ ok: true });
    expect(screen.getByText("hello")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("Unknown component: Nope");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({ code: "UNKNOWN_COMPONENT_TYPE", surfaceId: SURFACE });
    expect(onError.mock.calls[0][0].message).toContain("Nope");
  });

  it("returns a refused message as a result and a report, and throws nothing", () => {
    const { engine, onError } = mount(
      [
        { id: "root", component: "Column", children: ["greeting"] },
        { id: "greeting", component: "Text", text: "hello" },
      ],
      {},
    );
    let result: ReturnType<Engine["process"]> | undefined;
    expect(() => {
      result = engine.process([
        { version: A2UI_VERSION, updateComponents: { surfaceId: "missing", components: [{ id: "root", component: "Text", text: "x" }] } },
      ]);
    }).not.toThrow();
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining("missing") } });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toContain("missing");
    // Control: the refusal did not take the surface down.
    expect(screen.getByText("hello")).toBeInTheDocument();
  });

  it("shows nothing, and throws nothing, for a surface whose root has not arrived", () => {
    const engine = new Engine({ catalogueId: "player-one-chat", views, onAction: () => {} });
    engine.process([{ version: A2UI_VERSION, createSurface: { surfaceId: SURFACE, catalogId: "player-one-chat" } }]);
    render(<SurfaceView surface={engine.surface(SURFACE)!} />);
    expect(screen.getByText("Nothing to show yet.")).toBeInTheDocument();
  });

  it("in a chat, draws nothing at all for a surface whose root has not arrived, rather than a line that comes and goes", () => {
    const engine = new Engine({ catalogueId: "player-one-chat", views, onAction: () => {} });
    engine.process([{ version: A2UI_VERSION, createSurface: { surfaceId: SURFACE, catalogId: "player-one-chat" } }]);
    const { container } = render(
      <HostProvider value={{ onAction: () => {}, readOnly: true, density: "comfortable", live: true }}>
        <SurfaceView surface={engine.surface(SURFACE)!} />
      </HostProvider>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText("Nothing to show yet.")).toBeNull();
  });
});

describe("the surface's first commit (planning/ui-cards/lanes/settle.md)", () => {
  const SPEC: WireComponent[] = [
    { id: "root", component: "Column", children: ["greeting"] },
    { id: "greeting", component: "Text", text: { path: "/name" } },
  ];

  /** What the page holds when the commit that first draws the surface lands: before any passive effect, as a busy browser may paint it. */
  function firstCommitOf(tree: ReactNode): string {
    const commits: string[] = [];
    function FirstCommit() {
      useLayoutEffect(() => {
        commits.push(document.body.innerHTML);
      }, []);
      return null;
    }
    render(
      <>
        {tree}
        <FirstCommit />
      </>,
    );
    return commits[0];
  }

  it("draws the card's root in the first commit, never the empty line first", () => {
    // The resolver was made in the store's subscribe, a passive effect: the first commit drew "Nothing to show yet.", and a
    // busy browser painted it (the operator's card fell from 648 to 77 px for 30 to 130 ms).
    const engine = new Engine({ catalogueId: "player-one-chat", views, onAction: () => {} });
    engine.process(messages(SPEC, { name: "Ada" }));
    const first = firstCommitOf(<SurfaceView surface={engine.surface(SURFACE)!} />);
    expect(first).toContain("Ada");
    expect(first).not.toContain("Nothing to show yet.");
    expect(first).not.toContain('data-ui-cards="empty"');
  });

  it("draws the root in the first commit in a chat too, and nothing else", () => {
    const engine = new Engine({ catalogueId: "player-one-chat", views, onAction: () => {} });
    engine.process(messages(SPEC, { name: "Ada" }));
    const first = firstCommitOf(
      <HostProvider value={{ onAction: () => {}, readOnly: true, density: "comfortable", live: true }}>
        <SurfaceView surface={engine.surface(SURFACE)!} />
      </HostProvider>,
    );
    expect(first).toContain('data-view="Column"');
    expect(first).toContain("Ada");
  });

  it("keeps a working resolver through React's rehearsal of a remount, and disposes it on unmount", () => {
    // StrictMode subscribes, unsubscribes (disposing the first resolver) and subscribes again: the second read makes another.
    const engine = new Engine({ catalogueId: "player-one-chat", views, onAction: () => {} });
    engine.process(messages(SPEC, { name: "Ada" }));
    const view = render(
      <StrictMode>
        <SurfaceView surface={engine.surface(SURFACE)!} />
      </StrictMode>,
    );
    expect(screen.getByText("Ada")).toBeInTheDocument();
    setData(engine, "/name", "Grace");
    expect(screen.getByText("Grace")).toBeInTheDocument();
    view.unmount();
    // Disposed: the data model moves on without anything drawn listening.
    expect(() => setData(engine, "/name", "Ada")).not.toThrow();
  });
});
