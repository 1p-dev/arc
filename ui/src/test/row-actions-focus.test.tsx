import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RowActionsContextMenu, RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { installRowStubs } from "./helpers/sidebar-chat-rows";

/**
 * Where focus goes when a row's actions menu closes (row-actions-focus.ts).
 * The menus stop Radix's own return so Rename's inline editor keeps its focus;
 * stopping it for every action dropped focus on the body after Pin, Hide or
 * Move. Focus now comes back to the dots, else the row, else the row's
 * nearest surviving neighbour. A dialog or sheet the action opened (Delete's
 * confirmation, a picker sheet on a phone) keeps focus while it is open, and
 * gives it back the same way when it closes: its own return goes to the menu
 * item that opened it, which went with the menu.
 */

const surface = { mobile: false };
vi.mock("@/hooks/use-surface", () => ({
  useSurface: () => ({ mobile: surface.mobile, sidekickPanel: false, desktop: !surface.mobile, surface: surface.mobile ? "mobile" : "desktop" }),
}));

type Row = { id: string; title: string; busy?: boolean; editing?: boolean; pinned?: boolean };

let finishHide: (() => void) | null = null;

function List({ initial, sheetTitle }: { initial: Row[]; sheetTitle?: string }) {
  const [rows, setRows] = useState(initial);
  // Delete asks first, as the sidebar's does (SidebarRecentChats' AlertDialog).
  const [confirming, setConfirming] = useState<Row | null>(null);
  const update = (id: string, patch: Partial<Row> | null) =>
    setRows((current) => (patch === null ? current.filter((r) => r.id !== id) : current.map((r) => (r.id === id ? { ...r, ...patch } : r))));
  const actionsFor = (row: Row): RowAction[] => [
    { key: "nothing", label: "Copy link", onSelect: () => {} },
    { key: "rename", label: "Rename", onSelect: () => update(row.id, { editing: true }) },
    { key: "pin", label: "Pin", onSelect: () => update(row.id, { pinned: true }) },
    { key: "hide", label: "Hide", onSelect: () => update(row.id, null) },
    {
      key: "hide-later",
      label: "Hide after the server answers",
      onSelect: () => {
        update(row.id, { busy: true });
        finishHide = () => update(row.id, null);
      },
    },
    {
      key: "move",
      label: "Move to project…",
      submenu: (close) => (
        <div>
          <button type="button" onClick={close}>This project</button>
          <button type="button" onClick={() => { close(); update(row.id, null); }}>Another project</button>
        </div>
      ),
    },
    { key: "delete", label: "Delete…", destructive: true, onSelect: () => setConfirming(row) },
  ];
  const renderRow = (row: Row) =>
    row.editing ? (
      <li key={row.id}>
        <input aria-label={`New name for ${row.title}`} autoFocus defaultValue={row.title} />
      </li>
    ) : (
      <li key={row.id}>
        <RowActionsContextMenu items={actionsFor(row)}>
          <div data-row={row.id}>
            <button type="button">{row.title}</button>
            {row.busy ? <span>Working</span> : <RowActionsDropdown items={actionsFor(row)} ariaLabel={`${row.title} actions`} sheetTitle={sheetTitle} />}
          </div>
        </RowActionsContextMenu>
      </li>
    );
  const trash = (later: boolean) => {
    const row = confirming;
    setConfirming(null);
    if (!row) return;
    if (!later) return update(row.id, null);
    // The sidebar marks the row busy (a spinner for its dots) and drops it when the server answers.
    update(row.id, { busy: true });
    finishHide = () => update(row.id, null);
  };
  return (
    <>
      <nav aria-label="Chats">
        <ul aria-label="Pinned">{rows.filter((r) => r.pinned).map(renderRow)}</ul>
        <ul aria-label="Today">{rows.filter((r) => !r.pinned).map(renderRow)}</ul>
      </nav>
      <AlertDialog open={confirming !== null} onOpenChange={(open) => { if (!open) setConfirming(null); }}>
        <AlertDialogContent>
          <AlertDialogTitle>Delete chat?</AlertDialogTitle>
          <AlertDialogDescription>Move it to Trash.</AlertDialogDescription>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => trash(false)}>Move to Trash</AlertDialogAction>
          <AlertDialogAction onClick={() => trash(true)}>Move to Trash after the server answers</AlertDialogAction>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

const ROWS: Row[] = [
  { id: "a", title: "Alpha" },
  { id: "b", title: "Beta" },
  { id: "c", title: "Gamma" },
];

function chooseFromDots(title: string, item: string) {
  const dots = screen.getByRole("button", { name: `${title} actions` });
  dots.focus();
  fireEvent.keyDown(dots, { key: "Enter" });
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: item }));
}

function chooseFromRightClick(target: HTMLElement, item: string) {
  fireEvent.contextMenu(target, { button: 2, clientX: 20, clientY: 10 });
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: item }));
}

