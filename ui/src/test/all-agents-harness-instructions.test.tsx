/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return { request, client: { status: "connected", request, on: () => () => {} } };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.client }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/components/PageShell", () => ({
  default: ({ pageHeader, children }: { pageHeader: ReactNode; children: ReactNode }) => (
    <div>
      {pageHeader}
      {children}
    </div>
  ),
}));
vi.mock("@/components/PageHeader", () => ({
  default: ({ title, description }: { title: string; description?: string }) => (
    <header>
      <h1>{title}</h1>
      <p>{description}</p>
    </header>
  ),
}));
vi.mock("@/components/shell/PageBackButton", () => ({ PageBackButton: () => null }));
vi.mock("@/components/FullscreenMdEditor", () => ({
  FullscreenMdEditor: ({
    fileName,
    value,
    onChange,
    onSave,
    saveError,
  }: {
    fileName: string;
    value: string;
    onChange: (next: string) => void;
    onSave: () => void;
    saveError: string | null;
  }) => (
    <div>
      <span>Editing {fileName}</span>
      <textarea aria-label="content" value={value} onChange={(event) => onChange(event.target.value)} />
      {saveError ? <p data-testid="save-error">{saveError}</p> : null}
      <button type="button" onClick={onSave}>
        Save file
      </button>
    </div>
  ),
}));

import AllAgentsInstructions from "@/pages/agents/AllAgentsInstructions";

/**
 * The All agents page holds two editors: the instructions every agent loads
 * (`ALL-AGENTS.md`, scope `site`) and the practices every harness agent is
 * handed (`HARNESS-AGENTS.md`, scope `harness`), which is blank-is-fine: a
 * blank save removes the file and the hand-over leaves it out.
 */

function file(scope: "site" | "harness", over: Record<string, unknown> = {}) {
  const fileName = scope === "site" ? "ALL-AGENTS.md" : "HARNESS-AGENTS.md";
  return {
    scope,
    projectId: null,
    fileName,
    filePath: `/data/state/${fileName}`,
    exists: false,
    content: "",
    bytes: 0,
    revision: null,
    maxBytes: 25000,
    ...over,
  };
}

/** Answers each scope's read from `files`, and every write by echoing the content back as the file. */
function serve(files: Record<"site" | "harness", ReturnType<typeof file>>) {
  state.request.mockImplementation((method: string, params: { scope: "site" | "harness"; content?: string }) => {
    if (method === "instructions.get") {
      return Promise.resolve({ ok: true, payload: files[params.scope] });
    }
    if (method === "instructions.set") {
      const content = params.content ?? "";
      const blank = content.trim() === "";
      return Promise.resolve({
        ok: true,
        payload: file(params.scope, blank ? {} : { exists: true, content: `${content}\n`, revision: "r2" }),
      });
    }
    throw new Error(`Unexpected request ${method}`);
  });
}

function renderPage() {
  render(
    <MemoryRouter>
      <AllAgentsInstructions />
    </MemoryRouter>,
  );
  return {
    harness: () => screen.getByRole("region", { name: "Instructions for every harness agent" }),
    site: () => screen.getByRole("region", { name: "Instructions for every agent" }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockReset();
});

describe("the All agents page's harness instructions", () => {
  it("is a section of its own, labelled for what it is, beside the site instructions", async () => {
    serve({ site: file("site", { exists: true, content: "Be brief.\n", revision: "r1" }), harness: file("harness") });
    const sections = renderPage();

    expect(screen.getByRole("heading", { level: 2, name: "Instructions for every harness agent" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Instructions for every agent" })).toBeInTheDocument();
    expect(await within(sections.harness()).findByText("HARNESS-AGENTS.md")).toBeInTheDocument();
    expect(await within(sections.site()).findByText("ALL-AGENTS.md")).toBeInTheDocument();
    expect(state.request).toHaveBeenCalledWith("instructions.get", { scope: "harness" });
    expect(state.request).toHaveBeenCalledWith("instructions.get", { scope: "site" });
  });

  it("says blank is fine, in the empty state and under the heading", async () => {
    serve({ site: file("site"), harness: file("harness") });
    const sections = renderPage();

    expect(
      await within(sections.harness()).findByText(/harness agents are handed no shared practices/),
    ).toBeInTheDocument();
    expect(within(sections.harness()).getByText(/Blank is fine/)).toBeInTheDocument();
    expect(within(sections.harness()).getByText("Not created yet")).toBeInTheDocument();
  });

  it("saves the practices as the harness scope, over the revision it read, and leaves the site file alone", async () => {
    serve({
      site: file("site", { exists: true, content: "Be brief.\n", revision: "r1" }),
      harness: file("harness", { exists: true, content: "Commit small.\n", revision: "h1" }),
    });
    const sections = renderPage();
    await within(sections.harness()).findByText("Commit small.");

    fireEvent.click(within(sections.harness()).getByRole("button", { name: /Edit/ }));
    expect(screen.getByText("Editing HARNESS-AGENTS.md")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "Commit small.\nSay what you did not check." } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("instructions.set", {
        scope: "harness",
        content: "Commit small.\nSay what you did not check.",
        expectedRevision: "h1",
      }),
    );
    const writes = state.request.mock.calls.filter(([method]) => method === "instructions.set");
    expect(writes).toHaveLength(1);
    expect(within(sections.site()).getByText("Be brief.")).toBeInTheDocument();
  });

  it("saves it blank as a blank, which the runtime reads as removing the file, and shows the empty state", async () => {
    serve({ site: file("site"), harness: file("harness", { exists: true, content: "Commit small.\n", revision: "h1" }) });
    const sections = renderPage();
    await within(sections.harness()).findByText("Commit small.");

    fireEvent.click(within(sections.harness()).getByRole("button", { name: /Edit/ }));
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "  \n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("instructions.set", {
        scope: "harness",
        content: "  \n",
        expectedRevision: "h1",
      }),
    );
    expect(await within(sections.harness()).findByText(/harness agents are handed no shared practices/)).toBeInTheDocument();
  });

  it("keeps the person's text and shows the runtime's sentence when a save is over the limit", async () => {
    serve({ site: file("site"), harness: file("harness") });
    const sections = renderPage();
    await within(sections.harness()).findByText("HARNESS-AGENTS.md");
    const refusal = "HARNESS-AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters.";
    state.request.mockImplementation((method: string) =>
      method === "instructions.set"
        ? Promise.resolve({ ok: false, error: { message: `instruction_file_too_large: ${refusal}` } })
        : Promise.resolve({ ok: true, payload: file("harness") }),
    );

    fireEvent.click(within(sections.harness()).getByRole("button", { name: /Edit/ }));
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "x".repeat(27_310) } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(await screen.findByTestId("save-error")).toHaveTextContent(refusal);
    expect(screen.getByLabelText("content")).toHaveValue("x".repeat(27_310));
  });
});
