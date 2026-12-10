/** @vitest-environment jsdom */
// The surface over the stored cards' fixtures (runtime/src/ui-cards/recipes/fixtures,
// `expected` is a flat-shape CardSpec plus data): every accepted fixture draws
// through the real engine and the merged registry without an engine error, the
// confirm cards draw completely with the placeholders and dispatch a press
// with its context, the host's bindings reach the views, a new revision
// replaces the data model in place (the views stay mounted, a form keeps its
// step) while the same revision keeps what was typed, and the draw-time guards
// drop what the canon would not allow.
import fs from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import UiSurface from "./UiSurface";
import type { ComponentProps } from "./components/contract";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION, COMPONENTS, DISMISS_ACTION, REOPEN_ACTION } from "./host/canon";
import type { CardRecord, CardSpec } from "./host/cardRecord";
import { VIEWS, VIEW_COMPONENTS, buildViews } from "./host/registry";

const FIXTURES = path.resolve(__dirname, "../../../../runtime/src/ui-cards/recipes/fixtures");

type Expected = { ok: true; spec: CardSpec; data: Record<string, unknown>; finalActions: string[]; wait: boolean; title?: string };

function loadFixtures(): Array<{ file: string; expected: Expected }> {
  return fs
    .readdirSync(FIXTURES)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => ({ file, expected: (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: Expected | { ok: false } }).expected }))
    .filter((entry): entry is { file: string; expected: Expected } => entry.expected.ok === true);
}

let serial = 0;
function card(spec: CardSpec, data: Record<string, unknown>, extra: Partial<CardRecord> = {}): CardRecord {
  serial += 1;
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: `ui_fixture${serial}`,
    sessionKey: "agent:main:aa:test",
    projectId: null,
    title: "A card",
    spec,
    data,
    finalActions: ["confirm"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "2026-10-07T00:00:00.000Z",
    updatedAt: "2026-10-07T00:00:00.000Z",
    answeredEntryId: null,
    ...extra,
  };
}

const fixtures = loadFixtures();
const confirmMinimal = fixtures.find((f) => f.file === "yes-or-no.minimal.json")!;
const confirmMaximal = fixtures.find((f) => f.file === "yes-or-no.maximal.json")!;

