/** @vitest-environment jsdom */
// A list of files the person has not seen sends nothing for them. Every file starts kept, so a press built from the
// data model alone would send every file while the chips' chunk is still loading, or after it failed to load. The
// surface leaves a list's kept list out of a press until the list has drawn, and the door refuses a final press that
// carries no kept list for a list that offers files (runtime `file-chips.test.ts`).
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";

const FILES = [
  { value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" },
  { value: "outbox/payroll.xlsx", label: "payroll.xlsx", description: "18 KB" },
];

function record(data: Record<string, unknown>): CardRecord {
  return {
    version: A2UI_VERSION,
    catalogue: `${CATALOGUE_ID}@${CATALOGUE_VERSION}`,
    uiId: "ui_pressfilesfilesfile",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "Email to Sam",
    spec: {
      root: "root",
      components: [
        { id: "root", component: "Column", children: ["files", "send"] },
        { id: "files", component: "ChoicePicker", label: "Attachments", displayStyle: "files", variant: "multipleSelection", options: { path: "/a/offered" }, value: { path: "/a/kept" } },
        { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
      ],
    },
    data,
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
  };
}

beforeEach(() => window.sessionStorage.clear());

describe("a press on a card whose list of files has not drawn", () => {
  it("carries no kept list until the chips have drawn, then the person's list", async () => {
    const onAction = vi.fn();
    render(<UiSurface card={record({ a: { offered: FILES, kept: FILES.map((file) => file.value) } })} onAction={onAction} readOnly={false} />);
    // The chips' chunk is still loading: only its quiet placeholder is drawn.
    expect(document.querySelector("[data-loading]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenLastCalledWith({ name: "send", context: {}, values: {} });
    fireEvent.click(await screen.findByRole("button", { name: "Remove payroll.xlsx" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenLastCalledWith({ name: "send", context: {}, values: { "a/kept": ["outbox/q3.pdf"] } });
  });

  it("carries the empty kept list of a list that offers no files, which draws nothing", () => {
    const onAction = vi.fn();
    render(<UiSurface card={record({ a: { offered: [], kept: [] } })} onAction={onAction} readOnly={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onAction).toHaveBeenLastCalledWith({ name: "send", context: {}, values: { "a/kept": [] } });
  });
});
