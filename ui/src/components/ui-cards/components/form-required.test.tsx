/**
 * A held step or submit says so (ruling 43: "a held step keeps focus on the first missing field and says so"). A
 * required field draws no mark (the polish lane took the asterisk away, as the demo draws none; the control keeps
 * `aria-required`), so the form's own way of saying a field is required is a line under the field it stopped on:
 * "Required", in the danger tone and with the circle alert of a failing check, in the field's live checks block,
 * until the field is filled or the form moves on. A field held by a failing check says why through that check.
 * Ported by hand from the form-keys lane's `decb5b8d9` onto today's FormFlow and fields.
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import CheckBox from "./CheckBox";
import ChoicePicker from "./ChoicePicker";
import ConfirmField from "./ConfirmField";
import DateTimeInput from "./DateTimeInput";
import FormFlow from "./FormFlow";
import KeyValueField from "./KeyValueField";
import Tabs from "./Tabs";
import TextField from "./TextField";
import VaultField from "./VaultField";
import { host } from "./test-host";

const submit = { event: { name: "submit" } };

function Field({ id, label, required = true, checks }: { id: string; label: string; required?: boolean; checks?: { ok: boolean; message: string }[] }) {
  const [value, setValue] = useState("");
  return <TextField {...host({ id })} label={label} required={required} checks={checks} value={value} onChange={setValue} />;
}

const box = (name: RegExp) => screen.getByLabelText(name, { selector: "input, textarea" }) as HTMLInputElement;
/** The field's own root, where its chrome (label, help line, checks block) lives. */
const fieldOf = (el: HTMLElement) => el.closest(".uc-field") as HTMLElement;
const requiredLines = () => document.querySelectorAll("[data-required-line]");

