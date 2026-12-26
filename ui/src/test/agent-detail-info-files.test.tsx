/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ warning: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));
vi.mock("@/components/FullscreenMdEditor", () => ({
  FullscreenMdEditor: ({
    value,
    onChange,
    onSave,
    saveError,
  }: {
    value: string;
    onChange: (next: string) => void;
    onSave: () => void;
    saveError: string | null;
  }) => (
    <div>
      <textarea aria-label="content" value={value} onChange={(event) => onChange(event.target.value)} />
      {saveError ? <p data-testid="save-error">{saveError}</p> : null}
      <button type="button" onClick={onSave}>
        Save file
      </button>
    </div>
  ),
}));

import { GatewayContext } from "@/gateway/store";
import { InfoTab } from "@/pages/agents/InfoTab";
import { INFO_FILES, infoFileFromPath } from "@/pages/agents/agent-page-subtabs";

/**
 * The agent page's Info tab after USER.md was retired (operator, 2026-09-23:
 * "we also need to remove 'user' from the agents page"): it shows the agent's
 * Role and AGENTS.md files only, never reads USER.md, and where the User tab
 * was, one line links to the operator's contact card, whose notes every agent
 * reads instead. The page draws the files' submenu and reads the file from
 * the URL (`/agents/<id>/info/<file>`); the tab shows the file it is given.
 */

afterEach(cleanup);

function base64(text: string): string {
  return btoa(unescape(encodeURIComponent(text)));
}

function renderInfo(segment?: string, showOperatorNotesLink?: boolean) {
  const request = vi.fn((method: string, params?: { path?: string }) => {
    if (method === "workspace.files.download") {
      return Promise.resolve({ ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } });
    }
    throw new Error(`Unexpected request ${method}`);
  });
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={{ status: "connected", request } as never}>
        <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile={infoFileFromPath(segment)} showOperatorNotesLink={showOperatorNotesLink} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
  return request;
}

