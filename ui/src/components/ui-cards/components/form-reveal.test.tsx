/**
 * A form sees every field it holds, wherever the field sits: on another step,
 * in a tab out of view, in a closed disclosure. A submit held back by one of
 * them sends nothing, brings the first such field forward (its step, its tab,
 * its disclosure) and focuses it.
 *
 * Seen live on mai on 2026-10-08 (planning/ui-cards/lanes/ui-live.md, open
 * item 3): the agent built "A little about you" as a FormFlow holding a Tabs
 * with a required TextField in each tab, and Submit went through with both
 * empty.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import Disclosure from "./Disclosure";
import FormFlow from "./FormFlow";
import Tabs from "./Tabs";
import TextField from "./TextField";
import { host } from "./test-host";

const submit = { event: { name: "submit" } };

/** A TextField whose value the test holds, as the engine's data model does in a card. */
function Field({ id, label, required = true }: { id: string; label: string; required?: boolean }) {
  const [value, setValue] = useState("");
  return <TextField {...host({ id })} label={label} required={required} value={value} onChange={setValue} />;
}

const input = (name: RegExp) => screen.getByRole("textbox", { name }) as HTMLInputElement;

describe("a form holding fields out of view", () => {
  it("is held back by a required field in another tab, which it brings forward and focuses", async () => {
    const h = host({ id: "about" });
    render(
      <FormFlow {...h} action={submit} title="A little about you">
        <Tabs {...host({ id: "tabs" })} tabs={[{ title: "1. Your name" }, { title: "2. Favourite city" }]}>
          <Field id="name" label="Your name" />
          <Field id="city" label="Favourite city" />
        </Tabs>
      </FormFlow>,
    );
    const tabs = screen.getAllByRole("tab");
    // The second tab's field is drawn, hidden, and registered.
    expect(screen.getByLabelText(/Favourite city/, { selector: "input" })).not.toBeVisible();

    const send = screen.getByRole("button", { name: "Submit" });
    fireEvent.click(send);
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(input(/Your name/)).toHaveFocus());

    fireEvent.change(input(/Your name/), { target: { value: "Frank" } });
    fireEvent.click(send);
    expect(h.onAction).not.toHaveBeenCalled();
    // The held-back field is in the second tab: it comes forward and takes focus.
    await waitFor(() => expect(tabs[1]).toHaveAttribute("aria-selected", "true"));
    await waitFor(() => expect(input(/Favourite city/)).toHaveFocus());
    expect(input(/Favourite city/)).toBeVisible();

    fireEvent.change(input(/Favourite city/), { target: { value: "Lisbon" } });
    // What was typed in the first tab survived the switch.
    fireEvent.mouseDown(tabs[0], { button: 0 });
    expect(screen.getByLabelText(/Your name/, { selector: "input" })).toHaveValue("Frank");
    fireEvent.click(send);
    expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { values: { name: "Frank", city: "Lisbon" } } });
  });

  it("opens a closed disclosure that holds the first missing field", async () => {
    const h = host({ id: "f" });
    render(
      <FormFlow {...h} action={submit}>
        <div>
          <Field id="email" label="Email" required={false} />
          <Disclosure {...host({ id: "more" })} summary="More details" child={<Field id="phone" label="Phone" />} />
        </div>
      </FormFlow>,
    );
    const toggle = screen.getByRole("button", { name: "More details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
    await waitFor(() => expect(input(/Phone/)).toHaveFocus());
  });

  it("goes back to the step holding the first missing field, past a later one", async () => {
    const h = host({ id: "f" });
    const { container } = render(
      <FormFlow {...h} action={submit}>
        <Field id="name" label="Your name" />
        <Tabs {...host({ id: "tabs" })} tabs={[{ title: "Home" }, { title: "Work" }]}>
          <Field id="home" label="Home city" required={false} />
          <Field id="work" label="Work city" />
        </Tabs>
      </FormFlow>,
    );
    const form = container.querySelector(".uc-form") as HTMLElement;
    // Continue checks its own step (ruling 43), so step 1 is filled to pass it ...
    fireEvent.change(input(/Your name/), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(form).toHaveAttribute("data-step", "1");
    // ... and emptied once passed, as the card's data can change under a step already left (the host, an agent's update).
    fireEvent.change(screen.getByLabelText(/Your name/, { selector: "input" }), { target: { value: "" } });
    // Two fields hold it back, on step 1 and in step 2's second tab: the first in reading order wins.
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(form).toHaveAttribute("data-step", "0"));
    await waitFor(() => expect(input(/Your name/)).toHaveFocus());

    fireEvent.change(input(/Your name/), { target: { value: "Ada" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(h.onAction).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("tab", { name: "Work" })).toHaveAttribute("aria-selected", "true"));
    await waitFor(() => expect(input(/Work city/)).toHaveFocus());
    fireEvent.change(input(/Work city/), { target: { value: "Porto" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    expect(h.onAction).toHaveBeenCalledWith({ name: "submit", context: { values: { name: "Ada", home: "", work: "Porto" } } });
  });

  it("keeps every step mounted, the ones out of view hidden and out of the tab order", () => {
    render(
      <FormFlow {...host({ id: "f" })} action={submit}>
        <Field id="a" label="First" />
        <Field id="b" label="Second" />
      </FormFlow>,
    );
    const second = screen.getByLabelText(/Second/, { selector: "input" });
    expect(second).not.toBeVisible();
    expect(second.closest(".uc-form-step")).toHaveAttribute("inert");
    expect(screen.getByLabelText(/First/, { selector: "input" }).closest(".uc-form-step")).not.toHaveAttribute("inert");
  });
});
