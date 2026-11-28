/** @vitest-environment jsdom */
import { fireEvent, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MessageCallbacksContext } from "@/components/assistant-ui/thread/contexts";
import { GatewayContext } from "@/gateway/store";
import type { GatewayClient } from "@/gateway/client";
import { QuestionContext, QuestionTitle } from "./QuestionText";

function fakeGateway(allowedIds: readonly string[]): GatewayClient {
  return {
    status: "connected",
    onStatus: () => () => {},
    request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "workspace.get" && typeof params?.id === "string" && allowedIds.includes(params.id)) {
        return { ok: true, payload: { workspace: { id: params.id } } };
      }
      return { ok: false, error: { code: "not_found", message: "Not found" } };
    }),
  } as unknown as GatewayClient;
}

// Frank, 26 Nov 2026: "no formatting, links dont work".
describe("a question's card text", () => {
  it("draws the context's paragraphs, list and links, each link in a new tab that cannot reach back", () => {
    const { container } = render(
      <QuestionContext
        testId="ctx"
        text={"**Recommendation:** send it.\n\n- It covers the three asks\n- See https://github.com/1p-dev/arc/pull/1\n\nNo answer: it stays a draft."}
      />,
    );
    const box = container.querySelector('[data-testid="ctx"]') as HTMLElement;
    expect([...box.children].map((el) => el.tagName)).toEqual(["P", "UL", "P"]);
    expect(box.querySelector("strong")?.textContent).toBe("Recommendation:");
    expect([...box.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["It covers the three asks", "See https://github.com/1p-dev/arc/pull/1"]);
    const link = box.querySelector("a") as HTMLAnchorElement;
    expect([link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")]).toEqual(["https://github.com/1p-dev/arc/pull/1", "_blank", "noopener noreferrer"]);
  });

  it("never makes an element from the words: a tag is text, and a refused link is its words", () => {
    const { container } = render(<QuestionContext testId="ctx" text={'<img src=x onerror="alert(1)"> [go](javascript:alert(1))'} />);
    const box = container.querySelector('[data-testid="ctx"]') as HTMLElement;
    expect([box.querySelector("img"), box.querySelector("a")]).toEqual([null, null]);
    expect(box.textContent).toBe('<img src=x onerror="alert(1)"> go');
  });

  it("draws the question as a title: bold and line breaks, a link as its words, and nothing for empty context", () => {
    const { container } = render(
      <p data-testid="q">
        <QuestionTitle text={"**Send** the [draft](https://example.com/d)?\\nOr hold it"} />
      </p>,
    );
    const title = container.querySelector('[data-testid="q"]') as HTMLElement;
    expect([title.querySelector("strong")?.textContent, title.querySelector("a"), title.querySelectorAll("br").length]).toEqual(["Send", null, 1]);
    expect(title.textContent).toBe("Send the draft?Or hold it");
    const empty = render(<QuestionContext testId="none" text="  " />);
    expect(empty.container.querySelector('[data-testid="none"]')).toBeNull();
  });

  it("opens an accessible workspace:// link in a new tab on standalone surfaces and beside the chat when inside one", async () => {
    const gw = fakeGateway(["ws-allowed"]);
    const text = "Check [coding-setup.md](workspace://ws-allowed/arc/coding-setup.md) before approving.";

    const standalone = render(
      <GatewayContext.Provider value={gw}>
        <QuestionContext testId="standalone" text={text} />
      </GatewayContext.Provider>,
    );
    await waitFor(() => {
      const link = standalone.container.querySelector("a");
      expect(link).not.toBeNull();
      expect(link?.getAttribute("href")).toBe("/workspaces/ws-allowed?file=arc%2Fcoding-setup.md");
      expect(link?.getAttribute("target")).toBe("_blank");
      expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link?.textContent).toBe("coding-setup.md");
    });

    const onWorkspaceOpen = vi.fn();
    const inChat = render(
      <GatewayContext.Provider value={gw}>
        <MessageCallbacksContext.Provider value={{ onWorkspaceOpen }}>
          <QuestionContext testId="chat" text={text} />
        </MessageCallbacksContext.Provider>
      </GatewayContext.Provider>,
    );
    await waitFor(() => {
      expect(inChat.container.querySelector("button")).not.toBeNull();
    });
    fireEvent.click(inChat.container.querySelector("button")!);
    expect(onWorkspaceOpen).toHaveBeenCalledWith({
      workspaceId: "ws-allowed",
      path: "arc/coding-setup.md",
      preview: undefined,
    });
  });

  it("renders a workspace:// link as plain text with no route when workspace.get fails for the viewer", async () => {
    const gw = fakeGateway([]);
    const { container } = render(
      <GatewayContext.Provider value={gw}>
        <QuestionContext testId="denied" text="See [secret.md](workspace://ws-denied/secret.md) for details." />
      </GatewayContext.Provider>,
    );
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("workspace.get", { id: "ws-denied" });
    });
    const box = container.querySelector('[data-testid="denied"]') as HTMLElement;
    expect(box.querySelector("a")).toBeNull();
    expect(box.querySelector("button")).toBeNull();
    expect(box.textContent).toBe("See secret.md for details.");
  });
});