describe("the agent page's Info files", () => {
  it("has no User tab and does not read USER.md", async () => {
    const request = renderInfo();
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
    expect(INFO_FILES.map((file) => file.label)).toEqual(["Role", "Instructions"]);
    const paths = request.mock.calls.map(([, params]) => params?.path);
    expect(paths).toEqual(expect.arrayContaining(["ROLE.md", "AGENTS.md"]));
    expect(paths).not.toContain("USER.md");
  });

  it("links to the operator's contact card where the User tab was", async () => {
    renderInfo();
    const link = await screen.findByRole("link", { name: "your contact card" });
    expect(link).toHaveAttribute("href", "/manage/contacts");
    expect(link.closest("[data-operator-notes-link]")).toHaveTextContent("Notes about you are on your contact card");
  });

  it("leaves the link out for an agent that runs on another installation", async () => {
    renderInfo(undefined, false);
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
    expect(screen.queryByRole("link", { name: "your contact card" })).not.toBeInTheDocument();
  });

  it("opens /info/agents, the address before the rename, on the Instructions file", () => {
    expect(infoFileFromPath("agents")).toBe("AGENTS.md");
    expect(infoFileFromPath("instructions")).toBe("AGENTS.md");
  });

  it("opens an old /info/user link on the Role file", async () => {
    expect(infoFileFromPath("user")).toBe("ROLE.md");
    renderInfo("user");
    await waitFor(() => expect(screen.getByRole("heading", { name: "ROLE.md" })).toBeInTheDocument());
  });

  it("warns on the Agents file when every prompt cuts it (#859)", async () => {
    const warning =
      "AGENTS.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
      "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({
          ok: true,
          payload: {
            contentBase64: base64(`# ${params?.path}`),
            ...(params?.path === "AGENTS.md" ? { warning } : {}),
          },
        });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile="AGENTS.md" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(warning);
    expect(alert).toHaveTextContent("Shorten it so the agent reads all of it.");
  });

  it("shows no warning on a file the prompt carries whole", async () => {
    renderInfo("agents");
    await waitFor(() => expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the refusal of a save over the limit and keeps the operator's text in the editor", async () => {
    const refusal =
      "AGENTS.md is 27,310 characters; the limit is 25,000. Shorten it by 2,310 characters " +
      "(move detail into a skill or a referenced file) and save again.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({ ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } });
      }
      if (method === "workspace.files.upload") {
        return Promise.resolve({ ok: false, payload: { error: "instruction_file_too_large", message: refusal } });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile="AGENTS.md" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole("heading", { name: "AGENTS.md" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    fireEvent.click(screen.getByRole("button", { name: "Edit anyway" }));
    const edit = "x".repeat(27_310);
    fireEvent.change(screen.getByLabelText("content"), { target: { value: edit } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(await screen.findByTestId("save-error")).toHaveTextContent(refusal);
    // Never lose the operator's edit: the editor stays open with their text.
    expect(screen.getByLabelText("content")).toHaveValue(edit);
    expect(toasts.warning).not.toHaveBeenCalled();
  });

  it("warns on the Role file the same way when every prompt cuts it (#865)", async () => {
    const warning =
      "ROLE.md is 25,088 characters, over the 25,000-character limit for always-on instructions, so characters " +
      "20,001 to 20,088 (88 characters) are left out of every prompt until it is shortened.";
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve({
          ok: true,
          payload: { contentBase64: base64(`# ${params?.path}`), ...(params?.path === "ROLE.md" ? { warning } : {}) },
        });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    const view = (file: "ROLE.md" | "AGENTS.md") => (
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile={file} />
        </GatewayContext.Provider>
      </MemoryRouter>
    );
    const { rerender } = render(view("ROLE.md"));

    expect(await screen.findByRole("alert")).toHaveTextContent(warning);
    // The submenu moves to the Agents file; its warning is the file's own.
    rerender(view("AGENTS.md"));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });
});

/**
 * A Role or Instructions file that does not exist yet (every harness agent
 * starts without a `ROLE.md`, and so can any agent whose file was removed) can
 * be written from the page: the empty state says what the file is for and
 * offers Write it, Edit is live, and saving creates the file. It is created and
 * never written over, because the page cannot tell a file that is not there
 * from one it could not read, and an agent may write it while the editor is open.
 */
describe("writing a Role or Instructions file that does not exist yet", () => {
  const NOT_THERE = { ok: false, error: { message: "That path does not exist (ENOENT)." } };

  /** Both files missing, or just those named; an upload answers with `upload`. */
  function renderMissing(
    activeFile: "ROLE.md" | "AGENTS.md",
    options: { missing?: string[]; upload?: { ok: boolean; payload?: unknown } } = {},
  ) {
    const missing = options.missing ?? ["ROLE.md", "AGENTS.md"];
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        return Promise.resolve(
          missing.includes(params?.path ?? "")
            ? NOT_THERE
            : { ok: true, payload: { contentBase64: base64(`# ${params?.path}`) } },
        );
      }
      if (method === "workspace.files.upload") {
        return Promise.resolve(options.upload ?? { ok: true, payload: { path: params?.path } });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile={activeFile} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    return request;
  }

  const uploads = (request: ReturnType<typeof renderMissing>) =>
    request.mock.calls.filter(([method]) => method === "workspace.files.upload");

  it("says what a Role is for, in the agent's name, with Write it, and Edit is live", async () => {
    renderMissing("ROLE.md");

    expect(
      await screen.findByText("No role yet. A role tells Robin who it is and what it is for."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Write it" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
  });

  it("says what Instructions are for the same way", async () => {
    renderMissing("AGENTS.md");

    expect(await screen.findByText(/^No instructions yet\. Instructions tell Robin how to work/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Write it" })).toBeInTheDocument();
  });

  it("opens the editor on an empty draft and creates the file on save, never over one", async () => {
    const request = renderMissing("ROLE.md");
    fireEvent.click(await screen.findByRole("button", { name: "Write it" }));

    expect(screen.getByLabelText("content")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "# Robin\n\nReviews pull requests." } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() => expect(uploads(request)).toHaveLength(1));
    expect(uploads(request)[0][1]).toEqual({
      workspaceId: "ws-agent",
      path: "ROLE.md",
      contentBase64: base64("# Robin\n\nReviews pull requests."),
      // Created, not overwritten.
      overwrite: false,
    });
    // The file is shown where the empty state was.
    expect(await screen.findByRole("heading", { name: "Robin" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Write it" })).not.toBeInTheDocument();
  });

  it("opens Instructions with no 'edit with care' stop, since a file that is not there has nothing to break", async () => {
    renderMissing("AGENTS.md");

    fireEvent.click(await screen.findByRole("button", { name: "Write it" }));

    expect(screen.getByLabelText("content")).toBeInTheDocument();
    expect(screen.queryByText("Edit with care")).not.toBeInTheDocument();
  });

  it("opens the editor from Edit too, as a create", async () => {
    const request = renderMissing("ROLE.md");
    await screen.findByRole("button", { name: "Write it" });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "A role." } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() => expect(uploads(request)).toHaveLength(1));
    expect(uploads(request)[0][1]).toMatchObject({ path: "ROLE.md", overwrite: false });
  });

  it("writes nothing for an empty draft, and keeps the editor open to say so", async () => {
    const request = renderMissing("ROLE.md");
    fireEvent.click(await screen.findByRole("button", { name: "Write it" }));

    fireEvent.change(screen.getByLabelText("content"), { target: { value: "   \n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(await screen.findByTestId("save-error")).toHaveTextContent("Write something first");
    expect(uploads(request)).toHaveLength(0);
  });

  it("keeps the person's text and says so when the file has appeared since, and never writes over it", async () => {
    const request = renderMissing("ROLE.md", {
      upload: { ok: false, payload: { error: "workspace_error", message: "Target file already exists." } },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Write it" }));

    fireEvent.change(screen.getByLabelText("content"), { target: { value: "My role." } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    expect(await screen.findByTestId("save-error")).toHaveTextContent("Target file already exists.");
    expect(screen.getByLabelText("content")).toHaveValue("My role.");
    // Only the one create-only request was sent.
    expect(uploads(request)).toHaveLength(1);
    expect(uploads(request)[0][1]).toMatchObject({ overwrite: false });
  });

  it("still saves an existing file over itself, as it always did", async () => {
    const request = renderMissing("ROLE.md", { missing: ["AGENTS.md"] });
    await screen.findByRole("heading", { name: "ROLE.md" });

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "# New role" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    await waitFor(() => expect(uploads(request)).toHaveLength(1));
    expect(uploads(request)[0][1]).toMatchObject({ path: "ROLE.md", overwrite: true });
  });

  it("shows no loader for a load that ends at once, and one only after 300 ms for a load that does not", async () => {
    const request = vi.fn(() => new Promise<never>(() => {}));
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile="ROLE.md" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    // Nothing at once: not the loader, and not the empty state either.
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
    expect(screen.queryByText(/No role yet/)).not.toBeInTheDocument();
    // The loader comes once the load has lasted 300 ms, and not much sooner.
    expect(await screen.findByText("Loading...", {}, { timeout: 1500 })).toBeInTheDocument();
  });

  it("offers no Write it where there is no workspace to write in", async () => {
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request: vi.fn() } as never}>
          <InfoTab workspaceId={undefined} agentName="Robin" activeFile="ROLE.md" />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    expect(await screen.findByText(/No role yet/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Write it" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
  });
});

/**
 * The page used to decode every file with replacement characters and save that text back, so one edit of a Latin-1
 * file replaced every byte that is not UTF-8. Such a file is shown but not edited, with the reason and what to do.
 */
describe("a Role or Instructions file that is not UTF-8", () => {
  const bytesToBase64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
  const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

  /** ROLE.md holds these bytes; AGENTS.md is ordinary text. */
  function renderRole(roleBytes: number[]) {
    const request = vi.fn((method: string, params?: { path?: string }) => {
      if (method === "workspace.files.download") {
        const contentBase64 = params?.path === "ROLE.md" ? bytesToBase64(roleBytes) : base64(`# ${params?.path}`);
        return Promise.resolve({ ok: true, payload: { contentBase64 } });
      }
      if (method === "workspace.files.upload") {
        return Promise.resolve({ ok: true, payload: { path: params?.path } });
      }
      throw new Error(`Unexpected request ${method}`);
    });
    const view = (file: "ROLE.md" | "AGENTS.md") => (
      <MemoryRouter>
        <GatewayContext.Provider value={{ status: "connected", request } as never}>
          <InfoTab workspaceId="ws-agent" agentName="Robin" activeFile={file} />
        </GatewayContext.Provider>
      </MemoryRouter>
    );
    const { rerender } = render(view("ROLE.md"));
    return { request, showInstructions: () => rerender(view("AGENTS.md")) };
  }

  it.each([
    { encoding: "Latin-1", bytes: [...ascii("# Caf"), 0xe9, ...ascii("\n\nServes Robin.\n")] },
    { encoding: "UTF-16", bytes: [0xff, 0xfe, ...ascii("# Role").flatMap((byte) => [byte, 0])] },
  ])("shows a $encoding file with the reason and what to do, and offers no edit", async ({ bytes }) => {
    const { request } = renderRole(bytes);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("ROLE.md is not plain UTF-8 text, so it cannot be edited here");
    expect(alert).toHaveTextContent("The file has not been changed.");
    expect(alert).toHaveTextContent("Convert it to UTF-8 first");
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.queryByLabelText("content")).not.toBeInTheDocument();
    expect(request.mock.calls.filter(([method]) => method === "workspace.files.upload")).toHaveLength(0);
  });

  it("holds back only the file it is about: the other one is still edited", async () => {
    const { showInstructions } = renderRole([...ascii("# Caf"), 0xe9]);
    await screen.findByRole("alert");

    showInstructions();

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
  });

  it("saves a UTF-8 file with its byte-order mark, its line ends and its accents as they were", async () => {
    const mark = [0xef, 0xbb, 0xbf];
    const cafe = [...ascii("# Caf"), 0xc3, 0xa9];
    const { request } = renderRole([...mark, ...cafe, ...ascii("\r\n\r\nOld.\r\n")]);
    await screen.findByRole("heading", { name: "Café" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("content"), { target: { value: "# Café\n\nNew.\n" } });
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));

    const upload = await waitFor(() => {
      const call = request.mock.calls.find(([method]) => method === "workspace.files.upload");
      expect(call).toBeDefined();
      return call;
    });
    expect(upload?.[1]).toMatchObject({
      path: "ROLE.md",
      contentBase64: bytesToBase64([...mark, ...cafe, ...ascii("\r\n\r\nNew.\r\n")]),
      overwrite: true,
    });
  });
});