describe("a held field says so under itself", () => {
  it("shows Required under the field Enter was held on, announces it, and takes it away once filled", () => {
    render(
      <FormFlow {...host({ id: "about" })} action={submit}>
        <div>
          <Field id="name" label="Your name" />
        </div>
        <div>
          <Field id="city" label="Favourite city" />
        </div>
      </FormFlow>,
    );
    const name = box(/Your name/);
    act(() => name.focus());
    expect(requiredLines()).toHaveLength(0);
    expect(name).not.toHaveAttribute("aria-invalid");
    fireEvent.keyDown(name, { key: "Enter" });

    const line = within(fieldOf(name)).getByText("Required");
    expect(line).toHaveClass("uc-field-check");
    expect(line.querySelector("svg.lucide-circle-alert")).not.toBeNull();
    // In the field's live checks block, which was there before it filled, so the line is announced.
    const block = line.closest('[role="status"]') as HTMLElement;
    expect(block).toHaveClass("uc-field-checks");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name.getAttribute("aria-describedby")?.split(" ")).toContain(block.id);
    // Ruling 43 still holds: the form stays, and focus with it, at once.
    expect(screen.getByRole("form")).toHaveAttribute("data-step", "0");
    expect(name).toHaveFocus();

    fireEvent.change(name, { target: { value: "A" } });
    expect(requiredLines()).toHaveLength(0);
    expect(name).not.toHaveAttribute("aria-invalid");
    // Emptied again before moving on: the form still stands on it, so it says so again.
    fireEvent.change(name, { target: { value: "" } });
    expect(within(fieldOf(name)).getByText("Required")).toBeInTheDocument();
    fireEvent.change(name, { target: { value: "Ada" } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(screen.getByRole("form")).toHaveAttribute("data-step", "1");
    expect(requiredLines()).toHaveLength(0);
    // The next step's field is not marked for having been reached: only a hold marks a field.
    expect(box(/Favourite city/)).toHaveFocus();
    expect(box(/Favourite city/)).not.toHaveAttribute("aria-invalid");
  });

  it("marks only the first missing field, and moves the mark when that one is filled", () => {
    render(
      <FormFlow {...host({ id: "about" })} action={submit}>
        <div>
          <Field id="name" label="Your name" />
          <Field id="email" label="Email" />
        </div>
      </FormFlow>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(requiredLines()).toHaveLength(1);
    expect(within(fieldOf(box(/Your name/))).getByText("Required")).toBeInTheDocument();
    fireEvent.change(box(/Your name/), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(requiredLines()).toHaveLength(1);
    expect(within(fieldOf(box(/Email/))).getByText("Required")).toBeInTheDocument();
  });

  it("marks a field a submit brought forward from another tab", async () => {
    const h = host({ id: "about" });
    render(
      <FormFlow {...h} action={submit}>
        <Tabs {...host({ id: "tabs" })} tabs={[{ title: "Name" }, { title: "City" }]}>
          <Field id="name" label="Your name" required={false} />
          <Field id="city" label="Favourite city" />
        </Tabs>
      </FormFlow>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(box(/Favourite city/)).toHaveFocus());
    expect(within(fieldOf(box(/Favourite city/))).getByText("Required")).toBeInTheDocument();
  });

  it("lets a failing check say why instead of adding Required", () => {
    render(
      <FormFlow {...host({ id: "about" })} action={submit}>
        <Field id="email" label="Email" checks={[{ ok: false, message: "Use your work address" }]} />
      </FormFlow>,
    );
    fireEvent.keyDown(box(/Email/), { key: "Enter" });
    expect(requiredLines()).toHaveLength(0);
    expect(within(fieldOf(box(/Email/))).getByText("Use your work address")).toBeInTheDocument();
  });

  it("draws no Required line outside a form, nor before anything was held", () => {
    render(<TextField {...host({ id: "loose" })} label="Loose" required value="" />);
    fireEvent.keyDown(box(/Loose/), { key: "Enter" });
    expect(requiredLines()).toHaveLength(0);
    expect(screen.queryByText("Required")).toBeNull();
  });

  it("works for every field that can be required", async () => {
    const kinds = [
      { name: "a confirm", node: <ConfirmField {...host({ id: "ok" })} label="Go ahead?" required />, focus: () => screen.getByRole("radio", { name: "Yes" }) },
      { name: "a choice", node: <ChoicePicker {...host({ id: "plan" })} label="Plan" required options={[{ label: "Pro", value: "pro" }, { label: "Team", value: "team" }]} value="" />, focus: () => screen.getAllByRole("radio")[0] },
      { name: "a tick box", node: <CheckBox {...host({ id: "terms" })} label="I agree" required value={false} />, focus: () => screen.getByRole("checkbox", { name: /I agree/ }) },
      { name: "key and value rows", node: <KeyValueField {...host({ id: "env" })} label="Settings" required keys={["HOST"]} />, focus: () => screen.getByRole("textbox", { name: "HOST" }) },
      { name: "a date", node: <DateTimeInput {...host({ id: "when" })} label="When" required enableDate value="" />, focus: () => screen.getByLabelText(/When/, { selector: "input" }) },
      { name: "a vault field", node: <VaultField {...host({ id: "key", captureSecret: () => Promise.resolve() })} label="API key" required vaultName="stripe" />, focus: () => screen.getByLabelText(/API key/, { selector: "input" }) },
    ];
    for (const kind of kinds) {
      const h = host({ id: "f" });
      const { unmount } = render(
        <FormFlow {...h} action={submit}>
          {kind.node}
        </FormFlow>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(h.onAction, kind.name).not.toHaveBeenCalled();
      expect(requiredLines(), kind.name).toHaveLength(1);
      const line = requiredLines()[0] as HTMLElement;
      // Under the field, in its live block, which the control names.
      const block = line.closest('[role="status"]') as HTMLElement;
      expect(block?.id, kind.name).toBeTruthy();
      await waitFor(() => expect(kind.focus(), kind.name).toHaveFocus());
      unmount();
    }
  });
});