describe("UiSurface over the stored cards' fixtures", () => {
  it("reads real fixtures, accepted and flat", () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(10);
    for (const { file, expected } of fixtures) {
      for (const component of expected.spec.components) {
        expect(typeof component.component, `${file}: ${component.id}`).toBe("string");
      }
      expect(expected.spec.components.some((c) => c.id === "root"), file).toBe(true);
    }
  });

  it.each(fixtures.map((f) => [f.file, f.expected] as const))(
    "draws %s through the engine with no engine error and no unknown component",
    (file, expected) => {
      const onAction = vi.fn();
      const { container, unmount } = render(<UiSurface card={card(expected.spec, expected.data)} onAction={onAction} />);
      expect(container.querySelector('[data-ui-cards="diagnostics"]'), file).toBeNull();
      expect(container.querySelector('[data-ui-cards="unknown"]'), file).toBeNull();
      // A component whose lane has not merged draws its diagnostic, never
      // nothing; a container's note stands in for its children's.
      const unavailable = [...container.querySelectorAll('[data-ui-cards="unavailable"]')].map((el) => el.textContent ?? "");
      const unmerged = new Set(expected.spec.components.map((c) => c.component).filter((name) => !(name in VIEW_COMPONENTS)));
      for (const line of unavailable) {
        expect(line, file).toMatch(/is not available yet\.$/);
        expect(unmerged.has(line.replace(/ is not available yet\.$/, "")), `${file}: ${line}`).toBe(true);
      }
      if (unmerged.size > 0) expect(unavailable.length, file).toBeGreaterThan(0);
      else expect(unavailable, file).toEqual([]);
      unmount();
    },
  );

  it("draws the minimal confirm card completely with the placeholders, and a press dispatches its action", async () => {
    const onAction = vi.fn();
    const record = card(confirmMinimal.expected.spec, confirmMinimal.expected.data);
    render(<UiSurface card={record} onAction={onAction} readOnly={false} />);
    expect(screen.getByText("Delete the draft?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "confirm", context: {}, values: {} });
  });

  it("carries the declared fields' values with every press, read from the data model at that moment", async () => {
    const onAction = vi.fn();
    const data = { ...confirmMaximal.expected.data };
    const { container } = render(<UiSurface card={card(confirmMaximal.expected.spec, data)} onAction={onAction} readOnly={false} />);
    const field = container.querySelector('[data-view="TextField"] input, [data-view="TextField"] textarea') as HTMLInputElement;
    act(() => {
      fireEvent.change(field, { target: { value: "Looks good" } });
    });
    // The primary button's label is bound to the data; the fixture names it.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: String(data.confirmLabel) }));
    });
    expect(onAction).toHaveBeenCalledWith({ name: "confirm", context: {}, values: { message: "Looks good" } });
  });

  it("carries a FormFlow skip as the form's own action with skipped: true and no answers", async () => {
    const onAction = vi.fn();
    const text = fixtures.find((f) => f.file === "fields.text.json")!;
    const { container } = render(<UiSurface card={card(text.expected.spec, text.expected.data, { finalActions: ["submit"] })} onAction={onAction} readOnly={false} />);
    const field = container.querySelector('[data-view="TextField"] input') as HTMLInputElement;
    act(() => {
      fireEvent.change(field, { target: { value: "typed then skipped" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith({ name: "submit", context: { skipped: true }, values: { skipped: true } });
  });

  it("locks the views by default: readOnly is true unless the host opts out", () => {
    const record = card(confirmMinimal.expected.spec, confirmMinimal.expected.data);
    const { rerender } = render(<UiSurface card={record} onAction={() => {}} />);
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
    rerender(<UiSurface card={record} onAction={() => {}} readOnly={false} />);
    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
  });

  it("keeps what was typed across a refetch of the same revision, and rebuilds on a new one", () => {
    const record = card(confirmMaximal.expected.spec, confirmMaximal.expected.data);
    const { rerender, container } = render(<UiSurface card={record} onAction={() => {}} readOnly={false} />);
    const field = container.querySelector('[data-view="TextField"] :is(input, textarea)') as HTMLInputElement;
    expect(field).not.toBeNull();
    act(() => {
      fireEvent.change(field, { target: { value: "typed by hand" } });
    });
    expect(field.value).toBe("typed by hand");

    rerender(<UiSurface card={{ ...record }} onAction={() => {}} readOnly={false} />);
    expect((container.querySelector('[data-view="TextField"] :is(input, textarea)') as HTMLInputElement).value).toBe("typed by hand");

    rerender(<UiSurface card={{ ...record, revision: 2 }} onAction={() => {}} readOnly={false} />);
    expect((container.querySelector('[data-view="TextField"] :is(input, textarea)') as HTMLInputElement).value).not.toBe("typed by hand");
  });

  it("sends a dismiss and a reopen with no values, whatever the fields hold", async () => {
    const onAction = vi.fn();
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["note", "row"] },
        { id: "note", component: "TextField", label: "Note", value: { path: "/note" } },
        { id: "row", component: "Row", children: ["cancel", "again"] },
        { id: "cancel", component: "Button", label: "Not now", action: { event: { name: DISMISS_ACTION } } },
        { id: "again", component: "Button", label: "Again", action: { event: { name: REOPEN_ACTION } } },
      ],
    };
    render(<UiSurface card={card(spec, { note: "typed" }, { finalActions: [] })} onAction={onAction} readOnly={false} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Again" }));
    });
    expect(onAction).toHaveBeenNthCalledWith(1, { name: DISMISS_ACTION, context: {}, values: {} });
    expect(onAction).toHaveBeenNthCalledWith(2, { name: REOPEN_ACTION, context: {}, values: {} });
  });

  it("takes a new revision in place: the same views, a form still on its step, the new data in its fields", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "FormFlow", title: "Trip", action: { event: { name: "submit" } }, children: ["city", "nights"] },
        { id: "city", component: "TextField", label: "City", value: { path: "/city" } },
        { id: "nights", component: "TextField", label: "Nights", value: { path: "/nights" } },
      ],
    };
    const first = card(spec, { city: "Lisbon", nights: "3" }, { finalActions: ["submit"] });
    const { rerender, container } = render(<UiSurface card={first} onAction={() => {}} readOnly={false} />);
    act(() => {
      screen.getByRole("button", { name: "Continue" }).click();
    });
    expect(screen.getByText("Step 2 of 2")).toBeInTheDocument();
    const form = container.querySelector(".uc-form");
    const nights = screen.getByRole("textbox", { name: "Nights" });
    expect(nights).toHaveValue("3");

    // The agent's ui_update: a new revision, the same spec read back as a new object, new data.
    rerender(<UiSurface card={{ ...first, spec: structuredClone(spec), revision: 2, data: { city: "Porto", nights: "4" } }} onAction={() => {}} readOnly={false} />);
    expect(container.querySelector(".uc-form")).toBe(form);
    expect(screen.getByText("Step 2 of 2")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Nights" })).toBe(nights);
    expect(nights).toHaveValue("4");
    expect(container.querySelector('[data-ui-cards="empty"]')).toBeNull();
  });

  it("draws an unknown component as a local diagnostic and lists the engine's report, without throwing", () => {
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["t", "odd"] },
        { id: "t", component: "Text", text: "still here" },
        { id: "odd", component: "Nope", text: "x" },
      ],
    };
    const { container } = render(<UiSurface card={card(spec, {})} onAction={() => {}} />);
    expect(screen.getByText("still here")).toBeInTheDocument();
    expect(container.querySelector('[data-ui-cards="unknown"]')).toHaveTextContent("Unknown component: Nope");
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toHaveTextContent("UNKNOWN_COMPONENT_TYPE");
  });

  it("leaves the record's data untouched by typing: a rebuild from the same record starts from what the runtime sent", () => {
    const data = { ...confirmMaximal.expected.data };
    const record = card(confirmMaximal.expected.spec, data);
    const { container } = render(<UiSurface card={record} onAction={() => {}} readOnly={false} />);
    const field = container.querySelector('[data-view="TextField"] :is(input, textarea)') as HTMLInputElement;
    act(() => {
      fireEvent.change(field, { target: { value: "typed by hand" } });
    });
    expect(field.value).toBe("typed by hand");
    expect(record.data).toEqual(data);
  });

  it("refuses a literal the canon would refuse (an icon outside the list) in the engine, with a diagnostic and no surface", () => {
    const Link = ({ href, icon }: ComponentProps<{ href?: string; icon?: string }>) => <span data-view="Link" data-href={href ?? ""} data-icon={icon ?? ""} />;
    const views = buildViews(COMPONENTS, { ...VIEW_COMPONENTS, Link });
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["l"] },
        { id: "l", component: "Link", href: "https://example.com", icon: "not-an-icon" },
      ],
    };
    const { container } = render(<UiSurface card={card(spec, {})} onAction={() => {}} views={views} />);
    expect(container.querySelector('[data-view="Link"]')).toBeNull();
    expect(container.querySelector('[data-ui-cards="diagnostics"]')).toHaveTextContent(/VALIDATION_ERROR.*icon/);
  });

  it("drops a bound href the canon would not allow before the view sees it, and opens only allowed links", async () => {
    const Link = ({ href, openLink }: ComponentProps<{ href?: string }>) => (
      <button type="button" data-view="Link" data-href={href ?? ""} onClick={() => openLink?.(href ?? "javascript:alert(1)")}>
        link
      </button>
    );
    const views = buildViews(COMPONENTS, { ...VIEW_COMPONENTS, Link });
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["bad", "good"] },
        { id: "bad", component: "Link", href: { path: "/evil" }, icon: "check" },
        { id: "good", component: "Link", href: { path: "/fine" }, icon: "check" },
      ],
    };
    const openLink = vi.fn();
    const { container } = render(
      <UiSurface
        card={card(spec, { evil: "javascript:alert(1)", fine: "https://example.com/page" })}
        onAction={() => {}}
        openLink={openLink}
        views={views}
        readOnly={false}
      />,
    );
    const links = [...container.querySelectorAll('[data-view="Link"]')] as HTMLElement[];
    expect(links).toHaveLength(2);
    const [bad, good] = links;
    expect(bad).toHaveAttribute("data-href", "");
    expect(good).toHaveAttribute("data-href", "https://example.com/page");
    await act(async () => {
      fireEvent.click(bad);
      fireEvent.click(good);
    });
    expect(openLink).toHaveBeenCalledTimes(1);
    expect(openLink).toHaveBeenCalledWith("https://example.com/page");
  });

  it("gives a Link no opener when the chat provides none, so the anchor navigates itself", () => {
    const Link = ({ openLink }: ComponentProps<{ href?: string }>) => (
      <span data-view="Link" data-opener={openLink ? "host" : "none"}>
        link
      </span>
    );
    const views = buildViews(COMPONENTS, { ...VIEW_COMPONENTS, Link });
    const spec: CardSpec = {
      components: [
        { id: "root", component: "Column", children: ["l"] },
        { id: "l", component: "Link", href: "https://example.com/page" },
      ],
    };
    const { container } = render(<UiSurface card={card(spec, {})} onAction={() => {}} views={views} />);
    expect(container.querySelector('[data-view="Link"]')).toHaveAttribute("data-opener", "none");
  });

  it("uses the merged registry by default", () => {
    expect(VIEWS.filter((view) => view.view).map((view) => view.name).sort()).toEqual(Object.keys(VIEW_COMPONENTS).sort());
  });

  it("submits false for untouched ConfirmFields seeded false, while a required null ConfirmField still holds Submit", async () => {
    const onAction = vi.fn();
    const seededSpec: CardSpec = {
      components: [
        {
          id: "root",
          component: "FormFlow",
          action: { event: { name: "submit" } },
          children: ["step"],
          submitLabel: "Continue",
          allowSkip: false,
        },
        { id: "step", component: "Column", children: ["field-0", "field-1"] },
        {
          id: "field-0",
          component: "ConfirmField",
          label: "Gmail settings: filters and vacation reply",
          confirmLabel: "Turn on",
          denyLabel: "Leave off",
          value: { path: "/answers/gmailSettings" },
        },
        {
          id: "field-1",
          component: "ConfirmField",
          label: "Use this account as an email inbox",
          confirmLabel: "Turn on",
          denyLabel: "Leave off",
          value: { path: "/answers/gmailMailbox" },
        },
      ],
    };
    const { unmount } = render(
      <UiSurface
        card={card(seededSpec, { answers: { gmailSettings: false, gmailMailbox: false } }, { finalActions: ["submit"] })}
        onAction={onAction}
        readOnly={false}
      />,
    );
    const leaveOff = screen.getAllByRole("radio", { name: "Leave off" });
    expect(leaveOff).toHaveLength(2);
    for (const chip of leaveOff) {
      expect(chip).toHaveAttribute("aria-checked", "true");
    }
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "submit",
        values: { "answers/gmailSettings": false, "answers/gmailMailbox": false },
      }),
    );
    unmount();

    const onRequiredAction = vi.fn();
    const requiredSpec: CardSpec = {
      components: [
        {
          id: "root",
          component: "FormFlow",
          action: { event: { name: "submit" } },
          children: ["field-0"],
          submitLabel: "Submit",
          allowSkip: false,
        },
        {
          id: "field-0",
          component: "ConfirmField",
          label: "Proceed?",
          required: true,
          confirmLabel: "Yes",
          denyLabel: "No",
          value: { path: "/answers/proceed" },
        },
      ],
    };
    render(
      <UiSurface
        card={card(requiredSpec, { answers: { proceed: null } }, { finalActions: ["submit"] })}
        onAction={onRequiredAction}
        readOnly={false}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(onRequiredAction).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "No" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Submit" }));
    });
    expect(onRequiredAction).toHaveBeenCalledTimes(1);
    expect(onRequiredAction).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "submit",
        values: { "answers/proceed": false },
      }),
    );
  });
});
