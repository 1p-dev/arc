/** @vitest-environment jsdom */
// Which workspace's pictures a Markdown text may show (operator, 2026-11-07 and 2026-11-20). A file's own text shows a
// `workspace://` picture from any workspace; a card's field shows only the card's own workspace's, and team notes
// none, so a picture an agent names in another workspace's files shows as a chip, as before.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { MarkdownAssetsContext } from "@/components/markdown/assets-context";
import { cardMarkdownAssets } from "@/components/ui-cards/chat/card-markdown-assets";
import { Form, FormField } from "@/components/ui/form";
import { AgentNotesField } from "@/pages/teams/AgentNotesField";

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "test-token",
  signedUrl: vi.fn(async (url: string) => `${url}&sig=signed`),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

afterEach(() => {
  cleanup();
  gateway.signedUrl.mockClear();
});

vi.spyOn(console, "error").mockImplementation(() => undefined);

const OWN = "card-workspace";
const OTHER = "other-workspace";

function signedSrc(workspaceId: string, path: string) {
  const params = new URLSearchParams({ workspaceId, path, sig: "signed" });
  return `${gateway.httpBaseUrl}/__jobs__/workspace-file?${params}`;
}

/** Lets a signing that was asked for finish, so "no picture" is read after it could have shown one. */
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

const PICTURES = `![Own](workspace://${OWN}/media/own.png)\n\n![Other](workspace://${OTHER}/media/other.png)\n`;

describe("a picture from a workspace in a card's Markdown field", () => {
  it("shows the card's own workspace's and shows another workspace's as a chip", async () => {
    const { container } = render(
      <MarkdownAssetsContext.Provider value={cardMarkdownAssets(gateway, OWN)}>
        <MarkdownEditor value={PICTURES} />
      </MarkdownAssetsContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector('img[alt="Own"]')).toHaveAttribute("src", signedSrc(OWN, "media/own.png")));
    expect(screen.getByText(/Image: Other/)).toBeInTheDocument();
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(gateway.signedUrl).toHaveBeenCalledTimes(1);
  });

  it("shows every workspace picture as a chip when the card names no workspace", async () => {
    const { container } = render(
      <MarkdownAssetsContext.Provider value={cardMarkdownAssets(gateway, undefined)}>
        <MarkdownEditor value={PICTURES} />
      </MarkdownAssetsContext.Provider>,
    );

    expect(await screen.findByText(/Image: Own/)).toBeInTheDocument();
    await settle();
    expect(screen.getByText(/Image: Other/)).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(gateway.signedUrl).not.toHaveBeenCalled();
  });
});

describe("a Markdown editor with no workspace behind it", () => {
  it("shows a workspace picture as a chip", async () => {
    const { container } = render(<MarkdownEditor value={PICTURES} />);

    expect(await screen.findByText(/Image: Own/)).toBeInTheDocument();
    await settle();
    expect(container.querySelector("img")).toBeNull();
    expect(gateway.signedUrl).not.toHaveBeenCalled();
  });
});

describe("a file's own Markdown in the editor", () => {
  it("shows a workspace picture from any workspace", async () => {
    const resolveAssetUrl = vi.fn(async (path: string) => path);
    const { container } = render(
      <MarkdownAssetsContext.Provider value={{ baseDir: "docs", resolveAssetUrl }}>
        <MarkdownEditor value={PICTURES} />
      </MarkdownAssetsContext.Provider>,
    );

    await waitFor(() => expect(container.querySelector('img[alt="Other"]')).toHaveAttribute("src", signedSrc(OTHER, "media/other.png")));
    expect(container.querySelector('img[alt="Own"]')).toHaveAttribute("src", signedSrc(OWN, "media/own.png"));
  });
});

function NotesPreview({ text }: { text: string }) {
  const form = useForm({ defaultValues: { description: text } });
  return (
    <Form {...form}>
      <FormField
        control={form.control}
        name="description"
        render={({ field }) => <AgentNotesField field={field} help="What the team does." placeholder="Notes" />}
      />
    </Form>
  );
}

describe("team notes in their preview", () => {
  it("show no picture: a workspace one, a relative one and one from the web are chips", async () => {
    const notes = `![Mine](workspace://${OWN}/a.png)\n\n![Relative](media/a.png)\n\n![Web](https://tracker.example/open.gif)\n`;
    const { container } = render(<NotesPreview text={notes} />);

    fireEvent.click(screen.getByRole("radio", { name: "Preview" }));

    expect(await screen.findByText(/Image: Mine/)).toBeInTheDocument();
    await settle();
    expect(screen.getByText(/Image: Relative/)).toBeInTheDocument();
    expect(screen.getByText(/Image: Web/)).toBeInTheDocument();
    expect(container.querySelector("img")).toBeNull();
    expect(gateway.signedUrl).not.toHaveBeenCalled();
  });
});
