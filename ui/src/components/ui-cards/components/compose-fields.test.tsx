/** @vitest-environment jsdom */
/**
 * A card drawn as a mail client's compose window (the email draft, operator 2026-11-07: "lets increase the space of the
 * body - that's what people are seeing"): To with its label inside its box, Cc and Bcc closed behind links under it,
 * the body with its label for screen readers alone. Through the real surface, open, read only and answered.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import TextField from "./TextField";
import { host } from "./test-host";
import { topRules } from "./test-styles";

type Component = Record<string, unknown>;

const EMAIL: Component[] = [
  {
    id: "root",
    component: "Column",
    children: ["to", "cc", "bcc", "subject", "body", "send"],
    hideTitle: true,
  },
  { id: "to", component: "TextField", label: "To", labelStyle: "inline", value: { path: "/to" } },
  {
    id: "cc",
    component: "TextField",
    label: "Cc",
    labelStyle: "inline",
    collapsed: true,
    value: { path: "/cc" },
  },
  {
    id: "bcc",
    component: "TextField",
    label: "Bcc",
    labelStyle: "inline",
    collapsed: true,
    value: { path: "/bcc" },
  },
  {
    id: "subject",
    component: "TextField",
    label: "Subject",
    labelStyle: "inline",
    value: { path: "/subject" },
  },
  {
    id: "body",
    component: "TextField",
    label: "Message",
    labelStyle: "hidden",
    variant: "longText",
    value: { path: "/body" },
  },
  { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
];

const DATA = {
  to: "Alex Morgan <frank@example.com>",
  cc: "",
  bcc: "",
  subject: "Quarterly numbers",
  body: "Hi Frank,",
};

function record(
  data: Record<string, unknown> = DATA,
  components: Component[] = EMAIL,
  state: CardRecord["state"] = "open",
): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_composecomposecompo",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "Email to Frank",
    spec: { root: "root", components } as CardRecord["spec"],
    data,
    finalActions: ["send"],
    wait: true,
    round: 1,
    revision: 1,
    state,
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
  };
}

const fieldOf = (name: string) =>
  screen.getByRole("textbox", { name }).closest(".uc-field") as HTMLElement;

beforeEach(() => window.sessionStorage.clear());

describe("a label inside its field", () => {
  it("sits in the field's box before the text, and is still the field's name", () => {
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    const to = screen.getByRole("textbox", { name: "To" });
    const box = to.closest(".uc-field-inline") as HTMLElement;
    expect(box).not.toBeNull();
    expect(box.firstElementChild).toHaveTextContent("To");
    expect(box.firstElementChild?.tagName).toBe("LABEL");
    // Drawn inside the box, not over it.
    expect(fieldOf("To").querySelector(".uc-field-head")).toBeNull();
    expect(fieldOf("To")).toHaveAttribute("data-label-style", "inline");
  });

  it("is drawn over the field as before when the field has no style", () => {
    render(<TextField {...host({ id: "plain" })} label="Subject" value="" />);
    const field = screen
      .getByRole("textbox", { name: "Subject" })
      .closest(".uc-field") as HTMLElement;
    expect(field.querySelector(".uc-field-head .uc-field-label")).toHaveTextContent("Subject");
    expect(field.querySelector(".uc-field-inline")).toBeNull();
    expect(field).not.toHaveAttribute("data-label-style");
  });
});

describe("a hidden label", () => {
  it("names the field for screen readers and draws no line over it", () => {
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    const body = screen.getByRole("textbox", { name: "Message" });
    const field = body.closest(".uc-field") as HTMLElement;
    expect(within(field).getByText("Message")).toHaveClass("sr-only");
    expect(field.querySelector(".uc-field-head")).toBeNull();
    expect(field).toHaveAttribute("data-label-style", "hidden");
  });
});

describe("fields behind links", () => {
  it("start closed, with a link each inside the box of the field before them, at its end", () => {
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    expect(screen.queryByRole("textbox", { name: "Cc" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Bcc" })).toBeNull();
    const links = fieldOf("To").querySelector(".uc-field-links") as HTMLElement;
    expect(
      within(links)
        .getAllByRole("button")
        .map((button) => [
          button.textContent,
          button.getAttribute("aria-label"),
          button.getAttribute("type"),
        ]),
    ).toEqual([
      ["Cc", "Add Cc", "button"],
      ["Bcc", "Add Bcc", "button"],
    ]);
    // Inside To's box, after the text: one row with the input, the text stopping short of the links (operator,
    // 2026-11-07, Gmail's To line), and no line of links under the box.
    const row = links.parentElement as HTMLElement;
    expect(row).toHaveClass("uc-field-row");
    expect(row.closest(".uc-field-inline")).toBe(fieldOf("To").querySelector(".uc-field-inline"));
    expect(row.firstElementChild).toContainElement(screen.getByRole("textbox", { name: "To" }));
    expect(row.lastElementChild).toBe(links);
    expect(fieldOf("To").querySelector(".uc-field-inline + .uc-field-links")).toBeNull();
  });

  it("opens on its link's press and takes focus; the link goes, the other stays in To's box, and an emptied field stays open", () => {
    render(<UiSurface card={record()} onAction={vi.fn()} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Add Cc" }));
    const cc = screen.getByRole("textbox", { name: "Cc" });
    expect(cc).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Add Cc" })).toBeNull();
    // The links still to press stay in To's box; the opened Cc holds none.
    expect(within(fieldOf("To")).getByRole("button", { name: "Add Bcc" })).toBeInTheDocument();
    expect(fieldOf("Cc").querySelector(".uc-field-links")).toBeNull();
    fireEvent.change(cc, { target: { value: "sam@example.com" } });
    fireEvent.change(cc, { target: { value: "" } });
    expect(screen.getByRole("textbox", { name: "Cc" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Cc" })).toBeNull();
  });

  it("closes again with its ×, emptied, its link back with focus on it", async () => {
    render(
      <UiSurface
        card={record({ ...DATA, cc: "sam@example.com" })}
        onAction={vi.fn()}
        readOnly={false}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Cc" })).toHaveValue("sam@example.com");
    fireEvent.click(screen.getByRole("button", { name: "Remove Cc" }));
    expect(screen.queryByRole("textbox", { name: "Cc" })).toBeNull();
    const link = screen.getByRole("button", { name: "Add Cc" });
    await vi.waitFor(() => expect(link).toHaveFocus());
    // Opened again, it is empty.
    fireEvent.click(link);
    expect(screen.getByRole("textbox", { name: "Cc" })).toHaveValue("");
    // To has no ×: only a field behind a link closes.
    expect(screen.queryByRole("button", { name: "Remove To" })).toBeNull();
  });

  it("starts open, with no link, when it holds text", () => {
    render(
      <UiSurface
        card={record({ ...DATA, bcc: "audit@example.com" })}
        onAction={vi.fn()}
        readOnly={false}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Bcc" })).toHaveValue("audit@example.com");
    expect(screen.queryByRole("button", { name: "Add Bcc" })).toBeNull();
    expect(within(fieldOf("To")).getByRole("button", { name: "Add Cc" })).toBeInTheDocument();
    expect(fieldOf("Bcc").querySelector(".uc-field-links")).toBeNull();
  });

  it("still answers with its value, open or closed: the answer is the card's fields as before", () => {
    const onAction = vi.fn();
    render(<UiSurface card={record()} onAction={onAction} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenLastCalledWith({
      name: "send",
      context: {},
      values: { to: DATA.to, cc: "", bcc: "", subject: DATA.subject, body: DATA.body },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add Cc" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Cc" }), {
      target: { value: "sam@example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenLastCalledWith({
      name: "send",
      context: {},
      values: {
        to: DATA.to,
        cc: "sam@example.com",
        bcc: "",
        subject: DATA.subject,
        body: DATA.body,
      },
    });
  });

  it("draws no link on a card read only or answered, and keeps a field with no text closed; one with text is shown", () => {
    for (const props of [{ readOnly: true }, { readOnly: true, answered: "send" as const }]) {
      const { unmount } = render(
        <UiSurface
          card={record(
            { ...DATA, bcc: "audit@example.com" },
            EMAIL,
            props.answered ? "answered" : "open",
          )}
          onAction={vi.fn()}
          {...props}
        />,
      );
      expect(document.querySelector(".uc-field-links")).toBeNull();
      expect(screen.queryByRole("textbox", { name: "Cc" })).toBeNull();
      expect(screen.getByRole("textbox", { name: "Bcc" })).toBeDisabled();
      unmount();
    }
  });

  it("closes again once the card settles if it was opened and left empty", () => {
    const onAction = vi.fn();
    const { rerender } = render(<UiSurface card={record()} onAction={onAction} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Add Cc" }));
    expect(screen.getByRole("textbox", { name: "Cc" })).toBeInTheDocument();
    rerender(
      <UiSurface
        card={record(DATA, EMAIL, "answered")}
        onAction={onAction}
        readOnly
        answered="send"
      />,
    );
    expect(screen.queryByRole("textbox", { name: "Cc" })).toBeNull();
  });

  it("reads back under its label in an answered form, and one left empty is not read back", () => {
    const form: Component[] = [
      {
        id: "root",
        component: "FormFlow",
        children: ["step"],
        action: { event: { name: "send" } },
      },
      { id: "step", component: "Column", children: ["to", "cc", "bcc"] },
      ...EMAIL.filter((component) => ["to", "cc", "bcc"].includes(component.id as string)),
    ];
    render(
      <UiSurface
        card={record({ ...DATA, cc: "sam@example.com" }, form, "answered")}
        onAction={vi.fn()}
        readOnly
        answered="send"
      />,
    );
    const labels = [...document.querySelectorAll(".uc-field[data-answered] > .uc-field-label")].map(
      (label) => label.textContent,
    );
    expect(labels).toEqual(["To", "Cc"]);
  });

  it("puts the links in the box of a field whose label is drawn over it too, the row drawn as the box", () => {
    const above = EMAIL.map((component) => (component.id === "to" ? { ...component, labelStyle: undefined } : component));
    render(<UiSurface card={record(DATA, above)} onAction={vi.fn()} readOnly={false} />);
    const row = fieldOf("To").querySelector(".uc-field-row") as HTMLElement;
    expect(row).toHaveAttribute("data-boxed");
    expect(within(row).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Add Cc", "Add Bcc"]);
    expect(within(row).getByRole("textbox", { name: "To" })).toBeInTheDocument();
  });

  it("keeps the typed text short of the links: the input takes the room left, the links their own", () => {
    const rule = (selector: string) => topRules().find((entry) => entry.selector === selector)?.body ?? "";
    expect(rule(".ui-card .uc-field-row > .uc-field-links")).toMatch(/flex: none/);
    expect(rule(".ui-card .uc-field-row > div")).toMatch(/flex: 1/);
    expect(rule(".ui-card .uc-field-row > div")).toMatch(/min-width: 0/);
  });

  it("is drawn open when no field before it can hold its link", () => {
    const first: Component[] = [
      { ...EMAIL[0], children: ["cc", "to", "bcc", "send"] },
      ...EMAIL.slice(1),
    ];
    render(<UiSurface card={record(DATA, first)} onAction={vi.fn()} readOnly={false} />);
    expect(screen.getByRole("textbox", { name: "Cc" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Bcc" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Cc" })).toBeNull();
  });

  it("is drawn open outside a surface, where nothing holds the links", () => {
    render(<TextField {...host({ id: "cc" })} label="Cc" value="" />);
    expect(screen.getByRole("textbox", { name: "Cc" })).toBeInTheDocument();
  });
});
