import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import FormFlow from "./FormFlow";
import { host } from "./test-host-b";

/**
 * A title per form step (DECISIONS 67): the head's line counts the steps and names the one showing, as the demo's
 * form head ("Step 1 of 3 · Account"), and a titled step is a group named by its title.
 */

const submit = { event: { name: "submit" } };
const STEPS = [{ title: "Account" }, { title: "Keys" }, { title: "Review" }];

describe("FormFlow with a title per step", () => {
  it("names the step showing after the count, and moves with the step", () => {
    const { container } = render(
      <FormFlow {...host("f")} action={submit} title="Connect Stripe" steps={STEPS}>
        <div>Step one</div>
        <div>Step two</div>
        <div>Step three</div>
      </FormFlow>,
    );
    const sub = () => container.querySelector(".uc-form-sub")?.textContent;
    expect(sub()).toBe("Step 1 of 3 · Account");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(sub()).toBe("Step 2 of 3 · Keys");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(sub()).toBe("Step 3 of 3 · Review");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(sub()).toBe("Step 2 of 3 · Keys");
  });

  it("makes the step showing a group named by its title, the others out of the tree", () => {
    render(
      <FormFlow {...host("f")} action={submit} steps={STEPS}>
        <div>Step one</div>
        <div>Step two</div>
        <div>Step three</div>
      </FormFlow>,
    );
    expect(screen.getByRole("group", { name: "Account" })).toHaveTextContent("Step one");
    expect(screen.queryByRole("group", { name: "Keys" })).toBeNull();
  });

  it("counts alone where a step has no title, or a blank one, and as before with no titles at all", () => {
    const { container, rerender } = render(
      <FormFlow {...host("f")} action={submit} steps={[{ title: "Account" }, { title: "  " }]}>
        <div>Step one</div>
        <div>Step two</div>
      </FormFlow>,
    );
    const sub = () => container.querySelector(".uc-form-sub")?.textContent;
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(sub()).toBe("Step 2 of 2");
    expect(container.querySelector('[role="group"][aria-label="  "]')).toBeNull();
    rerender(
      <FormFlow {...host("g")} action={submit}>
        <div>Step one</div>
        <div>Step two</div>
      </FormFlow>,
    );
    expect(container.querySelectorAll('.uc-form-step[role="group"]')).toHaveLength(0);
  });

  it("draws no step line for a form of one step, titled or not", () => {
    const { container } = render(
      <FormFlow {...host("f")} action={submit} title="Your details" steps={[{ title: "Details" }]}>
        <div>Only step</div>
      </FormFlow>,
    );
    expect(container.querySelector(".uc-form-sub")).toBeNull();
    expect(screen.queryByText(/Step 1 of 1/)).toBeNull();
  });

  it("draws a title as words, never as markup", () => {
    const { container } = render(
      <FormFlow {...host("f")} action={submit} steps={[{ title: "<b>Account</b>" }, { title: "Keys" }]}>
        <div>Step one</div>
        <div>Step two</div>
      </FormFlow>,
    );
    expect(container.querySelector(".uc-form-sub")?.textContent).toBe("Step 1 of 2 · <b>Account</b>");
    expect(container.querySelector(".uc-form-sub b")).toBeNull();
  });
});

describe("FormFlow with a title per step through the real surface", () => {
  it("draws the stored steps' titles in the head, as the fields recipe sends them", async () => {
    const spec = {
      version: A2UI_VERSION,
      root: "root",
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "submit" } }, children: ["account-step", "keys-step"], steps: [{ title: "Account" }, { title: "Keys" }], title: "Connect Stripe" },
        { id: "account-step", component: "Column", children: ["account"] },
        { id: "account", component: "TextField", label: "Account name", value: { path: "/answers/account" } },
        { id: "keys-step", component: "Column", children: ["note"] },
        { id: "note", component: "Text", text: "The keys go to the vault." },
      ],
    } as CardSpec;
    const record: CardRecord = {
      version: A2UI_VERSION,
      catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
      uiId: "ui_formsteps000000000001",
      sessionKey: "agent:main:aa:test",
      projectId: null,
      title: "Connect Stripe",
      spec,
      data: { answers: { account: "Crumb & Kettle" } },
      finalActions: ["submit"],
      wait: true,
      round: 1,
      revision: 1,
      state: "open",
      allowedSenders: null,
      chatPending: false,
      ownerAgentId: null,
      notes: null,
      createdAt: "2026-10-09T00:00:00.000Z",
      updatedAt: "2026-10-09T00:00:00.000Z",
      answeredEntryId: null,
    };
    const { container } = render(<UiSurface card={record} onAction={() => {}} readOnly={false} live />);
    expect(await screen.findByText("Step 1 of 2 · Account")).toBeInTheDocument();
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toBeNull();
    expect(screen.getByRole("group", { name: "Account" })).toBeInTheDocument();
  });
});