beforeEach(() => {
  installRowStubs();
  finishHide = null;
  surface.mobile = false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A tick for the closing layer's own return (Radix's runs a tick after it unmounts), and one more. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe("a row's dots menu gives focus back", () => {
  it("to the dots after an action that leaves the row where it is", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Copy link");
    await waitFor(() => expect(screen.getByRole("button", { name: "Alpha actions" })).toHaveFocus());
  });

  it("not at all when the action opened an editor that took focus (Rename)", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Beta", "Rename");
    const editor = screen.getByRole("textbox", { name: "New name for Beta" });
    await waitFor(() => expect(editor).toHaveFocus());
    // The closing menu's return runs a tick later; the editor keeps focus through it.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(editor).toHaveFocus();
  });

  it("to the next row when the row is hidden, never to the page's body", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Hide");
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("to the row before when the last row is hidden", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Gamma", "Hide");
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta actions" })).toHaveFocus());
  });

  it("to the row's old neighbour when Pin moves it to another list", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Pin");
    expect(within(screen.getByRole("list", { name: "Pinned" })).getByRole("button", { name: "Alpha" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
  });

  it("to the row while its dots wait on the server, then on to the neighbour when the row goes", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Hide after the server answers");
    // The busy row swaps its dots for a spinner: focus lands on the row's own control.
    await waitFor(() => expect(screen.getByRole("button", { name: "Alpha" })).toHaveFocus());
    act(() => finishHide?.());
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
  });

  it("and stops handing focus on once the person has moved elsewhere", async () => {
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Hide after the server answers");
    await waitFor(() => expect(screen.getByRole("button", { name: "Alpha" })).toHaveFocus());
    const elsewhere = screen.getByRole("button", { name: "Gamma" });
    elsewhere.focus();
    act(() => finishHide?.());
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(elsewhere).toHaveFocus();
  });
});

describe("a row's right-click menu gives focus back", () => {
  it("to where focus was in the row when it opened", async () => {
    render(<List initial={ROWS} />);
    const beta = screen.getByRole("button", { name: "Beta" });
    beta.focus();
    chooseFromRightClick(beta, "Copy link");
    await waitFor(() => expect(beta).toHaveFocus());
  });

  it("to the next row when the row is hidden", async () => {
    render(<List initial={ROWS} />);
    const alpha = screen.getByRole("button", { name: "Alpha" });
    alpha.focus();
    chooseFromRightClick(alpha, "Hide");
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
  });

  it("to the row after Delete's confirmation is cancelled", async () => {
    render(<List initial={ROWS} />);
    const beta = screen.getByRole("button", { name: "Beta" });
    beta.focus();
    chooseFromRightClick(beta, "Delete…");
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(beta).toHaveFocus());
  });
});

describe("Delete's confirmation, opened from a row's menu", () => {
  async function openDelete(title: string) {
    chooseFromDots(title, "Delete…");
    const dialog = await screen.findByRole("alertdialog");
    // The confirmation takes focus; the closing menu's return leaves it there.
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    await settle();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    return dialog;
  }

  it("gives focus back to the dots when it is cancelled, never to the page's body", async () => {
    render(<List initial={ROWS} />);
    const dialog = await openDelete("Alpha");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Alpha actions" })).toHaveFocus());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("gives focus back to the dots when Escape closes it", async () => {
    render(<List initial={ROWS} />);
    await openDelete("Beta");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta actions" })).toHaveFocus());
  });

  it("gives focus to the next row when Move to Trash takes the row away", async () => {
    render(<List initial={ROWS} />);
    const dialog = await openDelete("Alpha");
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    expect(screen.queryByRole("button", { name: "Alpha" })).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("gives focus to the row while Trash waits on the server, then to its neighbour when the row goes", async () => {
    render(<List initial={ROWS} />);
    const dialog = await openDelete("Gamma");
    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash after the server answers" }));
    // The busy row swaps its dots for a spinner: focus lands on the row's own control.
    await waitFor(() => expect(screen.getByRole("button", { name: "Gamma" })).toHaveFocus());
    act(() => finishHide?.());
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta actions" })).toHaveFocus());
  });

  it("leaves focus alone when the person moved it after the dialog closed", async () => {
    render(<List initial={ROWS} />);
    const elsewhere = screen.getByRole("button", { name: "Gamma" });
    const dialog = await openDelete("Alpha");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    elsewhere.focus();
    await settle();
    expect(elsewhere).toHaveFocus();
  });
});

describe("a picker sheet on a phone, opened from a row's menu", () => {
  it("gives focus back to the dots when the pick leaves the row where it is", async () => {
    surface.mobile = true;
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Move to project…");
    const sheet = await screen.findByRole("dialog");
    await settle();
    fireEvent.click(within(sheet).getByRole("button", { name: "This project" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Alpha actions" })).toHaveFocus());
  });

  it("gives focus to the next row when the pick moves the row away", async () => {
    surface.mobile = true;
    render(<List initial={ROWS} />);
    chooseFromDots("Alpha", "Move to project…");
    const sheet = await screen.findByRole("dialog");
    await settle();
    fireEvent.click(within(sheet).getByRole("button", { name: "Another project" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
  });
});

describe("a row's whole menu as a sheet on a phone (sheetTitle)", () => {
  it("gives focus to the next row when Hide takes the row away", async () => {
    surface.mobile = true;
    render(<List initial={ROWS} sheetTitle="Chat actions" />);
    const dots = screen.getByRole("button", { name: "Alpha actions" });
    dots.focus();
    fireEvent.click(dots);
    const sheet = await screen.findByRole("dialog", { name: "Chat actions" });
    fireEvent.click(within(sheet).getByRole("menuitem", { name: "Hide" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Beta" })).toHaveFocus());
  });

  it("gives focus back to the dots after the picker sheet one of its rows opened", async () => {
    surface.mobile = true;
    render(<List initial={ROWS} sheetTitle="Chat actions" />);
    const dots = screen.getByRole("button", { name: "Alpha actions" });
    dots.focus();
    fireEvent.click(dots);
    const sheet = await screen.findByRole("dialog", { name: "Chat actions" });
    fireEvent.click(within(sheet).getByRole("menuitem", { name: "Move to project…" }));
    const picker = await screen.findByRole("dialog", { name: "Move to project" });
    await settle();
    fireEvent.click(within(picker).getByRole("button", { name: "This project" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Alpha actions" })).toHaveFocus());
  });
});
