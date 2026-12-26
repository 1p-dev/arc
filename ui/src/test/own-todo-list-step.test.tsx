/** @vitest-environment jsdom */
import { act, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ProgressLog } from "@/components/assistant-ui/thread/ProgressLog";
import {
  buildProgressEntries,
  progressLineEntries,
  progressLogEntries,
  type ProgressSourcePart,
} from "@/lib/progress-entries";

const list = (items: unknown[]) => ({ status: "ok", hiddenList: { list: "Stall checks", revision: 1, items } });
const own = (toolCallId: string, items: unknown[]): ProgressSourcePart => ({
  type: "tool-call",
  toolName: "todo",
  toolCallId,
  args: { action: "edit", list: "Stall checks" },
  result: JSON.stringify(list(items)),
});
const read: ProgressSourcePart = {
  type: "tool-call",
  toolName: "read",
  toolCallId: "r",
  args: { path: "stock-sheet.csv" },
  result: "ok",
};
const ITEMS = [
  { id: "a", text: "Check the stock sheet", status: "completed" },
  { id: "b", text: "Read the rules on price signs", status: "in_progress" },
];

describe("a hidden to-do list in a reply's steps", () => {
  it("is a step of the log, named after the list, and never on the running line", () => {
    const entries = buildProgressEntries([read, own("o", ITEMS)], { isRunning: true });
    expect(progressLogEntries(entries).map((entry) => entry.label)).toEqual([
      "Reading file · stock-sheet.csv",
      "Updating its own to-do list · Stall checks",
    ]);
    const line = progressLineEntries(entries).map((entry) => entry.label);
    expect(line).toEqual(["Reading file · stock-sheet.csv", "Thinking"]);
  });

  it("is no step while its call runs, since only the result says the list is hidden", () => {
    const running = { ...own("o", ITEMS), result: undefined };
    expect(progressLogEntries(buildProgressEntries([running], { isRunning: true }))).toEqual([]);
  });

  it("leaves a list the reply draws out of the steps", () => {
    const shown = JSON.stringify({ status: "ok", list: "Market", revision: 1, items: ITEMS });
    const parts = [{ ...own("n", ITEMS), result: shown }, { ...own("u", ITEMS), args: { action: "edit" }, result: "{}" }];
    expect(buildProgressEntries(parts, { isRunning: false })).toEqual([]);
  });

  it("opens to the list as each step left it, in to-do rows, with no raw arguments or result", async () => {
    const entries = progressLogEntries(
      buildProgressEntries([own("o1", ITEMS.slice(0, 1)), own("o2", ITEMS)], { isRunning: false }),
    );
    render(<ProgressLog entries={entries} open id="log-own-list" />);

    act(() => screen.getByRole("button", { name: /Updating its own to-do list · Stall checks \(#2\)/ }).click());
    const rows = within(await screen.findByRole("list", { name: "Its own to-do list" })).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("data-status"))).toEqual(["completed", "in_progress"]);
    expect(rows[0]).toHaveTextContent("Check the stock sheet");
    expect(screen.queryByText("Args")).not.toBeInTheDocument();
    expect(screen.queryByText("Result")).not.toBeInTheDocument();
  });

  it("says so when the agent cleared the list", async () => {
    const entries = progressLogEntries(buildProgressEntries([own("o", [])], { isRunning: false }));
    render(<ProgressLog entries={entries} open id="log-own-empty" />);
    act(() => screen.getByRole("button", { name: /Stall checks/ }).click());
    expect(await screen.findByText("The list is empty.")).toBeInTheDocument();
  });
});
