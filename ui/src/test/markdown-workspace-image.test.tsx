/** @vitest-environment jsdom */
// `![alt](workspace://…)` in a chat reply (operator, 2026-11-19: an agent's
// picture showed as an error in place of the image). The browser cannot fetch
// the `workspace://` scheme, so the image is signed to the runtime's
// /__jobs__/workspace-file address, the same way inline video and audio are.

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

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

const WS = "82b15f74-0491-4c60-b2b7-d8593d3bc6f9";

describe("a workspace image in a chat reply", () => {
  it("shows the image from its signed workspace-file address, never the raw workspace:// link", async () => {
    render(<MarkdownText text={`Here he is:\n\n![Daedalus](workspace://${WS}/media/generated/avatar%20daedalus.png)`} />);

    const image = await waitFor(() => screen.getByRole("img", { name: "Daedalus" }));
    const src = new URL(image.getAttribute("src") ?? "");
    expect(src.origin + src.pathname).toBe("https://gateway.example.test/__jobs__/workspace-file");
    expect(src.searchParams.get("workspaceId")).toBe(WS);
    expect(src.searchParams.get("path")).toBe("media/generated/avatar daedalus.png");
    expect(src.searchParams.get("sig")).toBe("signed");
  });

  it("says it is loading until the address is signed, then shows the image", async () => {
    let release: (url: string) => void = () => undefined;
    gateway.signedUrl.mockImplementationOnce(
      (url: string) => new Promise<string>((resolve) => { release = () => resolve(`${url}&sig=late`); }),
    );
    render(<MarkdownText text={`![chart](workspace://${WS}/charts/late.png)`} />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading image");
    expect(document.querySelector("img")).toBeNull();
    release("");
    await waitFor(() => expect(screen.getByRole("img", { name: "chart" })).toBeInTheDocument());
  });

  it("says the image failed when signing fails", async () => {
    gateway.signedUrl.mockRejectedValueOnce(new Error("no device token"));
    render(<MarkdownText text={`![chart](workspace://${WS}/charts/unsigned.png)`} />);

    await waitFor(() => expect(screen.getByText("Image failed to load.")).toBeInTheDocument());
    expect(document.querySelector("img")).toBeNull();
  });
});
