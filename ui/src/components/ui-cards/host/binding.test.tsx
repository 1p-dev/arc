/** @vitest-environment jsdom */
// The binding over the engine's node layer, through the real engine: bindings
// resolve and follow the data model, template children expand per item, a press
// dispatches with its resolved context, a field writes back through its binding,
// and an unknown component is reported, never thrown.
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SurfaceView, defineView } from "./binding";
import { A2UI_VERSION, Engine, prop, type A2uiMessage, type UiAction, type UiError, type WireComponent } from "./engine";

const Text = defineView("Text", z.object({ text: prop.string() }).strict(), ({ props }) => (
  <p data-view="Text">{typeof props.text === "string" ? props.text : ""}</p>
));
const Column = defineView("Column", z.object({ children: prop.children() }).strict(), ({ props, renderChild }) => (
  <div data-view="Column">{renderChild(props.children)}</div>
));
const Button = defineView(
  "Button",
  z.object({ child: prop.child(), action: prop.action() }).strict(),
  ({ props, renderChild }) => (
    <button type="button" onClick={() => props.action?.()}>
      {renderChild(props.child)}
    </button>
  ),
);
const Field = defineView("Field", z.object({ value: prop.string() }).strict(), ({ props, set }) => (
  <input aria-label="field" value={typeof props.value === "string" ? props.value : ""} onChange={(e) => set("value", e.target.value)} />
));

const SURFACE = "s";

function messages(components: WireComponent[], data: Record<string, unknown>): A2uiMessage[] {
  return [
    { version: A2UI_VERSION, createSurface: { surfaceId: SURFACE, catalogId: "easy-chat" } },
    { version: A2UI_VERSION, updateComponents: { surfaceId: SURFACE, components } },
    { version: A2UI_VERSION, updateDataModel: { surfaceId: SURFACE, path: "/", value: data } },
  ];
}

function mount(components: WireComponent[], data: Record<string, unknown>) {
  const onAction = vi.fn<(action: UiAction) => void>();
  const onError = vi.fn<(error: UiError) => void>();
  const engine = new Engine({ catalogueId: "easy-chat", views: [Text, Column, Button, Field], onAction, onError });
  const result = engine.process(messages(components, data));
  const surface = engine.surface(SURFACE);
  const view = surface ? render(<SurfaceView surface={surface} />) : undefined;
  return { engine, result, surface, view, onAction, onError };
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

  it("dispatches a press with its context resolved against the data model", async () => {
    const { onAction } = mount(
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
  });

  it("writes a field's value back through its binding, and a sibling bound to the same path follows", () => {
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
    const engine = new Engine({ catalogueId: "easy-chat", views: [Text], onAction: () => {} });
    engine.process([{ version: A2UI_VERSION, createSurface: { surfaceId: SURFACE, catalogId: "easy-chat" } }]);
    render(<SurfaceView surface={engine.surface(SURFACE)!} />);
    expect(screen.getByText("Nothing to show yet.")).toBeInTheDocument();
  });
});
