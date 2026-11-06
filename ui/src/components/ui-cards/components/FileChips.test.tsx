/** @vitest-environment jsdom */
// A list of files (a ChoicePicker with `displayStyle: "files"`, FileChips.tsx): a chip per file the agent offered,
// its name opening the file beside the chat and its × taking it off, never a way to add one; and, through the real
// surface, a press that carries the files kept.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord, CardSpec } from "../host/cardRecord";
import { type ChoicePickerProps } from "./ChoicePicker";
import FileChips from "./FileChips";
import { OpenFileContext, type OpenFile } from "./file-opener";
import { host } from "./test-host";
import { topRules } from "./test-styles";
import type { HostProps } from "./types";

const FILES = [
  { value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" },
  { value: "outbox/notes.txt", label: "notes.txt", description: "2 KB" },
  { value: "outbox/budget.xlsx", label: "budget.xlsx", description: "18 KB" },
];
const PATHS = FILES.map((file) => file.value);

function Files(props: Partial<ChoicePickerProps> & Partial<HostProps> & { openFile?: OpenFile; spy?: (value: unknown) => void; initial?: string[] }) {
  const { openFile, spy, initial, ...rest } = props;
  const [value, setValue] = useState<string | string[]>(initial ?? PATHS);
  return (
    <OpenFileContext.Provider value={openFile ?? null}>
      <FileChips
        {...host()}
        label="Attachments"
        options={FILES}
        variant="multipleSelection"
        displayStyle="files"
        {...rest}
        value={value}
        onChange={(next) => {
          spy?.(next);
          setValue(next as string[]);
        }}
      />
    </OpenFileContext.Provider>
  );
}

describe("a list of files", () => {
  it("draws a chip per file with its icon, name and size, in a list named by the field", () => {
    render(<Files openFile={vi.fn()} />);
    const list = screen.getByRole("list", { name: "Attachments" });
    const chips = within(list).getAllByRole("listitem");
    expect(chips).toHaveLength(3);
    expect(chips[0].querySelector(".uc-sr")).toHaveTextContent("q3.pdf, 240 KB");
    expect(chips[0]).toHaveAttribute("title", "outbox/q3.pdf");
    expect(chips[0].querySelector("svg.uc-icon")).toHaveAttribute("aria-hidden", "true");
    // Nothing on a list of files picks or adds: no checkbox, no radio, no own answer.
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps a long name's extension in sight and gives the size way first, with the whole name read out", () => {
    const long = { value: "outbox/q3-summary-for-the-board-final.xlsx", label: "q3-summary-for-the-board-final.xlsx", description: "18 KB" };
    render(<Files openFile={vi.fn()} options={[long]} initial={[long.value]} />);
    const open = screen.getByRole("button", { name: "q3-summary-for-the-board-final.xlsx, 18 KB" });
    // Drawn as a stem that is cut in the middle and an extension that never is; the words read out are the whole name.
    expect(open.querySelector(".uc-file-stem")).toHaveTextContent("q3-summary-for-the-board-final");
    expect(open.querySelector(".uc-file-ext")).toHaveTextContent(".xlsx");
    expect(open.querySelector(".uc-file-name")).toHaveAttribute("aria-hidden", "true");
    const rule = (selector: string) => topRules().find((entry) => entry.selector === selector)?.body ?? "";
    expect(rule(".ui-card .uc-file-ext")).toMatch(/flex: none/);
    expect(rule(".ui-card .uc-file-stem")).toMatch(/text-overflow: ellipsis/);
    // The size shrinks long before the name does, and is cut itself rather than pushing the name out.
    expect(rule(".ui-card .uc-file-size")).toMatch(/flex: 0 1000 auto/);
    expect(rule(".ui-card .uc-file-size")).toMatch(/text-overflow: ellipsis/);
  });

  it("names each × for its file, and every chip's buttons are in the tab order", () => {
    render(<Files openFile={vi.fn()} />);
    for (const file of FILES) {
      const remove = screen.getByRole("button", { name: `Remove ${file.label}` });
      expect(remove.tabIndex).toBe(0);
      expect(screen.getByRole("button", { name: `${file.label}, ${file.description}` }).tabIndex).toBe(0);
    }
  });

  it("takes a file off with its ×, keeps the rest in order, says so and moves focus to the next file's ×", () => {
    const spy = vi.fn();
    render(<Files openFile={vi.fn()} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    expect(spy).toHaveBeenLastCalledWith(["outbox/q3.pdf", "outbox/budget.xlsx"]);
    expect(screen.queryByRole("button", { name: "Remove notes.txt" })).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Remove budget.xlsx" })).toHaveFocus();
    expect(document.querySelector('[aria-live="polite"]')).toHaveTextContent("Removed notes.txt");
  });

  it("puts the last file taken off back in its place with Undo", () => {
    const spy = vi.fn();
    render(<Files openFile={vi.fn()} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove q3.pdf" }));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(spy).toHaveBeenLastCalledWith(PATHS);
    expect(screen.getByRole("button", { name: "Remove q3.pdf" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("sends focus to Undo when the last file is taken off, and says there are none", () => {
    const spy = vi.fn();
    render(<Files openFile={vi.fn()} options={[FILES[0]]} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove q3.pdf" }));
    expect(spy).toHaveBeenLastCalledWith([]);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByText("No files")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Undo" })).toHaveFocus();
  });

  it("opens a file in the tab beside the chat by its path when its name is pressed", () => {
    const openFile = vi.fn();
    const spy = vi.fn();
    render(<Files openFile={openFile} spy={spy} />);
    fireEvent.click(screen.getByRole("button", { name: "budget.xlsx, 18 KB" }));
    expect(openFile).toHaveBeenCalledWith("outbox/budget.xlsx");
    expect(spy).not.toHaveBeenCalled();
  });

  it("draws the names without a press where nothing can open a file", () => {
    render(<Files />);
    expect(screen.queryByRole("button", { name: /^q3\.pdf/ })).toBeNull();
    expect(screen.getAllByRole("listitem")[0].querySelector(".uc-sr")).toHaveTextContent("q3.pdf, 240 KB");
    expect(screen.getByRole("button", { name: "Remove q3.pdf" })).toBeInTheDocument();
  });

  it("shows the files kept with no × when read only, each still opening", () => {
    const openFile = vi.fn();
    const spy = vi.fn();
    render(<Files openFile={openFile} readOnly spy={spy} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "q3.pdf, 240 KB" }));
    expect(openFile).toHaveBeenCalledWith("outbox/q3.pdf");
    expect(spy).not.toHaveBeenCalled();
  });

  it("shows only the kept files of what was offered, in the offered order", () => {
    function Kept() {
      return (
        <OpenFileContext.Provider value={null}>
          <FileChips {...host({ readOnly: true })} label="Attachments" options={FILES} variant="multipleSelection" displayStyle="files" value={["outbox/budget.xlsx", "outbox/q3.pdf", "elsewhere.txt"]} />
        </OpenFileContext.Provider>
      );
    }
    render(<Kept />);
    expect(screen.getAllByRole("listitem").map((item) => item.getAttribute("title"))).toEqual(["outbox/q3.pdf", "outbox/budget.xlsx"]);
  });
});

const SPEC: CardSpec = {
  root: "root",
  components: [
    { id: "root", component: "Column", children: ["files", "send"] },
    {
      id: "files",
      component: "ChoicePicker",
      label: "Attachments",
      displayStyle: "files",
      variant: "multipleSelection",
      options: { path: "/attachments/offered" },
      value: { path: "/attachments/kept" },
    },
    { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
  ],
};

function record(over: Partial<CardRecord> = {}): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_filesfilesfilesfile",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "Email to Sam",
    spec: SPEC,
    data: { attachments: { offered: FILES, kept: PATHS } },
    finalActions: ["send"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
    ...over,
  };
}

/** The chips' own chunk has loaded and drawn in place of its quiet placeholder (ChoicePicker loads it on first use). */
const loaded = () => waitFor(() => expect(document.querySelector("[data-loading]")).toBeNull());

describe("a list of files on a card", () => {
  it("sends the files kept with the card's action, and opens a file through the host", async () => {
    const onAction = vi.fn();
    const openFile = vi.fn();
    render(<UiSurface card={record()} onAction={onAction} openFile={openFile} readOnly={false} />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Remove q3.pdf" }));
    fireEvent.click(screen.getByRole("button", { name: "notes.txt, 2 KB" }));
    expect(openFile).toHaveBeenCalledWith("outbox/notes.txt");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, values: { "attachments/kept": ["outbox/notes.txt", "outbox/budget.xlsx"] } });
  });

  it("shows an answered card's files kept with no ×", async () => {
    render(<UiSurface card={record({ state: "answered", data: { attachments: { offered: FILES, kept: [PATHS[1]] } } })} onAction={vi.fn()} answered="send" />);
    await loaded();
    expect(screen.getAllByRole("listitem").map((item) => item.querySelector(".uc-sr")?.textContent)).toEqual(["notes.txt, 2 KB"]);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("reads an answered form's files back as chips with no ×, under the field's label", async () => {
    const form: CardSpec = {
      root: "root",
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["files"], submitLabel: "Send" },
        SPEC.components[1],
      ],
    };
    render(<UiSurface card={record({ spec: form, state: "answered", data: { attachments: { offered: FILES, kept: [PATHS[0], PATHS[2]] } } })} onAction={vi.fn()} answered="send" />);
    await loaded();
    const field = document.querySelector('[data-view="ChoicePicker"][data-answered]');
    expect(field).toHaveTextContent("Attachments");
    expect(within(field as HTMLElement).getAllByRole("listitem").map((item) => item.getAttribute("title"))).toEqual(["outbox/q3.pdf", "outbox/budget.xlsx"]);
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });
});

describe("a list of files across the agent's updates", () => {
  const titles = () => screen.getAllByRole("listitem").map((item) => item.getAttribute("title"));
  // The person's removals are kept in this tab's session storage, by card and round.
  beforeEach(() => window.sessionStorage.clear());

  it("keeps a removal across a remount and then a new revision, as a reload does", async () => {
    const onAction = vi.fn();
    const first = record();
    const view = render(<UiSurface card={first} onAction={onAction} readOnly={false} />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Remove budget.xlsx" }));
    view.unmount();
    // The thread drawn again (a remount), then the agent's update elsewhere on the card.
    const again = render(<UiSurface card={first} onAction={onAction} readOnly={false} />);
    await loaded();
    again.rerender(<UiSurface card={record({ revision: 2, data: { ...first.data, note: "Sent" } })} onAction={onAction} readOnly={false} />);
    expect(titles()).toEqual(["outbox/q3.pdf", "outbox/notes.txt"]);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, values: { "attachments/kept": ["outbox/q3.pdf", "outbox/notes.txt"] } });
  });

  it("keeps a removal when its file leaves the list and comes back", async () => {
    const first = record();
    const view = render(<UiSurface card={first} onAction={vi.fn()} readOnly={false} />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Remove budget.xlsx" }));
    const without = FILES.slice(0, 2);
    view.rerender(<UiSurface card={record({ revision: 2, data: { attachments: { offered: without, kept: without.map((file) => file.value) } } })} onAction={vi.fn()} readOnly={false} />);
    view.rerender(<UiSurface card={record({ revision: 3, data: { attachments: { offered: FILES, kept: PATHS } } })} onAction={vi.fn()} readOnly={false} />);
    expect(titles()).toEqual(["outbox/q3.pdf", "outbox/notes.txt"]);
  });

  it("keeps a file the person took off taken off when a new revision replaces the data, and sends without it", async () => {
    const onAction = vi.fn();
    const first = record();
    const view = render(<UiSurface card={first} onAction={onAction} readOnly={false} />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    // The agent's update elsewhere on the card: a new revision whose data still holds every file the agent offered.
    view.rerender(<UiSurface card={record({ revision: 2, data: { ...first.data, note: "Sent from the shared inbox" } })} onAction={onAction} readOnly={false} />);
    expect(titles()).toEqual(["outbox/q3.pdf", "outbox/budget.xlsx"]);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, values: { "attachments/kept": ["outbox/q3.pdf", "outbox/budget.xlsx"] } });
  });

  it("says what the agent added or took back, and keeps the person's removals among the new files", async () => {
    const first = record();
    const view = render(<UiSurface card={first} onAction={vi.fn()} readOnly={false} />);
    await loaded();
    fireEvent.click(screen.getByRole("button", { name: "Remove q3.pdf" }));
    const contract = { value: "outbox/contract.pdf", label: "contract.pdf", description: "88 KB" };
    const offered = [...FILES.slice(0, 2), contract];
    view.rerender(<UiSurface card={record({ revision: 2, data: { attachments: { offered, kept: offered.map((file) => file.value) } } })} onAction={vi.fn()} readOnly={false} />);
    expect(titles()).toEqual(["outbox/notes.txt", "outbox/contract.pdf"]);
    const said = document.querySelector('[aria-live="polite"]');
    expect(said).toHaveTextContent("Added contract.pdf");
    expect(said).toHaveTextContent("No longer offered: budget.xlsx");
  });
});

describe("a list that offers no files", () => {
  const NONE = { attachments: { offered: [], kept: [] } };

  it.each([
    ["open", { readOnly: false }, {}],
    ["read only", {}, {}],
    ["answered", { answered: "send" as const }, { state: "answered" as const }],
  ])("draws nothing, not even its label, when %s", (_state, surface, over) => {
    render(<UiSurface card={record({ data: NONE, ...over })} onAction={vi.fn()} openFile={vi.fn()} {...surface} />);
    expect(screen.queryByText("Attachments")).toBeNull();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText("No files")).toBeNull();
    expect(document.querySelector('[data-view="ChoicePicker"]')).toBeNull();
    // The rest of the card draws as before: its button, which an answered card shows as Done.
    expect(screen.getByRole("button", { name: /^(Send|Done)$/ })).toBeInTheDocument();
  });

  it("sends its empty kept list with the card's action", () => {
    const onAction = vi.fn();
    render(<UiSurface card={record({ data: NONE })} onAction={onAction} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledWith({ name: "send", context: {}, values: { "attachments/kept": [] } });
  });

  it("holds no form back, even when the field is required", () => {
    const onAction = vi.fn();
    const form: CardSpec = {
      root: "root",
      components: [
        { id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["files"], submitLabel: "Send" },
        { ...SPEC.components[1], required: true },
      ],
    };
    render(<UiSurface card={record({ spec: form, data: NONE })} onAction={onAction} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction.mock.calls[0]?.[0]).toMatchObject({ name: "send", values: { "attachments/kept": [] } });
  });
});
