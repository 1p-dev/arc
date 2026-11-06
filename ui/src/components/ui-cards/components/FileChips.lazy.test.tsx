/** @vitest-environment jsdom */
// A list of files draws from a chunk of its own (FileChips.tsx, loaded by ChoicePicker as the vault field's long shape
// is), so the cards chunk keeps its room under the gate. While the chunk loads the list holds its room quietly, naming
// no file, and a list that offers no files never loads it. The module is counted as it loads.
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const loads = vi.hoisted(() => ({ count: 0 }));
vi.mock("./FileChips", async (importOriginal) => {
  loads.count += 1;
  return importOriginal();
});

import ChoicePicker from "./ChoicePicker";
import { host } from "./test-host";
import { topRules } from "./test-styles";

const FILES = [
  { value: "outbox/q3.pdf", label: "q3.pdf", description: "240 KB" },
  { value: "outbox/notes.txt", label: "notes.txt", description: "2 KB" },
];

const rule = (selector: string) => topRules().find((entry) => entry.selector === selector)?.body ?? "";

// In this order: the chunk loads once, in the second case, and is then held by the module cache.
describe("a list of files' own chunk", () => {
  it("is never loaded for a list that offers no files, which draws nothing", async () => {
    const { container } = render(
      <ChoicePicker {...host()} label="Attachments" options={[]} value={[]} variant="multipleSelection" displayStyle="files" />,
    );
    expect(container).toBeEmptyDOMElement();
    await new Promise((settle) => setTimeout(settle, 0));
    expect(loads.count).toBe(0);
  });

  it("holds the list's room while it loads, naming no file, then draws the chips in its place", async () => {
    render(<ChoicePicker {...host()} label="Attachments" options={FILES} value={FILES.map((file) => file.value)} variant="multipleSelection" displayStyle="files" />);
    const holder = document.querySelector("[data-loading]");
    expect(holder).toHaveAttribute("aria-busy", "true");
    expect(holder).toHaveTextContent(/^Attachments$/);
    expect(screen.queryByText(/q3\.pdf|notes\.txt/)).toBeNull();
    // One row of chips' height, so nothing under the list moves when they draw.
    expect(rule(".ui-card .uc-files-loading")).toMatch(/height: 32px/);
    expect(rule(".ui-card .uc-file")).toMatch(/height: 32px/);
    expect(await screen.findByRole("button", { name: "Remove q3.pdf" })).toBeInTheDocument();
    expect(document.querySelector("[data-loading]")).toBeNull();
    expect(loads.count).toBe(1);
  });

  it("leaves every other ChoicePicker drawn at once, with nothing to load", () => {
    render(<ChoicePicker {...host()} label="Contact" options={[{ label: "Email", value: "email" }]} value="" displayStyle="chips" />);
    expect(screen.getByRole("radio", { name: "Email" })).toBeInTheDocument();
  });
});
