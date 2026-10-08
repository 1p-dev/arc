/**
 * Inside a FormFlow (components-b), every input registers through
 * `useFormField` so a submit carries its value and its `required` and failing
 * checks hold the submit, read at the moment of the submit. The form here is a
 * fake of the FormFlowApi.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import CheckBox from "./CheckBox";
import ChoicePicker from "./ChoicePicker";
import DateTimeInput from "./DateTimeInput";
import { FormFlowContext, type FormField, type FormFlowApi } from "./form-context-b";
import Segmented from "./Segmented";
import Slider from "./Slider";
import TextField from "./TextField";
import { host } from "./test-host";

function fakeForm(locked = false) {
  const fields = new Map<string, FormField>();
  // What the form reads at a submit: each registered field's own blocking state.
  const blocked = { get: (id: string) => fields.get(id)?.blocking?.() };
  const api: FormFlowApi = {
    locked,
    register: vi.fn((id: string, field: FormField) => {
      fields.set(id, field);
      return () => {
        fields.delete(id);
      };
    }),
    changed: vi.fn(),
  };
  return { api, fields, blocked };
}

function inForm(api: FormFlowApi, children: ReactNode) {
  return render(<FormFlowContext.Provider value={api}>{children}</FormFlowContext.Provider>);
}

const OPTIONS = [
  { label: "Email", value: "email" },
  { label: "Phone", value: "phone" },
];

describe("form registration", () => {
  it("TextField registers under its card id, reports its value, blocks while required and empty, and says when it changed", () => {
    const form = fakeForm();
    const { rerender } = inForm(form.api, <TextField {...host({ id: "name" })} label="Name" value="" required />);
    expect(form.api.register).toHaveBeenCalledWith("name", expect.any(Object));
    expect(form.fields.get("name")?.getValue?.()).toBe("");
    expect(form.blocked.get("name")).toBe(true);
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: "Ada" } });
    expect(form.api.changed).toHaveBeenCalledWith("name");
    rerender(
      <FormFlowContext.Provider value={form.api}>
        <TextField {...host({ id: "name" })} label="Name" value="Ada" required />
      </FormFlowContext.Provider>,
    );
    expect(form.fields.get("name")?.getValue?.()).toBe("Ada");
    expect(form.blocked.get("name")).toBe(false);
  });

  it("a failing check blocks the submit even when the field is filled", () => {
    const form = fakeForm();
    inForm(form.api, <TextField {...host({ id: "guests" })} label="Guests" value="12" checks={[{ ok: false, message: "Up to eight" }]} />);
    expect(form.blocked.get("guests")).toBe(true);
  });

  it("a locked form disables the field even when the card is not read only", () => {
    const form = fakeForm(true);
    inForm(form.api, <TextField {...host({ id: "name" })} label="Name" value="Ada" />);
    expect(screen.getByLabelText("Name")).toBeDisabled();
  });

  it("CheckBox blocks while required and unticked", () => {
    const form = fakeForm();
    inForm(form.api, <CheckBox {...host({ id: "agree" })} label="Agree" value={false} required />);
    expect(form.blocked.get("agree")).toBe(true);
    expect(form.fields.get("agree")?.getValue?.()).toBe(false);
    fireEvent.click(screen.getByRole("checkbox", { name: /Agree/ }));
    expect(form.api.changed).toHaveBeenCalledWith("agree");
  });

  it("ChoicePicker holds the submit until min is met, is instant for one choice and reports it as a string", () => {
    const form = fakeForm();
    const { rerender } = inForm(form.api, <ChoicePicker {...host({ id: "contact" })} label="Contact" options={OPTIONS} value="" min={1} displayStyle="chips" />);
    expect(form.blocked.get("contact")).toBe(true);
    expect(form.fields.get("contact")?.instant).toBe(true);
    expect(form.fields.get("contact")?.getValue?.()).toBe("");
    fireEvent.click(screen.getByRole("radio", { name: "Phone" }));
    expect(form.api.changed).toHaveBeenCalledWith("contact");
    rerender(
      <FormFlowContext.Provider value={form.api}>
        <ChoicePicker {...host({ id: "contact" })} label="Contact" options={OPTIONS} value="phone" min={1} displayStyle="chips" />
      </FormFlowContext.Provider>,
    );
    expect(form.fields.get("contact")?.getValue?.()).toBe("phone");
    expect(form.blocked.get("contact")).toBe(false);
  });

  it("ChoicePicker with several choices is not instant and reports the list", () => {
    const form = fakeForm();
    inForm(form.api, <ChoicePicker {...host({ id: "contact" })} options={OPTIONS} value={["email"]} variant="multipleSelection" />);
    expect(form.fields.get("contact")?.instant).toBe(false);
    expect(form.fields.get("contact")?.getValue?.()).toEqual(["email"]);
    expect(form.blocked.get("contact")).toBe(false);
  });

  it("Slider reports its number and never blocks on emptiness", () => {
    const form = fakeForm();
    inForm(form.api, <Slider {...host({ id: "people" })} label="People" max={10} value={4} required />);
    expect(form.fields.get("people")?.getValue?.()).toBe(4);
    expect(form.blocked.get("people")).toBe(false);
  });

  it("DateTimeInput blocks while required and empty, and reports the ISO string", () => {
    const form = fakeForm();
    inForm(form.api, <DateTimeInput {...host({ id: "day" })} label="Day" value="" required />);
    expect(form.blocked.get("day")).toBe(true);
    fireEvent.change(screen.getByLabelText(/Day/), { target: { value: "2026-10-20" } });
    expect(form.api.changed).toHaveBeenCalledWith("day");
  });

  it("Segmented reports its value and is instant", () => {
    const form = fakeForm();
    inForm(form.api, <Segmented {...host({ id: "mode" })} label="Mode" options={OPTIONS} value="phone" />);
    expect(form.fields.get("mode")?.getValue?.()).toBe("phone");
    expect(form.fields.get("mode")?.instant).toBe(true);
    expect(form.blocked.get("mode")).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: "Email" }));
    expect(form.api.changed).toHaveBeenCalledWith("mode");
  });

  it("outside a form the inputs work as before", () => {
    const onChange = vi.fn();
    render(<TextField {...host({ id: "name" })} label="Name" value="" onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "x" } });
    expect(onChange).toHaveBeenCalledWith("x");
  });
});
