/** @vitest-environment jsdom */

/**
 * A chat picture the browser cannot draw is shown as a file card.
 *
 * mai, 2026-10-27: a PDF read from the operator's computer reached the chat
 * stamped `image/jpeg`. Its image failed, and the icon-only placeholder sat in
 * a shell that shrinks to its content, so it collapsed to a 26 px strip with
 * the file name crushed inside it. The file card keeps the name readable and
 * still opens the file in the workspace viewer.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@assistant-ui/react", () => ({ useMessage: () => ({}) }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:image-error" }),
}));

const { UserImagePart } = await import("@/components/assistant-ui/thread/message-parts");
const { MessageCallbacksContext } = await import("@/components/assistant-ui/thread/contexts");

const FILE = "1p-fs-read-7a9a7b27-46fe-4e15-a3b5-ee94fdda9f18.pdf";

describe("UserImagePart when the image cannot load", () => {
  it("draws a picture while the image is healthy", () => {
    const { container } = render(<UserImagePart image="https://x.test/a.png" filename="a.png" mimeType="image/png" />);
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("becomes a file card that names the file and opens it in the workspace viewer", () => {
    const onWorkspaceOpen = vi.fn();
    const { container } = render(
      <MessageCallbacksContext.Provider value={{ onWorkspaceOpen }}>
        <UserImagePart
          image="/api/files/file"
          filename={FILE}
          mimeType="image/jpeg"
          workspaceId="ws-1"
          path={`media/generated/${FILE}`}
        />
      </MessageCallbacksContext.Provider>,
    );
    fireEvent.error(container.querySelector("img")!);

    expect(container.querySelector("img")).toBeNull();
    const name = screen.getByText(FILE);
    expect(name.className).toContain("truncate");
    fireEvent.click(name);
    expect(onWorkspaceOpen).toHaveBeenCalledWith({ workspaceId: "ws-1", path: `media/generated/${FILE}` });
    // A file on this site still downloads; another site's opens in a new tab (file-part-download-link.test.tsx).
    expect(screen.getByLabelText(`Download ${FILE}`).getAttribute("href")).toBe(`${window.location.origin}/api/files/file`);
  });
});
